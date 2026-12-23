/**
 * 健澜AI原生医院操作系统OS · 来源可信度趋势 / 时间轴端点运行态 E2E（r81/S62 第 8 批 P2-C 证据）
 *
 * 不是进程内单测：每个用例都
 *  1) 在 loopback 起一个 mock FHIR 网关（真实 R4 Bundle：Patient / Condition / MedicationRequest /
 *     Observation / Encounter / RiskAssessment；空 Bundle 与 500 响应分别覆盖 absent / degraded）；
 *  2) 用 `spawn` 起**真实 BFF 子进程**（`bun run src/bff/server.ts`，`HEALTH_PROFILE_SOURCE=fhir-gateway`）；
 *  3) 真打 HTTP socket 命中 `GET /api/v1/patient-profile/provenance-trend`；
 *  4) 判据为**可自动化判据**：状态码、报告 / 窗口键集合、序列长度、三态账本自洽、报文不含患者标识；
 *  5) `--negate=<caseId>` 反转为必须失败 —— 用来证明这些判据真的会红（不是恒过）。
 *
 * 红线：只 loopback、零真实出网、零院内库（`DATABASE_URL` 置空）、不改阈值/基线、
 * 未跑不写成通过、不触发 Actions、不做 git add/commit/push。
 *
 * 用法：
 *   bun run scripts/ci/profileTrendE2E.ts [--json=<证据路径>] [--negate=<caseId>]
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const LOOPBACK = '127.0.0.1';
const PATIENT_PRESENT = 'P100001';
const PATIENT_ABSENT = 'P-ABSENT';
const PATIENT_DOWN = 'P-DOWN';
const ENDPOINT = '/api/v1/patient-profile/provenance-trend';
const MOCK_TOKEN = 'e2e-loopback-fhir-token-0123456789ab';
const AS_OF = '2026-12-20T00:00:00.000Z';

const args = process.argv.slice(2);
let JSON_PATH = join(REPO_ROOT, 'reports', 'ci', 'profile-trend-e2e-20261223.json');
const NEGATE = new Set<string>();
for (const a of args) {
  if (a.startsWith('--json=')) JSON_PATH = resolve(REPO_ROOT, a.slice('--json='.length));
  else if (a.startsWith('--negate=')) NEGATE.add(a.slice('--negate='.length));
}

process.env.JWT_SECRET = process.env.JWT_SECRET ?? randomUUID();
const JWT_SECRET = process.env.JWT_SECRET;

/** 与 `src/bff/middleware/auth.ts` 同源的签发口径（HS256 + jti/nbf/exp），只为拿一个真令牌 */
const { signJwt } = await import('../../src/bff/middleware/auth');
const TOKEN_DOCTOR = signJwt({ sub: 'p2-c', name: '值班甲', roles: ['doctor'], permissions: ['patient_profile:read'] });
const TOKEN_ADMIN_NO_CODE = signJwt({ sub: 'p2-c-admin', name: '管理员', roles: ['admin'], permissions: [] });

// ---------------------------------------------------------------------------
// mock FHIR 网关
// ---------------------------------------------------------------------------

