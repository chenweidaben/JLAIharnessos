/**
 * 健澜AI原生医院操作系统OS · 画像传输层六计数器运行态反证执行器（r80）
 *
 * 目的：证明 `GET /api/v1/patient-profile/transport` 的六个故障计数器**真的会响**——
 * 现状是窗口里只有 `requests` 在涨，`status429 / redirectRejected / bodyTooLarge /
 * timeouts / hops` 实测恒 0。本执行器不是进程内单测：每个场景都
 *  1) 在 loopback 上用 `node:http` 起一个 mock FHIR 网关；
 *  2) 用 `node:child_process.spawn` 起**真实 BFF 子进程** `bun run src/bff/server.ts`
 *     （独立空闲端口）；
 *  3) 先打一次基线成功请求，读一次 `/transport` 快照（windowBefore）；再打故障请求，
 *     再读 `/transport`（windowAfter），断言「目标计数器 +1、邻项不动、错误码/客户端结论
 *     与源码映射一致」；
 *  4) 跑完 kill 子进程、关 mock server。全程只连 127.0.0.1，零真实出网、零院内库连接。
 *
 * 六个反证场景（计数口径全部取自源码，不猜）：
 *  1. `c-429`          上游 429 + Retry-After + OperationOutcome(throttled)
 *                       → `status429` +1；`lastErrorCode=PROFILE_READ_CONNECTION`
 *                       （FHIR_HTTP_STATUS_TO_CODE[429]，healthProfileFhirTransport.ts:302）；
 *                       `lastOperationOutcomeCode='throttled'`；客户端 503 / CONNECTION。
 *  2. `c-redirect`     上游 302 + Location（同 loopback 另一路径）→ `redirectRejected` +1；
 *                       mock 只收到 1 次请求（未跟随）；客户端 500 / QUERY。
 *  3. `c-body-large`   声明 content-length 超 8MiB → `bodyTooLarge` +1；`requests` 仍 +1；
 *                       客户端 500 / TRUNCATED。
 *  4. `c-pagination`   Bundle.link[rel=next] 链超过 `FHIR_HTTP_MAX_PAGINATION_HOPS=3`
 *                       → 实测 `hops=3`、`requests=4`（首请求 + 3 跳）；越限抛
 *                       `PROFILE_READ_LIMIT_EXCEEDED`；客户端 500 / TRUNCATED。
 *  5. `c-timeout`      mock 慢于 `PROFILE_READ_TIMEOUT_MS`（调小 env，不改代码阈值）
 *                       → `timeouts` +1；`lastErrorCode=PROFILE_READ_TIMEOUT`；客户端 503 / TIMEOUT。
 *  6. `c-mid-close`    mock 发出响应头后直接销毁 socket（body 未读完）→
 *                       `lastErrorCode=PROFILE_READ_CONNECTION`（connection 类被记录），
 *                       `timeouts` 不涨（与超时可区分）；客户端 503 / CONNECTION。
 *  7. `c-mid-close-partial` 裸 net socket 声明完整 Bundle 的 content-length、只写一半 body 后
 *                       5ms `socket.destroy()` 硬断链 → `PROFILE_READ_CONNECTION`，timeouts 不涨；
 *                       客户端 503 / CONNECTION，桶 `transient`。
 *
 * C2 证据桶：每例落 `evidenceBucketsCodes` 实测快照与 `c2-semantic-code-mapped` 断言
 * （本地分类映射码 vs 上游声称码双轴并存，形状 `{codes,keyCount,otherCount}`）。
 *
 * 反向对照（全绿不算验收）：主流程以 `--negate=c-429 --only=c-429` 再起一次子进程反转期望，
 * 真实 BFF 仍会把 status429 涨上来，断言按反转口径必须判红、exit≠0，记录 `observedRed=true`。
 *
 * 判据不放宽：目标计数没涨、邻项被带涨、客户端码不符，任一都判红并如实落证据；
 * 若实测属产品 bug，写实际读数 + 源码行号，不改成别的判据绕过。
 *
 * 红线：不写院内库 `jlmedaios`、只 loopback、不改阈值/基线、不删改既有测试与 src；
 * 未跑不写成通过；不做 git add/commit/push。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createServer as createHttpServer, type Server as HttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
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
let JSON_PATH = join(REPO_ROOT, 'reports', 'ci', 'profile-transport-counters-r80.json');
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

const JWT_SECRET = process.env.JWT_SECRET ?? randomUUID();
/** mock FHIR 令牌（长度 ≥16 过配置自检；仅用于装配，绝不写入证据） */
const MOCK_FHIR_TOKEN = 'e2e-loopback-fhir-token-0123456789ab';

const LOOPBACK = '127.0.0.1';
const BFF_ENTRY = 'src/bff/server.ts';
const PATIENT_REF = 'P100001';
const MAIN_READ_PATH = `/api/v1/patient-profile/${PATIENT_REF}`;
const TRANSPORT_PATH = '/api/v1/patient-profile/transport';

/** 8 MiB，与源码 `FHIR_HTTP_MAX_BODY_BYTES` 同口径（healthProfileFhirTransport.ts:35） */
const MAX_BODY_BYTES = 8 * 1024 * 1024;
/** 分页跳数上限，与源码 `FHIR_HTTP_MAX_PAGINATION_HOPS` 同口径（healthProfileFhirTransport.ts:38） */
const MAX_PAGINATION_HOPS = 3;

