/**
 * S38-C1 画像读路径「并发闸 + 熔断」联合压测：loopback 阶梯 + 基线 + 阈值
 *
 * 为什么：S36 的并发闸与 S37 的熔断各自有单测，但**两者叠在一起**才决定灰度前的真实可靠性：
 *  - 闸先在内层限流（超限 `[BUSY]` 快失败），熔断在外层汇总可用性失败；
 *  - 闸必须证明「峰值在途不超上限、等待队列恒 0（不产生延迟尾巴）」；
 *  - 熔断必须证明「冷却期零请求（requests 不增长）、半开恰好 1 次探测、成功后闭合」。
 *
 * 做法：起 127.0.0.1:0 的 mock FHIR 网关（`/Patient/p-ok/$everything` 约 2ms 返回小 bundle，
 * `/Patient/p-fail/$everything` 返回 503 触发熔断），对每个（并发上限 × 熔断开关）组合
 * 新建一套「熔断外层 + 闸内层」的装配，跑并发阶梯 1/2/4/8。
 *
 * 与真实网络的边界：只打 loopback，**零出网**（mock 由本脚本自己 `Bun.serve` 提供，用完即停）。
 *
 * 用法：
 *   bun run scripts/perf/healthProfileConcurrencyBench.ts            # 只打印本机实测
 *   bun run scripts/perf/healthProfileConcurrencyBench.ts --write    # 写入基线（仅基线机）
 *   bun run scripts/perf/healthProfileConcurrencyBench.ts --assert   # 与基线比对，超阈值退出码非 0
 *   CI=1 bun run … --assert                                          # CI：跳过计时比对，schema/平台/不变量照常
 *
 * 阈值口径与依据写在 `reports/perf/health-profile-concurrency-baseline.md`；变动阈值必须改依据。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { buildHealthProfile } from '../../src/bff/agents/healthProfile.js';
import {
  breakerHealthProfileSourcePort,
  isProfileReadBreakerOpenError,
  ProfileReadBreaker,
} from '../../src/bff/agents/healthProfileReadBreaker.js';
import { gateHealthProfileSourcePort, isProfileReadBusyError, ProfileReadConcurrencyGate } from '../../src/bff/agents/healthProfileReadConcurrency.js';
import { FhirGatewayHealthProfileSource } from '../../src/bff/agents/healthProfileSourcePort.js';
import { RICH_BUNDLE } from '../../tests/fixtures/healthProfileRichBundle.js';
import {
  currentPlatform,
  PLATFORM_FIELDS,
  percentile,
  regressionLimit,
  type PlatformInfo,
} from './healthProfileBuildBench.js';

export const BASELINE_PATH = 'reports/perf/health-profile-concurrency-baseline.json';
export const BASELINE_VERSION = 's38-v1';
export const RATIONALE_FILE = 'reports/perf/health-profile-concurrency-baseline.md';

/** 并发阶梯（全部 ≤ PROFILE_READ_CONCURRENCY_HARD_MAX=8，越界配置会被钳回默认） */
export const CONCURRENCY_LADDER = [1, 2, 4, 8] as const;
export const BREAKER_MODES = ['off', 'on'] as const;
export type BreakerMode = (typeof BREAKER_MODES)[number];

/** 每组的批量节数：热身与测量的批量数都跟着上限走，保证「同一工作量」跨机器可比 */
export const BENCH_BATCHES = { warmup: 2, measure: 6 } as const;

/** mock 网关单次响应延迟（ms）：只用来让并发真实重叠，不参与阈值 */
export const MOCK_LATENCY_MS = 2;

/** 熔断压测参数：阈值 3 / 冷却 60s（时钟注入，冷却期用「跳时钟」推进） */
export const BREAKER_BENCH = { failureThreshold: 3, cooldownMs: 60_000 } as const;

/** 过载突发倍数：一次同步发起 `limit × 2` 个读，容量 0 的闸必然拒绝其中 `limit` 个（确定性） */
export const OVERLOAD_BURST_FACTOR = 2;
export const OVERLOAD_REJECTED_RATE = 0.5;

/** 吞吐下限：允许等比 3× 变慢（与延迟阈值同一把尺子） */
export function throughputFloor(basePerSec: number, factor: number): number {
  return Number((basePerSec / factor).toFixed(2));
}

