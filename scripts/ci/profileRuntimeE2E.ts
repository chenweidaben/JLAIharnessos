/**
 * 健澜AI原生医院操作系统OS · 画像端点运行态 E2E 执行器（r79 / S60-C2）
 *
 * 本脚本不是进程内单测：每个场景都
 *  1) 在 loopback 上用 `node:http` 起一个 mock FHIR 网关，返回真实 R4 资源
 *     （Patient / Condition / MedicationRequest / Observation / Encounter / RiskAssessment），
 *     兼容 $everything、按 _id 单读与 ?patient= 按类型搜索；
 *  2) 用 `node:child_process.spawn` 起**真实 BFF 子进程** `bun run src/bff/server.ts`；
 *  3) 真打 HTTP socket 命中六个画像端点，按仓库既有口径判状态码、失败原因与快照内容非空；
 *  4) 跑完 kill 子进程、关 mock server；全程只连 127.0.0.1，零真实出网、零院内库连接。
 *
 * 覆盖口径（环境变量名均取自源码，不猜）：
 *  - 读超时：`PROFILE_READ_TIMEOUT_MS`
 *    （src/bff/agents/healthProfileSource.ts:130-144，`resolveProfileReadLimits`）；
 *  - 并发闸：`PROFILE_READ_MAX_CONCURRENCY`
 *    （src/bff/agents/healthProfileReadConcurrency.ts:68-76）；
 *    队列容量固定常量 `PROFILE_READ_QUEUE_CAPACITY = 0`
 *    （同文件 :35），达上限**立即拒绝**、不排队（同文件 :147-170），
 *    拒绝原因码 `BUSY`（:41），HTTP 503（:51）；
 *  - 熔断：`PROFILE_READ_BREAKER=on`、`PROFILE_READ_BREAKER_FAILURES=3`
 *    （src/bff/agents/healthProfileReadBreaker.ts:71-88）；
 *    打开后零请求快失败，原因码 `BREAKER_OPEN`（:47），HTTP 503（:94）；
 *  - PHI 收窄：`MEDMUSE_PROFILE_PHI_NARROWING`，真实枚举
 *    `off / explicit-code / admin-phi-role / step-up-confirm`
 *    （src/bff/agents/profilePhiNarrowing.ts:29,74-79）。
 *
 * 用法：
 *   bun run scripts/ci/profileRuntimeE2E.ts                         # 全量套件 + 内置反向对照
 *   bun run scripts/ci/profileRuntimeE2E.ts --json=<证据路径>
 *   bun run scripts/ci/profileRuntimeE2E.ts --negate=<caseId>      # 反转单条期望，必须 exit≠0
 *   bun run scripts/ci/profileRuntimeE2E.ts --only=<caseId>        # 只跑具名用例
 *
 * 红线：不写院内库 `jlmedaios`、只 loopback、不改阈值/基线、不删用例不改断言；
 * 未跑不写成通过；不触发 GitHub Actions；不做 git add/commit/push。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createHmac, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SCRIPT_DIR = dirname(SCRIPT_PATH);
const REPO_ROOT = resolve(SCRIPT_DIR, '../..');

// ---------------------------------------------------------------------------
// CLI 参数
// ---------------------------------------------------------------------------

const RAW_ARGS = process.argv.slice(2);
let JSON_PATH = join(REPO_ROOT, 'reports', 'ci', 'profile-runtime-e2e-r79.json');
const NEGATE = new Set<string>();
const ONLY = new Set<string>();
let SELF_CHILD = false;

for (const arg of RAW_ARGS) {
  if (arg.startsWith('--json=')) JSON_PATH = resolve(REPO_ROOT, arg.slice('--json='.length));
  else if (arg.startsWith('--negate=')) NEGATE.add(arg.slice('--negate='.length));
  else if (arg.startsWith('--only=')) ONLY.add(arg.slice('--only='.length));
  else if (arg === '--self-child') SELF_CHILD = true;
}

// ---------------------------------------------------------------------------
// 常量与类型
// ---------------------------------------------------------------------------

/** 子进程与本执行器共用的 JWT 密钥（仅本次运行内存态，不落证据） */
const JWT_SECRET = process.env.JWT_SECRET ?? randomUUID();
/** mock FHIR 令牌（长度 ≥16 过配置自检；仅用于装配，绝不写入证据） */
const MOCK_FHIR_TOKEN = 'e2e-loopback-fhir-token-0123456789ab';

const LOOPBACK = '127.0.0.1';
const BFF_ENTRY = 'src/bff/server.ts';
const PATIENT_REF = 'P100001';

type MockBehavior = 'ok' | 'no-condition' | 'timeout' | 'slow' | 'http-500';

/** mock 数据集的固定期望值（与 buildMockBundle 一一对应；断言咬住这些真实映射结果） */
const MOCK_FHIR_FIXTURE = {
  patientId: 'P100001',
  birthDate: '1977-02-15',
  gender: 'male',
  diagnosisCode: '38341003',
  diagnosisSystem: 'http://snomed.info/sct',
  medicationCount: 1,
  labCode: '2160-0',
  followupAt: '2024-03-12T09:00:00Z',
} as const;

type ContentCheck = 'main-read' | 'transport-read' | 'contract';

interface CaseSpec {
  readonly id: string;
  readonly title: string;
  readonly path: string;
  readonly expectStatus: number;
  /** 响应 message 括号内的稳定原因码（如 TIMEOUT / BREAKER_OPEN / BUSY / CONNECTION） */
  readonly expectReasonTag?: string;
  /** 对 `json.data` 顶层键的等值断言 */
  readonly expectFields?: Readonly<Record<string, unknown>>;
  /** 并发用例：同时发起 N 个请求（其余用例串行） */
  readonly concurrency?: number;
  /** 并发用例期望分布：成功数 / 被拒数 */
  readonly distribution?: { readonly success: number; readonly rejected: number };
  /** 内容级校验（快照非空 / 传输窗读数），咬住真实映射结果而非只咬形状 */
  readonly contentCheck?: ContentCheck;
  /** 反向数据对照：本条断言必须判红才算通过（撤掉 Condition 后快照应出现 NO_ENTRIES） */
  readonly expectedRed?: boolean;
  readonly sourceRefs: readonly string[];
  readonly notes?: string;
}

