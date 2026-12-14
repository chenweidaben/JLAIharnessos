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
 * 覆盖的 8 条硬不变量（每条独立编号、独立证据）：
 *  1) 并发档位 limit=1 / limit=2：峰值 `peakActive <= limit`；
 *  2) 排队恒为 0：`queued === 0`（队列容量 0，达到上限立即快失败，不做无界排队）；
 *  3) 过载拒绝率 = 0.5：limit=1 同时打进 2 个读 → 恰好 1 个 BUSY 拒绝、1 个成功（真实计数计算）；
 *  4) 熔断 off 零行为：直通壳，数据源调用增量与尝试数一致，`/transport` breakerOpen 恒 false；
 *  5) 熔断 on + 冷却期：冷却期内数据源与传输层调用增量**恰好 0**（注入时钟，不 sleep 真实 60s）；
 *  6) 半开恰好 1 次探测：在途探测恒 ≤1，其余请求立即 BREAKER_OPEN 拒绝、不排队；
 *  7) 证据桶只记真实码：未登记自由文本归 `OTHER`，序列化不含原文；零样本桶为 null；
 *  8) externalRequests=0：全程仅 127.0.0.1 回环。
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
import { resolveHealthProfileSourcePort } from '../../src/bff/agents/healthProfileSourcePort';
import {
  HealthProfileSourceError,
  type HealthProfileBundleRead,
  type HealthProfileSource,
} from '../../src/bff/agents/healthProfileSource';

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
  readonly stop: () => void;
}

/** 仅绑 127.0.0.1 的回环 mock；任何非回环 host 计入 externalRequests */
function startLoopbackMock(): LoopbackMock {
  const hosts: string[] = [];
  let external = 0;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request: Request): Response {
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
    stop: () => {
      void server.stop(true);
    },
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
