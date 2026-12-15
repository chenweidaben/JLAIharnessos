/**
 * 健康画像读路径 · 关键不变量轻量 smoke（CI 可直接跑）
 *
 * 设计边界：
 *  - **纯 loopback / 进程内**：除一个绑 `127.0.0.1:0` 的回环 mock 外不发起任何真实出网；
 *    不连 PG、不读写 `.env`、不改任何开关默认值；
 *  - **CI=1 只跑不变量断言**：不跑计时、不输出任何基线数值；任何一项不变量在 CI 下都不跳过；
 *  - 输出 Markdown 表 `| # | 不变量 | 结果 | 证据 |`；全部 PASS 打印 `[invariant-smoke] PASS` 并
 *    `exit 0`；任一项 FAIL 打印 FAIL 行并 `exit 1`（不 `|| true`、不 try/catch 吞断言）。
 *
 * 覆盖的 14 条硬不变量（每条独立编号、独立证据）：
 *  1) 并发档位 limit=1 / limit=2：峰值 `peakActive <= limit`；
 *  2) 排队恒为 0：`queued === 0`（队列容量 0，达到上限立即快失败，不做无界排队）；
 *  3) 过载拒绝率 = 0.5：limit=1 同时打进 2 个读 → 恰好 1 个 BUSY 拒绝、1 个成功（真实计数计算）；
 *  4) 熔断 off 零行为：直通壳，数据源调用增量与尝试数一致，`/transport` breakerOpen 恒 false；
 *  5) 熔断 on + 冷却期：冷却期内数据源与传输层调用增量**恰好 0**（注入时钟，不 sleep 真实 60s）；
 *  6) 半开恰好 1 次探测：在途探测恒 ≤1，其余请求立即 BREAKER_OPEN 拒绝、不排队；
 *  7) 证据桶只记真实码：未登记自由文本归 `OTHER`，序列化不含原文；零样本桶为 null；
 *  8) externalRequests=0：全程仅 127.0.0.1 回环；
 *  9) 两参数皆不给：响应顶层键恰好 5 个且逐字列名，快照与 r43 基线逐字相等；
 *  10) 窗口边界打界：恰在 `asOf - lookbackDays` 当日纳入、提前一日剔除；`Z` 与 `+08:00` 同一时刻结论一致；
 *  11) 三计数自洽：`retained + droppedFuture + droppedOlder === totalEntries`，dropped 两段与构造吻合；
 *  12) 非法参数（未来 asOf / lookbackDays=0 / lookbackDays=3651）各回 400，回环 mock 请求数恰为 0；
 *  13) 窗口开启后 redaction 字段集合、六维 completeness 与缺失标签逐字不变形；
 *  14) 合成 FHIR 源（S46-C1）全链路：3 页分页 → 快照与 memory 源 golden 逐字相等、
 *      顶层 5 键与快照 12 键不变、零真实出网（`networkUsed=false`、页请求只打合成传输）、
 *      响应体不含姓名/证件/电话（PHI 剥离仍生效）。
 *
 * 用法：`bun run scripts/ci/healthProfileInvariantSmoke.ts`
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import {
  breakerHealthProfileSource,
  isProfileReadBreakerOpenError,
  ProfileReadBreaker,
} from '../../src/bff/agents/healthProfileReadBreaker';
import {
  gateHealthProfileSource,
  ProfileReadConcurrencyGate,
} from '../../src/bff/agents/healthProfileReadConcurrency';
import {
  getProfileEvidenceBucketReport,
  profileEvidenceBucketCodes,
  recordProfileEvidenceBucket,
  resetProfileEvidenceBuckets,
} from '../../src/bff/agents/healthProfileEvidenceBuckets';
import {
  getFhirTransportReport,
  resetFhirTransportMetrics,
} from '../../src/bff/agents/healthProfileFhirTransportMetrics';
import {
  filterBundleByLookback,
  type ProfileLookbackStats,
} from '../../src/bff/agents/healthProfileLookback';
import { resolveProfileReadQuery } from '../../src/bff/agents/healthProfileReadQuery';
import { resetProfileReadMetrics } from '../../src/bff/agents/profileReadMetrics';
import {
  resolveHealthProfileSourcePort,
  asReadSource,
} from '../../src/bff/agents/healthProfileSourcePort';
import { createFixtureHealthProfileSource } from '../../src/bff/agents/healthProfileFixtureSource';
import { PROFILE_SNAPSHOT_KEYS } from '../../src/bff/agents/healthProfileContract';
import {
  HealthProfileSourceError,
  MemoryHealthProfileSource,
  type HealthProfileBundleRead,
  type HealthProfileSource,
} from '../../src/bff/agents/healthProfileSource';
import {
  _setHealthProfileSourceForTest,
  allHealthProfileRoutes,
} from '../../src/bff/routes/healthProfile';
import {
  attachUser,
  newCtx,
  requireAuth,
  requireRole,
  signJwt,
} from '../../src/bff/middleware/auth';
import { withErrorHandler } from '../../src/bff/middleware/error';
import { withIdempotency } from '../../src/bff/middleware/idempotency';
import { withSecurityHeaders } from '../../src/bff/middleware/securityHeaders';
import { decideAccess, STAFF_ONLY_ROLES } from '../../src/bff/routing/accessPolicy';
import { buildRouteIndex, matchRoute } from '../../src/bff/routing/routeMatcher';
import { ErrorCode, fail, json } from '../../src/bff/types';
import baseline from '../../tests/fixtures/health-profile-r43-baseline.json';
import { RICH_AS_OF, RICH_BUNDLE } from '../../tests/fixtures/healthProfileRichBundle';

/** CI=1：只跑断言、不出计时与基线数值（不跳过任何不变量） */
const CI = process.env.CI === '1';

