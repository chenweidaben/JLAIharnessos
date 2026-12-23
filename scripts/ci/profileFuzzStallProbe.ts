/**
 * R1 之后「剩余事件循环停顿」的归因探针（r81 / S62 第 6 批 P1）
 *
 * 上一批把 fuzz 的峰值 RSS 采集从 `spawnSync(powershell.exe)` 改成 `spawn` + Promise（R1），
 * 六路并发的墙钟从 12.2–12.9s 降到 6.2–7.1s；但同一批如实登记了一个未闭环现象：
 * **改后六路并发的最长单次事件循环停顿仍有 3.3–4.4s**。3.3–4.4s 的停顿如果来自采集逻辑，
 * 就说明 R1 只解决了「串行叠加」；如果来自 Windows 进程创建本身，那再改采集也压不下去。
 *
 * 本探针把这件事拆成三种模式，在**同一个子进程（本进程）**里用同一套 20ms 定时器采样事件循环滞后：
 *   ps-create : N × `powershell.exe -Command "exit 0"`         —— 纯进程创建/退出成本
 *   ps-rss    : N × `powershell.exe -File helper.ps1 <pid>`    —— 进程创建 + 真实峰值 RSS 读取（与生产同形）
 *   bff-boot  : K × 真 BFF 冷启动（子进程 + `/health` 就绪）    —— 进程创建 + 应用初始化 + 端口监听
 *
 * 读法（判据写死，不预设结论）：
 *   ps-rss ≈ ps-create        → 停顿来自进程创建，采集本身不再添阻塞 → R2' 没有收益（不该为凑指标去改）
 *   ps-rss >> ps-create       → 采集本身仍在阻塞主线程 → R2' 有收益
 *   bff-boot >> 其余          → 停顿主要来自 BFF 冷启动 → 要削就该削启动路径，而不是采集
 *
 * 硬约束：只 loopback；不连库（DATABASE_URL 置空、PG 回退键清除）；不出网；不写库；
 * BFF 起完即 SIGTERM 并**等真实退出**（与 fuzz 的 R2 同口径），临时目录随后删除。
 *
 * 用法：
 *   bun run scripts/ci/profileFuzzStallProbe.ts --rounds=3 --json=reports/ci/xxx.json
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const BFF_ENTRY = join(REPO_ROOT, 'src', 'bff', 'server.ts');
const BUN_BIN = process.execPath;
const LOOPBACK = '127.0.0.1';
const SAMPLE_INTERVAL_MS = 20;
const PS_FANOUT = 6;
const BOOT_FANOUT = 2;
const BOOT_DEADLINE_MS = 30_000;
const KILL_GRACE_MS = 1_500;

const PG_FALLBACK_KEYS = [
  'PGHOST',
  'PGPORT',
  'PGUSER',
  'PGPASSWORD',
  'PGDATABASE',
  'POSTGRES_HOST',
  'POSTGRES_USER',
  'POSTGRES_PASSWORD',
  'POSTGRES_DB',
] as const;

const EXTERNAL_ENDPOINT_KEYS = [
  'HIS_BASE_URL',
  'EMR_BASE_URL',
  'LIS_BASE_URL',
  'PACS_BASE_URL',
  'LLM_BASE_URL',
  'REDIS_URL',
] as const;

interface Args {
  rounds: number;
  json: string | null;
}

function parseArgs(argv: readonly string[]): Args {
  const num = (flag: string, fallback: number): number => {
    const hit = argv.find((a) => a.startsWith(`${flag}=`));
    if (hit === undefined) return fallback;
    const value = Number(hit.slice(flag.length + 1));
    return Number.isFinite(value) && value > 0 ? value : fallback;
  };
  const jsonArg = argv.find((a) => a.startsWith('--json='));
  return { rounds: num('--rounds', 3), json: jsonArg === undefined ? null : jsonArg.slice('--json='.length) };
}

/** 事件循环滞后采样器：每次 tick 记「实际间隔 − 期望间隔」，取最大值 */
class StallSampler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private last = 0;
  private max = 0;

  start(): void {
    this.last = Date.now();
    this.max = 0;
    this.timer = setInterval(() => {
      const now = Date.now();
      const lag = now - this.last - SAMPLE_INTERVAL_MS;
      if (lag > this.max) this.max = lag;
      this.last = now;
    }, SAMPLE_INTERVAL_MS);
  }

  stop(): number {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    return this.max;
  }
}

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