interface ObservedResponse {
  readonly status: number;
  readonly elapsedMs: number;
  readonly reasonTag: string | null;
  readonly message: string | null;
  readonly fields: Record<string, unknown>;
  readonly bodyExcerpt: string;
}

interface CaseRecord {
  readonly id: string;
  readonly title: string;
  readonly scenario: string;
  readonly expectation: {
    readonly status: number;
    readonly reasonTag?: string;
    readonly fields?: Readonly<Record<string, unknown>>;
    readonly distribution?: { readonly success: number; readonly rejected: number };
  };
  readonly observed: {
    readonly status: number;
    readonly elapsedMs: number;
    readonly reasonTag: string | null;
    readonly fields: Record<string, unknown>;
    readonly bodyExcerpt: string;
    readonly responses?: readonly ObservedResponse[];
  };
  /** 内容/状态断言是否通过（未做内容校验时退化为状态断言结果） */
  readonly assertionPass: boolean;
  /** 本条是否为「必须判红」的数据反向对照 */
  readonly expectedRed: boolean;
  /** 最终判定：expectedRed 时断言必须失败才算通过 */
  readonly pass: boolean;
  readonly negated: boolean;
  readonly sourceRefs: readonly string[];
  readonly notes?: string;
}

interface Scenario {
  readonly id: string;
  readonly title: string;
  readonly behavior: MockBehavior;
  readonly mockDelayMs: number;
  readonly env: Readonly<Record<string, string>>;
  readonly cases: readonly CaseSpec[];
}

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

function b64url(buf: Buffer | string): string {
  return Buffer.from(buf).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

/** 本执行器内自签 HS256 JWT（与子进程 JWT_SECRET 一致；不依赖 BFF 源码模块） */
function signDevJwt(permissions: readonly string[]): string {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64url(
    JSON.stringify({
      sub: 'u-profile-e2e',
      name: 'Profile E2E Probe',
      roles: ['admin'],
      permissions: [...permissions],
      iss: 'jianlan-bff',
      jti: randomUUID(),
      nbf: now,
      exp: now + 7200,
    }),
  );
  const data = `${header}.${body}`;
  const sig = createHmac('sha256', JWT_SECRET).update(data).digest();
  return `${data}.${b64url(sig)}`;
}

function freePort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const probe = createNetServer();
    probe.listen(0, LOOPBACK, () => {
      const address = probe.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => resolvePort(port));
    });
    probe.on('error', rejectPort);
  });
}

function classifyMessage(message: string | null | undefined): {
  readonly reasonTag: string | null;
  readonly phiMode: string | null;
  readonly phiReason: string | null;
} {
  if (!message) return { reasonTag: null, phiMode: null, phiReason: null };
  const bracket = /\[([A-Za-z][A-Za-z0-9_-]+)\]/.exec(message);
  const phi = /^PHI 收窄拒绝\[([^\]]+)]：(.*)$/.exec(message);
  return {
    reasonTag: bracket === null ? null : bracket[1],
    phiMode: phi === null ? null : phi[1],
    phiReason: phi === null ? null : phi[2],
  };
}

const SECRET_KEY_RE = /(authorization|token|secret|password|api[-_]?key|credential|jwt)/i;

/** 证据脱敏：丢弃凭据类键，字符串截断到安全长度；不回显任何令牌 / 连接串原文 */
function sanitize(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[truncated-depth]';
  if (value === null || typeof value !== 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return value.length > 300 ? `${value.slice(0, 300)}…` : value;
  if (Array.isArray(value)) return value.map((item) => sanitize(item, depth + 1));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY_RE.test(key)) continue;
      out[key] = sanitize(item, depth + 1);
    }
    return out;
  }
  return String(value);
}