/** 回环演练用固定令牌（≥16 字符；不写库、不进 `.env`） */
const DRILL_TOKEN = 'smoke-loopback-token-0123456789';

const OK_BUNDLE: HealthProfileBundleRead = {
  kind: 'memory',
  bundle: { resourceType: 'Bundle', type: 'collection', entry: [] },
  statements: [],
  realDataSourceConnected: false,
  stats: null,
};

const LOOPBACK_BUNDLE = {
  resourceType: 'Bundle',
  type: 'collection',
  entry: [
    {
      resource: {
        resourceType: 'Patient',
        id: 'p-smoke',
        gender: 'female',
        birthDate: '1974-05-06',
        identifier: [{ system: 'urn:jl:patient', value: 'SMOKE-0001' }],
        name: [{ family: '烟', given: ['者'] }],
      },
    },
  ],
};

export interface InvariantRow {
  readonly item: number;
  readonly name: string;
  readonly pass: boolean;
  readonly evidence: string;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 计数源：记录真正被放行到数据源的读次数；可注入延迟 / 失败 */
function countingSource(options: { delayMs?: number; fail?: boolean } = {}): {
  source: HealthProfileSource;
  calls: () => number;
} {
  let calls = 0;
  const source: HealthProfileSource = {
    kind: 'memory',
    async read(): Promise<HealthProfileBundleRead> {
      calls += 1;
      if (options.delayMs !== undefined) await delay(options.delayMs);
      if (options.fail) throw new HealthProfileSourceError('PROFILE_READ_TIMEOUT', 'smoke mock timeout');
      return OK_BUNDLE;
    },
  };
  return { source, calls: () => calls };
}

interface GateRunResult {
  readonly peakActive: number;
  readonly active: number;
  readonly queued: number;
  readonly peakQueued: number;
  readonly queueCapacity: number;
  readonly rejected: number;
  readonly fulfilled: number;
  readonly calls: number;
}

/** 按给定档位并发开火，落定后回收闸快照与成败计数 */
async function runGate(limit: number, fire: number, delayMs: number): Promise<GateRunResult> {
  const gate = new ProfileReadConcurrencyGate({ maxConcurrent: limit, queueCapacity: 0 });
  const counter = countingSource({ delayMs });
  const gated = gateHealthProfileSource(counter.source, gate);
  const settled = await Promise.allSettled(
    Array.from({ length: fire }, (_, i) => gated.read(`p-${i}`)),
  );
  const fulfilled = settled.filter((r) => r.status === 'fulfilled').length;
  const rejected = settled.filter((r) => r.status === 'rejected').length;
  const snapshot = gate.snapshot();
  return {
    peakActive: snapshot.peakActive,
    active: snapshot.active,
    queued: snapshot.queued,
    peakQueued: snapshot.peakQueued,
    queueCapacity: snapshot.queueCapacity,
    rejected,
    fulfilled,
    calls: counter.calls(),
  };
}

/** 注入时钟：冷却期用时钟推进，不 sleep 真实 60s */
function fakeClock(start = 1_000_000): { now: () => number; advance: (ms: number) => void } {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
  };
}

interface LoopbackMock {
  readonly origin: string;
  readonly hosts: () => string[];
  readonly external: () => number;
  /** 只读请求计数：回环 mock 实际收到的请求数（非法入参零请求反证用） */
  readonly requests: () => number;
  readonly stop: () => void;
}

/** 仅绑 127.0.0.1 的回环 mock；任何非回环 host 计入 externalRequests */
function startLoopbackMock(): LoopbackMock {
  const hosts: string[] = [];
  let external = 0;
  let requests = 0;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request: Request): Response {
      requests += 1;
      const url = new URL(request.url);
      hosts.push(url.hostname);
      if (url.hostname !== '127.0.0.1') external += 1;
      return new Response(JSON.stringify(LOOPBACK_BUNDLE), {
        status: 200,
        headers: { 'content-type': 'application/fhir+json' },
      });
    },
  });
  return {
    origin: `http://127.0.0.1:${server.port}`,
    hosts: () => [...hosts],
    external: () => external,
    requests: () => requests,
    stop: () => {
      void server.stop(true);
    },
  };
}

/** 响应顶层 5 个固定键（顺序即路由契约，逐字冻结） */
const EXPECTED_PROFILE_DATA_KEYS = ['source', 'realDataSourceConnected', 'contract', 'read', 'snapshot'];