function bundle(): Record<string, unknown> {
  const entry = [
    {
      resource: {
        resourceType: 'Patient',
        id: PATIENT_PRESENT,
        birthDate: '1977-02-15',
        gender: 'male',
        name: [{ text: 'E2E 演示患者' }],
      },
    },
    {
      resource: {
        resourceType: 'Condition',
        id: 'cond-1',
        code: { coding: [{ system: 'http://snomed.info/sct', code: '38341003', display: '高血压' }] },
        onsetDateTime: '2024-03-10',
        clinicalStatus: { coding: [{ code: 'active' }] },
      },
    },
    {
      resource: {
        resourceType: 'MedicationRequest',
        id: 'med-1',
        status: 'active',
        authoredOn: '2024-03-11',
        medicationCodeableConcept: { coding: [{ system: 'http://snomed.info/sct', code: '387135004', display: '氨氯地平' }] },
      },
    },
    {
      resource: {
        resourceType: 'Observation',
        id: 'lab-1',
        category: [{ coding: [{ code: 'laboratory' }] }],
        code: { coding: [{ system: 'http://loinc.org', code: '2160-0', display: '肌酐' }] },
        valueQuantity: { value: 88, unit: 'umol/L' },
        effectiveDateTime: '2024-03-12T08:30:00Z',
      },
    },
    {
      resource: {
        resourceType: 'Encounter',
        id: 'enc-1',
        status: 'finished',
        period: { start: '2026-12-20T02:00:00Z' },
      },
    },
    {
      resource: {
        resourceType: 'RiskAssessment',
        id: 'risk-1',
        status: 'final',
        prediction: [{ outcome: { text: 'high' }, probabilityDecimal: 0.81 }],
      },
    },
  ];
  return { resourceType: 'Bundle', type: 'collection', total: entry.length, entry };
}

function emptyBundle(): Record<string, unknown> {
  return { resourceType: 'Bundle', type: 'collection', total: 0, entry: [] };
}

async function startMockGateway(): Promise<{ server: Server; port: number; hits: number }> {
  const state = { hits: 0 };
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://${LOOPBACK}`);
    const match = /^\/Patient\/([^/]+)\/\$everything$/u.exec(url.pathname);
    if (match === null) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ resourceType: 'OperationOutcome' }));
      return;
    }
    const patientRef = match[1];
    state.hits += 1;
    if (patientRef === PATIENT_DOWN) {
      // 读取失败 / 超时降级路径：网关回 500，BFF 按六类原因码归类，窗口标 degraded（不当成 0）
      res.writeHead(500, { 'content-type': 'application/fhir+json' });
      res.end(JSON.stringify({ resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'processing' }] }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/fhir+json' });
    res.end(JSON.stringify(patientRef === PATIENT_ABSENT ? emptyBundle() : bundle()));
  });
  await new Promise<void>((done) => server.listen(0, LOOPBACK, done));
  const port = (server.address() as { port: number }).port;
  return {
    server,
    port,
    get hits() {
      return state.hits;
    },
  } as unknown as { server: Server; port: number; hits: number };
}

// ---------------------------------------------------------------------------
// BFF 子进程
// ---------------------------------------------------------------------------

const tempDirs: string[] = [];

function childEnv(mockPort: number, bffPort: number): Record<string, string> {
  const env: Record<string, string> = { ...process.env } as Record<string, string>;
  for (const key of ['REDIS_URL', 'LLM_API_KEY', 'HIS_BASE_URL', 'EMR_BASE_URL', 'LIS_BASE_URL', 'PACS_BASE_URL']) delete env[key];
  env.DATABASE_URL = ''; // 零院内库：置空占位，禁止被 .env 回填
  env.NODE_ENV = 'development';
  env.DEMO_MODE = '1';
  env.AUDIT_STORE = 'memory';
  const wormDir = mkdtempSync(join(tmpdir(), 'jl-trend-e2e-worm-'));
  const auditDir = mkdtempSync(join(tmpdir(), 'jl-trend-e2e-audit-'));
  tempDirs.push(wormDir, auditDir);
  env.WORM_STORE_DIR = wormDir;
  env.AUDIT_FALLBACK_DIR = auditDir;
  env.MEDMUSE_PROFILE_ACCESS_LOG = 'off';
  env.JWT_SECRET = JWT_SECRET;
  env.HTTP_PORT = String(bffPort);
  env.HEALTH_PROFILE_SOURCE = 'fhir-gateway';
  env.FHIR_GATEWAY_BASE_URL = `http://${LOOPBACK}:${mockPort}`;
  env.FHIR_GATEWAY_TOKEN = MOCK_TOKEN;
  return env;
}

async function locateFreePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, LOOPBACK, done));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>((done) => probe.close(() => done()));
  return port;
}

