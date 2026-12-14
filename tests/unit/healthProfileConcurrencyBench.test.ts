/**
 * S38-C1 并发闸 + 熔断联合压测 · 纯函数单测
 *
 * 只测「判定逻辑」：schema 棘轮、组不变量、与基线比对、阈值换算。
 * 真实 loopback 压测由 `scripts/perf/healthProfileConcurrencyBench.ts --assert` 实跑（不进单测，避免 2s 级抖动污染 CI）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { describe, expect, it } from 'bun:test';

import {
  assertConcurrencyBaselineShape,
  assertConcurrencyPlatform,
  assertGroupInvariants,
  BASELINE_VERSION,
  BENCH_BATCHES,
  BREAKER_BENCH,
  BREAKER_MODES,
  CONCURRENCY_LADDER,
  CONCURRENCY_SCHEMA_KEYS,
  evaluateAgainstBaseline,
  groupKey,
  MOCK_LATENCY_MS,
  OVERLOAD_REJECTED_RATE,
  RATE_SLACK,
  RATIONALE_FILE,
  throughputFloor,
  THRESHOLD_BASIS,
  type BaselineFile,
  type GroupResult,
} from '../../scripts/perf/healthProfileConcurrencyBench';
import { currentPlatform, REGRESSION_MIN_SLACK_MS } from '../../scripts/perf/healthProfileBuildBench';

function makeGroup(mode: 'off' | 'on', limit: number, overrides: Partial<GroupResult> = {}): GroupResult {
  return {
    key: groupKey(mode, limit),
    mode,
    limit,
    batches: BENCH_BATCHES.measure,
    samples: limit * BENCH_BATCHES.measure,
    p50ms: 15,
    p95ms: 16,
    minMs: 14,
    maxMs: 20,
    throughputPerSec: 60 * limit,
    overloadRequested: limit * 2,
    overloadBusyRejected: limit,
    overloadBusyRejectedRate: OVERLOAD_REJECTED_RATE,
    gate: {
      maxConcurrent: limit,
      queueCapacity: 0,
      peakActive: limit,
      queued: 0,
      peakQueued: 0,
      rejected: limit,
      completed: limit * (BENCH_BATCHES.warmup + BENCH_BATCHES.measure),
    },
    breaker: {
      triggeredAtRequests: 0,
      breakerOpenCount: 0,
      halfOpenSuccessCount: 0,
      cooldownRequestsDelta: 0,
      cooldownRejected: 0,
      openAfterTrigger: false,
      closedAfterProbe: false,
    },
    mockRequests: 0,
    ...overrides,
  };
}

function makeGroups(): GroupResult[] {
  return BREAKER_MODES.flatMap((mode) => CONCURRENCY_LADDER.map((limit) => makeGroup(mode, limit)));
}

function makeBaseline(): BaselineFile {
  return {
    version: BASELINE_VERSION,
    capturedAt: '2026-12-14T03:15:09.349Z',
    platform: currentPlatform(),
    runner: 'scripts/perf/healthProfileConcurrencyBench.ts',
    ladder: CONCURRENCY_LADDER,
    breakerModes: BREAKER_MODES,
    budget: BENCH_BATCHES,
    mockLatencyMs: MOCK_LATENCY_MS,
    breakerConfig: BREAKER_BENCH,
    groups: makeGroups(),
    regression: { factor: 3, minSlackMs: REGRESSION_MIN_SLACK_MS, rateSlack: RATE_SLACK, rationaleFile: RATIONALE_FILE },
    thresholdBasis: THRESHOLD_BASIS,
  };
}

describe('S38-C1 阈值换算（与构建基线同源）', () => {
  it('吞吐下限 = 基线 ÷ 3', () => {
    expect(throughputFloor(600, 3)).toBe(200);
    expect(throughputFloor(64.3, 3)).toBe(21.43);
  });

  it('阈值依据非空且指向本基线的依据文档', () => {
    expect(THRESHOLD_BASIS.length).toBeGreaterThan(50);
    expect(RATIONALE_FILE).toBe('reports/perf/health-profile-concurrency-baseline.md');
  });
});

describe('S38-C1 组不变量', () => {
  it('合规 off 组零问题', () => {
    expect(assertGroupInvariants(makeGroup('off', 4))).toEqual([]);
  });

  it('合规 on 组（打开一次 + 半开成功一次 + 冷却零请求）零问题', () => {
    const on = makeGroup('on', 4, {
      breaker: {
        triggeredAtRequests: 10,
        breakerOpenCount: 1,
        halfOpenSuccessCount: 1,
        cooldownRequestsDelta: 0,
        cooldownRejected: 4,
        openAfterTrigger: true,
        closedAfterProbe: true,
      },
    });
    expect(assertGroupInvariants(on)).toEqual([]);
  });

  it('峰值越界 / 排队 / 过载拒绝数不符 / off 组计数非 0 全部报错', () => {
    const bad = makeGroup('off', 8, {
      gate: { maxConcurrent: 8, queueCapacity: 0, peakActive: 9, queued: 1, peakQueued: 2, rejected: 0, completed: 0 },
      overloadBusyRejected: 7,
      overloadBusyRejectedRate: 0.4375,
      breaker: {
        triggeredAtRequests: 0,
        breakerOpenCount: 3,
        halfOpenSuccessCount: 1,
        cooldownRequestsDelta: 2,
        cooldownRejected: 0,
        openAfterTrigger: false,
        closedAfterProbe: false,
      },
    });
    const problems = assertGroupInvariants(bad);
    expect(problems.length).toBeGreaterThanOrEqual(6);
    expect(problems.join('\n')).toContain('peakActive');
    expect(problems.join('\n')).toContain('peakQueued');
    expect(problems.join('\n')).toContain('BUSY');
    expect(problems.join('\n')).toContain('off 组熔断计数应恒 0');
  });

  it('on 组冷却期请求增长 / 未打开 / 未闭合都要报', () => {
    const broken = makeGroup('on', 2, {
      breaker: {
        triggeredAtRequests: 0,
        breakerOpenCount: 0,
        halfOpenSuccessCount: 0,
        cooldownRequestsDelta: 3,
        cooldownRejected: 1,
        openAfterTrigger: false,
        closedAfterProbe: false,
      },
    });
    const text = assertGroupInvariants(broken).join('\n');
    expect(text).toContain('冷却期 mock 请求增长');
    expect(text).toContain('熔断未打开');
    expect(text).toContain('未闭合');
  });
});

describe('S38-C1 与基线比对', () => {
  it('同值复跑零违规', () => {
    expect(evaluateAgainstBaseline(makeGroups(), makeGroups())).toEqual([]);
  });

  it('延迟 3× 边界：恰好等于上限不算违规，超出即违规', () => {
    const base = makeGroup('off', 4, { p50ms: 10, p95ms: 20 });
    const atLimit = makeGroup('off', 4, { p50ms: 30, p95ms: 60 });
    const over = makeGroup('off', 4, { p50ms: 30.001, p95ms: 60 });
    expect(evaluateAgainstBaseline([atLimit], [base])).toEqual([]);
    const v = evaluateAgainstBaseline([over], [base]);
    expect(v).toHaveLength(1);
    expect(v[0].metric).toBe('p50ms');
    expect(v[0].limit).toBe(30);
  });

  it('吞吐低于基线 ÷ 3 → 违规；拒绝率上涨 5pp 仍容忍、超 5pp 报错', () => {
    const base = makeGroup('off', 2, { throughputPerSec: 120 });
    const slow = makeGroup('off', 2, { throughputPerSec: 39.99 });
    expect(evaluateAgainstBaseline([slow], [base]).map((x) => x.metric)).toEqual(['throughputPerSec']);

    const rateBase = makeGroup('off', 2, { overloadBusyRejectedRate: 0.5 });
    const rateOk = makeGroup('off', 2, { overloadBusyRejectedRate: 0.55 });
    const rateBad = makeGroup('off', 2, { overloadBusyRejectedRate: 0.551 });
    expect(evaluateAgainstBaseline([rateOk], [rateBase])).toEqual([]);
    expect(evaluateAgainstBaseline([rateBad], [rateBase]).map((x) => x.metric)).toEqual(['overloadBusyRejectedRate']);
  });

  it('基线缺组 → 单个 groups 违规', () => {
    const v = evaluateAgainstBaseline([makeGroup('on', 8)], []);
    expect(v).toHaveLength(1);
    expect(v[0].metric).toBe('groups');
  });
});

describe('S38-C1 基线 schema 棘轮', () => {
  it('合规基线通过', () => {
    expect(() => assertConcurrencyBaselineShape(makeBaseline())).not.toThrow();
  });

  it('紧急：顶层键集合与 schema 常量同源（12 键）', () => {
    expect(CONCURRENCY_SCHEMA_KEYS.length).toBe(12);
    expect(Object.keys(makeBaseline()).sort()).toEqual([...CONCURRENCY_SCHEMA_KEYS].sort());
  });

  it('version / capturedAt / 平台字段 / 组清单 / 组内不变量逐条拒绝', () => {
    const cases: Array<(b: BaselineFile) => void> = [
      (b) => {
        b.version = 's31-v1';
      },
      (b) => {
        b.capturedAt = '2026-12-14 11:15:09';
      },
      (b) => {
        delete (b.platform as Partial<BaselineFile['platform']>).kernelRelease;
      },
      (b) => {
        b.ladder = [1, 2, 4];
      },
      (b) => {
        b.groups = b.groups.slice(1);
      },
      (b) => {
        b.groups[0].gate.queued = 1;
      },
      (b) => {
        b.regression.rateSlack = 0.02;
      },
      (b) => {
        b.thresholdBasis = '  ';
      },
    ];
    for (const mutate of cases) {
      const baseline = makeBaseline();
      mutate(baseline);
      expect(() => assertConcurrencyBaselineShape(baseline)).toThrow();
    }
  });

  it('多余的顶层键（schema 漂移）直接拒绝', () => {
    const baseline = { ...makeBaseline(), extraKey: 1 } as unknown;
    expect(() => assertConcurrencyBaselineShape(baseline)).toThrow(/顶层键漂移/);
  });

  it('跨平台基线拒绝套用（win32/x64 基线 vs linux/x64 现场）', () => {
    const baseline = makeBaseline();
    expect(() => assertConcurrencyPlatform(baseline, { os: baseline.platform.os, arch: baseline.platform.arch })).not.toThrow();
    expect(() => assertConcurrencyPlatform(baseline, { os: 'linux', arch: baseline.platform.arch })).toThrow(/跨平台不可直接套用/);
  });
});