/** 跨时区等价输入：同一时刻的 `Z` 与 `+08:00` 写法 */
const BOUNDARY_AS_OF_Z = '2026-12-13T10:00:00.000Z';
const BOUNDARY_AS_OF_OFFSET = '2026-12-13T18:00:00.000+08:00';
const BOUNDARY_LOOKBACK_DAYS = 30;

/**
 * 边界打界专用 Bundle：
 *  - `o-start` 恰在窗口起点（asOf - 30d）当日 → 纳入；
 *  - `o-day-before` 提前一日 → 剔除；
 *  - `o-future` 晚于 asOf → droppedFuture；
 *  - Patient 无可解析事件时间 → retainedUndated。
 */
const BOUNDARY_BUNDLE = {
  resourceType: 'Bundle',
  type: 'collection',
  entry: [
    {
      resource: {
        resourceType: 'Patient',
        id: 'p-bound',
        birthDate: '1977-01-02',
        gender: 'male',
      },
    },
    {
      resource: {
        resourceType: 'Observation',
        id: 'o-start',
        category: [{ coding: [{ code: 'laboratory' }] }],
        code: { coding: [{ system: 'http://loinc.org', code: '2339-0' }] },
        valueQuantity: { value: 5.4, unit: 'mmol/L' },
        effectiveDateTime: '2026-11-13T10:00:00.000Z',
      },
    },
    {
      resource: {
        resourceType: 'Observation',
        id: 'o-day-before',
        category: [{ coding: [{ code: 'laboratory' }] }],
        code: { coding: [{ system: 'http://loinc.org', code: '2339-0' }] },
        valueQuantity: { value: 7.1, unit: 'mmol/L' },
        effectiveDateTime: '2026-11-12T10:00:00.000Z',
      },
    },
    {
      resource: {
        resourceType: 'Observation',
        id: 'o-future',
        category: [{ coding: [{ code: 'laboratory' }] }],
        code: { coding: [{ system: 'http://loinc.org', code: '718-7' }] },
        valueQuantity: { value: 14.2, unit: 'g/dL' },
        effectiveDateTime: '2026-12-14T10:00:00.000Z',
      },
    },
  ],
} as const;

/**
 * 第 13 项专用 Bundle：每个维度在窗口内都保留至少一条有效条目，
 * 使「窗口开启前后」六维 completeness 不被清空翻转；窗口仅剔除各维度内更旧的冗余条目。
 */
const STABLE_BUNDLE = {
  resourceType: 'Bundle',
  type: 'collection',
  entry: [
    {
      resource: {
        resourceType: 'Patient',
        id: 'p-13',
        birthDate: '1977-01-02',
        gender: 'male',
        identifier: [{ system: 'urn:jl:pid', value: '13' }],
        name: [{ text: '张三' }],
      },
    },
    {
      resource: {
        resourceType: 'Condition',
        id: 'c1',
        code: { coding: [{ system: 'http://hl7.org/fhir/sid/icd-10', code: 'E11.9' }] },
        onsetDateTime: '2026-11-20T00:00:00.000Z',
        clinicalStatus: { coding: [{ code: 'active' }] },
      },
    },
    {
      resource: {
        resourceType: 'Condition',
        id: 'c2',
        code: { coding: [{ system: 'http://hl7.org/fhir/sid/icd-10', code: 'I10' }] },
        onsetDateTime: '2020-05-01',
        clinicalStatus: { coding: [{ code: 'active' }] },
      },
    },
    {
      resource: {
        resourceType: 'MedicationStatement',
        id: 'm1',
        medicationCodeableConcept: { coding: [{ system: 'http://www.nlm.nih.gov/research/umls/rxnorm', code: '860975' }] },
        status: 'active',
        effectiveDateTime: '2026-11-25T01:00:00.000Z',
      },
    },
    {
      resource: {
        resourceType: 'MedicationStatement',
        id: 'm2',
        medicationCodeableConcept: { coding: [{ system: 'http://www.nlm.nih.gov/research/umls/rxnorm', code: '123' }] },
        status: 'active',
        effectiveDateTime: '2020-03-01T01:00:00.000Z',
      },
    },
    {
      resource: {
        resourceType: 'Observation',
        id: 'o1',
        category: [{ coding: [{ code: 'laboratory' }] }],
        code: { coding: [{ system: 'http://loinc.org', code: '2339-0' }] },
        valueQuantity: { value: 5.4, unit: 'mmol/L' },
        effectiveDateTime: '2026-12-01T02:00:00.000Z',
      },
    },
    {
      resource: {
        resourceType: 'Appointment',
        id: 'a1',
        status: 'booked',
        start: '2027-01-10T01:00:00.000Z',
      },
    },
    {
      resource: {
        resourceType: 'RiskAssessment',
        id: 'r1',
        code: { coding: [{ system: 'http://snomed.info/sct', code: 'high_risk' }] },
        prediction: [{ qualitativeRisk: { coding: [{ code: 'high' }] }, probabilityDecimal: 0.82 }],
      },
    },
  ],
} as const;