export interface GroupTiming {
  /** 并发上限 */
  limit: number;
  batches: number;
  /** 成功读样本数 */
  samples: number;
  p50ms: number;
  p95ms: number;
  minMs: number;
  maxMs: number;
}

export interface GroupResult extends GroupTiming {
  key: string;
  mode: BreakerMode;
  /** 成功读/秒（测量段，不含过载突发与熔断脚本段） */
  throughputPerSec: number;
  /** 过载突发：发起数 / 成功 / BUSY 拒绝数 / 拒绝率 */
  overloadRequested: number;
  overloadBusyRejected: number;
  overloadBusyRejectedRate: number;
  /** 闸不变量（脚本结束时快照） */
  gate: {
    maxConcurrent: number;
    queueCapacity: number;
    peakActive: number;
    queued: number;
    peakQueued: number;
    rejected: number;
    completed: number;
  };
  /** 熔断脚本段（仅 mode=on 有效，off 全 0） */
  breaker: {
    triggeredAtRequests: number;
    breakerOpenCount: number;
    halfOpenSuccessCount: number;
    cooldownRequestsDelta: number;
    cooldownRejected: number;
    openAfterTrigger: boolean;
    closedAfterProbe: boolean;
  };
  /** mock 网关收到的请求数（含熔断脚本段） */
  mockRequests: number;
}

export interface BenchReport {
  version: string;
  capturedAt: string;
  platform: PlatformInfo;
  runner: string;
  ladder: readonly number[];
  breakerModes: readonly BreakerMode[];
  budget: typeof BENCH_BATCHES;
  mockLatencyMs: number;
  breakerConfig: typeof BREAKER_BENCH;
  groups: GroupResult[];
  regression: { factor: number; minSlackMs: number; rateSlack: number; rationaleFile: string };
}

export interface BaselineFile extends BenchReport {
  thresholdBasis: string;
}

/** 并发基线文件顶层键（schema 棘轮：多/少一键即漂移） */
export const CONCURRENCY_SCHEMA_KEYS = [
  'version',
  'capturedAt',
  'platform',
  'runner',
  'ladder',
  'breakerModes',
  'budget',
  'mockLatencyMs',
  'breakerConfig',
  'groups',
  'regression',
  'thresholdBasis',
] as const;

export const MIN_SLACK_MS = 1;
export const RATE_SLACK = 0.05;

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