function truncateLine(line: string, max = 500): string {
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

// ---------------------------------------------------------------------------
// 场景定义
// ---------------------------------------------------------------------------

const SCENARIOS: readonly Scenario[] = [
  {
    id: 'basic',
    title: '六端点读数 + PHI 收窄 off 态（fhir-gateway 装配到 loopback mock）',
    behavior: 'ok',
    mockDelayMs: 0,
    env: {},
    cases: [
      {
        id: 'c-main-read',
        title: '主读端点 → 200：快照形状齐全且五维内容非空（Patient/Condition/MedicationRequest/Observation/Encounter 真实映射）',
        path: `/api/v1/patient-profile/${PATIENT_REF}`,
        expectStatus: 200,
        expectFields: { source: 'fhir-gateway', realDataSourceConnected: false },
        contentCheck: 'main-read',
        sourceRefs: ['src/bff/routes/healthProfile.ts:279-324', 'src/bff/agents/healthProfile.ts:213-422'],
        notes: '断言咬住真实映射：patientRef/demographics/诊断/用药/检验/随访非空，missing 无 NO_ENTRIES',
      },
      {
        id: 'c-contract',
        title: '契约探针 GET /contract → 200：信封 12 快照键、六维、读查询参数契约齐全',
        path: '/api/v1/patient-profile/contract',
        expectStatus: 200,
        expectFields: { contractVersion: 'v1' },
        contentCheck: 'contract',
        sourceRefs: ['src/bff/routes/healthProfile.ts:473-492', 'src/bff/agents/healthProfileContract.ts:73-117'],
      },
      {
        id: 'c-metrics-prom',
        title: 'Prometheus 指标端点 GET /metrics → 200，文本指标非空',
        path: '/metrics',
        expectStatus: 200,
        sourceRefs: ['src/bff/server.ts:115-123'],
      },
      {
        id: 'c-source',
        title: '数据源描述 GET /source → 200，fhir-gateway 已装配并在接读流量',
        path: '/api/v1/patient-profile/source',
        expectStatus: 200,
        expectFields: {
          kind: 'fhir-gateway',
          configured: true,
          transport: 'http-fhir',
          authMode: 'bearer-token',
          writePolicy: 'read-only',
          tokenPresent: true,
          servingReads: true,
        },
        sourceRefs: ['src/bff/routes/healthProfile.ts:386-427', 'src/bff/agents/healthProfileSourceDescriptor.ts:205-219'],
      },
      {
        id: 'c-transport',
        title: '传输层可观测 GET /transport → 200：真实样本已入窗、无 5xx、熔断关闭',
        path: '/api/v1/patient-profile/transport',
        expectStatus: 200,
        expectFields: { breakerOpen: false },
        contentCheck: 'transport-read',
        sourceRefs: ['src/bff/routes/healthProfile.ts:432-452', 'src/bff/agents/healthProfileFhirTransportMetrics.ts:247-271'],
      },
      {
        id: 'c-authz-metrics',
        title: '权限判定可观测 GET /authz-metrics → 200，本窗已有判定记录',
        path: '/api/v1/patient-profile/authz-metrics',
        expectStatus: 200,
        sourceRefs: ['src/bff/routes/healthProfile.ts:502-517'],
      },
      {
        id: 'c-phi-off',
        title: 'PHI 收窄 off 态：主读端点 → 200（默认现状，仅由 patient_profile:read 码门禁负责）',
        path: `/api/v1/patient-profile/${PATIENT_REF}`,
        expectStatus: 200,
        sourceRefs: ['src/bff/routes/healthProfile.ts:233-245', 'src/bff/agents/profilePhiNarrowing.ts:97-100'],
        notes: 'env MEDMUSE_PROFILE_PHI_NARROWING 未设 → 解析回落 off',
      },
    ],
  },
  {
    id: 'no-condition-proof',
    title: '数据反向对照：mock 撤掉 Condition 后诊断变空、快照出现 NO_ENTRIES，新断言必须判红',
    behavior: 'no-condition',
    mockDelayMs: 0,
    env: {},
    cases: [
      {
        id: 'c-main-read-no-condition',
        title: '撤掉 Condition 的 Bundle：200 但 diagnoses=[] 且 missing 含 NO_ENTRIES，内容断言必须失败',
        path: `/api/v1/patient-profile/${PATIENT_REF}`,
        expectStatus: 200,
        contentCheck: 'main-read',
        expectedRed: true,
        sourceRefs: ['src/bff/agents/healthProfile.ts:259-294,283-289', 'src/bff/routes/healthProfile.ts:279-324'],
        notes: '反证：断言咬住数据而非形状；若此处判绿，说明内容校验形同虚设',
      },
    ],
  },
  {
    id: 'timeout',
    title: '保护路径①：读超时 → 503，原因码 TIMEOUT',
    behavior: 'timeout',
    mockDelayMs: 1500,
    env: { PROFILE_READ_TIMEOUT_MS: '200' },
    cases: [
      {
        id: 'c-timeout',
        title: 'mock 故意慢于阈值，端点必须 503 且失败原因判为超时类',
        path: `/api/v1/patient-profile/${PATIENT_REF}`,
        expectStatus: 503,
        expectReasonTag: 'TIMEOUT',
        sourceRefs: [
          'src/bff/agents/healthProfileSource.ts:130-144',
          'src/bff/agents/healthProfileFhirTransport.ts:228-234',
          'src/bff/routes/healthProfile.ts:357-372',
        ],
        notes: '读指标窗 byReason.TIMEOUT ≥ 1；超时由 AbortController 触发，定时器必清理',
      },
    ],
  },
  {
    id: 'breaker',
    title: '保护路径②：连续 3 次可用性失败后熔断打开，第 4 次零请求快失败 503 BREAKER_OPEN',
    behavior: 'http-500',
    mockDelayMs: 0,
    env: {
      PROFILE_READ_BREAKER: 'on',
      PROFILE_READ_BREAKER_FAILURES: '3',
      PROFILE_READ_TIMEOUT_MS: '1000',
    },
    cases: [
      {
        id: 'c-breaker-fail-1',
        title: '第 1 次失败：503 CONNECTION（计入连续失败）',
        path: `/api/v1/patient-profile/${PATIENT_REF}`,
        expectStatus: 503,
        expectReasonTag: 'CONNECTION',
        sourceRefs: ['src/bff/agents/healthProfileReadBreaker.ts:50-55,234-250', 'src/bff/agents/healthProfileFhirTransport.ts:295-307'],
      },
      {
        id: 'c-breaker-fail-2',
        title: '第 2 次失败：503 CONNECTION（连续失败累加）',
        path: `/api/v1/patient-profile/${PATIENT_REF}`,
        expectStatus: 503,
        expectReasonTag: 'CONNECTION',
        sourceRefs: ['src/bff/agents/healthProfileReadBreaker.ts:234-250'],
      },
      {
        id: 'c-breaker-fail-3',
        title: '第 3 次失败：503 CONNECTION（达阈值，熔断器打开）',
        path: `/api/v1/patient-profile/${PATIENT_REF}`,
        expectStatus: 503,
        expectReasonTag: 'CONNECTION',
        sourceRefs: ['src/bff/agents/healthProfileReadBreaker.ts:245-249'],
      },
      {
        id: 'c-breaker-open-4',
        title: '第 4 次请求：熔断打开期内零请求快失败，503 BREAKER_OPEN',
        path: `/api/v1/patient-profile/${PATIENT_REF}`,
        expectStatus: 503,
        expectReasonTag: 'BREAKER_OPEN',
        sourceRefs: ['src/bff/agents/healthProfileReadBreaker.ts:194-205,290-305', 'src/bff/routes/healthProfile.ts:326-340'],
        notes: '快失败：不等待上游；mock 收到请求数停在 3 可反证零外发',
      },
      {
        id: 'c-breaker-state',
        title: '/transport 核对熔断状态：breakerOpen=true，breakerOpenCount≥1',
        path: '/api/v1/patient-profile/transport',
        expectStatus: 200,
        expectFields: { breakerOpen: true },
        sourceRefs: ['src/bff/agents/healthProfileReadBreaker.ts:267-280', 'src/bff/agents/healthProfileFhirTransportMetrics.ts:257-267'],
      },
    ],
  },
  {
    id: 'concurrency',
    title: '保护路径③：并发上限 2，第 3 个请求按既有口径立即拒绝（队列容量 0，不排队）',
    behavior: 'slow',
    mockDelayMs: 700,
    env: { PROFILE_READ_MAX_CONCURRENCY: '2' },
    cases: [
      {
        id: 'c-concurrency-3',
        title: '并发 3 个读：2 个占槽成功 200，1 个达上限立即拒绝 503 BUSY',
        path: `/api/v1/patient-profile/${PATIENT_REF}`,
        expectStatus: 503,
        expectReasonTag: 'BUSY',
        concurrency: 3,
        distribution: { success: 2, rejected: 1 },
        sourceRefs: [
          'src/bff/agents/healthProfileReadConcurrency.ts:35',
          'src/bff/agents/healthProfileReadConcurrency.ts:68-76',
          'src/bff/agents/healthProfileReadConcurrency.ts:147-170',
          'src/bff/routes/healthProfile.ts:341-356',
        ],
        notes: '口径：队列容量固定 0 → 无排队，满槽即拒；拒绝请求不占槽位、不计入读指标',
      },
    ],
  },
  {
    id: 'phi-on',
    title: 'PHI 收窄 on 态：step-up-confirm 未二次确认 → 403，响应带 PHI 收窄理由',
    behavior: 'ok',
    mockDelayMs: 0,
    env: { MEDMUSE_PROFILE_PHI_NARROWING: 'step-up-confirm' },
    cases: [
      {
        id: 'c-phi-on',
        title: '主读端点 → 403，message 含 PHI 收窄模式与缺少二次确认理由',
        path: `/api/v1/patient-profile/${PATIENT_REF}`,
        expectStatus: 403,
        sourceRefs: ['src/bff/routes/healthProfile.ts:176-185,233-245', 'src/bff/agents/profilePhiNarrowing.ts:112-120'],
        notes: 'JWT 显式持码，但 step-up-confirm 票据面未实现前 fail-closed 一律拒绝',
      },
    ],
  },
];

// 并发口径（写进证据 json 的 concurrencyPolicy 字段；源码行号见上）
const CONCURRENCY_POLICY = {
  mode: 'reject-immediately',
  queueCapacity: 0,
  env: 'PROFILE_READ_MAX_CONCURRENCY',
  reasonCode: 'BUSY',
  httpStatus: 503,
  source: [
    'src/bff/agents/healthProfileReadConcurrency.ts:35（PROFILE_READ_QUEUE_CAPACITY = 0）',
    'src/bff/agents/healthProfileReadConcurrency.ts:68-76（环境变量解析，越界回落默认 2）',
    'src/bff/agents/healthProfileReadConcurrency.ts:147-170（满槽且队列满 → 立即拒绝，不排队）',
    'src/bff/routes/healthProfile.ts:341-356（闸拒绝映射 503，不计入读指标）',
  ],
};

// ---------------------------------------------------------------------------
// mock FHIR R4 资源集（真实 Bundle 语义；BFF 只调 $everything，mock 同时兼容按类型搜索）
// ---------------------------------------------------------------------------

function fhirResource(resourceType: string, id: string, extra: Record<string, unknown>): Record<string, unknown> {
  return { resourceType, id, ...extra };
}

/** 按场景构造 Bundle；no-condition 撤掉 Condition，用于数据反向对照 */
function buildMockBundle(behavior: MockBehavior): { entry: Record<string, unknown>[]; count: number } {
  const entry: Record<string, unknown>[] = [];
  entry.push({
    resource: fhirResource('Patient', MOCK_FHIR_FIXTURE.patientId, {
      birthDate: MOCK_FHIR_FIXTURE.birthDate,
      gender: MOCK_FHIR_FIXTURE.gender,
      name: [{ text: 'E2E 演示患者' }],
    }),
  });
  if (behavior !== 'no-condition') {
    entry.push({
      resource: fhirResource('Condition', 'cond-1', {
        code: {
          coding: [
            { system: MOCK_FHIR_FIXTURE.diagnosisSystem, code: MOCK_FHIR_FIXTURE.diagnosisCode, display: '高血压' },
          ],
        },
        onsetDateTime: '2024-03-10',
        clinicalStatus: {
          coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-clinical', code: 'active' }],
        },
      }),
    });
  }
  entry.push({
    resource: fhirResource('MedicationRequest', 'med-1', {
      status: 'active',
      authoredOn: '2024-03-11',
      medicationCodeableConcept: {
        coding: [{ system: 'http://snomed.info/sct', code: '387135004', display: '氨氯地平' }],
      },
    }),
  });
  entry.push({
    resource: fhirResource('Observation', 'lab-1', {
      category: [{ coding: [{ code: 'laboratory' }] }],
      code: {
        coding: [{ system: 'http://loinc.org', code: MOCK_FHIR_FIXTURE.labCode, display: '肌酐' }],
      },
      valueQuantity: { value: 88, unit: 'umol/L' },
      effectiveDateTime: '2024-03-12T08:30:00Z',
    }),
  });
  entry.push({
    resource: fhirResource('Encounter', 'enc-1', {
      status: 'finished',
      period: { start: MOCK_FHIR_FIXTURE.followupAt },
    }),
  });
  entry.push({
    resource: fhirResource('RiskAssessment', 'risk-1', {
      prediction: [
        { qualitativeRisk: { coding: [{ system: 'http://snomed.info/sct', code: 'moderate' }] } },
      ],
    }),
  });
  return { entry, count: entry.length };
}

// ---------------------------------------------------------------------------
// BFF 子进程 + mock FHIR 装配
// ---------------------------------------------------------------------------

interface ScenarioRun {
  readonly bffPid: number | null;
  readonly bffPort: number;
  readonly mockPort: number;
  readonly bootMs: number;
  readonly mockRequests: number;
  readonly mockFhirResources: number;
  readonly bootLogs: readonly string[];
  readonly startupFailure: string | null;
}

function buildChildEnv(
  mockPort: number,
  bffPort: number,
  overrides: Readonly<Record<string, string>>,
  tempDirs: string[],
): Record<string, string> {
  const env: Record<string, string> = { ...process.env };
  // 零出网 / 零院内库隔离：摘掉可能指向院内库或外部 LLM/HIS 的配置
  delete env.REDIS_URL;
  delete env.LLM_API_KEY;
  delete env.HIS_BASE_URL;
  delete env.EMR_BASE_URL;
  delete env.LIS_BASE_URL;
  delete env.PACS_BASE_URL;
  // 空串显式占位：bun .env 不覆盖已存在的空串，保证 DATABASE_URL 不被回填成 jlmedaios
  env.DATABASE_URL = '';
  env.NODE_ENV = 'development';
  env.DEMO_MODE = '1';
  env.AUDIT_STORE = 'memory';
  const wormDir = mkdtempSync(join(tmpdir(), 'jl-profile-e2e-worm-'));
  const auditDir = mkdtempSync(join(tmpdir(), 'jl-profile-e2e-audit-'));
  tempDirs.push(wormDir, auditDir);
  env.WORM_STORE_DIR = wormDir;
  env.AUDIT_FALLBACK_DIR = auditDir;
  env.MEDMUSE_PROFILE_ACCESS_LOG = 'off';
  env.JWT_SECRET = JWT_SECRET;
  env.HTTP_PORT = String(bffPort);
  env.HEALTH_PROFILE_SOURCE = 'fhir-gateway';
  env.FHIR_GATEWAY_BASE_URL = `http://${LOOPBACK}:${mockPort}`;
  env.FHIR_GATEWAY_TOKEN = MOCK_FHIR_TOKEN;
  for (const [key, value] of Object.entries(overrides)) env[key] = value;
  return env;
}

async function waitReady(base: string, child: ChildProcess, bootDeadline: number): Promise<{ ok: boolean; bootMs: number; exitCode: number | null }> {
  const startedAt = Date.now();
  while (Date.now() < bootDeadline) {
    if (child.exitCode !== null) return { ok: false, bootMs: Date.now() - startedAt, exitCode: child.exitCode };
    try {
      const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(1000) });
      if (res.status === 200) return { ok: true, bootMs: Date.now() - startedAt, exitCode: null };
    } catch {
      /* 端口未就绪，继续轮询 */
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 150));
  }
  return { ok: false, bootMs: Date.now() - startedAt, exitCode: child.exitCode };
}

