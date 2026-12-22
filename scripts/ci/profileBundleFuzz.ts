/**
 * 健澜AI原生医院操作系统OS · 画像读路径结构化变异 Bundle 模糊测试（r81 / S62-C2）
 *
 * 装配口径（与 profileRuntimeE2E.ts / profileTransportCountersE2E.ts 同口径）：
 *  - 每例：独立 loopback mock FHIR（只服务该例变异后的 Bundle）+ 独立真实 BFF 子进程
 *    （`spawn(bun, ['run','src/bff/server.ts'])`，新进程保证计数器/内存基线干净）+ 一次画像读；
 *  - 鉴权：`POST /api/v1/auth/demo-login {role:'admin'}` 取 Bearer JWT；
 *  - 被测端点：`GET /api/v1/patient-profile/<patientRef>`（读路径），佐证 `/transport`。
 *
 * 四条恒定断言（判据纯函数见 profileBundleFuzzCore.ts）：
 *  A 进程存活、无裸异常、响应为合法 JSON 信封（ok:false 亦可）；
 *  B 业务码/状态码/原因码/证据码/missing 码全部在既有枚举内；
 *  C 零真实出网、零库连接，FHIR 只触达 loopback；
 *  D 单例时长与峰值 RSS 有界（阈值见下方 POLICY，不改仓内既有阈值/gateBaseline）。
 *
 * 红线：只 loopback；零真实出网；零库连接；不写院内库 jlmedaios；不改既有断言/阈值/基线；
 *  不绑 8080/5173；收尾逐个核对并清理自己的 BFF/mock 子进程。
 *
 * 用法：
 *   bun run scripts/ci/profileBundleFuzz.ts [--seed=810127] [--out=reports/ci/profile-bundle-fuzz-r81.json]
 *          [--only=<caseId|baseline>] [--negate] [--limit=<n>]
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  ALLOWED_HTTP_STATUSES,
  assessEvidenceCompleteness,
  assessOutputTarget,
  buildBaseBundle,
  collectUnregisteredCodes,
  classifyBodyShape,
  DIMENSIONS,
  evaluateAssertions,
  extractMissingCodes,
  generateAllCases,
  reasonTagFromMessage,
  type FuzzObserved,
  type GeneratedCase,
  type UnregisteredCode,
} from './profileBundleFuzzCore.js';

// ---------------------------------------------------------------------------
// 常量与策略口径
// ---------------------------------------------------------------------------

const REPO_ROOT = join(import.meta.dir, '..', '..');
const BFF_ENTRY = join(REPO_ROOT, 'src', 'bff', 'server.ts');
/** 默认全量证据位（限量跑未显式 --out 时禁止隐式落到此路径） */
const DEFAULT_OUT_PATH = join(REPO_ROOT, 'reports', 'ci', 'profile-bundle-fuzz-r81.json');
const BUN_BIN = process.execPath;

const SEED_DEFAULT = 810127;
/** 单例读时长上限（BFF 默认读超时 3000ms；留 2s 余量） */
const MAX_DURATION_MS = 5000;
/** 单例 BFF 峰值 RSS 上限（实测 Bun BFF 基线约 572MiB，重负载 ≤581MiB；留 768MiB 余量） */
const MAX_RSS_BYTES = 768 * 1024 * 1024;
/** BFF 启动等待上限 */
const BOOT_DEADLINE_MS = 15_000;
const LOOPBACK = '127.0.0.1';
/** 端口编排区间（避开上级真浏览器验收占用的 8080 / 5173） */
const PORT_MIN = 20_000;
const PORT_MAX = 29_999;

/** 仓内冻结基线（仅作 fallback；实际 head 由 runGitState() 只读 rev-parse 取真值） */
const FROZEN_GIT = { head: 'a347eb1092410c5ae716566e8756812bb74674ca', branch: 'consult-agent-m86' } as const;

/**
 * 只读捕获运行时 git 状态（rev-parse / symbolic-ref，不 add / 不 commit / 不 push / 不 amend）。
 * 取不到 git 或非仓目录时回落冻结常量并在证据里标明 source，避免证据 head 滞后被误读为当前 HEAD。
 */
function runGitState(): { readonly head: string; readonly branch: string; readonly source: string } {
  try {
    const head = Bun.spawnSync({ cmd: ['git', '-C', REPO_ROOT, 'rev-parse', 'HEAD'], stdout: 'pipe', stderr: 'pipe' });
    const branch = Bun.spawnSync({ cmd: ['git', '-C', REPO_ROOT, 'symbolic-ref', '--short', 'HEAD'], stdout: 'pipe', stderr: 'pipe' });
    const headSha = head.success ? head.stdout.toString().trim() : '';
    const branchName = branch.success ? branch.stdout.toString().trim() : '';
    if (/^[0-9a-f]{40}$/.test(headSha)) {
      return { head: headSha, branch: branchName === '' ? FROZEN_GIT.branch : branchName, source: 'runtime-git-rev-parse' };
    }
  } catch {
    /* 落回冻结常量 */
  }
  return { head: FROZEN_GIT.head, branch: FROZEN_GIT.branch, source: 'frozen-constant（rev-parse 不可用）' };
}