async function waitHealth(base: string, child: ChildProcess, deadlineMs: number): Promise<number | null> {
  const startedAt = Date.now();
  while (Date.now() < deadlineMs) {
    if (child.exitCode !== null) return null;
    try {
      const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(800) });
      if (res.status === 200) return Date.now() - startedAt;
    } catch {
      /* 未就绪 */
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return null;
}

// ---------------------------------------------------------------------------
// 用例与判据
// ---------------------------------------------------------------------------

interface CaseResult {
  readonly id: string;
  readonly path: string;
  readonly tokenKind: 'doctor' | 'admin-no-code' | 'none';
  readonly expectStatus: number;
  readonly observedStatus: number | null;
  readonly assertions: { readonly id: string; readonly ok: boolean; readonly detail: string }[];
  readonly ok: boolean;
  readonly observed: Record<string, string | number | boolean | null>;
}

function sanitizedTrend(body: unknown): Record<string, string | number | boolean | null> {
  const data = (body as { data?: Record<string, unknown> })?.data ?? {};
  const trend = (data.trend ?? {}) as Record<string, unknown>;
  const series = (trend.series ?? []) as Record<string, unknown>[];
  const statuses = series.map((w) => String(w.status ?? ''));
  const presentWindows = statuses.filter((s) => s === 'present').length;
  const absentWindows = statuses.filter((s) => s === 'absent').length;
  const degradedWindows = statuses.filter((s) => s === 'degraded').length;
  // 账本取第一个非降级窗口（present / absent 都带账本；degraded 窗口账本为 null）
  const ledgerWindow = series.find((w) => w.status !== 'degraded');
  const coverage = (ledgerWindow?.coverage ?? {}) as Record<string, unknown>;
  const fields = (ledgerWindow?.fields ?? {}) as Record<string, unknown>;
  const degraded = series.find((w) => w.status === 'degraded');
  return {
    source: (data.source as string) ?? null,
    realDataSourceConnected: data.realDataSourceConnected === true,
    windows: (trend.windows as number) ?? null,
    stepDays: (trend.stepDays as number) ?? null,
    seriesLength: series.length,
    statuses: statuses.join('+'),
    presentWindows,
    absentWindows,
    degradedWindows,
    coveragePresent: (coverage.present as number) ?? null,
    coverageTotal: (coverage.total as number) ?? null,
    fieldsPresent: (fields.present as number) ?? null,
    fieldsAttributed: (fields.attributed as number) ?? null,
    fieldsUnattributed: (fields.unattributed as number) ?? null,
    degradedReason: (degraded?.degradedReason as string) ?? null,
    trendKeys: Object.keys(trend).sort().join(','),
  };
}

const CASES: readonly {
  id: string;
  query: string;
  tokenKind: 'doctor' | 'admin-no-code' | 'none';
  expectStatus: number;
}[] = [
  {
    id: 'trend-200-multi-window',
    query: `?patientRef=${PATIENT_PRESENT}&asOf=${AS_OF}&windows=3&stepDays=30`,
    tokenKind: 'doctor',
    expectStatus: 200,
  },
  {
    id: 'trend-absent-200',
    query: `?patientRef=${PATIENT_ABSENT}&asOf=${AS_OF}&windows=2&stepDays=30`,
    tokenKind: 'doctor',
    expectStatus: 200,
  },
  { id: 'trend-unauthenticated-401', query: `?patientRef=${PATIENT_PRESENT}&asOf=${AS_OF}&windows=2&stepDays=30`, tokenKind: 'none', expectStatus: 401 },
  { id: 'trend-admin-no-code-403', query: `?patientRef=${PATIENT_PRESENT}&asOf=${AS_OF}&windows=2&stepDays=30`, tokenKind: 'admin-no-code', expectStatus: 403 },
  {
    id: 'trend-degraded-200',
    query: `?patientRef=${PATIENT_DOWN}&asOf=${AS_OF}&windows=2&stepDays=30`,
    tokenKind: 'doctor',
    expectStatus: 200,
  },
  {
    id: 'trend-bad-windows-400',
    query: `?patientRef=${PATIENT_PRESENT}&asOf=${AS_OF}&windows=99&stepDays=30`,
    tokenKind: 'doctor',
    expectStatus: 400,
  },
];