export function groupKey(mode: BreakerMode, limit: number): string {
  return `${mode}-c${limit}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** 基线文件 schema 棘轮：键集合 / version / capturedAt / 平台七字段 / 阶梯与模式清单 / 组结构 */
export function assertConcurrencyBaselineShape(value: unknown): asserts value is BaselineFile {
  const problems: string[] = [];
  if (!isRecord(value)) throw new Error('[perf-c] 基线文件不是 JSON 对象');
  const actualKeys = Object.keys(value).sort();
  const expectedKeys = [...CONCURRENCY_SCHEMA_KEYS].sort();
  if (actualKeys.join(',') !== expectedKeys.join(',')) {
    problems.push(`顶层键漂移：实际 [${actualKeys.join(', ')}]，期望 [${expectedKeys.join(', ')}]`);
  }
  if (value.version !== BASELINE_VERSION) problems.push(`version=${String(value.version)}，期望 ${BASELINE_VERSION}`);
  if (typeof value.capturedAt !== 'string' || !ISO_UTC.test(value.capturedAt) || Number.isNaN(Date.parse(value.capturedAt))) {
    problems.push('capturedAt 必须是可解析的 ISO-8601 UTC（如 2026-12-14T09:00:00.000Z）');
  }
  if (!isRecord(value.platform)) {
    problems.push('platform 缺失或不是对象');
  } else {
    for (const field of PLATFORM_FIELDS) if (!(field in value.platform)) problems.push(`platform.${field} 缺失`);
  }
  if (JSON.stringify(value.ladder) !== JSON.stringify(CONCURRENCY_LADDER)) problems.push(`ladder 必须等于 ${JSON.stringify(CONCURRENCY_LADDER)}`);
  if (JSON.stringify(value.breakerModes) !== JSON.stringify(BREAKER_MODES)) problems.push(`breakerModes 必须等于 ${JSON.stringify(BREAKER_MODES)}`);
  if (JSON.stringify(value.budget) !== JSON.stringify(BENCH_BATCHES)) problems.push(`budget 必须等于 ${JSON.stringify(BENCH_BATCHES)}`);
  if (!isRecord(value.regression)) {
    problems.push('regression 缺失或不是对象');
  } else {
    if (value.regression.factor !== 3) problems.push('regression.factor 必须等于代码常量 3');
    if (value.regression.minSlackMs !== MIN_SLACK_MS) problems.push(`regression.minSlackMs 必须等于 ${MIN_SLACK_MS}`);
    if (value.regression.rateSlack !== RATE_SLACK) problems.push(`regression.rateSlack 必须等于 ${RATE_SLACK}`);
    if (value.regression.rationaleFile !== RATIONALE_FILE) problems.push(`regression.rationaleFile 必须指向 ${RATIONALE_FILE}`);
  }
  if (typeof value.thresholdBasis !== 'string' || value.thresholdBasis.trim() === '') problems.push('thresholdBasis 必须是非空字符串');

  if (!Array.isArray(value.groups)) {
    problems.push('groups 缺失或不是数组');
  } else {
    const expectedGroupKeys = BREAKER_MODES.flatMap((mode) => CONCURRENCY_LADDER.map((limit) => groupKey(mode, limit)));
    const actualGroupKeys = value.groups.map((g) => (isRecord(g) ? String(g.key) : '?'));
    if (actualGroupKeys.join(',') !== expectedGroupKeys.join(',')) {
      problems.push(`groups 组清单/顺序漂移：实际 [${actualGroupKeys.join(', ')}]，期望 [${expectedGroupKeys.join(', ')}]`);
    }
    for (const [index, group] of value.groups.entries()) {
      const label = `groups[${index}]`;
      if (!isRecord(group)) {
        problems.push(`${label} 不是对象`);
        continue;
      }
      for (const metric of ['samples', 'p50ms', 'p95ms', 'minMs', 'maxMs', 'throughputPerSec', 'overloadBusyRejectedRate'] as const) {
        if (!isFiniteNumber(group[metric])) problems.push(`${label}.${metric} 不是有限数字`);
      }
      if (isFiniteNumber(group.p50ms) && isFiniteNumber(group.p95ms) && group.p95ms < group.p50ms) {
        problems.push(`${label}.p95ms 小于 p50ms（百分位反了）`);
      }
      const gate = group.gate;
      if (!isRecord(gate)) {
        problems.push(`${label}.gate 缺失或不是对象`);
      } else if (gate.peakActive !== group.limit || gate.queued !== 0 || gate.peakQueued !== 0) {
        problems.push(`${label}.gate 违反不变量（peakActive=${String(gate.peakActive)} 应等于 limit=${String(group.limit)}；queued/peakQueued 应恒 0）`);
      }
    }
  }
  if (problems.length > 0) throw new Error(`[perf-c] 基线文件 schema 不合规：\n - ${problems.join('\n - ')}`);
}

/**
 * 组不变量断言（运行时，压测现场直接判定，不依赖基线）：
 *  1) 闸峰值在途恰好等于上限（阶梯内每批都打满），绝不越界；
 *  2) 等待队列恒 0（容量 0 的闸不允许出现排队尾巴）；
 *  3) 过载突发拒绝率逐字等于 `OVERLOAD_BURST_FACTOR-1 / OVERLOAD_BURST_FACTOR`（容量 0 的确定性结果）；
 *  4) 熔断开启组：冷却期 `requests` 零增长、探测前 open、探测后 closed。
 */
export function assertGroupInvariants(group: GroupResult): string[] {
  const problems: string[] = [];
  if (group.gate.peakActive !== group.limit) problems.push(`${group.key}: gate.peakActive=${group.gate.peakActive} 不等于上限 ${group.limit}`);
  if (group.gate.peakActive > group.gate.maxConcurrent) problems.push(`${group.key}: gate.peakActive=${group.gate.peakActive} 超上限 ${group.gate.maxConcurrent}`);
  if (group.gate.queued !== 0) problems.push(`${group.key}: 结束时 queued=${group.gate.queued} 应为 0`);
  if (group.gate.peakQueued !== 0) problems.push(`${group.key}: peakQueued=${group.gate.peakQueued} 应为 0（队列容量恒 0）`);
  if (group.gate.queueCapacity !== 0) problems.push(`${group.key}: queueCapacity=${group.gate.queueCapacity} 应为 0`);
  if (group.overloadRequested !== group.limit * OVERLOAD_BURST_FACTOR) {
    problems.push(`${group.key}: 过载发起数 ${group.overloadRequested} 应为 ${group.limit * OVERLOAD_BURST_FACTOR}`);
  }
  if (group.overloadBusyRejected !== group.limit) {
    problems.push(`${group.key}: 过载 BUSY 拒绝 ${group.overloadBusyRejected} 应为 ${group.limit}（容量 0 的确定性结果）`);
  }
  if (group.overloadBusyRejectedRate !== OVERLOAD_REJECTED_RATE) {
    problems.push(`${group.key}: 过载拒绝率 ${group.overloadBusyRejectedRate} 应为 ${OVERLOAD_REJECTED_RATE}`);
  }
  if (group.mode === 'on') {
    if (!group.breaker.openAfterTrigger) problems.push(`${group.key}: 3 次可用性失败后熔断未打开`);
    if (group.breaker.breakerOpenCount !== 1) problems.push(`${group.key}: 打开一次后 breakerOpenCount=${group.breaker.breakerOpenCount} 应为 1`);
    if (group.breaker.cooldownRequestsDelta !== 0) problems.push(`${group.key}: 冷却期 mock 请求增长 ${group.breaker.cooldownRequestsDelta}，应为 0`);
    if (group.breaker.cooldownRejected !== group.limit) problems.push(`${group.key}: 冷却期拒绝 ${group.breaker.cooldownRejected} 应为 ${group.limit}`);
    if (!group.breaker.closedAfterProbe) problems.push(`${group.key}: 半开探测成功后熔断未闭合`);
    if (group.breaker.halfOpenSuccessCount !== 1) problems.push(`${group.key}: 半开成功计数=${group.breaker.halfOpenSuccessCount} 应为 1`);
  } else {
    if (group.breaker.breakerOpenCount !== 0 || group.breaker.halfOpenSuccessCount !== 0) {
      problems.push(`${group.key}: off 组熔断计数应恒 0（实测 ${group.breaker.breakerOpenCount}/${group.breaker.halfOpenSuccessCount}）`);
    }
  }
  return problems;
}

/** 跨平台护栏：并发数字只在同 os/arch 之间可比（换平台必须 --write 重采并改依据文档） */
export function assertConcurrencyPlatform(
  baseline: Pick<BaselineFile, 'platform'>,
  current: Pick<PlatformInfo, 'os' | 'arch'> = currentPlatform(),
): void {
  const from = `${baseline.platform.os}/${baseline.platform.arch}`;
  const now = `${current.os}/${current.arch}`;
  if (from !== now) {
    throw new Error(
      `[perf-c] 基线平台 ${from} 与当前平台 ${now} 不同：跨平台不可直接套用（CPU/内存/运行时差异会让阈值失真），` +
        `请在该平台重新执行 --write 采集并同步更新 ${RATIONALE_FILE}`,
    );
  }
}

export interface BaselineViolation {
  key: string;
  metric: string;
  actual: number;
  limit: number;
  basis: string;
}

/** 与基线比对（纯函数）：延迟用 `max(基线×3, 基线+1ms)`，拒绝率用 `max(基线×3, 基线+5pp)`，吞吐用 `基线/3` 下限 */
export function evaluateAgainstBaseline(now: readonly GroupResult[], baseline: readonly GroupResult[]): BaselineViolation[] {
  const violations: BaselineViolation[] = [];
  const byKey = new Map(baseline.map((group) => [group.key, group]));
  for (const group of now) {
    const base = byKey.get(group.key);
    if (base === undefined) {
      violations.push({ key: group.key, metric: 'groups', actual: 0, limit: 0, basis: '基线缺少该组' });
      continue;
    }
    for (const metric of ['p50ms', 'p95ms'] as const) {
      const limit = regressionLimit(base[metric], 3, MIN_SLACK_MS);
      if (group[metric] > limit) violations.push({ key: group.key, metric, actual: group[metric], limit, basis: `基线 ${base[metric]}ms ×3 / +${MIN_SLACK_MS}ms` });
    }
    // 拒绝率是比例量：×3 无意义（0.5×3=1.5 超过 100%），只用「基线 + 5pp」宽限分支
    const rateLimit = Math.min(1, base.overloadBusyRejectedRate + RATE_SLACK);
    if (group.overloadBusyRejectedRate > rateLimit) {
      violations.push({ key: group.key, metric: 'overloadBusyRejectedRate', actual: group.overloadBusyRejectedRate, limit: rateLimit, basis: `基线 ${base.overloadBusyRejectedRate} ×3 / +${RATE_SLACK}` });
    }
    const floor = throughputFloor(base.throughputPerSec, 3);
    if (group.throughputPerSec < floor) {
      violations.push({ key: group.key, metric: 'throughputPerSec', actual: group.throughputPerSec, limit: floor, basis: `基线 ${base.throughputPerSec}/s ÷3 下限` });
    }
  }
  return violations;
}

/** mock 网关：只认两条路径；返回最小可构建 Bundle（不放真实患者数据） */
function bundleFor(patientRef: string): Record<string, unknown> {
  return {
    ...RICH_BUNDLE,
    entry: Array.isArray(RICH_BUNDLE.entry) ? RICH_BUNDLE.entry : [],
    id: `bench-${patientRef}`,
  };
}

interface MockGateway {
  origin: string;
  requests: { path: string }[];
  stop(): void;
}

async function startMockGateway(): Promise<MockGateway> {
  const requests: { path: string }[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      requests.push({ path: url.pathname });
      if (url.pathname.startsWith('/Patient/p-fail/')) {
        return new Response('{"resourceType":"OperationOutcome"}', { status: 503, headers: { 'content-type': 'application/fhir+json' } });
      }
      await Bun.sleep(MOCK_LATENCY_MS);
      return Response.json(bundleFor('p-ok'), { headers: { 'content-type': 'application/fhir+json' } });
    },
  });
  return { origin: `http://127.0.0.1:${server.port}`, requests, stop: () => void server.stop(true) };
}