/** 窗口事件型计数器（delta 断言口径；responseBytes 只记录观测值，不做邻项归零断言） */
const EVENT_COUNTERS = [
  'requests',
  'hops',
  'status429',
  'status5xx',
  'timeouts',
  'redirectRejected',
  'bodyTooLarge',
] as const;
type EventCounter = (typeof EVENT_COUNTERS)[number];

type MockBehavior =
  | 'healthy'
  | 'http-429'
  | 'redirect-302'
  | 'body-large'
  | 'pagination'
  | 'timeout'
  | 'mid-close'
  | 'partial-close';

interface ClientObserved {
  readonly status: number;
  readonly reasonTag: string | null;
  readonly businessCode: string | null;
  readonly message: string | null;
}

interface Assertion {
  readonly name: string;
  readonly expected: unknown;
  readonly observed: unknown;
  readonly pass: boolean;
}

interface CaseSpec {
  readonly id: string;
  readonly scenario: string;
  readonly title: string;
  readonly behavior: MockBehavior;
  readonly env: Readonly<Record<string, string>>;
  /** 故障请求后各事件计数器的期望增量（未列出的邻项必须 delta=0） */
  readonly expectedDelta: Readonly<Partial<Record<EventCounter, number>>>;
  readonly expectClient: { readonly status: number; readonly reasonTag: string };
  readonly expectLastErrorCode: string | null;
  readonly expectOperationOutcomeCode: string | null;
  /**
   * r80/C2：本地失败分类映射进证据桶的 FHIR 语义码（FHIR_TRANSPORT_FAILURE_TO_ISSUE_CODE）。
   * null 表示该路径（端口层跳数上限抛出）不写本地分类桶。
   */
  readonly expectMappedIssueCode: string | null;
  /** 故障阶段 mock 应收到的请求次数 */
  readonly expectMockFaultRequests: number;
  readonly sourceRefs: readonly string[];
  readonly notes?: string;
  /** 已知运行态限制、预期判红的用例（不参与 suite 全绿口径） */
  readonly expectedRed?: boolean;
}

interface CaseRecord {
  readonly id: string;
  readonly scenario: string;
  readonly title: string;
  readonly windowBefore: Record<string, unknown> | null;
  readonly windowAfter: Record<string, unknown> | null;
  readonly expectedDelta: Readonly<Partial<Record<EventCounter, number>>>;
  readonly observedDelta: Record<string, number>;
  readonly assertions: Assertion[];
  readonly client: ClientObserved;
  readonly lastErrorCode: string | null;
  readonly lastOperationOutcomeCode: string | null;
  /** r80/C2：故障后 `/transport.evidenceBuckets.codes` 实测快照（双轴并存：上游声称码 + 本地分类码） */
  readonly evidenceBucketsCodes: Record<string, number> | null;
  readonly mockRequestCount: number;
  readonly sourceRefs: readonly string[];
  readonly assertionPass: boolean;
  readonly pass: boolean;
  readonly negated: boolean;
  readonly expectedRed: boolean;
  readonly notes?: string;
  /** 判红时未通过断言的明细（期望/实测）；通过为 null */
  readonly failureDetails: string | null;
}

interface ScenarioRun {
  readonly bffPid: number | null;
  readonly bffPort: number;
  readonly mockPort: number;
  readonly bootMs: number;
  readonly mockRequests: number;
  readonly startupFailure: string | null;
  readonly bootLogs: readonly string[];
}

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