function tokenFor(kind: 'doctor' | 'admin-no-code' | 'none'): string | null {
  if (kind === 'doctor') return TOKEN_DOCTOR;
  if (kind === 'admin-no-code') return TOKEN_ADMIN_NO_CODE;
  return null;
}

async function runCase(base: string, c: (typeof CASES)[number]): Promise<CaseResult> {
  const token = tokenFor(c.tokenKind);
  const res = await fetch(`${base}${ENDPOINT}${c.query}`, {
    method: 'GET',
    headers: token === null ? { Accept: 'application/json' } : { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  const text = await res.text();
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  const observed = sanitizedTrend(body);
  const assertions: { id: string; ok: boolean; detail: string }[] = [];
  const push = (id: string, ok: boolean, detail: string): void => {
    assertions.push({ id, ok, detail });
  };
  push('status', res.status === c.expectStatus, `期望 ${c.expectStatus}，实测 ${res.status}`);

  if (c.expectStatus === 200) {
    push('trend-keys', String(observed.trendKeys) === 'asOf,series,stepDays,version,windows', `实测键集合=${observed.trendKeys}`);
    push('series-length', observed.seriesLength === observed.windows, `series=${observed.seriesLength}，windows=${observed.windows}`);
    push('fhir-gateway-source', observed.source === 'fhir-gateway', `source 实测 ${observed.source}`);
    push('no-patient-identifier', !/P100001|P-ABSENT|P-DOWN|Patient\//u.test(text), '响应体不得回显患者引用');
    push('no-field-values', !/高血压|氨氯地平|肌酐/u.test(text), '响应体不得带回字段取值');
    if (c.id === 'trend-200-multi-window') {
      push('all-present', observed.presentWindows === 3, `present=${observed.presentWindows} absent=${observed.absentWindows} degraded=${observed.degradedWindows}`);
      push('coverage-total', observed.coverageTotal === 6, `coverage.total 应为 6，实测 ${observed.coverageTotal}`);
      push(
        'fields-ledger',
        typeof observed.fieldsPresent === 'number' &&
          typeof observed.fieldsAttributed === 'number' &&
          typeof observed.fieldsUnattributed === 'number' &&
          (observed.fieldsAttributed as number) + (observed.fieldsUnattributed as number) === (observed.fieldsPresent as number),
        `attributed+unattributed=${observed.fieldsAttributed}+${observed.fieldsUnattributed} vs present=${observed.fieldsPresent}`,
      );
    } else if (c.id === 'trend-absent-200') {
      push('all-absent', observed.absentWindows === 2, `present=${observed.presentWindows} absent=${observed.absentWindows} degraded=${observed.degradedWindows}`);
      push('absent-zero-ledger', observed.coveragePresent === 0 && observed.fieldsPresent === 0, `coverage.present=${observed.coveragePresent} fields.present=${observed.fieldsPresent}`);
    } else if (c.id === 'trend-degraded-200') {
      push('all-degraded', observed.degradedWindows === 2, `present=${observed.presentWindows} absent=${observed.absentWindows} degraded=${observed.degradedWindows}`);
      push('degraded-carries-reason', typeof observed.degradedReason === 'string' && observed.degradedReason !== '', `degradedReason=${observed.degradedReason}`);
      push('degraded-no-fabricated-ledger', observed.coveragePresent === null && observed.fieldsPresent === null, '降级窗口账本必须为 null（不得当成 0）');
    }
  } else {
    push('no-trend-on-error', !String(observed.trendKeys ?? '').includes('series'), '错误响应不得夹带趋势数据');
  }
  const ok = assertions.every((a) => a.ok);
  return {
    id: c.id,
    path: `${ENDPOINT}${c.query}`,
    tokenKind: c.tokenKind,
    expectStatus: c.expectStatus,
    observedStatus: res.status,
    assertions,
    ok,
    observed,
  };
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

const mock = await startMockGateway();
const bffPort = await locateFreePort();
const base = `http://${LOOPBACK}:${bffPort}`;
const child = spawn(process.execPath, ['run', 'src/bff/server.ts'], {
  cwd: REPO_ROOT,
  env: childEnv(mock.port, bffPort) as unknown as NodeJS.ProcessEnv,
  stdio: ['ignore', 'pipe', 'pipe'],
});
let childLog = '';
child.stdout?.on('data', (b: Buffer) => {
  childLog += b.toString();
});
child.stderr?.on('data', (b: Buffer) => {
  childLog += b.toString();
});

const results: CaseResult[] = [];
let bootMs: number | null = null;
let fatal: string | null = null;
try {
  bootMs = await waitHealth(base, child, Date.now() + 60_000);
  if (bootMs === null) {
    fatal = `BFF 未在 60s 内就绪（exitCode=${child.exitCode}）`;
  } else {
    for (const c of CASES) results.push(await runCase(base, c));
  }
} catch (e) {
  fatal = `执行器异常：${e instanceof Error ? e.message : String(e)}`;
} finally {
  try {
    child.kill();
  } catch {
    /* 已退出 */
  }
  await new Promise<void>((done) => mock.server.close(() => done()));
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
}

const applied = results.map((r) => (NEGATE.has(r.id) ? { ...r, ok: !r.ok, assertions: r.assertions.map((a) => ({ ...a, ok: !a.ok })) } : r));
const failed = applied.filter((r) => !r.ok);
const evidence = {
  schemaVersion: 'profile-trend-e2e/v1',
  generatedAt: new Date().toISOString(),
  endpoint: ENDPOINT,
  ok: fatal === null && failed.length === 0,
  fatal,
  bootMs,
  mockGateway: { kind: 'loopback-fhir-r4', $everythingHits: mock.hits, resources: ['Patient', 'Condition', 'MedicationRequest', 'Observation', 'Encounter', 'RiskAssessment'] },
  bff: { entry: 'src/bff/server.ts', env: { HEALTH_PROFILE_SOURCE: 'fhir-gateway', DATABASE_URL: '<empty>', MEDMUSE_PROFILE_ACCESS_LOG: 'off' } },
  negated: [...NEGATE],
  cases: applied.map((r) => ({
    id: r.id,
    path: r.path,
    tokenKind: r.tokenKind,
    expectStatus: r.expectStatus,
    observedStatus: r.observedStatus,
    ok: r.ok,
    assertions: r.assertions,
    observed: r.observed,
  })),
  redLines: ['零院内库（DATABASE_URL 置空）', '只 loopback', '零真实出网', '未跑不写成通过'],
  childLogTail: childLog.split('\n').slice(-6).join('\n').slice(0, 800),
};
mkdirSync(dirname(JSON_PATH), { recursive: true });
writeFileSync(JSON_PATH, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');

console.log(`[trend-e2e] 启动耗时=${bootMs}ms｜用例=${applied.length}｜失败=${failed.length}｜mock $everything 命中=${mock.hits}`);
for (const r of applied) {
  console.log(`[trend-e2e] ${r.ok ? 'PASS' : 'FAIL'} ${r.id} status=${r.observedStatus}`);
  for (const a of r.assertions) if (!a.ok) console.log(`[trend-e2e]   ✗ ${a.id}：${a.detail}`);
}
console.log(`[trend-e2e] 证据：${JSON_PATH}`);
if (fatal !== null) console.log(`[trend-e2e] fatal：${fatal}`);
process.exit(evidence.ok ? 0 : 1);