const TOKEN = 'bench-loopback-token-0123456789';
const AS_OF = '2026-12-14T09:00:00.000Z';

async function runGroup(origin: string, mode: BreakerMode, limit: number, mock: MockGateway): Promise<GroupResult> {
  const gate = new ProfileReadConcurrencyGate({ maxConcurrent: limit });
  const clock = { nowMs: Date.parse(AS_OF) };
  const breaker = new ProfileReadBreaker(
    { enabled: mode === 'on', failureThreshold: BREAKER_BENCH.failureThreshold, cooldownMs: BREAKER_BENCH.cooldownMs },
    () => clock.nowMs,
  );
  const port = new FhirGatewayHealthProfileSource({ baseUrl: origin, token: TOKEN });
  const source = breakerHealthProfileSourcePort(gateHealthProfileSourcePort(port, gate), breaker);

  const read = async (patientRef: string): Promise<'ok' | 'busy' | 'breaker' | 'other'> => {
    try {
      const result = await source.read(patientRef, AS_OF);
      buildHealthProfile(result.bundle as Record<string, unknown>, { asOf: AS_OF });
      return 'ok';
    } catch (error) {
      if (isProfileReadBusyError(error)) return 'busy';
      if (isProfileReadBreakerOpenError(error)) return 'breaker';
      return 'other';
    }
  };

  // 热身：不采样
  for (let batch = 0; batch < BENCH_BATCHES.warmup; batch += 1) {
    await Promise.all(Array.from({ length: limit }, () => read('p-ok')));
  }

  const samples: number[] = [];
  const startedAt = performance.now();
  let successes = 0;
  let otherErrors = 0;
  for (let batch = 0; batch < BENCH_BATCHES.measure; batch += 1) {
    const timings: number[] = [];
    const outcomes = await Promise.all(
      Array.from({ length: limit }, async () => {
        const t0 = performance.now();
        const outcome = await read('p-ok');
        timings.push(performance.now() - t0);
        return outcome;
      }),
    );
    for (const outcome of outcomes) {
      if (outcome === 'ok') successes += 1;
      else if (outcome !== 'busy') otherErrors += 1;
    }
    samples.push(...timings);
  }
  const elapsedMs = performance.now() - startedAt;
  if (successes !== limit * BENCH_BATCHES.measure || otherErrors !== 0) {
    throw new Error(`[perf-c] ${groupKey(mode, limit)} 测量段失败：成功 ${successes} / 期望 ${limit * BENCH_BATCHES.measure}，其它错误 ${otherErrors}`);
  }

  // 过载突发：同步发起 limit×2 → 容量 0 的闸恰好拒掉 limit 个
  const burst = await Promise.all(Array.from({ length: limit * OVERLOAD_BURST_FACTOR }, () => read('p-ok')));
  const overloadBusyRejected = burst.filter((outcome) => outcome === 'busy').length;

  const breakerStats = {
    triggeredAtRequests: 0,
    breakerOpenCount: 0,
    halfOpenSuccessCount: 0,
    cooldownRequestsDelta: 0,
    cooldownRejected: 0,
    openAfterTrigger: false,
    closedAfterProbe: false,
  };

  if (mode === 'on') {
    // 3 次 503 → 打开（记录触发点 = 当时 mock 请求数）
    for (let i = 0; i < BREAKER_BENCH.failureThreshold; i += 1) {
      const outcome = await read('p-fail');
      if (outcome !== 'other') throw new Error(`[perf-c] ${groupKey(mode, limit)} 触发失败读返回 ${outcome}，期望 other（CONNECTION）`);
    }
    breakerStats.triggeredAtRequests = mock.requests.length;
    breakerStats.breakerOpenCount = breaker.snapshot().openCount;
    breakerStats.openAfterTrigger = breaker.snapshot().state === 'open';

    // 冷却期：再发 limit 次 → 全部 [BREAKER_OPEN]，mock 请求零增长
    const before = mock.requests.length;
    const cooldown = await Promise.all(Array.from({ length: limit }, () => read('p-ok')));
    breakerStats.cooldownRequestsDelta = mock.requests.length - before;
    breakerStats.cooldownRejected = cooldown.filter((outcome) => outcome === 'breaker').length;

    // 跳时钟越过冷却 → 恰好 1 次探测成功 → 闭合
    clock.nowMs += BREAKER_BENCH.cooldownMs;
    const probe = await read('p-ok');
    breakerStats.closedAfterProbe = probe === 'ok' && breaker.snapshot().state === 'closed';
    breakerStats.halfOpenSuccessCount = breaker.snapshot().halfOpenSuccessCount;
  }

  const snapshot = gate.snapshot();
  const group: GroupResult = {
    key: groupKey(mode, limit),
    mode,
    limit,
    batches: BENCH_BATCHES.measure,
    samples: samples.length,
    p50ms: Number(percentile(samples, 50).toFixed(3)),
    p95ms: Number(percentile(samples, 95).toFixed(3)),
    minMs: Number(Math.min(...samples).toFixed(3)),
    maxMs: Number(Math.max(...samples).toFixed(3)),
    throughputPerSec: Number((successes / (elapsedMs / 1000)).toFixed(2)),
    overloadRequested: limit * OVERLOAD_BURST_FACTOR,
    overloadBusyRejected,
    overloadBusyRejectedRate: Number((overloadBusyRejected / (limit * OVERLOAD_BURST_FACTOR)).toFixed(3)),
    gate: {
      maxConcurrent: snapshot.maxConcurrent,
      queueCapacity: snapshot.queueCapacity,
      peakActive: snapshot.peakActive,
      queued: snapshot.queued,
      peakQueued: snapshot.peakQueued,
      rejected: snapshot.rejected,
      completed: snapshot.completed,
    },
    breaker: breakerStats,
    mockRequests: mock.requests.length,
  };
  const problems = assertGroupInvariants(group);
  if (problems.length > 0) throw new Error(`[perf-c] 不变量失败：\n - ${problems.join('\n - ')}`);
  return group;
}