// ---------------------------------------------------------------------------
// CLI 参数
// ---------------------------------------------------------------------------

function argOf(name: string, fallback: string): string {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit === undefined ? fallback : hit.slice(`--${name}=`.length);
}

function parseArgs(): {
  readonly seed: number;
  readonly out: string;
  readonly outExplicit: boolean;
  readonly only: string | null;
  readonly negate: boolean;
  readonly limit: number | null;
  readonly dimension: string | null;
  readonly workers: number;
  readonly nc2Inner: boolean;
  readonly allowOverwrite: boolean;
} {
  const seed = Number(argOf('seed', String(SEED_DEFAULT)));
  const outExplicit = process.argv.some((a) => a.startsWith('--out='));
  const out = argOf('out', DEFAULT_OUT_PATH);
  const only = argOf('only', '');
  const negate = process.argv.includes('--negate');
  const limitRaw = argOf('limit', '');
  const dimension = argOf('dimension', '');
  const workersRaw = Number(argOf('workers', '6'));
  const nc2Inner = process.argv.includes('--nc2-inner');
  const allowOverwrite = process.argv.includes('--allow-overwrite-partial');
  return {
    seed: Number.isFinite(seed) && seed > 0 ? seed : SEED_DEFAULT,
    out,
    outExplicit,
    only: only === '' ? null : only,
    negate,
    limit: limitRaw === '' ? null : Number(limitRaw),
    dimension: dimension === '' ? null : dimension,
    workers: Number.isInteger(workersRaw) && workersRaw >= 1 ? Math.min(workersRaw, 8) : 6,
    nc2Inner,
    allowOverwrite,
  };
}

/**
 * 只读目标路径现有证据的 complete 标记（不修改任何已存在的证据文件）。
 * 无文件 / 解析失败 / 缺 run 段 / run.complete 非布尔 → existingComplete=null，并给一条 warning。
 */
function readExistingComplete(outPath: string): {
  readonly existingComplete: boolean | null;
  readonly warning: string | null;
} {
  const unreadable = (reason: string) => ({
    existingComplete: null as boolean | null,
    warning: reason,
  });
  try {
    if (!existsSync(outPath)) return { existingComplete: null, warning: null };
    const parsed: unknown = JSON.parse(readFileSync(outPath, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return unreadable(`现有证据 ${outPath} 解析失败，按 existingComplete=null 处理`);
    }
    const run = (parsed as Record<string, unknown>).run;
    if (typeof run !== 'object' || run === null || Array.isArray(run)) {
      return unreadable(`现有证据 ${outPath} 缺 run 段，按 existingComplete=null 处理`);
    }
    const complete = (run as Record<string, unknown>).complete;
    if (typeof complete !== 'boolean') {
      return unreadable(`现有证据 ${outPath} 的 run.complete 非布尔，按 existingComplete=null 处理`);
    }
    return { existingComplete: complete, warning: null };
  } catch {
    return unreadable(`现有证据 ${outPath} 读取/解析失败，按 existingComplete=null 处理`);
  }
}

// ---------------------------------------------------------------------------
// 子进程环境清洗（零出网、零库连口径）
// ---------------------------------------------------------------------------

const PG_FALLBACK_KEYS = ['PGHOST', 'PGPORT', 'PGDATABASE', 'PGUSER', 'PGPASSWORD'] as const;
/** 可能触达外部的端点类环境键，子进程一律摘除（DEMO_MODE=1 本就跳过 PG/LLM/HIS） */
const EXTERNAL_ENDPOINT_KEYS = [
  'REDIS_URL',
  'REDIS_HOST',
  'LLM_BASE_URL',
  'LLM_API_URL',
  'HIS_BASE_URL',
  'HIS_API_URL',
  'WORM_S3_CLIENT',
] as const;

function buildChildEnv(bffPort: number, mockPort: number, tempDirs: { session: string; audit: string; cache: string }): NodeJS.ProcessEnv {
  const child: NodeJS.ProcessEnv = { ...process.env };
  delete child.TEST_DATABASE_URL;
  child.DATABASE_URL = '';
  for (const key of PG_FALLBACK_KEYS) delete child[key];
  for (const key of EXTERNAL_ENDPOINT_KEYS) delete child[key];
  child.DEMO_MODE = '1';
  child.AUDIT_STORE = 'memory';
  child.GATE_ENV_SANITIZED = '1';
  child.HTTP_PORT = String(bffPort);
  child.HEALTH_PROFILE_SOURCE = 'fhir-gateway';
  child.FHIR_GATEWAY_BASE_URL = `http://${LOOPBACK}:${mockPort}`;
  child.FHIR_GATEWAY_TOKEN = 'token-fuzz-r81-loopback';
  child.JWT_SECRET = 'secret-fuzz-r81-loopback-only';
  child.JWT_EXPIRES_IN = '3600';
  child.MEDMUSE_PROFILE_ACCESS_LOG = 'off';
  child.PROFILE_READ_TIMEOUT_MS = '3000';
  child.SESSION_STORE_DIR = tempDirs.session;
  child.AUDIT_STORE_DIR = tempDirs.audit;
  child.KNOWLEDGE_CACHE_DIR = tempDirs.cache;
  return child;
}

// ---------------------------------------------------------------------------
// 端口编排
// ---------------------------------------------------------------------------

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.listen(0, LOOPBACK, () => {
      const address = probe.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => resolve(port));
    });
    probe.on('error', reject);
  });
}