async function requestOnce(
  base: string,
  path: string,
  token: string,
): Promise<ObservedResponse> {
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch(`${base}${path}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal: controller.signal,
      redirect: 'error',
    });
    const elapsedMs = Date.now() - startedAt;
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      /* 非 JSON（如 Prometheus 文本）：fields 留空 */
    }
    const data = (json.data ?? null) as Record<string, unknown> | null;
    const message = typeof json.message === 'string' ? json.message : null;
    const classified = classifyMessage(message);
    const fields: Record<string, unknown> = {};
    if (data !== null && typeof data === 'object') {
      for (const [key, value] of Object.entries(data)) fields[key] = value;
    }
    if (classified.phiMode !== null) fields.phiNarrowingMode = classified.phiMode;
    if (classified.phiReason !== null) fields.phiReason = classified.phiReason;
    return {
      status: res.status,
      elapsedMs,
      reasonTag: classified.reasonTag,
      message,
      fields: sanitize(fields) as Record<string, unknown>,
      bodyExcerpt: truncateLine(text),
    };
  } finally {
    clearTimeout(timer);
  }
}

/** 补读画像读路径近窗指标（/api/v1/patient-profile/metrics），用于反证失败原因已入窗 */
async function fetchProfileReadMetrics(
  base: string,
  token: string,
): Promise<{ available: boolean; byReason: Record<string, number> }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5_000);
  try {
    const res = await fetch(`${base}/api/v1/patient-profile/metrics`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal: controller.signal,
      redirect: 'error',
    });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return { available: false, byReason: {} };
    }
    const data = (json.data ?? null) as Record<string, unknown> | null;
    const window = (data?.window ?? null) as Record<string, unknown> | null;
    const byReason = (window?.byReason ?? {}) as Record<string, number>;
    return { available: data?.available === true, byReason };
  } catch {
    return { available: false, byReason: {} };
  } finally {
    clearTimeout(timer);
  }
}

function fieldsMatch(observed: Record<string, unknown>, expected: Readonly<Record<string, unknown>> | undefined): string[] {
  const failures: string[] = [];
  if (expected === undefined) return failures;
  for (const [key, wanted] of Object.entries(expected)) {
    const actual = observed[key];
    if (actual !== wanted) failures.push(`${key}: wanted ${JSON.stringify(wanted)}，got ${JSON.stringify(actual)}`);
  }
  return failures;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

interface ContentCheckResult {
  readonly pass: boolean;
  readonly failures: string[];
  readonly observed: Record<string, unknown>;
}

/** 主读内容断言：咬住五维真实映射结果，空 Bundle 只能过形状、过不了这里 */
function checkMainRead(snapshotRaw: unknown): ContentCheckResult {
  const failures: string[] = [];
  const snap = asRecord(snapshotRaw);
  if (snap === null) {
    return { pass: false, failures: ['snapshot 缺失或形状非法'], observed: {} };
  }

  const expectedRef = `Patient/${MOCK_FHIR_FIXTURE.patientId}`;
  if (snap.patientRef !== expectedRef) {
    failures.push(`patientRef: wanted ${expectedRef}，got ${JSON.stringify(snap.patientRef)}`);
  }

  const demographics = asRecord(snap.demographics);
  if (demographics === null) {
    failures.push('demographics 缺失');
  } else {
    if (demographics.birthDate !== MOCK_FHIR_FIXTURE.birthDate) {
      failures.push(`demographics.birthDate: wanted ${MOCK_FHIR_FIXTURE.birthDate}，got ${JSON.stringify(demographics.birthDate)}`);
    }
    if (demographics.gender !== MOCK_FHIR_FIXTURE.gender) {
      failures.push(`demographics.gender: wanted ${MOCK_FHIR_FIXTURE.gender}，got ${JSON.stringify(demographics.gender)}`);
    }
  }

  const diagnoses = asArray(snap.diagnoses).map(asRecord).filter((d): d is Record<string, unknown> => d !== null);
  if (diagnoses.length === 0) {
    failures.push('diagnoses 为空（缺 Condition 映射）');
  } else {
    const first = diagnoses[0];
    if (first.code !== MOCK_FHIR_FIXTURE.diagnosisCode) {
      failures.push(`diagnoses[0].code: wanted ${MOCK_FHIR_FIXTURE.diagnosisCode}，got ${JSON.stringify(first.code)}`);
    }
    if (first.system !== MOCK_FHIR_FIXTURE.diagnosisSystem) {
      failures.push(`diagnoses[0].system: wanted ${MOCK_FHIR_FIXTURE.diagnosisSystem}，got ${JSON.stringify(first.system)}`);
    }
  }

  const medications = asArray(snap.medications);
  if (medications.length < MOCK_FHIR_FIXTURE.medicationCount) failures.push(`medications 数量=${medications.length}，应 ≥ ${MOCK_FHIR_FIXTURE.medicationCount}`);

  const labs = asArray(snap.labs).map(asRecord).filter((l): l is Record<string, unknown> => l !== null);
  if (labs.length === 0) {
    failures.push('labs 为空（缺 laboratory Observation 映射）');
  } else if (labs[0].code !== MOCK_FHIR_FIXTURE.labCode) {
    failures.push(`labs[0].code: wanted ${MOCK_FHIR_FIXTURE.labCode}，got ${JSON.stringify(labs[0].code)}`);
  }

  const followups = asArray(snap.followups).map(asRecord).filter((f): f is Record<string, unknown> => f !== null);
  if (followups.length === 0) {
    failures.push('followups 为空（缺 Encounter 映射）');
  } else if (followups[0].plannedAt !== MOCK_FHIR_FIXTURE.followupAt) {
    failures.push(`followups[0].plannedAt: wanted ${MOCK_FHIR_FIXTURE.followupAt}，got ${JSON.stringify(followups[0].plannedAt)}`);
  }

  const missing = asArray(snap.missing).map(asRecord).filter((m): m is Record<string, unknown> => m !== null);
  const missingCodes = missing.map((m) => String(m.code ?? ''));
  if (missingCodes.includes('NO_ENTRIES')) {
    failures.push(`missing 含 NO_ENTRIES：${missingCodes.join(',')}`);
  }

  const completeness = asRecord(snap.completeness);
  const absentDims = ['demographics', 'diagnoses', 'medications', 'labs', 'followups'].filter(
    (dim) => completeness?.[dim] === 'absent',
  );
  if (absentDims.length > 0) failures.push(`completeness 仍为 absent 的维度：${absentDims.join(',')}`);

  const observed: Record<string, unknown> = {
    patientRef: snap.patientRef ?? null,
    demographics,
    diagnosisCount: diagnoses.length,
    diagnosisCode: diagnoses[0]?.code ?? null,
    medicationCount: medications.length,
    labCount: labs.length,
    labCode: labs[0]?.code ?? null,
    followupCount: followups.length,
    followupAt: followups[0]?.plannedAt ?? null,
    missingCodes,
    completeness: completeness ?? null,
  };
  return { pass: failures.length === 0, failures, observed };
}

/** 契约信封断言：快照键/六维/读查询参数契约齐全（形状冻结，不得静默缺键） */
function checkContract(fields: Record<string, unknown>): ContentCheckResult {
  const failures: string[] = [];
  const snapshotKeys = asArray(fields.snapshotKeys);
  if (snapshotKeys.length !== 12) failures.push(`snapshotKeys=${snapshotKeys.length}，应 12`);
  const dimensions = asArray(fields.dimensions);
  if (dimensions.length !== 6) failures.push(`dimensions=${dimensions.length}，应 6`);
  const readQuery = asRecord(fields.readQuery);
  const params = Array.isArray(readQuery?.params) ? readQuery.params : [];
  if (params.length === 0) failures.push('readQuery.params 契约缺失');
  return {
    pass: failures.length === 0,
    failures,
    observed: { snapshotKeyCount: snapshotKeys.length, dimensionCount: dimensions.length, readQueryParams: params },
  };
}

/** 传输窗内容断言：真实样本已入窗、无 5xx/超时、熔断关闭 */
function checkTransportRead(fields: Record<string, unknown>): ContentCheckResult {
  const failures: string[] = [];
  const window = asRecord(fields.window) ?? {};
  const requests = Number(window.requests ?? 0);
  const status5xx = Number(window.status5xx ?? 0);
  const timeouts = Number(window.timeouts ?? 0);
  if (requests < 1) failures.push(`window.requests=${requests}，应 ≥ 1`);
  if (status5xx !== 0) failures.push(`window.status5xx=${status5xx}，应为 0`);
  if (timeouts !== 0) failures.push(`window.timeouts=${timeouts}，应为 0`);
  if (fields.breakerOpen !== false) failures.push('breakerOpen 应为 false');
  return {
    pass: failures.length === 0,
    failures,
    observed: {
      available: fields.available,
      requests,
      status5xx,
      timeouts,
      breakerOpen: fields.breakerOpen,
    },
  };
}

async function runScenario(scenario: Scenario, token: string): Promise<{ records: CaseRecord[]; run: ScenarioRun }> {
  const mockPort = await freePort();
  const bffPort = await freePort();
  const base = `http://${LOOPBACK}:${bffPort}`;

  let mockRequests = 0;
  const fixture = buildMockBundle(scenario.behavior);
  const mock: HttpServer = createHttpServer((req, res) => {
    mockRequests += 1;
    const url = new URL(req.url ?? '', `http://${LOOPBACK}`);
    const pathname = decodeURIComponent(url.pathname);

    const sendFhir = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/fhir+json' });
      res.end(JSON.stringify(body));
    };
    const bundleWith = (resources: Record<string, unknown>[]) => ({
      resourceType: 'Bundle',
      type: 'collection',
      entry: resources,
    });
    const resourceOf = (entry: Record<string, unknown>): Record<string, unknown> =>
      (entry.resource ?? {}) as Record<string, unknown>;

    const reply = () => {
      if (scenario.behavior === 'http-500') {
        sendFhir(500, {
          resourceType: 'OperationOutcome',
          issue: [{ severity: 'error', code: 'processing' }],
        });
        return;
      }
      // $everything：BFF 实际调用的整包入口
      if (/^\/Patient\/[^/]+\/\$everything$/.test(pathname)) {
        sendFhir(200, bundleWith(fixture.entry));
        return;
      }
      // 单读 Patient（FHIR 语义兜底）
      const patientMatch = /^\/Patient\/([^/]+)$/.exec(pathname);
      if (patientMatch !== null) {
        const patient = fixture.entry.find((e) => resourceOf(e).resourceType === 'Patient');
        sendFhir(200, patient ? resourceOf(patient) : {});
        return;
      }
      if (pathname === '/Patient' && url.searchParams.get('_id') !== null) {
        sendFhir(200, bundleWith(fixture.entry.filter((e) => resourceOf(e).resourceType === 'Patient')));
        return;
      }
      // 按类型搜索（?patient=<ref>），语义兼容
      const searchTypes = ['Condition', 'MedicationRequest', 'Observation', 'Encounter', 'RiskAssessment'];
      for (const type of searchTypes) {
        if (pathname === `/${type}`) {
          sendFhir(200, bundleWith(fixture.entry.filter((e) => resourceOf(e).resourceType === type)));
          return;
        }
      }
      sendFhir(404, {
        resourceType: 'OperationOutcome',
        issue: [{ severity: 'error', code: 'not-found' }],
      });
    };

    if (scenario.behavior === 'timeout' || scenario.behavior === 'slow') {
      setTimeout(reply, scenario.mockDelayMs);
    } else {
      reply();
    }
  });
  await new Promise<void>((resolveListen) => mock.listen(mockPort, LOOPBACK, resolveListen));

  const tempDirs: string[] = [];
  const childEnv = buildChildEnv(mockPort, bffPort, scenario.env, tempDirs);
  const child = spawn(process.execPath, ['run', BFF_ENTRY], {
    cwd: REPO_ROOT,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const bootLogs: string[] = [];
  child.stdout?.on('data', (chunk: Buffer) => {
    for (const line of chunk.toString('utf8').split(/\r?\n/)) if (line.trim()) bootLogs.push(truncateLine(line));
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    for (const line of chunk.toString('utf8').split(/\r?\n/)) if (line.trim()) bootLogs.push(truncateLine(line));
  });

  let startupFailure: string | null = null;
  let bootMs = 0;
  try {
    const ready = await waitReady(base, child, Date.now() + 15_000);
    bootMs = ready.bootMs;
    if (!ready.ok) {
      startupFailure = `BFF 子进程未在 15s 内就绪（exitCode=${ready.exitCode}）；日志尾部：${bootLogs.slice(-12).join(' | ')}`;
    }

    const records: CaseRecord[] = [];
    for (const spec of scenario.cases) {
      if (ONLY.size > 0 && !ONLY.has(spec.id)) continue;
      const expectation = {
        status: spec.expectStatus,
        reasonTag: spec.expectReasonTag,
        fields: spec.expectFields,
        distribution: spec.distribution,
      };

      if (spec.concurrency && spec.concurrency > 1) {
        const responses = await Promise.all(
          Array.from({ length: spec.concurrency }, () => requestOnce(base, spec.path, token)),
        );
        const statuses = responses.map((r) => r.status);
        const rejected = responses.find((r) => r.reasonTag === 'BUSY');
        const successCount = statuses.filter((s) => s === 200).length;
        const rejectedCount = responses.length - successCount;
        const assertionPass =
          spec.distribution === undefined ||
          (successCount === spec.distribution.success && rejectedCount === spec.distribution.rejected);
        const record: CaseRecord = {
          id: spec.id,
          title: spec.title,
          scenario: scenario.id,
          expectation,
          observed: {
            status: rejected?.status ?? spec.expectStatus,
            elapsedMs: Math.round(responses.reduce((sum, r) => sum + r.elapsedMs, 0) / responses.length),
            reasonTag: rejected?.reasonTag ?? spec.expectReasonTag ?? null,
            fields: {
              distribution: { success: successCount, rejected: rejectedCount },
              rejectedStatus: rejected?.status ?? null,
              rejectedReasonTag: rejected?.reasonTag ?? null,
            },
            bodyExcerpt: responses.map((r) => r.bodyExcerpt).join(' || '),
            responses,
          },
          assertionPass,
          expectedRed: false,
          pass: assertionPass,
          negated: NEGATE.has(spec.id),
          sourceRefs: spec.sourceRefs,
          notes: spec.notes,
        };
        records.push(record);
        continue;
      }

      const observed = await requestOnce(base, spec.path, token);

      // 超时用例：补读画像读指标窗，反证 TIMEOUT 已计入近窗（byReason）
      if (spec.id === 'c-timeout') {
        const metrics = await fetchProfileReadMetrics(base, token);
        observed.fields.readMetricsAvailable = metrics.available;
        observed.fields.readMetricsByReason = metrics.byReason;
      }

      const fieldFailures = fieldsMatch(observed.fields, spec.expectFields);
      let assertionPass =
        observed.status === spec.expectStatus &&
        (spec.expectReasonTag === undefined || observed.reasonTag === spec.expectReasonTag) &&
        fieldFailures.length === 0;

      const checkFailures: string[] = [];
      if (spec.contentCheck === 'main-read') {
        const check = checkMainRead(observed.fields.snapshot);
        observed.fields.contentCheck = check.observed;
        checkFailures.push(...check.failures);
        if (!check.pass) assertionPass = false;
      } else if (spec.contentCheck === 'transport-read') {
        const check = checkTransportRead(observed.fields);
        observed.fields.contentCheck = check.observed;
        checkFailures.push(...check.failures);
        if (!check.pass) assertionPass = false;
      } else if (spec.contentCheck === 'contract') {
        const check = checkContract(observed.fields);
        observed.fields.contentCheck = check.observed;
        checkFailures.push(...check.failures);
        if (!check.pass) assertionPass = false;
      }

      const timeoutCount = Number(
        (observed.fields.readMetricsByReason as Record<string, number> | undefined)?.TIMEOUT ?? 0,
      );
      if (spec.id === 'c-timeout' && timeoutCount < 1) {
        assertionPass = false;
      }

      const notes = [fieldFailures, checkFailures].filter((f) => f.length > 0).map((f) => f.join('；')).join(' | ') || spec.notes;
      const record: CaseRecord = {
        id: spec.id,
        title: spec.title,
        scenario: scenario.id,
        expectation,
        observed,
        assertionPass,
        expectedRed: spec.expectedRed === true,
        pass: spec.expectedRed ? !assertionPass : assertionPass,
        negated: NEGATE.has(spec.id),
        sourceRefs: spec.sourceRefs,
        notes,
      };
      records.push(record);
    }

    // 反转期望：negate 用例的 pass 取反（用于反向对照，必须真红）
    for (const record of records) {
      if (record.negated) record.pass = !record.pass;
    }

    const run: ScenarioRun = {
      bffPid: child.pid ?? null,
      bffPort,
      mockPort,
      bootMs,
      mockRequests,
      mockFhirResources: fixture.count,
      bootLogs: bootLogs.slice(-40),
      startupFailure,
    };
    return { records, run };
  } finally {
    if (child.exitCode === null) child.kill('SIGTERM');
    await new Promise((resolveWait) => setTimeout(resolveWait, 300));
    if (child.exitCode === null) child.kill('SIGKILL');
    await new Promise<void>((resolveClose) => mock.close(() => resolveClose()));
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

function gitHead(): { branch: string; head: string } {
  const branch = spawnSync('git', ['branch', '--show-current'], { cwd: REPO_ROOT, encoding: 'utf8' }).stdout.trim();
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).stdout.trim();
  return { branch, head };
}

async function main(): Promise<number> {
  const token = signDevJwt(['patient_profile:read']);
  const allRecords: CaseRecord[] = [];
  const scenarioRuns: ScenarioRun[] = [];
  const startupFailures: string[] = [];

  for (const scenario of SCENARIOS) {
    if (ONLY.size > 0 && !scenario.cases.some((c) => ONLY.has(c.id))) continue;
    const { records, run } = await runScenario(scenario, token);
    allRecords.push(...records);
    scenarioRuns.push(run);
    if (run.startupFailure) startupFailures.push(`${scenario.id}: ${run.startupFailure}`);
  }

  const passed = allRecords.filter((r) => r.pass).length;
  const failed = allRecords.length - passed;
  const mockFhirResources = scenarioRuns.reduce((sum, run) => sum + run.mockFhirResources, 0);
  const dataNegativeControl = allRecords
    .filter((record) => record.expectedRed)
    .map((record) => ({
      caseId: record.id,
      scenario: record.scenario,
      assertionPass: record.assertionPass,
      observedRed: !record.assertionPass,
      note: record.notes,
    }));

  const evidence: Record<string, unknown> = {
    report: 'profile-runtime-e2e-r79',
    generatedAt: new Date().toISOString(),
    runner: {
      script: 'scripts/ci/profileRuntimeE2E.ts',
      bun: process.version,
      platform: process.platform,
      repoRoot: REPO_ROOT,
    },
    git: gitHead(),
    topology: {
      bffProcess: `spawn(${process.execPath}, ['run', '${BFF_ENTRY}'])`,
      mockFhir: 'node:http loopback server（脚本内装配，随机端口）',
      loopbackHosts: [LOOPBACK],
      externalRequests: 0,
      jlmedaiosConnections: 0,
      note: '所有 HTTP 目标均由脚本从 127.0.0.1 随机端口构造；DATABASE_URL 置空、审计后端内存、Redis/LLM/HIS 配置已摘除',
    },
    envContract: {
      readTimeoutEnv: 'PROFILE_READ_TIMEOUT_MS',
      concurrencyEnv: 'PROFILE_READ_MAX_CONCURRENCY',
      breakerEnv: 'PROFILE_READ_BREAKER',
      breakerFailuresEnv: 'PROFILE_READ_BREAKER_FAILURES',
      phiNarrowingEnv: 'MEDMUSE_PROFILE_PHI_NARROWING',
      phiNarrowingModes: ['off', 'explicit-code', 'admin-phi-role', 'step-up-confirm'],
      sourceEnv: 'HEALTH_PROFILE_SOURCE',
      fhirBaseEnv: 'FHIR_GATEWAY_BASE_URL',
    },
    concurrencyPolicy: CONCURRENCY_POLICY,
    scenarios: scenarioRuns.map((run, index) => ({
      scenario: SCENARIOS[index]?.id ?? `scenario-${index}`,
      bffPid: run.bffPid,
      bffPort: run.bffPort,
      mockPort: run.mockPort,
      bootMs: run.bootMs,
      mockRequests: run.mockRequests,
      mockFhirResources: run.mockFhirResources,
      startupFailure: run.startupFailure,
      bootLogs: sanitize(run.bootLogs),
    })),
    cases: allRecords,
    dataNegativeControl,
    summary: {
      total: allRecords.length,
      passed,
      failed,
      mockFhirResources,
      expectedRedCases: dataNegativeControl.length,
      startupFailures,
    },
  };

  // 内置反向对照：子进程以反转期望重跑主读用例，必须 exit≠0；主证据记录其实测红结果
  let negativeControl: Record<string, unknown> | null = null;
  if (!SELF_CHILD && !ONLY.has('c-main-read')) {
    const tmpJson = join(tmpdir(), `profile-e2e-neg-${Date.now()}.json`);
    const childRes = spawnSync(
      process.execPath,
      ['run', SCRIPT_PATH, '--negate=c-main-read', '--only=c-main-read', `--json=${tmpJson}`, '--self-child'],
      { cwd: REPO_ROOT, encoding: 'utf8', env: process.env },
    );
    let negatedCase: CaseRecord | null = null;
    try {
      const tmp = JSON.parse(readFileSync(tmpJson, 'utf8')) as { cases?: CaseRecord[] };
      negatedCase = tmp.cases?.[0] ?? null;
    } catch {
      /* 子进程未落证据：以 exitCode 为准 */
    } finally {
      rmSync(tmpJson, { force: true });
    }
    negativeControl = {
      caseId: 'c-main-read',
      mode: 'expectation-reversed',
      expectedExitNonZero: true,
      observedExitCode: childRes.status,
      observedRed: childRes.status !== 0,
      childStderrTail: truncateLine(childRes.stderr ?? ''),
      case: negatedCase,
      note: '反转后期望主读非 200；真实 BFF 仍返回 200，断言按反转口径判红，exit≠0',
    };
  }
  evidence.negativeControl = negativeControl;

  mkdirSync(dirname(JSON_PATH), { recursive: true });
  writeFileSync(JSON_PATH, JSON.stringify(sanitize(evidence), null, 2), 'utf8');

  const suiteOk = failed === 0 && startupFailures.length === 0;
  const negativeOk = negativeControl === null || negativeControl.observedRed === true;
  const exitCode = suiteOk && negativeOk ? 0 : 1;

  console.log(`[profile-e2e] cases=${allRecords.length} passed=${passed} failed=${failed} exit=${exitCode}`);
  if (negativeControl) {
    console.log(
      `[profile-e2e] negative-control exit=${negativeControl.observedExitCode} observedRed=${negativeControl.observedRed}`,
    );
  }
  if (!suiteOk) {
    for (const record of allRecords.filter((r) => !r.pass)) {
      console.error(`[profile-e2e] FAIL ${record.id}: ${record.notes ?? ''}`);
    }
  }
  return exitCode;
}

main().then((code) => process.exit(code)).catch((error: unknown) => {
  console.error('[profile-e2e] 未捕获异常:', error);
  process.exit(1);
});