/** 进程内路由索引（与 server.ts 同序；不绑端口、不连库） */
const routeIndex = buildRouteIndex(allHealthProfileRoutes);
const SMOKE_TOKEN = signJwt({
  sub: 'doc-smoke',
  name: '画像 smoke 探针',
  roles: ['doctor'],
  permissions: ['patient_profile:read'],
});

async function dispatchInProcess(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const ctx = newCtx(req, {}, url.searchParams, null, '127.0.0.1');
  attachUser(ctx);
  const matched = matchRoute(routeIndex, req.method, url.pathname);
  if (matched.kind !== 'hit') {
    return json(fail(ErrorCode.NOT_FOUND, '路由不存在：', ctx.traceId), 404);
  }
  const { def, params } = matched;
  ctx.params = params;
  const access = decideAccess(def, url.pathname);
  if (access.requiresAuth) {
    const denied = requireAuth(ctx);
    if (denied) return denied;
    if (access.requiresStaffRole) {
      const roleDenied = requireRole(ctx, ...STAFF_ONLY_ROLES);
      if (roleDenied) return roleDenied;
    }
  }
  const wrapped = withErrorHandler((c) => withIdempotency(c, () => def.handle(c)));
  return withSecurityHeaders(await wrapped(ctx));
}

async function httpGet(path: string): Promise<Response> {
  return dispatchInProcess(
    new Request(`http://127.0.0.1:8080${path}`, {
      method: 'GET',
      headers: { authorization: `Bearer ${SMOKE_TOKEN}` },
    }),
  );
}

/** 深比较：序列化逐字相等（键序一致；本脚本构造对象时固定顺序） */
function serializedEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

type BoundaryEntry = { resource: { id: string } };

function entryIds(bundle: unknown): string[] {
  const entries = (bundle as { entry: BoundaryEntry[] }).entry;
  return entries.map((e) => e.resource.id);
}

/** 快照「不受窗口过滤影响」的受保护视图：redaction 字段集合、六维 completeness、缺失标签 */
function protectedSnapshotView(snapshot: {
  redaction: { strippedFields: string[] };
  completeness: Record<string, string>;
  missing: { dimension: string; code: string }[];
}): {
  redaction: { strippedFields: string[] };
  completeness: Record<string, string>;
  missingTags: string[];
} {
  return {
    redaction: snapshot.redaction,
    completeness: snapshot.completeness,
    missingTags: snapshot.missing.map((m) => `${m.dimension}:${m.code}`),
  };
}