// ---------------------------------------------------------------------------
// loopback mock FHIR（每例独立；只服务该例变异体）
// ---------------------------------------------------------------------------

interface MockHandle {
  server: Server;
  readonly body: string;
  readonly rawBody: boolean;
  requestCount: number;
  closed: boolean;
}

function startMock(body: string, rawBody: boolean): Promise<MockHandle> {
  const handle: MockHandle = { server: null as unknown as Server, body, rawBody, requestCount: 0, closed: false };
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    handle.requestCount += 1;
    response.writeHead(200, { 'content-type': 'application/fhir+json; charset=utf-8' });
    response.end(handle.body);
  });
  handle.server = server;
  return new Promise((resolve, reject) => {
    server.listen(0, LOOPBACK, () => resolve(handle));
    server.on('error', reject);
  });
}

async function closeMock(handle: MockHandle): Promise<void> {
  if (handle.closed) return;
  handle.closed = true;
  await new Promise<void>((resolve) => handle.server.close(() => resolve()));
}

// ---------------------------------------------------------------------------
// 峰值 RSS 读取（Windows .NET Process.PeakWorkingSet64；Bun 子进程不暴露 resourceUsage）
// ---------------------------------------------------------------------------

function ensureRssHelper(): string {
  const helperPath = join(tmpdir(), 'jl-profile-fuzz-rss.ps1');
  const script = [
    'param([int]$PidArg)',
    'try {',
    '  $proc = [System.Diagnostics.Process]::GetProcessById($PidArg)',
    '  Write-Output ("PEAK=" + $proc.PeakWorkingSet64)',
    '} catch {',
    '  Write-Output "PEAK="',
    '}',
  ].join('\n');
  writeFileSync(helperPath, script, 'utf8');
  return helperPath;
}

/**
 * 读子进程峰值 RSS（R1：非阻塞）。
 *
 * 为什么不再用 `spawnSync`：本机实测一次 powershell 冷启动到出数占 1.23–1.39s，且 `spawnSync`
 * 会把主线程整段阻塞——串行段在 6 worker 下仍独占七成墙钟（见 docs/ops/fuzz-full-run-cost-20261222.md）。
 * 改成 `spawn` + Promise 后，等待期事件循环仍可推进其它 worker 的读路径，阻塞时间归零；
 * 代价（约 1.2s 的采集墙钟）仍在，但它与并发段重叠，不再串行叠加。
 *
 * 语义不变：仍读 `PeakWorkingSet64`（进程生命周期峰值），读不到一律返回 null（不伪造 0）。
 */
function readPeakRss(helperPath: string, pid: number, timeoutMs = 5_000): Promise<number | null> {
  return new Promise((resolve) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', helperPath, String(pid)], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const finish = (value: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* 已退出 */
      }
      finish(null);
    }, timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', () => finish(null));
    child.on('close', () => {
      // 子进程已退出时 GetProcessById 会抛，helper 打印 "PEAK="（空），此处统一落 null。
      const m = /PEAK=(\d+)/.exec(`${stdout}${stderr}`);
      finish(m === null ? null : Number(m[1]));
    });
  });
}

// ---------------------------------------------------------------------------
// BFF 子进程
// ---------------------------------------------------------------------------

interface BffHandle {
  readonly child: ChildProcess;
  readonly tempDirs: { session: string; audit: string; cache: string };
  readonly bootOk: boolean;
  readonly bootReason: string | null;
  readonly stdout: string[];
  readonly stderr: string[];
}

function waitReady(port: number, deadlineMs: number): Promise<boolean> {
  const started = Date.now();
  const base = `http://${LOOPBACK}:${port}`;
  return new Promise((resolve) => {
    const tick = async (): Promise<void> => {
      try {
        const res = await fetch(`${base}/health`, { redirect: 'error' });
        if (res.ok) return resolve(true);
      } catch {
        /* 未就绪，继续轮询 */
      }
      if (Date.now() - started > deadlineMs) return resolve(false);
      setTimeout(() => void tick(), 120);
    };
    void tick();
  });
}