export async function runBench(): Promise<BenchReport> {
  const mock = await startMockGateway();
  try {
    const groups: GroupResult[] = [];
    for (const mode of BREAKER_MODES) {
      for (const limit of CONCURRENCY_LADDER) groups.push(await runGroup(mock.origin, mode, limit, mock));
    }
    return {
      version: BASELINE_VERSION,
      capturedAt: new Date().toISOString(),
      platform: currentPlatform(),
      runner: 'scripts/perf/healthProfileConcurrencyBench.ts',
      ladder: CONCURRENCY_LADDER,
      breakerModes: BREAKER_MODES,
      budget: BENCH_BATCHES,
      mockLatencyMs: MOCK_LATENCY_MS,
      breakerConfig: BREAKER_BENCH,
      groups,
      regression: { factor: 3, minSlackMs: MIN_SLACK_MS, rateSlack: RATE_SLACK, rationaleFile: RATIONALE_FILE },
    };
  } finally {
    mock.stop();
  }
}

export const THRESHOLD_BASIS =
  '延迟沿用构建基线的同一把尺子：`max(基线 × 3, 基线 + 1ms)` —— 2ms 级 mock 延迟上，调度抖动与 JIT 抖动可能到 2×，' +
  '3× 只对「数量级回归」报警。吞吐取 `基线 ÷ 3` 作为下限（与延迟 3× 变慢等价）。' +
  '过载 BUSY 拒绝率在容量 0 的闸上是确定性值 0.5（`limit×2` 同步发起恰好拒掉 `limit` 个）；比例量不适用 ×3，' +
  '阈值只取宽限分支 `基线 + 5pp`（上限 100%），用于防闸被误改成「排队或放大上限」。' +
  '阈值只允许在「证明基线机本身变慢/变快」时按新实测调整，且必须同步更新本段依据。';