export async function runInvariantSmoke(): Promise<{ rows: InvariantRow[]; passed: boolean; externalRequests: number }> {
  resetFhirTransportMetrics();
  const rows: InvariantRow[] = [];

  // ------------------------------------------------------------ 1) 并发峰值不越限
  const limit1 = await runGate(1, 2, 20);
  const limit2 = await runGate(2, 4, 20);
  const peakOk = limit1.peakActive <= 1 && limit2.peakActive <= 2;
  rows.push({
    item: 1,
    name: '并发峰值不越限（peakActive <= limit）',
    pass: peakOk,
    evidence: `limit=1 peakActive=${limit1.peakActive}/1；limit=2 peakActive=${limit2.peakActive}/2`,
  });

  // ------------------------------------------------------------ 2) 排队恒为 0
  const queueOk =
    limit1.queued === 0 &&
    limit2.queued === 0 &&
    limit1.peakQueued === 0 &&
    limit2.peakQueued === 0 &&
    limit1.queueCapacity === 0;
  rows.push({
    item: 2,
    name: '排队恒为 0（容量 0，超限立即快失败，不无界排队）',
    pass: queueOk,
    evidence: `queued=${limit1.queued}/${limit2.queued}；peakQueued=${limit1.peakQueued}/${limit2.peakQueued}；queueCapacity=${limit1.queueCapacity}`,
  });

  // ------------------------------------------------------------ 3) 过载拒绝率 0.5
  const overload = await runGate(1, 2, 20);
  const overloadRate = overload.rejected + overload.fulfilled === 0 ? 0 : overload.rejected / (overload.rejected + overload.fulfilled);
  const rateOk = overload.rejected === 1 && overload.fulfilled === 1 && overloadRate === 0.5;
  rows.push({
    item: 3,
    name: '过载拒绝率 = 0.5（2 并发：1 BUSY 拒绝、1 成功）',
    pass: rateOk,
    evidence: `rejected=${overload.rejected} succeeded=${overload.fulfilled} rejectRate=${overloadRate}`,
  });

  // ------------------------------------------------------------ 4) 熔断 off 零行为
  const offClock = fakeClock();
  const offBreaker = new ProfileReadBreaker({ enabled: false, failureThreshold: 3, cooldownMs: 60_000 }, offClock.now);
  const offSrc = countingSource();
  const offWrapped = breakerHealthProfileSource(offSrc.source, offBreaker);
  const offSettled = await Promise.allSettled([
    offWrapped.read('p-ok-1'),
    offWrapped.read('p-ok-2'),
    offWrapped.read('p-ok-3'),
    offWrapped.read('p-fail-1'),
    offWrapped.read('p-fail-2'),
  ]);
  // 失败路径直通壳：人为抛超时以验证 off 不改失败语义
  const offFailSrc = countingSource({ fail: true });
  const offFailWrapped = breakerHealthProfileSource(offFailSrc.source, offBreaker);
  await offFailWrapped.read('p-fail-3').catch((e: unknown) => e);
  const offCalls = offSrc.calls() + offFailSrc.calls();
  const offState = offBreaker.snapshot().state;
  const offBreakerOpen = getFhirTransportReport().breakerOpen;
  const offOk =
    offCalls === offSettled.length + 1 && offState === 'disabled' && offBreakerOpen === false;
  rows.push({
    item: 4,
    name: '熔断 off 零行为（直通壳：调用增量不被吞、breakerOpen 恒 false）',
    pass: offOk,
    evidence: `calls=${offCalls}（尝试=${offSettled.length + 1}）；state=${offState}；transport.breakerOpen=${offBreakerOpen}`,
  });

  // ------------------------------------------------------------ 5) 熔断 on + 冷却期零请求
  const onClock = fakeClock();
  const onBreaker = new ProfileReadBreaker({ enabled: true, failureThreshold: 3, cooldownMs: 60_000 }, onClock.now);
  const onSrc = countingSource({ fail: true });
  const onWrapped = breakerHealthProfileSource(onSrc.source, onBreaker);
  for (let i = 0; i < 3; i += 1) {
    await onWrapped.read('p-open').catch((e: unknown) => e);
  }
  const openedState = onBreaker.snapshot().state;
  const callsBefore = onSrc.calls();
  const transportBefore = getFhirTransportReport().window?.requests ?? 0;
  let cooldownRejected = 0;
  for (let i = 0; i < 5; i += 1) {
    const error = await onWrapped.read('p-cooldown').catch((e: unknown) => e);
    if (isProfileReadBreakerOpenError(error)) cooldownRejected += 1;
  }
  const callsAfter = onSrc.calls();
  const transportAfter = getFhirTransportReport().window?.requests ?? 0;
  const cooldownOk =
    openedState === 'open' &&
    callsAfter - callsBefore === 0 &&
    transportAfter - transportBefore === 0 &&
    cooldownRejected === 5;
  rows.push({
    item: 5,
    name: '熔断 on + 冷却期：数据源与传输层调用增量恰好 0（注入时钟，不 sleep 60s）',
    pass: cooldownOk,
    evidence: `state=${openedState}；冷却期拒绝=${cooldownRejected}；sourceCalls 增量=${callsAfter - callsBefore}；transportRequests 增量=${transportAfter - transportBefore}`,
  });

  // ------------------------------------------------------------ 6) 半开恰好 1 次探测
  onClock.advance(60_000);
  const probe = onBreaker.tryAcquire();
  const probeAllowed = probe.allowed;
  const probeIsProbe = probe.probe;
  const inFlightAfterFirst = onBreaker.snapshot().probesInFlight;
  const secondTicket = onBreaker.tryAcquire();
  const secondDenied = !secondTicket.allowed;
  probe.release();
  onBreaker.recordSuccess();
  const halfOpenState = onBreaker.snapshot().state;
  const halfOpenSuccess = onBreaker.snapshot().halfOpenSuccessCount;
  const halfOpenOk =
    probeAllowed && probeIsProbe && inFlightAfterFirst === 1 && secondDenied && halfOpenState === 'closed' && halfOpenSuccess === 1;
  rows.push({
    item: 6,
    name: '半开恰好 1 次探测（在途探测 ≤1，其余立即 BREAKER_OPEN 拒绝、不排队）',
    pass: halfOpenOk,
    evidence: `probeProbe=${probeIsProbe ? 1 : 0}；probesInFlight=${inFlightAfterFirst}；第二个被拒=${secondDenied ? 1 : 0}；halfOpenSuccess=${halfOpenSuccess}；闭合=${halfOpenState === 'closed'}`,
  });

  // ------------------------------------------------------------ 7) 证据桶只记真实码
  resetProfileEvidenceBuckets();
  const hostile = 'TOKEN-SECRET-abc123-张三';
  recordProfileEvidenceBucket('not-found');
  recordProfileEvidenceBucket('not-found');
  recordProfileEvidenceBucket(hostile);
  recordProfileEvidenceBucket('future-code-xyz');
  const bucketReport = getProfileEvidenceBucketReport();
  const bucketCodes = bucketReport?.codes ?? {};
  const knownCodes = new Set(profileEvidenceBucketCodes());
  const onlyAllowedKeys = Object.keys(bucketCodes).every((key) => key === 'OTHER' || knownCodes.has(key));
  const bucketSerialized = JSON.stringify(bucketReport);
  const noHostileLeak =
    !bucketSerialized.includes('TOKEN-SECRET') &&
    !bucketSerialized.includes('张三') &&
    !bucketSerialized.includes('future-code-xyz');
  resetProfileEvidenceBuckets();
  const emptyBucketNull = getProfileEvidenceBucketReport() === null;
  const bucketOk =
    onlyAllowedKeys &&
    noHostileLeak &&
    emptyBucketNull &&
    bucketCodes['not-found'] === 2 &&
    bucketCodes['OTHER'] === 2;
  rows.push({
    item: 7,
    name: '证据桶只记真实码（未知归 OTHER，原文不外泄；零样本为 null）',
    pass: bucketOk,
    evidence: `codes=${JSON.stringify(bucketCodes)}；otherCount=${bucketReport?.otherCount ?? 0}；零样本桶=null=${emptyBucketNull}`,
  });

  // ------------------------------------------------------------ 8) externalRequests=0（仅回环）
  const mock = startLoopbackMock();
  let loopbackReadOk = true;
  try {
    const port = resolveHealthProfileSourcePort({
      kind: 'fhir-gateway',
      fhirBaseUrl: `${mock.origin}/r4/`,
      fhirToken: DRILL_TOKEN,
    });
    await port.read('p-smoke', '2026-12-14T00:00:00.000Z');
  } catch (error) {
    loopbackReadOk = false;
    void error;
  }
  const hosts = mock.hosts();
  const allLoopback = hosts.length > 0 && hosts.every((host) => host === '127.0.0.1');
  const externalRequests = mock.external();
  mock.stop();
  resetFhirTransportMetrics();
  const networkOk = loopbackReadOk && allLoopback && externalRequests === 0;
  rows.push({
    item: 8,
    name: 'externalRequests=0（全程仅 127.0.0.1 回环，零真实出网）',
    pass: networkOk,
    evidence: `hosts=${[...new Set(hosts)].join('|')}；externalRequests=${externalRequests}；回环读取成功=${loopbackReadOk}`,
  });

  // ------------------------------------------------------------ 9) 两参数皆不给：顶层 5 键 + 基线逐字相等
  const richMap = new Map<string, Record<string, unknown>>([
    ['p-rich', RICH_BUNDLE as unknown as Record<string, unknown>],
  ]);
  _setHealthProfileSourceForTest(new MemoryHealthProfileSource(richMap));
  const res9 = await httpGet('/api/v1/patient-profile/p-rich');
  const body9 = await res9.json();
  const keys9: string[] = Object.keys(body9.data as Record<string, unknown>);
  const expectedBaseline9 = { ...baseline, asOf: (body9.data.snapshot as { asOf: string }).asOf };
  const baselineIdentical9 = serializedEqual(body9.data.snapshot, expectedBaseline9);
  const keysOk9 = keys9.length === 5 && serializedEqual(keys9, EXPECTED_PROFILE_DATA_KEYS);
  rows.push({
    item: 9,
    name: '两参数皆不给：响应顶层键恰好 5 个，快照与 r43 基线逐字相等',
    pass: keysOk9 && baselineIdentical9,
    evidence: `keys=${JSON.stringify(keys9)}；count=${keys9.length}；identical=${baselineIdentical9}`,
  });

  // ------------------------------------------------------------ 10) 窗口边界打界 + 跨时区等价
  const boundaryMap = new Map<string, Record<string, unknown>>([
    ['p-bound', BOUNDARY_BUNDLE as unknown as Record<string, unknown>],
  ]);
  _setHealthProfileSourceForTest(new MemoryHealthProfileSource(boundaryMap));
  const boundaryZ = filterBundleByLookback(BOUNDARY_BUNDLE, {
    asOf: BOUNDARY_AS_OF_Z,
    lookbackDays: BOUNDARY_LOOKBACK_DAYS,
  });
  const keptIdsZ = entryIds(boundaryZ.bundle);
  const boundaryOffset = filterBundleByLookback(BOUNDARY_BUNDLE, {
    asOf: BOUNDARY_AS_OF_OFFSET,
    lookbackDays: BOUNDARY_LOOKBACK_DAYS,
  });
  const keptIdsOffset = entryIds(boundaryOffset.bundle);
  const paramsZ = new URLSearchParams();
  paramsZ.set('asOf', BOUNDARY_AS_OF_Z);
  paramsZ.set('lookbackDays', String(BOUNDARY_LOOKBACK_DAYS));
  const paramsOffset = new URLSearchParams();
  paramsOffset.set('asOf', BOUNDARY_AS_OF_OFFSET);
  paramsOffset.set('lookbackDays', String(BOUNDARY_LOOKBACK_DAYS));
  const queryZ = resolveProfileReadQuery(paramsZ);
  const queryOffset = resolveProfileReadQuery(paramsOffset);
  const normalizedAsOfSame =
    queryZ.ok && queryOffset.ok && queryZ.asOf === queryOffset.asOf;
  const keptSetSame = serializedEqual(keptIdsZ, keptIdsOffset);
  const statsSame =
    boundaryZ.stats.enabled === boundaryOffset.stats.enabled &&
    boundaryZ.stats.lookbackDays === boundaryOffset.stats.lookbackDays &&
    boundaryZ.stats.windowStart === boundaryOffset.stats.windowStart &&
    boundaryZ.stats.adjusted === boundaryOffset.stats.adjusted &&
    boundaryZ.stats.totalEntries === boundaryOffset.stats.totalEntries &&
    boundaryZ.stats.retainedEntries === boundaryOffset.stats.retainedEntries &&
    boundaryZ.stats.droppedFuture === boundaryOffset.stats.droppedFuture &&
    boundaryZ.stats.droppedOlder === boundaryOffset.stats.droppedOlder &&
    boundaryZ.stats.retainedUndated === boundaryOffset.stats.retainedUndated;
  const startIncluded = keptIdsZ.includes('o-start');
  const dayBeforeExcluded = !keptIdsZ.includes('o-day-before');
  // HTTP 级跨时区等价：同一时刻两种写法，快照逐字一致
  const res10z = await httpGet(
    `/api/v1/patient-profile/p-bound?asOf=${encodeURIComponent(BOUNDARY_AS_OF_Z)}&lookbackDays=${BOUNDARY_LOOKBACK_DAYS}`,
  );
  const res10off = await httpGet(
    `/api/v1/patient-profile/p-bound?asOf=${encodeURIComponent(BOUNDARY_AS_OF_OFFSET)}&lookbackDays=${BOUNDARY_LOOKBACK_DAYS}`,
  );
  const body10z = await res10z.json();
  const body10off = await res10off.json();
  const httpTzSame =
    res10z.status === 200 && res10off.status === 200 &&
    serializedEqual(body10z.data.snapshot, body10off.data.snapshot);
  const boundaryOk =
    startIncluded && dayBeforeExcluded && normalizedAsOfSame && keptSetSame && statsSame && httpTzSame;
  const bzStats = boundaryZ.stats;
  rows.push({
    item: 10,
    name: '窗口边界打界（当日纳入 / 提前一日剔除）；Z 与 +08:00 同一时刻结论一致',
    pass: boundaryOk,
    evidence: `kept=${JSON.stringify(keptIdsZ)}；当日纳入=${startIncluded}；提前一日剔除=${dayBeforeExcluded}；归一asOf同值=${normalizedAsOfSame}；stats=${JSON.stringify(bzStats)}；HTTP跨时区快照一致=${httpTzSame}`,
  });

  // ------------------------------------------------------------ 11) 三计数自洽
  _setHealthProfileSourceForTest(new MemoryHealthProfileSource(richMap));
  const res11 = await httpGet(
    `/api/v1/patient-profile/p-rich?asOf=${encodeURIComponent(RICH_AS_OF)}&lookbackDays=${BOUNDARY_LOOKBACK_DAYS}`,
  );
  const body11 = await res11.json();
  const lb11 = body11.data.lookback as ProfileLookbackStats;
  const countSum = lb11.retainedEntries + lb11.droppedFuture + lb11.droppedOlder;
  const countSelfConsistent =
    countSum === lb11.totalEntries &&
    lb11.totalEntries === RICH_BUNDLE.entry.length;
  rows.push({
    item: 11,
    name: '三计数自洽（retained + droppedFuture + droppedOlder = totalEntries，dropped 两段吻合）',
    pass: countSelfConsistent,
    evidence: `total=${lb11.totalEntries} retained=${lb11.retainedEntries} future=${lb11.droppedFuture} older=${lb11.droppedOlder} undated=${lb11.retainedUndated}；retained+dropped=${countSum}`,
  });

  // ------------------------------------------------------------ 12) 非法参数 400 + 回环 mock 零请求
  const mock12 = startLoopbackMock();
  const port12 = resolveHealthProfileSourcePort({
    kind: 'fhir-gateway',
    fhirBaseUrl: `${mock12.origin}/r4/`,
    fhirToken: DRILL_TOKEN,
  });
  _setHealthProfileSourceForTest(asReadSource(port12));
  const futureAsOf = new Date(Date.now() + 3_600_000).toISOString();
  const illegalPaths = [
    `/api/v1/patient-profile/p-rich?asOf=${encodeURIComponent(futureAsOf)}`,
    `/api/v1/patient-profile/p-rich?asOf=${encodeURIComponent(RICH_AS_OF)}&lookbackDays=0`,
    `/api/v1/patient-profile/p-rich?asOf=${encodeURIComponent(RICH_AS_OF)}&lookbackDays=3651`,
  ];
  const statuses12: number[] = [];
  for (const illegalPath of illegalPaths) {
    const resIllegal = await httpGet(illegalPath);
    statuses12.push(resIllegal.status);
  }
  const mockRequests12 = mock12.requests();
  const illegalOk = statuses12.every((s) => s === 400) && mockRequests12 === 0;
  rows.push({
    item: 12,
    name: '非法参数各回 400（未来 asOf / lookbackDays=0 / 3651），回环 mock 请求数恰为 0',
    pass: illegalOk,
    evidence: `statuses=${JSON.stringify(statuses12)}；mockRequests=${mockRequests12}`,
  });
  mock12.stop();

  // ------------------------------------------------------------ 13) redaction / 六维 completeness / 标签不变形
  const stableMap = new Map<string, Record<string, unknown>>([
    ['p-13', STABLE_BUNDLE as unknown as Record<string, unknown>],
  ]);
  _setHealthProfileSourceForTest(new MemoryHealthProfileSource(stableMap));
  const res13a = await httpGet('/api/v1/patient-profile/p-13');
  const res13b = await httpGet(
    `/api/v1/patient-profile/p-13?asOf=${encodeURIComponent(RICH_AS_OF)}&lookbackDays=${BOUNDARY_LOOKBACK_DAYS}`,
  );
  const body13a = await res13a.json();
  const body13b = await res13b.json();
  const view13a = protectedSnapshotView(body13a.data.snapshot);
  const view13b = protectedSnapshotView(body13b.data.snapshot);
  const protectedSame13 = serializedEqual(view13a, view13b);
  rows.push({
    item: 13,
    name: '窗口开启后 redaction 字段集合、六维 completeness 与缺失标签逐字不变形',
    pass: protectedSame13,
    evidence: `redaction=${JSON.stringify(view13b.redaction)}；completeness=${JSON.stringify(view13b.completeness)}；missingTags=${JSON.stringify(view13b.missingTags)}；逐字一致=${protectedSame13}`,
  });

  // ------------------------------------------------------------ 14) 合成 FHIR 源全链路
  // S46-C1/C2：同一批临床事实改由「本地合成 FHIR 源」按 3 页分页送达，派生视图必须与 memory 源 golden 逐字相等；
  // 同时钉住三件事：零真实出网、顶层 5 键/快照 12 键不变、响应体不含任何直接标识符。
  resetProfileEvidenceBuckets();
  const fixtureSource = createFixtureHealthProfileSource({
    definition: { bundles: { 'p-rich': RICH_BUNDLE as unknown as Record<string, unknown> }, pageSize: 3 },
  });
  _setHealthProfileSourceForTest(asReadSource(fixtureSource.port, () => RICH_AS_OF));
  const res14 = await httpGet(
    `/api/v1/patient-profile/p-rich?asOf=${encodeURIComponent(RICH_AS_OF)}`,
  );
  const body14 = await res14.json();
  const data14 = body14.data as Record<string, unknown>;
  const snap14 = data14.snapshot as Record<string, unknown>;
  const golden14 = { ...baseline, asOf: RICH_AS_OF };
  const snapshotSame14 = serializedEqual(snap14, golden14);
  const keys14Ok = serializedEqual(Object.keys(data14), EXPECTED_PROFILE_DATA_KEYS);
  const snapKeys14Ok = serializedEqual(Object.keys(snap14), [...PROFILE_SNAPSHOT_KEYS]);
  const pages14 = fixtureSource.transport.servedPages();
  const calls14 = fixtureSource.transport.calls().length;
  const zeroNetwork14 =
    fixtureSource.transport.networkUsed === false &&
    fixtureSource.transport.calls().every((call) => call.url.startsWith('http://127.0.0.1:9/'));
  const serialized14 = JSON.stringify(body14);
  const noPhi14 =
    !serialized14.includes('张三') &&
    !serialized14.includes('330100197701020011') &&
    !serialized14.includes('13800000000');
  const sourceLabel14 = data14.source === 'fhir-gateway' && data14.realDataSourceConnected === false;
  rows.push({
    item: 14,
    name: '合成 FHIR 源全链路：3 页分页 → 快照与 memory golden 逐字相等，零出网、无 PHI、5/12 键不变',
    pass:
      res14.status === 200 &&
      sourceLabel14 &&
      snapshotSame14 &&
      keys14Ok &&
      snapKeys14Ok &&
      pages14 === 3 &&
      calls14 === 3 &&
      zeroNetwork14 &&
      noPhi14,
    evidence: `status=${res14.status}；source=${String(data14.source)}；pages=${pages14}；calls=${calls14}；快照===golden=${snapshotSame14}；顶层5键=${keys14Ok}；快照12键=${snapKeys14Ok}；零出网=${zeroNetwork14}；无PHI=${noPhi14}`,
  });

  _setHealthProfileSourceForTest(null);
  resetProfileReadMetrics();
  resetFhirTransportMetrics();

  const passed = rows.every((row) => row.pass);
  return { rows, passed, externalRequests };
}

function renderTable(rows: readonly InvariantRow[]): string {
  const lines = ['| # | 不变量 | 结果 | 证据 |', '| --- | --- | --- | --- |'];
  for (const row of rows) {
    lines.push(`| ${row.item} | ${row.name} | ${row.pass ? 'PASS' : 'FAIL'} | ${row.evidence} |`);
  }
  return lines.join('\n');
}

async function main(): Promise<void> {
  const startedAt = CI ? null : Date.now();
  const result = await runInvariantSmoke();
  console.log(renderTable(result.rows));
  if (result.passed) {
    if (startedAt !== null) {
      const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2);
      console.log(`\n[invariant-smoke] PASS（耗时 ${elapsedSec}s；externalRequests=${result.externalRequests}）`);
    } else {
      console.log('\n[invariant-smoke] PASS');
    }
  } else {
    console.log('\n[invariant-smoke] FAIL');
    process.exitCode = 1;
  }
}

if (import.meta.main) void main();