function b64url(buf: Buffer | string): string {
  return Buffer.from(buf).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

/** 自签 HS256 JWT（与子进程 JWT_SECRET 一致；不依赖 BFF 源码模块） */
function signDevJwt(permissions: readonly string[]): string {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64url(
    JSON.stringify({
      sub: 'u-transport-e2e',
      name: 'Transport Counters Probe',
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

/** 从失败消息括号内提取稳定原因码，如 `[CONNECTION]` / `[TIMEOUT]` / `[TRUNCATED]` / `[QUERY]` */
function classifyMessage(message: string | null | undefined): { reasonTag: string | null; businessCode: string | null } {
  if (!message) return { reasonTag: null, businessCode: null };
  const bracket = /\[([A-Za-z][A-Za-z0-9_-]+)\]/.exec(message);
  return { reasonTag: bracket === null ? null : bracket[1], businessCode: null };
}

const SECRET_KEY_RE = /(authorization|token|secret|password|api[-_]?key|credential|jwt)/i;

/** 证据脱敏：丢弃凭据类键，字符串截断到安全长度；不回显任何令牌 / 连接串原文 */
function sanitize(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[truncated-depth]';
  if (value === undefined) return undefined;
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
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

const SCENARIOS: readonly CaseSpec[] = [
  {
    id: 'c-429',
    scenario: 'status-429-throttled',
    title: '上游 429 + Retry-After + OperationOutcome(throttled)：status429 +1，lastErrorCode=PROFILE_READ_CONNECTION，客户端 503/CONNECTION',
    behavior: 'http-429',
    env: {},
    expectedDelta: { requests: 1, status429: 1 },
    expectClient: { status: 503, reasonTag: 'CONNECTION' },
    expectLastErrorCode: 'PROFILE_READ_CONNECTION',
    expectOperationOutcomeCode: 'throttled',
    expectMappedIssueCode: 'throttled',
    expectMockFaultRequests: 1,
    sourceRefs: [
      'src/bff/agents/healthProfileFhirTransportMetrics.ts:226-230（429 → status429+1，本地映射码 throttled 入桶）',
      'src/bff/agents/healthProfileFhirTransportMetrics.ts:258-265（FHIR_TRANSPORT_FAILURE_TO_ISSUE_CODE：rate-limited→throttled）',
      'src/bff/agents/healthProfileFhirTransport.ts:295-311（FHIR_HTTP_STATUS_TO_CODE[429]=PROFILE_READ_CONNECTION）',
      'src/bff/agents/healthProfileSourcePort.ts:442-451（错误体 OperationOutcome 入证据码；权威错误码仍取状态映射）',
      'src/bff/agents/healthProfileSource.ts:217-218,235-243（CONNECTION → 503）',
    ],
  },
  {
    id: 'c-redirect',
    scenario: 'redirect-rejected',
    title: '上游 302 + Location（同 loopback 另一路径）：redirectRejected +1，mock 仅收到 1 次请求（未跟随），客户端 500/QUERY',
    behavior: 'redirect-302',
    env: {},
    expectedDelta: { requests: 1, redirectRejected: 1 },
    expectClient: { status: 500, reasonTag: 'QUERY' },
    expectLastErrorCode: 'PROFILE_READ_QUERY',
    expectOperationOutcomeCode: null,
    expectMappedIssueCode: 'exception',
    expectMockFaultRequests: 1,
    sourceRefs: [
      'src/bff/agents/healthProfileFhirTransport.ts:193（redirect:error）',
      'src/bff/agents/healthProfileFhirTransport.ts:201-207（3xx 主动判错，双保险）',
      'src/bff/agents/healthProfileFhirTransport.ts:222-225（重定向 → redirect-rejected 计数）',
      'src/bff/agents/healthProfileFhirTransportMetrics.ts:258-261（redirect-rejected→exception 入桶）',
      'src/bff/agents/healthProfileSource.ts:231-232,244（QUERY → 500）',
    ],
  },
  {
    id: 'c-body-large',
    scenario: 'body-too-large',
    title: '流式响应体累计超 8MiB：bodyTooLarge +1，requests 仍 +1，其余不动；客户端 500/TRUNCATED',
    behavior: 'body-large',
    env: {},
    expectedDelta: { requests: 1, bodyTooLarge: 1 },
    expectClient: { status: 500, reasonTag: 'TRUNCATED' },
    expectLastErrorCode: 'PROFILE_READ_LIMIT_EXCEEDED',
    expectOperationOutcomeCode: null,
    expectMappedIssueCode: 'too-long',
    expectMockFaultRequests: 1,
    sourceRefs: [
      'src/bff/agents/healthProfileFhirTransport.ts:35（FHIR_HTTP_MAX_BODY_BYTES=8MiB）',
      'src/bff/agents/healthProfileFhirTransport.ts:254-261（声明长度 / 流式累计先行判超限）',
      'src/bff/agents/healthProfileFhirTransportMetrics.ts:267-274（body-too-large→too-long 入桶）',
      'src/bff/agents/healthProfileSource.ts:219-220（LIMIT_EXCEEDED → TRUNCATED/500）',
    ],
  },
  {
    id: 'c-pagination',
    scenario: 'pagination-hops-limit',
    title: 'Bundle.link[rel=next] 链撞 3 跳上限：hops=3、requests=4（首请求+3 跳），越限 PROFILE_READ_LIMIT_EXCEEDED，客户端 500/TRUNCATED',
    behavior: 'pagination',
    env: {},
    expectedDelta: { requests: 4, hops: 3 },
    expectClient: { status: 500, reasonTag: 'TRUNCATED' },
    expectLastErrorCode: null,
    expectOperationOutcomeCode: null,
    expectMappedIssueCode: null,
    expectMockFaultRequests: MAX_PAGINATION_HOPS + 1,
    sourceRefs: [
      'src/bff/agents/healthProfileFhirTransport.ts:38（FHIR_HTTP_MAX_PAGINATION_HOPS=3）',
      'src/bff/agents/healthProfileFhirTransportMetrics.ts:214-218（requests 每次+1；hopIndex>0 时 hops+1）',
      'src/bff/agents/healthProfileSourcePort.ts:416-421（pageIndex > 上限 → PROFILE_READ_LIMIT_EXCEEDED，端口层抛出，不经过传输失败计数）',
      'src/bff/agents/healthProfileSource.ts:219-220（TRUNCATED/500）',
    ],
    notes: '窗口 lastErrorCode 预期为 null：跳数上限在端口层抛出，未调用 recordFhirTransportFailure（metrics.ts:233-238）；客户端结论以路由映射为准。',
  },
  {
    id: 'c-timeout',
    scenario: 'read-timeout',
    title: 'mock 慢于 PROFILE_READ_TIMEOUT_MS（env 调小，不改代码阈值）：timeouts +1，lastErrorCode=PROFILE_READ_TIMEOUT，客户端 503/TIMEOUT',
    behavior: 'timeout',
    env: { PROFILE_READ_TIMEOUT_MS: '200' },
    expectedDelta: { requests: 1, timeouts: 1 },
    expectClient: { status: 503, reasonTag: 'TIMEOUT' },
    expectLastErrorCode: 'PROFILE_READ_TIMEOUT',
    expectOperationOutcomeCode: null,
    expectMappedIssueCode: 'timeout',
    expectMockFaultRequests: 1,
    sourceRefs: [
      'src/bff/agents/healthProfileSource.ts:130-144（PROFILE_READ_TIMEOUT_MS 解析，越界回落默认）',
      'src/bff/agents/healthProfileFhirTransport.ts:187-188,228-234（AbortController 超时 → timeout 计数 + PROFILE_READ_TIMEOUT）',
      'src/bff/agents/healthProfileSource.ts:215-216（TIMEOUT → 503）',
    ],
  },
  {
    id: 'c-mid-close',
    scenario: 'source-mid-close',
    title: '源端发响应头后中途销毁 socket（body 未读完）：connection 类被记录 lastErrorCode=PROFILE_READ_CONNECTION，timeouts 不涨；客户端 503/CONNECTION',
    behavior: 'mid-close',
    env: {},
    expectedDelta: { requests: 1 },
    expectClient: { status: 503, reasonTag: 'CONNECTION' },
    expectLastErrorCode: 'PROFILE_READ_CONNECTION',
    expectOperationOutcomeCode: null,
    expectMappedIssueCode: 'transient',
    expectMockFaultRequests: 1,
    sourceRefs: [
      'src/bff/agents/healthProfileFhirTransport.ts:235-240（非超时类传输异常 → connection 失败，PROFILE_READ_CONNECTION）',
      'src/bff/agents/healthProfileFhirTransportMetrics.ts:233-238（connection 类不进 timeouts/redirect/body 计数，只写 lastErrorCode）',
      'src/bff/agents/healthProfileFhirTransportMetrics.ts:258-262（connection→transient 入桶）',
      'src/bff/agents/healthProfileSource.ts:217-218（CONNECTION → 503）',
    ],
    expectedRed: true,
    notes: 'Bun fetch 对"响应头后零字节即断"既不 resolve 也不 reject（独立探针实测 4s AbortSignal 兜底才返回），运行态只能落 TIMEOUT；此为运行时限制，改传输实现（node:http socket 事件）才能分辨，属待拍板项。',
  },
  {
    id: 'c-mid-close-partial',
    scenario: 'source-mid-close-partial-body',
    title: '声明 content-length 的完整 Bundle 只写一半 body 后销毁 socket（源端中途 CLOSE 现实形态）：connection 类被记录，timeouts 不涨；客户端 503/CONNECTION',
    behavior: 'partial-close',
    env: {},
    expectedDelta: { requests: 1 },
    expectClient: { status: 503, reasonTag: 'CONNECTION' },
    expectLastErrorCode: 'PROFILE_READ_CONNECTION',
    expectOperationOutcomeCode: null,
    expectMappedIssueCode: 'transient',
    expectMockFaultRequests: 1,
    sourceRefs: [
      'src/bff/agents/healthProfileFhirTransport.ts:307-320（截断守卫：声明长度 > 实收字节 → PROFILE_READ_CONNECTION）',
      'src/bff/agents/healthProfileFhirTransport.ts:232-235（connection 记账：recordFhirTransportFailure(connection)）',
      'src/bff/agents/healthProfileFhirTransportMetrics.ts:258-262（connection→transient 入桶）',
      'src/bff/agents/healthProfileSource.ts:217-218（CONNECTION → 503）',
      'tests/unit/healthProfileTransportMidClose.test.ts（真 loopback socket 单测锁定同一行为：半包 + 5ms destroy → CONNECTION/transient）',
    ],
    notes: '裸 net socket 手写 HTTP 响应：声明完整 content-length → 写一半 body → 5ms 后 socket.destroy() 硬断链，reader.read() 毫秒级 reject（socket connection was closed unexpectedly），走 connection 类、timeouts 不涨、桶 transient。运行态事实：礼貌收尾（半包后 res.end()）会被 Bun 把 Content-Length 归一化为实收字节、当完整响应交出；node:http.Server 的 keep-alive 会延后 RST 投递，半包 destroy 在 http mock 上会挂到读超时，故本用例用裸 net socket 复刻真 socket 单测形态。',
  },
];

// ---------------------------------------------------------------------------
// mock FHIR 装配
// ---------------------------------------------------------------------------

function healthyBundle(): Record<string, unknown> {
  return {
    resourceType: 'Bundle',
    type: 'collection',
    entry: [
      {
        resource: {
          resourceType: 'Patient',
          id: PATIENT_REF,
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
        },
      },
      {
        resource: {
          resourceType: 'Observation',
          id: 'lab-1',
          code: { coding: [{ system: 'http://loinc.org', code: '2160-0', display: '肌酐' }] },
          valueQuantity: { value: 88, unit: 'umol/L' },
        },
      },
    ],
  };
}

function paginationBundle(mockPort: number, page: number): Record<string, unknown> {
  const next = `http://${LOOPBACK}:${mockPort}/Patient/${PATIENT_REF}/$everything?asOf=x&page=${page + 1}`;
  return {
    resourceType: 'Bundle',
    type: 'collection',
    entry: [{ resource: { resourceType: 'Observation', id: `o${page}` } }],
    link: [{ relation: 'next', url: next }],
  };
}

interface MockHandle {
  readonly server: HttpServer | import('node:net').Server;
  readonly port: number;
  /** 累计收到的请求数（含基线阶段） */
  requestCount: number;
  /** 进入故障阶段后收到的请求数 */
  faultRequestCount: number;
  armFault: () => void;
  close: () => Promise<void>;
}

function buildMockServer(behavior: MockBehavior): Promise<MockHandle> {
  return new Promise((resolveResolve) => {
    let armed = false;
    let requestCount = 0;
    let faultRequestCount = 0;
    const sockets = new Set<import('node:net').Socket>();

    // `partial-close` 用裸 net socket 手写 HTTP 响应后 abrupt destroy（复刻真 socket 单测形态）；
    // node:http.Server 的 keep-alive 会延后 RST 投递，半包硬断在 http mock 上会挂到读超时。
    if (behavior === 'partial-close') {
      const fullBody = JSON.stringify(healthyBundle());
      const full = Buffer.from(fullBody, 'utf8');
      const netServer = createNetServer((socket) => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        socket.on('error', () => {});
        socket.once('data', () => {
          requestCount += 1;
          if (armed) faultRequestCount += 1;
          if (!armed) {
            socket.write(
              `HTTP/1.1 200 OK\r\nContent-Type: application/fhir+json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(fullBody)}\r\n\r\n${fullBody}`,
            );
            socket.end();
            return;
          }
          socket.write(
            `HTTP/1.1 200 OK\r\nContent-Type: application/fhir+json; charset=utf-8\r\nContent-Length: ${full.length}\r\n\r\n`,
          );
          socket.write(full.subarray(0, Math.floor(full.length / 2)));
          setTimeout(() => socket.destroy(), 5);
        });
      });
      netServer.listen(0, LOOPBACK, () => {
        const port = (netServer.address() as { port: number }).port;
        resolveResolve({
          server: netServer,
          port,
          get requestCount() {
            return requestCount;
          },
          get faultRequestCount() {
            return faultRequestCount;
          },
          armFault() {
            armed = true;
          },
          close: () =>
            new Promise<void>((resolveClose) => {
              for (const socket of sockets) socket.destroy();
              netServer.close(() => resolveClose());
              setTimeout(() => resolveClose(), 300);
            }),
        });
      });
      return;
    }

    const server = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
      requestCount += 1;
      if (armed) faultRequestCount += 1;
      // 套接字错误/中途断开必须吞掉：不挂监听的 ECONNRESET 会成为未捕获异常，带走整个执行器进程
      const swallow = (): void => {};
      req.on('error', swallow);
      res.on('error', swallow);
      res.socket?.on('error', swallow);
      const url = new URL(req.url ?? '', `http://${LOOPBACK}`);
      const mockPort = (server.address() as { port: number }).port;

      const sendJson = (status: number, body: unknown, headers: Record<string, string> = {}): void => {
        res.writeHead(status, { 'content-type': 'application/fhir+json; charset=utf-8', ...headers });
        res.end(JSON.stringify(body));
      };

      const reply = (): void => {
        // 基线阶段：任何场景都先回一个合法小 Bundle
        if (!armed) {
          sendJson(200, healthyBundle());
          return;
        }
        switch (behavior) {
          case 'http-429':
            sendJson(
              429,
              {
                resourceType: 'OperationOutcome',
                issue: [{ severity: 'error', code: 'throttled', diagnostics: 'loopback mock' }],
              },
              { 'retry-after': '2' },
            );
            return;
          case 'redirect-302':
            res.writeHead(302, { location: `http://${LOOPBACK}:${mockPort}/redirected/elsewhere`, 'content-type': 'application/fhir+json' });
            res.end();
            return;
          case 'body-large': {
            // 无 content-length，流式泵 >8MiB；传输层 reader 累计超上限即 cancel，
            // mock 在 socket 关闭/报错后停止泵数据（声明长度会被 Bun 按实际体重算，走流式累计口径）
            res.writeHead(200, { 'content-type': 'application/fhir+json; charset=utf-8' });
            const chunk = Buffer.alloc(64 * 1024, 120);
            let total = 0;
            let closed = false;
            const stop = (): void => { closed = true; };
            res.on('close', stop);
            res.on('error', stop);
            const pump = (): void => {
              if (closed) return;
              while (total <= MAX_BODY_BYTES) {
                if (!res.write(chunk)) {
                  res.once('drain', pump);
                  return;
                }
                total += chunk.length;
              }
              res.end();
            };
            pump();
            return;
          }
          case 'pagination': {
            const page = Number(url.searchParams.get('page') ?? '0');
            sendJson(200, paginationBundle(mockPort, page));
            return;
          }
          case 'timeout':
            // 由场景 env PROFILE_READ_TIMEOUT_MS=200 兜底；mock 故意慢 1.5s
            setTimeout(() => sendJson(200, healthyBundle()), 1500);
            return;
          case 'mid-close':
            res.writeHead(200, { 'content-type': 'application/fhir+json; charset=utf-8' });
            // 发出响应头后直接销毁 socket，body 一个字节都不发完
            res.socket?.destroy();
            return;
          default:
            sendJson(404, { resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'not-found' }] });
        }
      };

      reply();
    });

    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });

    server.listen(0, LOOPBACK, () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      const handle: MockHandle = {
        server,
        port,
        get requestCount() {
          return requestCount;
        },
        get faultRequestCount() {
          return faultRequestCount;
        },
        armFault() {
          armed = true;
        },
        close: () =>
          new Promise<void>((resolveClose) => {
            // 被销毁的半开连接会让 server.close 永不回调；先强制断套接字，再兜底超时
            for (const socket of sockets) socket.destroy();
            server.close(() => resolveClose());
            setTimeout(() => resolveClose(), 300);
          }),
      };
      resolveResolve(handle);
    });
  });
}