async function main(argv: readonly string[]): Promise<number> {
  const write = argv.includes('--write');
  const assertMode = argv.includes('--assert');
  const ci = process.env.CI === '1' || process.env.CI === 'true';
  const report = await runBench();
  for (const group of report.groups) {
    console.log(
      `[perf-c] ${group.key} p50=${group.p50ms}ms p95=${group.p95ms}ms thr=${group.throughputPerSec}/s busy=${group.overloadBusyRejected}/${group.overloadRequested} peak=${group.gate.peakActive}`,
    );
  }

  if (write) {
    const file: BaselineFile = { ...report, thresholdBasis: THRESHOLD_BASIS };
    assertConcurrencyBaselineShape(file);
    writeFileSync(path.join(path.resolve(import.meta.dir, '..', '..'), BASELINE_PATH), `${JSON.stringify(file, null, 2)}\n`, 'utf8');
    console.log(`[perf-c] WROTE ${BASELINE_PATH}（platform=${file.platform.os}/${file.platform.arch}，capturedAt=${file.capturedAt}）`);
  }

  if (assertMode) {
    const baseline = JSON.parse(readFileSync(path.join(path.resolve(import.meta.dir, '..', '..'), BASELINE_PATH), 'utf8')) as unknown;
    assertConcurrencyBaselineShape(baseline);
    assertConcurrencyPlatform(baseline);
    // 不变量已在 runGroup 里逐组断言；这里先把 schema/平台/不变量重述一遍（CI 也一样要过）
    const invariantProblems = report.groups.flatMap((group) => assertGroupInvariants(group));
    if (invariantProblems.length > 0) {
      for (const line of invariantProblems) console.error(`[perf-c] FAIL ${line}`);
      return 1;
    }
    if (ci) {
      console.log('[perf-c] CI=1：跳过计时/吞吐比对（仅保留 schema、平台与不变量断言）');
      return 0;
    }
    const violations = evaluateAgainstBaseline(report.groups, baseline.groups);
    if (violations.length > 0) {
      for (const v of violations) console.error(`[perf-c] FAIL ${v.key}.${v.metric}=${v.actual} 越过 ${v.limit}（${v.basis}）`);
      return 1;
    }
    console.log(`[perf-c] PASS 与基线比对（倍数 3×，基线 ${baseline.version}）`);
  }
  return 0;
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