function ensureRssHelper(): string {
  const helperPath = join(tmpdir(), 'jl-stall-probe-rss.ps1');
  const script = [
    'param([int]$PidArg)',
    'try {',
    '  $proc = [System.Diagnostics.Process]::GetProcessById($PidArg)',
    '  Write-Output ("PEAK=" + $proc.PeakWorkingSet64)',
    '} catch {',
    '  Write-Output "PEAK="',
    '}',
  ].join('\n');
  writeFileSync(helperPath, `${script}\n`, 'utf8');
  return helperPath;
}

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

interface OpSample {
  readonly ms: number;
  readonly peak: number | null;
}

function runPowerShell(args: readonly string[], capturePeak: boolean): Promise<OpSample> {
  const started = Date.now();
  return new Promise((resolve) => {
    let out = '';
    const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', ...args], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
    });
    child.on('error', () => resolve({ ms: Date.now() - started, peak: null }));
    child.on('close', () => {
      const m = capturePeak ? /PEAK=(\d+)/.exec(out) : null;
      resolve({ ms: Date.now() - started, peak: m === null ? null : Number(m[1]) });
    });
  });
}

interface ModeResult {
  readonly mode: 'ps-create-1' | 'ps-create' | 'ps-rss' | 'bff-boot';
  readonly fanout: number;
  readonly wallMs: number;
  readonly maxStallMs: number;
  readonly opsMs: readonly number[];
  readonly ok: number;
  readonly failed: number;
}

/** 单进程基线：1 次 powershell 创建本身会让事件循环停多久（用来给并发口径做标尺） */
async function runPsCreateSingle(): Promise<ModeResult> {
  const sampler = new StallSampler();
  const started = Date.now();
  sampler.start();
  const op = await runPowerShell(['-NonInteractive', '-Command', 'exit 0'], false);
  const maxStallMs = sampler.stop();
  return {
    mode: 'ps-create-1',
    fanout: 1,
    wallMs: Date.now() - started,
    maxStallMs,
    opsMs: [op.ms],
    ok: 1,
    failed: 0,
  };
}

async function runPsCreate(): Promise<ModeResult> {
  const sampler = new StallSampler();
  const started = Date.now();
  sampler.start();
  const ops = await Promise.all(
    Array.from({ length: PS_FANOUT }, () => runPowerShell(['-NonInteractive', '-Command', 'exit 0'], false)),
  );
  const maxStallMs = sampler.stop();
  const wallMs = Date.now() - started;
  return {
    mode: 'ps-create',
    fanout: PS_FANOUT,
    wallMs,
    maxStallMs,
    opsMs: ops.map((op) => op.ms),
    ok: ops.length,
    failed: 0,
  };
}

async function runPsRss(helperPath: string): Promise<ModeResult> {
  const sampler = new StallSampler();
  const started = Date.now();
  sampler.start();
  const ops = await Promise.all(
    Array.from({ length: PS_FANOUT }, () => runPowerShell(['-File', helperPath, String(process.pid)], true)),
  );
  const maxStallMs = sampler.stop();
  const wallMs = Date.now() - started;
  const ok = ops.filter((op) => op.peak !== null && op.peak > 0).length;
  return {
    mode: 'ps-rss',
    fanout: PS_FANOUT,
    wallMs,
    maxStallMs,
    opsMs: ops.map((op) => op.ms),
    ok,
    failed: ops.length - ok,
  };
}