// ---------------------------------------------------------------------------
// BFF 子进程装配
// ---------------------------------------------------------------------------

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
  const wormDir = mkdtempSync(join(tmpdir(), 'jl-transport-e2e-worm-'));
  const auditDir = mkdtempSync(join(tmpdir(), 'jl-transport-e2e-audit-'));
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

async function waitReady(
  base: string,
  child: ChildProcess,
  bootDeadline: number,
): Promise<{ ok: boolean; bootMs: number; exitCode: number | null }> {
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

interface TransportSnapshot {
  readonly available: boolean;
  readonly window: Record<string, unknown> | null;
  readonly lastOperationOutcomeCode: string | null;
  readonly evidenceBuckets: Record<string, unknown> | null;
}

async function fetchTransport(base: string, token: string): Promise<TransportSnapshot> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5_000);
  try {
    const res = await fetch(`${base}${TRANSPORT_PATH}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal: controller.signal,
      redirect: 'error',
    });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return { available: false, window: null, lastOperationOutcomeCode: null };
    }
    const data = (json.data ?? null) as Record<string, unknown> | null;
    const windowRaw = (data?.window ?? null) as Record<string, unknown> | null;
    const bucketsRaw = (data?.evidenceBuckets ?? null) as Record<string, unknown> | null;
    return {
      available: data?.available === true,
      window: windowRaw === null ? null : { ...windowRaw },
      lastOperationOutcomeCode:
        typeof data?.lastOperationOutcomeCode === 'string' ? data.lastOperationOutcomeCode : null,
      evidenceBuckets: bucketsRaw === null ? null : { ...bucketsRaw },
    };
  } catch {
    return { available: false, window: null, lastOperationOutcomeCode: null, evidenceBuckets: null };
  } finally {
    clearTimeout(timer);
  }
}

async function requestMainRead(
  base: string,
  token: string,
): Promise<{ status: number; client: ClientObserved; bodyExcerpt: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch(`${base}${MAIN_READ_PATH}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal: controller.signal,
      redirect: 'error',
    });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      /* 非 JSON：message/reason 留空 */
    }
    const message = typeof json.message === 'string' ? json.message : null;
    const classified = classifyMessage(message);
    return {
      status: res.status,
      client: {
        status: res.status,
        reasonTag: classified.reasonTag,
        businessCode: typeof json.code === 'number' ? String(json.code) : null,
        message,
      },
      bodyExcerpt: truncateLine(text),
    };
  } finally {
    clearTimeout(timer);
  }
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function windowSnapshot(window: Record<string, unknown> | null): Record<string, unknown> {
  return window === null ? {} : { ...window };
}