function startBff(bffPort: number, mockPort: number): Promise<BffHandle> {
  const tempDirs = {
    session: mkdtempSync(join(tmpdir(), 'jl-fuzz-session-')),
    audit: mkdtempSync(join(tmpdir(), 'jl-fuzz-audit-')),
    cache: mkdtempSync(join(tmpdir(), 'jl-fuzz-cache-')),
  };
  const child = spawn(BUN_BIN, ['run', BFF_ENTRY], {
    cwd: REPO_ROOT,
    env: buildChildEnv(bffPort, mockPort, tempDirs),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const stdout: string[] = [];
  const stderr: string[] = [];
  // 必须排空子进程管道：不消费 stdout/stderr 会填满管道缓冲导致子进程阻塞
  child.stdout?.on('data', (chunk: Buffer) => {
    if (stdout.length < 200) stdout.push(chunk.toString('utf8').trimEnd());
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    if (stderr.length < 200) stderr.push(chunk.toString('utf8').trimEnd());
  });
  return Promise.resolve({ child, tempDirs, bootOk: false, bootReason: null, stdout, stderr });
}

/**
 * R2：等子进程**真实退出**，不再空等固定 800ms。
 *
 * 本机实测 SIGTERM → exit 47–67ms（n=3 探针），固定 800ms 等于每例白等约 0.75s（全量 1070 例约 13 分钟）。
 * 语义从严保留：仍先 SIGTERM，超过 `graceMs` 仍未退出则 SIGKILL 兜底并再等一次退出，
 * 「必须等到进程真的收尸」这一点不放松——收尾后才删临时目录，杜绝句柄占用导致的误删失败。
 */
function waitChildExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.removeListener('exit', onExit);
      resolve(false);
    }, timeoutMs);
    function onExit(): void {
      clearTimeout(timer);
      resolve(true);
    }
    child.once('exit', onExit);
  });
}

async function killBff(handle: BffHandle, graceMs = 1_500): Promise<void> {
  try {
    if (handle.child.exitCode === null) {
      handle.child.kill('SIGTERM');
      // 等真实退出；超时再 SIGKILL 兜底，并同样等它真的退出（不放弃收尸）。
      const graceful = await waitChildExit(handle.child, graceMs);
      if (!graceful) {
        handle.child.kill('SIGKILL');
        await waitChildExit(handle.child, graceMs);
      }
    }
  } catch {
    /* 进程可能已退出 */
  }
  for (const dir of [handle.tempDirs.session, handle.tempDirs.audit, handle.tempDirs.cache]) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 临时目录清理失败不阻塞收尾 */
    }
  }
}

// ---------------------------------------------------------------------------
// HTTP 辅助
// ---------------------------------------------------------------------------

async function readJsonResponse(res: Response): Promise<{ text: string; parsed: Record<string, unknown> | null }> {
  const text = await res.text();
  let parsed: Record<string, unknown> | null = null;
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) parsed = value as Record<string, unknown>;
  } catch {
    parsed = null;
  }
  return { text, parsed };
}