function buildBffEnv(port: number, tempDirs: { session: string; audit: string; cache: string }): NodeJS.ProcessEnv {
  const child: NodeJS.ProcessEnv = { ...process.env };
  delete child.TEST_DATABASE_URL;
  child.DATABASE_URL = '';
  for (const key of PG_FALLBACK_KEYS) delete child[key];
  for (const key of EXTERNAL_ENDPOINT_KEYS) delete child[key];
  child.DEMO_MODE = '1';
  child.AUDIT_STORE = 'memory';
  child.GATE_ENV_SANITIZED = '1';
  child.HTTP_PORT = String(port);
  child.HEALTH_PROFILE_SOURCE = 'fhir-gateway';
  // 指向一个没人监听的 loopback 端口：本探针不请求画像读路径，只在就绪后立刻收尾
  child.FHIR_GATEWAY_BASE_URL = `http://${LOOPBACK}:${port + 1000}`;
  child.FHIR_GATEWAY_TOKEN = 'token-stall-probe-loopback';
  child.JWT_SECRET = 'secret-stall-probe-loopback-only';
  child.JWT_EXPIRES_IN = '3600';
  child.MEDMUSE_PROFILE_ACCESS_LOG = 'off';
  child.PROFILE_READ_TIMEOUT_MS = '3000';
  child.SESSION_STORE_DIR = tempDirs.session;
  child.AUDIT_STORE_DIR = tempDirs.audit;
  child.KNOWLEDGE_CACHE_DIR = tempDirs.cache;
  return child;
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

interface BootHandle {
  readonly child: ChildProcess;
  readonly port: number;
  readonly tempDirs: { session: string; audit: string; cache: string };
  bootMs: number;
  ready: boolean;
}

async function bootOne(): Promise<BootHandle> {
  const port = await freePort();
  const tempDirs = {
    session: mkdtempSync(join(tmpdir(), 'jl-stall-session-')),
    audit: mkdtempSync(join(tmpdir(), 'jl-stall-audit-')),
    cache: mkdtempSync(join(tmpdir(), 'jl-stall-cache-')),
  };
  const started = Date.now();
  const child = spawn(BUN_BIN, ['run', BFF_ENTRY], {
    cwd: REPO_ROOT,
    env: buildBffEnv(port, tempDirs),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  // 必须排空管道，否则子进程会因缓冲写满而阻塞
  child.stdout?.on('data', () => {});
  child.stderr?.on('data', () => {});
  return { child, port, tempDirs, bootMs: Date.now() - started, ready: false };
}

async function closeBoot(handle: BootHandle): Promise<void> {
  try {
    if (handle.child.exitCode === null) {
      handle.child.kill('SIGTERM');
      const graceful = await waitChildExit(handle.child, KILL_GRACE_MS);
      if (!graceful) {
        handle.child.kill('SIGKILL');
        await waitChildExit(handle.child, KILL_GRACE_MS);
      }
    }
  } catch {
    /* 已退出 */
  }
  for (const dir of [handle.tempDirs.session, handle.tempDirs.audit, handle.tempDirs.cache]) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 清理失败不阻塞收尾 */
    }
  }
}

async function runBffBoot(): Promise<ModeResult> {
  const sampler = new StallSampler();
  const started = Date.now();
  sampler.start();
  const handles = await Promise.all(Array.from({ length: BOOT_FANOUT }, () => bootOne()));
  await Promise.all(
    handles.map(async (handle) => {
      const ready = await waitReady(handle.port, BOOT_DEADLINE_MS);
      handle.ready = ready;
      handle.bootMs = Date.now() - started;
    }),
  );
  const maxStallMs = sampler.stop();
  const wallMs = Date.now() - started;
  await Promise.all(handles.map((handle) => closeBoot(handle)));
  const ok = handles.filter((handle) => handle.ready).length;
  return {
    mode: 'bff-boot',
    fanout: BOOT_FANOUT,
    wallMs,
    maxStallMs,
    opsMs: handles.map((handle) => handle.bootMs),
    ok,
    failed: handles.length - ok,
  };
}

interface RoundResult {
  readonly round: number;
  readonly modes: readonly ModeResult[];
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? Math.round((sorted[mid - 1]! + sorted[mid]!) / 2) : sorted[mid]!;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const helperPath = ensureRssHelper();
  const rounds: RoundResult[] = [];
  // 预热一轮不计入结果：首个 powershell / bun 调用含文件系统缓存冷启动，混进样本只会污染归因
  await runPsCreate();
  for (let round = 1; round <= args.rounds; round += 1) {
    const modes: ModeResult[] = [
      await runPsCreateSingle(),
      await runPsCreate(),
      await runPsRss(helperPath),
      await runBffBoot(),
    ];
    rounds.push({ round, modes });
    for (const mode of modes) {
      console.log(
        `[stall-probe] round=${round} ${mode.mode} fanout=${mode.fanout} wall=${mode.wallMs}ms ` +
          `maxStall=${mode.maxStallMs}ms ops=${mode.opsMs.join('/')} ok=${mode.ok} failed=${mode.failed}`,
      );
    }
  }

  const summary = {
    psCreate1: {
      maxStallMs: median(rounds.map((r) => r.modes.find((m) => m.mode === 'ps-create-1')!.maxStallMs)),
      wallMs: median(rounds.map((r) => r.modes.find((m) => m.mode === 'ps-create-1')!.wallMs)),
    },
    psCreate: {
      maxStallMs: median(rounds.map((r) => r.modes.find((m) => m.mode === 'ps-create')!.maxStallMs)),
      wallMs: median(rounds.map((r) => r.modes.find((m) => m.mode === 'ps-create')!.wallMs)),
    },
    psRss: {
      maxStallMs: median(rounds.map((r) => r.modes.find((m) => m.mode === 'ps-rss')!.maxStallMs)),
      wallMs: median(rounds.map((r) => r.modes.find((m) => m.mode === 'ps-rss')!.wallMs)),
    },
    bffBoot: {
      maxStallMs: median(rounds.map((r) => r.modes.find((m) => m.mode === 'bff-boot')!.maxStallMs)),
      wallMs: median(rounds.map((r) => r.modes.find((m) => m.mode === 'bff-boot')!.wallMs)),
    },
  };

  const report = {
    schema: 'profile-fuzz-stall-probe@1',
    generatedAt: new Date().toISOString(),
    sampleIntervalMs: SAMPLE_INTERVAL_MS,
    psFanout: PS_FANOUT,
    bootFanout: BOOT_FANOUT,
    rounds,
    summary,
    interpretationKeys: {
      'ps-create-1': '单次 powershell 进程创建/退出（给并发口径做标尺）',
      'ps-create': '6 路并发 powershell 进程创建/退出（无采集）',
      'ps-rss': '6 路并发 powershell 进程创建 + 真实峰值 RSS 读取（与生产 readPeakRss 同形）',
      'bff-boot': '2 路并发真 BFF 冷启动到 /health 就绪',
    },
  };

  if (args.json !== null) {
    writeFileSync(join(REPO_ROOT, args.json), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(`[stall-probe] 读数已落盘：${args.json}`);
  }
  console.log(
    `[stall-probe] 中位：ps-create-1 maxStall=${summary.psCreate1.maxStallMs}ms / ps-create(×${PS_FANOUT}) maxStall=${summary.psCreate.maxStallMs}ms / ` +
      `ps-rss(×${PS_FANOUT}) maxStall=${summary.psRss.maxStallMs}ms / bff-boot(×${BOOT_FANOUT}) maxStall=${summary.bffBoot.maxStallMs}ms`,
  );
}

await main();