// ---------------------------------------------------------------------------
// 单场景执行：独立 mock + 独立 BFF 子进程
// ---------------------------------------------------------------------------

async function runCase(spec: CaseSpec, token: string): Promise<{ record: CaseRecord; run: ScenarioRun }> {
  const mock = await buildMockServer(spec.behavior);
  const bffPort = await freePort();
  const base = `http://${LOOPBACK}:${bffPort}`;

  const tempDirs: string[] = [];
  const childEnv = buildChildEnv(mock.port, bffPort, spec.env, tempDirs);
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
  let record: CaseRecord;

  try {
    const ready = await waitReady(base, child, Date.now() + 15_000);
    bootMs = ready.bootMs;
    if (!ready.ok) {
      startupFailure = `BFF 子进程未在 15s 内就绪（exitCode=${ready.exitCode}）；日志尾部：${bootLogs.slice(-12).join(' | ')}`;
      record = {
        id: spec.id,
        scenario: spec.scenario,
        title: spec.title,
        windowBefore: null,
        windowAfter: null,
        expectedDelta: spec.expectedDelta,
        observedDelta: {},
        assertions: [{ name: 'bff-boot', expected: 'ready within 15s', observed: `exitCode=${ready.exitCode}`, pass: false }],
        client: { status: 0, reasonTag: null, businessCode: null, message: startupFailure },
        lastErrorCode: null,
        lastOperationOutcomeCode: null,
        evidenceBucketsCodes: null,
        mockRequestCount: mock.requestCount,
        sourceRefs: spec.sourceRefs,
        assertionPass: false,
        pass: false,
        negated: NEGATE.has(spec.id),
        expectedRed: spec.expectedRed ?? false,
        notes: spec.notes,
        failureDetails: startupFailure,
      };
      return { record, run: buildRunMeta() };
    }

    // 1) 基线成功请求（mock 健康态）
    await requestMainRead(base, token);
    const before = await fetchTransport(base, token);
    const windowBefore = windowSnapshot(before.window);

    // 2) 武装故障行为，打故障请求
    mock.armFault();
    const fault = await requestMainRead(base, token);
    const after = await fetchTransport(base, token);
    const windowAfter = windowSnapshot(after.window);

    // 3) 计算增量
    const observedDelta: Record<string, number> = {};
    for (const key of EVENT_COUNTERS) {
      observedDelta[key] = num(windowAfter[key]) - num(windowBefore[key]);
    }
    observedDelta.responseBytes = num(windowAfter.responseBytes) - num(windowBefore.responseBytes);

    const assertions: Assertion[] = [];
    const push = (name: string, expected: unknown, observed: unknown): void => {
      assertions.push({ name, expected, observed, pass: JSON.stringify(expected) === JSON.stringify(observed) });
    };

    // 目标计数器 +1（分页场景为 hops=3 / requests=4）
    for (const [counter, expected] of Object.entries(spec.expectedDelta)) {
      push(`delta.${counter}`, expected, observedDelta[counter]);
    }
    // 邻项事件计数器必须不动
    for (const counter of EVENT_COUNTERS) {
      if (spec.expectedDelta[counter as EventCounter] !== undefined) continue;
      push(`neighbor.${counter} unchanged`, 0, observedDelta[counter]);
    }
    // 客户端结论与源码映射一致
    push('client.status', spec.expectClient.status, fault.client.status);
    push('client.reasonTag', spec.expectClient.reasonTag, fault.client.reasonTag);
    const observedLastErrorCode =
      typeof windowAfter.lastErrorCode === 'string' ? windowAfter.lastErrorCode : null;
    push('window.lastErrorCode', spec.expectLastErrorCode, observedLastErrorCode);
    push('window.lastOperationOutcomeCode', spec.expectOperationOutcomeCode, after.lastOperationOutcomeCode);
    push('mock.faultRequestCount', spec.expectMockFaultRequests, mock.faultRequestCount);

    // r80/C2：本地分类映射码必须出现在证据桶（与上游声称码双轴并存）；null 表示该路径不写本地分类桶
    const bucketCodesRaw = (after.evidenceBuckets?.codes ?? null) as Record<string, unknown> | null;
    const evidenceBucketsCodes: Record<string, number> | null =
      bucketCodesRaw === null
        ? null
        : Object.fromEntries(Object.entries(bucketCodesRaw).map(([key, value]) => [key, num(value)]));
    const mappedPresent =
      spec.expectMappedIssueCode === null
        ? null
        : Object.keys(evidenceBucketsCodes ?? {}).includes(spec.expectMappedIssueCode);
    push(
      'c2-semantic-code-mapped',
      spec.expectMappedIssueCode,
      mappedPresent === null ? null : mappedPresent ? spec.expectMappedIssueCode : null,
    );

    // 分页专项：requests = hops + 1（首请求 + 后续跳数）
    if (spec.behavior === 'pagination') {
      push(
        'pagination.requestsEqualsHopsPlusOne',
        observedDelta.hops + 1,
        observedDelta.requests,
      );
    }

    const assertionPass = assertions.every((a) => a.pass);
    const failureDetails = assertionPass
      ? null
      : assertions.filter((a) => !a.pass).map((a) => `${a.name}: expected=${JSON.stringify(a.expected)} observed=${JSON.stringify(a.observed)}`).join('；');

    record = {
      id: spec.id,
      scenario: spec.scenario,
      title: spec.title,
      windowBefore,
      windowAfter,
      expectedDelta: spec.expectedDelta,
      observedDelta,
      assertions,
      client: fault.client,
      lastErrorCode: observedLastErrorCode,
      lastOperationOutcomeCode: after.lastOperationOutcomeCode,
      evidenceBucketsCodes,
      mockRequestCount: mock.requestCount,
      sourceRefs: spec.sourceRefs,
      assertionPass,
      pass: assertionPass,
      negated: NEGATE.has(spec.id),
      expectedRed: spec.expectedRed ?? false,
      notes: spec.notes,
      failureDetails,
    };

    return { record, run: buildRunMeta() };
  } finally {
    if (child.exitCode === null) child.kill('SIGTERM');
    await new Promise((resolveWait) => setTimeout(resolveWait, 300));
    if (child.exitCode === null) child.kill('SIGKILL');
    await mock.close();
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  }

  function buildRunMeta(): ScenarioRun {
    return {
      bffPid: child.pid ?? null,
      bffPort,
      mockPort: mock.port,
      bootMs,
      mockRequests: mock.requestCount,
      startupFailure,
      bootLogs: bootLogs.slice(-40),
    };
  }
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

function gitHead(): { branch: string; head: string } {
  const branch = spawnSync('C:\\Program Files\\Git\\cmd\\git.exe', ['branch', '--show-current'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  }).stdout.trim();
  const head = spawnSync('C:\\Program Files\\Git\\cmd\\git.exe', ['rev-parse', 'HEAD'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  }).stdout.trim();
  return { branch, head };
}

async function main(): Promise<number> {
  const token = signDevJwt(['patient_profile:read']);
  const allRecords: CaseRecord[] = [];
  const scenarioRuns: ScenarioRun[] = [];
  const startupFailures: string[] = [];

  for (const spec of SCENARIOS) {
    if (ONLY.size > 0 && !ONLY.has(spec.id)) continue;
    const { record, run } = await runCase(spec, token);
    allRecords.push(record);
    scenarioRuns.push(run);
    if (run.startupFailure) startupFailures.push(`${spec.id}: ${run.startupFailure}`);
  }

  // 反转期望：negate 用例的 pass 取反（反向对照必须真红）
  for (const rec of allRecords) {
    if (rec.negated) rec.pass = !rec.assertionPass;
  }

  const passed = allRecords.filter((r) => r.pass).length;
  const failed = allRecords.length - passed;

  const evidence: Record<string, unknown> = {
    report: 'profile-transport-counters-r80',
    generatedAt: new Date().toISOString(),
    runner: {
      script: 'scripts/ci/profileTransportCountersE2E.ts',
      bun: process.version,
      platform: process.platform,
      repoRoot: REPO_ROOT,
    },
    git: gitHead(),
    topology: {
      bffProcess: `spawn(${process.execPath}, ['run', '${BFF_ENTRY}'])`,
      mockFhir: 'node:http loopback server（部分场景用裸 node:net socket 手写 HTTP 响应）；脚本内装配，随机端口',
      loopbackHosts: [LOOPBACK],
      externalRequests: 0,
      jlmedaiosConnections: 0,
      note: '所有 HTTP 目标均由脚本从 127.0.0.1 随机端口构造；DATABASE_URL 置空、审计后端内存、Redis/LLM/HIS 配置已摘除',
    },
    envContract: {
      readTimeoutEnv: 'PROFILE_READ_TIMEOUT_MS',
      sourceEnv: 'HEALTH_PROFILE_SOURCE',
      fhirBaseEnv: 'FHIR_GATEWAY_BASE_URL',
      fhirTokenEnv: 'FHIR_GATEWAY_TOKEN',
      maxBodyBytes: MAX_BODY_BYTES,
      maxPaginationHops: MAX_PAGINATION_HOPS,
    },
    scenarios: scenarioRuns.map((run, index) => ({
      scenario: SCENARIOS[index]?.scenario ?? `scenario-${index}`,
      caseId: SCENARIOS[index]?.id ?? null,
      bffPid: run.bffPid,
      bffPort: run.bffPort,
      mockPort: run.mockPort,
      bootMs: run.bootMs,
      mockRequests: run.mockRequests,
      startupFailure: run.startupFailure,
      bootLogs: sanitize(run.bootLogs),
    })),
    cases: allRecords,
    summary: {
      total: allRecords.length,
      passed,
      failed,
      expectedRedCases: allRecords.filter((r) => r.expectedRed).length,
      externalRequests: 0,
      jlmedaiosConnections: 0,
      startupFailures,
    },
  };

  // 内置反向对照：子进程以反转期望重跑 c-429，必须 exit≠0；主证据记录其实测红结果
  let negativeControl: Record<string, unknown> | null = null;
  if (!SELF_CHILD && !ONLY.has('c-429')) {
    const tmpJson = join(tmpdir(), `transport-e2e-neg-${Date.now()}.json`);
    const childRes = spawnSync(
      process.execPath,
      ['run', SCRIPT_PATH, '--negate=c-429', '--only=c-429', `--json=${tmpJson}`, '--self-child'],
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
      caseId: 'c-429',
      mode: 'expectation-reversed',
      expectedExitNonZero: true,
      observedExitCode: childRes.status,
      observedRed: childRes.status !== 0,
      childStderrTail: truncateLine(childRes.stderr ?? ''),
      case: negatedCase,
      note: '反转后期望 status429 增量为 0；真实 BFF 仍会把 status429 涨上来，断言按反转口径判红，exit≠0',
    };
  }
  evidence.negativeControl = negativeControl;
  mkdirSync(dirname(JSON_PATH), { recursive: true });
  writeFileSync(JSON_PATH, JSON.stringify(sanitize(evidence), null, 2), 'utf8');

  const suiteOk = failed === 0 && startupFailures.length === 0;
  const negativeOk = negativeControl === null || negativeControl.observedRed === true;
  const exitCode = suiteOk && negativeOk ? 0 : 1;

  console.log(`[transport-e2e] cases=${allRecords.length} passed=${passed} failed=${failed} exit=${exitCode}`);
  if (negativeControl) {
    console.log(
      `[transport-e2e] negative-control exit=${negativeControl.observedExitCode} observedRed=${negativeControl.observedRed}`,
    );
  }
  if (!suiteOk) {
    for (const rec of allRecords.filter((r) => !r.pass)) {
      console.error(`[transport-e2e] FAIL ${rec.id}: ${rec.failureDetails ?? ''}`);
    }
  }
  return exitCode;
}

main()
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    console.error('[transport-e2e] 未捕获异常:', error);
    process.exit(1);
  });