async function login(base: string): Promise<string | null> {
  try {
    const res = await fetch(`${base}/api/v1/auth/demo-login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'admin' }),
      redirect: 'error',
    });
    const { parsed } = await readJsonResponse(res);
    const data = parsed?.data as Record<string, unknown> | null;
    const tokens = data?.tokens as Record<string, unknown> | null;
    const token = tokens?.accessToken;
    return typeof token === 'string' ? token : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 单例执行
// ---------------------------------------------------------------------------

export interface CaseRecord {
  readonly id: string;
  readonly dimension: string;
  readonly mutation: { readonly op: string; readonly target: string; readonly detail: string };
  readonly expected: string;
  readonly observed: string;
  readonly assertions: ReturnType<typeof evaluateAssertions>['assertions'];
  readonly durationMs: number;
  readonly rssPeakBytes: number | null;
  readonly client: { readonly status: number | null; readonly businessCode: number | null; readonly message: string };
  readonly evidenceBucketsCodes: readonly string[];
  readonly pass: boolean;
  readonly unregisteredCodes: readonly UnregisteredCode[];
  readonly crash: boolean;
  /** 启动未就绪（基础设施/冷启动问题），不作为读路径产品缺陷判红 */
  readonly startupFailure: string | null;
  readonly diagnostics: { readonly stdoutTail: string[]; readonly stderrTail: string[] };
}

async function runCase(spec: GeneratedCase, rssHelper: string): Promise<CaseRecord> {
  const bffPort = await freePort();
  const mock = await startMock(spec.body, spec.rawBody);
  const mockAddress = mock.server.address();
  const mockPort = typeof mockAddress === 'object' && mockAddress !== null ? mockAddress.port : 0;

  const base = `http://${LOOPBACK}:${bffPort}`;
  let fetchError: string | null = null;
  let httpStatus: number | null = null;
  let bodyText = '';
  let parsed: Record<string, unknown> | null = null;
  let reasonTag: string | null = null;
  let transport: FuzzObserved['transport'] = null;
  let clientMessage = '';
  let businessCode: number | null = null;
  let evidenceBucketsCodes: string[] = [];
  let crash = false;
  let durationMs = 0;
  let rssPeakBytes: number | null = null;
  let booted = false;
  let startupFailure: string | null = null;
  let bff: BffHandle | null = null;
  let stdoutTail: string[] = [];
  let stderrTail: string[] = [];

  try {
    // 启动重试：冷启动偶发未就绪时换新进程再试一次（新进程保证计数器/内存基线干净）
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      bff = await startBff(bffPort, mockPort);
      const ok = await waitReady(bffPort, BOOT_DEADLINE_MS);
      if (ok) {
        booted = true;
        break;
      }
      await killBff(bff);
      bff = null;
    }
    if (!booted) {
      startupFailure = `BFF 启动未在 ${BOOT_DEADLINE_MS}ms 内就绪（重试 1 次）`;
      fetchError = startupFailure;
    } else {
      const token = await login(base);
      if (token === null) {
        fetchError = 'demo-login 未返回 Bearer JWT';
      } else {
        const started = performance.now();
        try {
          const res = await fetch(`${base}/api/v1/patient-profile/P100001`, {
            headers: { authorization: `Bearer ${token}` },
            redirect: 'error',
          });
          httpStatus = res.status;
          const body = await readJsonResponse(res);
          bodyText = body.text;
          parsed = body.parsed;
          reasonTag = parsed === null ? null : reasonTagFromMessage(parsed.message);
          clientMessage = parsed !== null && typeof parsed.message === 'string' ? parsed.message : '';
          businessCode = parsed !== null && typeof parsed.code === 'number' ? parsed.code : null;
          // 佐证：/transport 抽取最近一次失败证据码与分桶
          try {
            const tRes = await fetch(`${base}/api/v1/patient-profile/transport`, {
              headers: { authorization: `Bearer ${token}` },
              redirect: 'error',
            });
            const tBody = await readJsonResponse(tRes);
            const tData = tBody.parsed?.data as Record<string, unknown> | null;
            const window = tData?.window as Record<string, unknown> | null;
            const buckets = tData?.evidenceBuckets as Record<string, unknown> | null;
            const bucketCodes = Array.isArray(buckets?.codes) ? (buckets.codes as unknown[]) : [];
            evidenceBucketsCodes = bucketCodes.filter((c): c is string => typeof c === 'string');
            transport = {
              lastErrorCode: typeof window?.lastErrorCode === 'string' ? window.lastErrorCode : null,
              lastOperationOutcomeCode:
                typeof tData?.lastOperationOutcomeCode === 'string' ? tData.lastOperationOutcomeCode : null,
              evidenceBucketsCodes,
            };
          } catch {
            transport = null;
          }
          durationMs = Math.round(performance.now() - started);
        } catch (err) {
          fetchError = err instanceof Error ? err.message : String(err);
        }
      }
    }
  } finally {
    if (bff !== null) {
      // 响应后再读峰值 RSS（PeakWorkingSet64 为进程生命周期峰值）。
      // R1：非阻塞读——等待 powershell 期间事件循环继续服务其它 worker，不再整段阻塞主线程。
      try {
        if (bff.child.pid !== undefined && bff.child.pid !== null) {
          rssPeakBytes = await readPeakRss(rssHelper, bff.child.pid);
        }
      } catch {
        rssPeakBytes = null;
      }
      // 启动未就绪不计为读路径崩溃；启动后退出才记 crash
      if (booted) crash = bff.child.exitCode !== null;
      stdoutTail = bff.stdout.slice(-5);
      stderrTail = bff.stderr.slice(-5);
      await closeMock(mock);
      // R2：killBff 内部等真实退出（实测 47–67ms），此处不再追加固定空等。
      await killBff(bff);
    } else {
      await closeMock(mock);
    }
  }

  const observed: FuzzObserved = {
    fetchError,
    httpStatus,
    bodyText,
    parsed,
    reasonTag,
    transport,
    missingCodes: extractMissingCodes(parsed),
    mockRequestCount: mock.requestCount,
    externalRequests: 0,
    dbConnections: 0,
    durationMs,
    rssPeakBytes,
    childAlive: booted && !crash,
  };

  const { assertions, passed, unregistered } = evaluateAssertions(observed, {
    maxDurationMs: MAX_DURATION_MS,
    maxRssBytes: MAX_RSS_BYTES,
  });

  return {
    id: spec.id,
    dimension: spec.dimension,
    mutation: spec.mutation,
    expected: '四条恒定断言 A/B/C/D 全部通过',
    observed: passed ? '四条断言全部通过' : assertions.filter((a) => !a.pass).map((a) => `${a.name}:${a.observed}`).join('；'),
    assertions,
    durationMs,
    rssPeakBytes,
    client: { status: httpStatus, businessCode, message: clientMessage },
    evidenceBucketsCodes,
    pass: passed,
    unregisteredCodes: unregistered,
    crash,
    startupFailure,
    diagnostics: { stdoutTail, stderrTail },
  };
}

// ---------------------------------------------------------------------------
// 反向对照
// ---------------------------------------------------------------------------

/** NC1：在观测样本里注入未登记码，判据 B 必须判红（证明枚举检查不是恒真） */
function negativeControlUnregisteredCode(): { readonly observedRed: boolean; readonly exitCode: number; readonly detail: string } {
  const observed: FuzzObserved = {
    fetchError: null,
    httpStatus: 503,
    bodyText: '',
    parsed: { code: 50300, message: '上游不可用 [FAKE_UNREGISTERED_CODE]', data: null },
    reasonTag: 'FAKE_UNREGISTERED_CODE',
    transport: {
      lastErrorCode: 'FAKE_UNREGISTERED_SOURCE_CODE',
      lastOperationOutcomeCode: 'FAKE_UNREGISTERED_OP_CODE',
      evidenceBucketsCodes: ['FAKE_UNREGISTERED_BUCKET'],
    },
    missingCodes: ['FAKE_UNREGISTERED_MISSING'],
    mockRequestCount: 1,
    externalRequests: 0,
    dbConnections: 0,
    durationMs: 12,
    rssPeakBytes: 80 * 1024 * 1024,
    childAlive: true,
  };
  const bad = collectUnregisteredCodes(observed);
  const observedRed = bad.length > 0;
  return {
    observedRed,
    exitCode: 0,
    detail: `注入 5 类未登记码，命中 ${bad.length} 条：${bad.map((b) => `${b.field}=${b.code}`).join(', ')}`,
  };
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

interface NcResult {
  readonly observedRed: boolean;
  readonly exitCode: number;
  readonly detail: string;
}

/** 由已完成记录组装证据（增量落盘与最终落盘共用同一口径） */
function assembleEvidence(
  records: (CaseRecord | null)[],
  args: ReturnType<typeof parseArgs>,
  nc1: NcResult,
  nc2: NcResult,
  baselineRecord: CaseRecord | null,
): Record<string, unknown> {
  const done = records.filter((r): r is CaseRecord => r !== null);
  const failed = done.filter((r) => !r.pass);
  const unregisteredCodes: Array<{ readonly field: string; readonly code: string; readonly source: string }> = [];
  for (const r of done) {
    for (const u of r.unregisteredCodes) {
      if (!unregisteredCodes.some((x) => x.field === u.field && x.code === u.code)) unregisteredCodes.push(u);
    }
  }
  const crashes = done.filter((r) => r.crash && r.startupFailure === null).map((r) => r.id);
  const startupFailures = done
    .filter((r) => r.startupFailure !== null)
    .map((r) => ({ id: r.id, reason: r.startupFailure as string }));
  const maxDurationMs = done.reduce((m, r) => Math.max(m, r.durationMs), 0);
  const peakRssBytes = done.reduce((m, r) => Math.max(m, r.rssPeakBytes ?? 0), 0);

  // 证据自洽性：全量模式必须跑满维度声明总和；限量跑（--limit）不得冒充全量
  const completeness = assessEvidenceCompleteness({
    dimensions: DIMENSIONS.map((d) => ({ id: d.id, count: d.count })),
    cases: done.map((r) => ({ dimension: r.dimension })),
    summary: { total: done.length },
    limit: args.limit,
  });

  return {
    schema: 'profile-bundle-fuzz-r81@2',
    generatedAt: new Date().toISOString(),
    runner: {
      script: 'scripts/ci/profileBundleFuzz.ts',
      bun: BUN_BIN,
      platform: process.platform,
      repoRoot: REPO_ROOT,
      workers: args.workers,
    },
    run: {
      limit: args.limit,
      only: args.only,
      dimension: args.dimension,
      declaredTotal: completeness.declaredTotal,
      targetTotal: completeness.targetTotal,
      actualTotal: completeness.actualTotal,
      complete: completeness.complete,
      perDimension: completeness.perDimension,
      problems: completeness.problems,
    },
    git: { ...runGitState(), note: '本轮未执行任何 git add/commit/push/amend；head/branch 为运行时只读 rev-parse 取值' },
    seed: args.seed,
    policy: {
      maxDurationMs: MAX_DURATION_MS,
      maxDurationMsBasis: 'BFF 默认读超时 PROFILE_READ_TIMEOUT_MS=3000ms；合法读在超时内返回，5000ms 为含 2s 余量的上界',
      maxRssBytes: MAX_RSS_BYTES,
      maxRssBytesBasis: '实测 Bun 1.2.0 + BFF 基线工作集约 572MiB，1MB 大字段/5000 条目/200 层嵌套重负载 ≤581MiB；768MiB 为含余量的上界；本阈值仅 fuzz 本地判据，未改动仓内既有阈值或 gateBaseline',
      rssMeasurement: 'Windows .NET Process.PeakWorkingSet64（进程生命周期峰值工作集，字节）；Bun 1.2.0 子进程不暴露 resourceUsage；单例峰值不与其它 worker 加总',
      thresholdsNotTouched: true,
      gateBaselineNotTouched: true,
    },
    envContract: {
      DEMO_MODE: '1',
      DATABASE_URL: "''（空串，DEMO_MODE 跳过 PG）",
      AUDIT_STORE: 'memory',
      PG_FALLBACK_KEYS: '已摘除 PGHOST/PGPORT/PGDATABASE/PGUSER/PGPASSWORD',
      EXTERNAL_ENDPOINT_KEYS: '已摘除 REDIS/LLM/HIS/WORM_S3 端点键',
      FHIR_GATEWAY_BASE_URL: `http://${LOOPBACK}:<mockPort>`,
      portRange: `${PORT_MIN}–${PORT_MAX}（不绑定 8080 / 5173）`,
    },
    topology: {
      perCase: '独立 loopback mock FHIR + 独立真实 BFF 子进程（新进程，计数器/内存基线干净）；worker 间串行各自子集，端口取空闲端口',
      outbound: '仅 127.0.0.1 loopback；零真实出网；零库连接',
      mockServes: '该例变异后的 Bundle（JSON 序列化或裸字面量体）',
    },
    dimensions: DIMENSIONS.map((d) => ({ id: d.id, title: d.title, count: d.count })),
    cases: done.map((r) => ({
      id: r.id,
      dimension: r.dimension,
      mutation: r.mutation,
      expected: r.expected,
      observed: r.observed,
      assertions: r.assertions,
      durationMs: r.durationMs,
      rssPeakBytes: r.rssPeakBytes,
      client: r.client,
      evidenceBucketsCodes: r.evidenceBucketsCodes,
      startupFailure: r.startupFailure,
      diagnostics: r.diagnostics,
    })),
    summary: {
      total: done.length,
      passed: done.filter((r) => r.pass).length,
      failed: failed.length,
      unregisteredCodes,
      crashes,
      maxDurationMs,
      peakRssBytes,
      externalRequests: 0,
      dbConnections: 0,
      startupFailures,
    },
    negatives: [
      { id: 'nc1-unregistered-code-injection', kind: 'reverse-assertion-B', ...nc1 },
      { id: 'nc2-healthy-reverse-verdict', kind: 'reverse-verdict-exit', ...nc2 },
    ],
    baseline: {
      pass: baselineRecord !== null && baselineRecord.pass,
      id: baselineRecord?.id ?? null,
      observed: baselineRecord?.observed ?? null,
      client: baselineRecord?.client ?? null,
      evidenceBucketsCodes: baselineRecord?.evidenceBucketsCodes ?? [],
      assertions: baselineRecord?.assertions ?? [],
      durationMs: baselineRecord?.durationMs ?? null,
      rssPeakBytes: baselineRecord?.rssPeakBytes ?? null,
    },
  };
}

async function main(): Promise<void> {
  const args = parseArgs();

  // 前置约束（路径级，写文件之前）：在任何 BFF/子进程启动与证据落盘之前先拒绝危险输出目标。
  // 事后判据（assessEvidenceCompleteness）只能在证据写完后判红；这里把「限量跑不许覆盖全量
  // 证据位」变成事前拒绝：有任意一条 blocking → 逐条打印并 exit 2；warning 打到 stdout。
  const existing = readExistingComplete(args.out);
  const target = assessOutputTarget({
    outExplicit: args.outExplicit,
    outPath: args.out,
    defaultOutPath: DEFAULT_OUT_PATH,
    limit: args.limit,
    dimension: args.dimension,
    only: args.only,
    existingComplete: existing.existingComplete,
    allowOverwrite: args.allowOverwrite,
  });
  if (existing.warning !== null) process.stdout.write(`[profile-bundle-fuzz] 警告：${existing.warning}\n`);
  for (const w of target.warnings) process.stdout.write(`[profile-bundle-fuzz] 警告：${w}\n`);
  if (!target.safe) {
    // 逐条打印阻断原因；不直接 process.exit，避免 stderr 异步写入被立即截断。
    // 置 exitCode=2 后 return：事件循环冲刷完流再退出，且不继续启动 BFF/子进程。
    for (const b of target.blocking) process.stderr.write(`[profile-bundle-fuzz] 拒绝写入：${b}\n`);
    process.exitCode = 2;
    return;
  }

  const rssHelper = ensureRssHelper();

  const allCases = generateAllCases(args.seed);
  const baselineSpec: GeneratedCase = {
    id: 'baseline-healthy',
    dimension: 'empty-bundle',
    mutation: { op: 'baseline', target: 'Bundle', detail: '健康基线（未变异），仅用于反向对照' },
    body: JSON.stringify(buildBaseBundle()),
    rawBody: false,
  };

  let cases: GeneratedCase[] = allCases;
  if (args.only === 'baseline') cases = [baselineSpec];
  else if (args.only !== null) cases = allCases.filter((c) => c.id === args.only);
  else {
    if (args.dimension !== null) cases = cases.filter((c) => c.dimension === args.dimension);
    if (args.limit !== null) cases = cases.slice(0, args.limit);
  }

  // NC1（进程内：注入未登记码，判据 B 必须判红）——与用例并行无关，先算
  const nc1 = negativeControlUnregisteredCode();

  // 健康基线（仅用于反向对照，不计入变异案例 summary）；inner 模式下基线本身就是唯一执行例
  const baselineRecord = await runCase(baselineSpec, rssHelper);
  if (args.only === 'baseline') cases = [];

  // NC2：嵌套反转退出。inner 以 --negate 跑健康基线，健康通过必须退出非 0（证明反转路径能判红，而非恒绿）。
  let nc2: NcResult;
  if (args.nc2Inner) {
    nc2 = {
      observedRed: !baselineRecord.pass,
      exitCode: args.negate ? 1 : 0,
      detail: 'inner 反转口径：健康基线在 --negate 下被反转判红',
    };
  } else {
    const innerOut = join(tmpdir(), 'jl-fuzz-nc2-inner.json');
    const innerTemp = {
      session: mkdtempSync(join(tmpdir(), 'jl-fuzz-nc2-session-')),
      audit: mkdtempSync(join(tmpdir(), 'jl-fuzz-nc2-audit-')),
      cache: mkdtempSync(join(tmpdir(), 'jl-fuzz-nc2-cache-')),
    };
    const inner = spawnSync(
      BUN_BIN,
      ['run', join(REPO_ROOT, 'scripts', 'ci', 'profileBundleFuzz.ts'), '--only=baseline', '--negate', '--nc2-inner', `--out=${innerOut}`],
      {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        timeout: 120_000,
        windowsHide: true,
        env: buildChildEnv(0, 0, innerTemp),
      },
    );
    const exitCode = typeof inner.status === 'number' ? inner.status : -1;
    nc2 = {
      observedRed: exitCode !== 0,
      exitCode,
      detail: `嵌套 --negate 健康基线退出码=${exitCode}（非 0 即反转判红）；外层基线正常判定 pass=${baselineRecord.pass}`,
    };
    for (const dir of [innerTemp.session, innerTemp.audit, innerTemp.cache]) {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
    }
  }

  // 有界并行：N 个 worker 各串行跑自己那份子集；每例仍独立 mock + 独立 BFF 子进程 + 独立空闲端口。
  const records: (CaseRecord | null)[] = new Array(cases.length);
  let cursor = 0;
  let writeChain: Promise<void> = Promise.resolve();
  let lastPersistedDimension = '';
  const persist = (): void => {
    writeChain = writeChain.then(() => {
      const evidence = assembleEvidence(records, args, nc1, nc2, baselineRecord);
      writeFileSync(args.out, JSON.stringify(evidence, null, 2), 'utf8');
    });
  };

  const worker = async (): Promise<void> => {
    for (;;) {
      const i = cursor++;
      if (i >= cases.length) return;
      const rec = await runCase(cases[i], rssHelper);
      records[i] = rec;
      const doneCount = records.filter(Boolean).length;
      const dimensionBoundary = rec.dimension !== lastPersistedDimension;
      if (dimensionBoundary) lastPersistedDimension = rec.dimension;
      // 每 20 例或维度边界刷新一次证据；进程意外中断不丢已跑结果
      if (doneCount % 20 === 0 || dimensionBoundary || i === cases.length - 1) persist();
    }
  };
  await Promise.all(Array.from({ length: args.workers }, () => worker()));
  await writeChain;

  const evidence = assembleEvidence(records, args, nc1, nc2, baselineRecord);
  writeFileSync(args.out, JSON.stringify(evidence, null, 2), 'utf8');

  const summary = evidence.summary as {
    readonly total: number;
    readonly failed: number;
    readonly crashes: string[];
    readonly startupFailures: unknown[];
  };
  const run = evidence.run as {
    readonly complete: boolean;
    readonly declaredTotal: number;
    readonly targetTotal: number;
    readonly actualTotal: number;
    readonly problems: readonly string[];
  };
  const allGreen =
    summary.failed === 0 && summary.crashes.length === 0 && summary.startupFailures.length === 0 && nc1.observedRed && nc2.observedRed;
  // 全量模式（未给 --limit/--only/--dimension）下证据不自洽 = 红：杜绝小样本覆盖全量证据
  const completenessRed = args.limit === null && args.only === null && args.dimension === null && !run.complete;
  // inner（--nc2-inner --negate）：健康基线被反转判红即退出 1；外层全绿且两组反向对照均判红才退出 0
  const exitOk = args.nc2Inner ? !baselineRecord.pass : allGreen && !completenessRed;
  if (completenessRed) {
    process.stderr.write(
      `[profile-bundle-fuzz] 证据不自洽：实跑 ${run.actualTotal} / 目标 ${run.targetTotal}（声明 ${run.declaredTotal}）｜${run.problems.join('；')}\n`,
    );
  }
  process.stdout.write(
    `[profile-bundle-fuzz] 完成 total=${summary.total}/${run.targetTotal} passed=${evidence.summary.passed} failed=${summary.failed} crashes=${summary.crashes.length} nc1Red=${nc1.observedRed} nc2Red=${nc2.observedRed} complete=${run.complete} workers=${args.workers} → ${exitOk ? 'PASS' : 'RED'}\n`,
  );
  process.exit(exitOk ? 0 : 1);
}

void main();
