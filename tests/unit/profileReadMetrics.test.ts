/**
 * S29-C1 画像读路径可观测 · 纯模块与契约键棘轮
 *
 * 必测四类：有数据 / 无数据（available=false 且不返回假零）/ 环形缓冲滚动 / 六类原因码分类计数；
 * 另加契约键「只增不改」棘轮：report 与 window 的键集合必须与常量声明逐字一致，
 * 新增键必须同时更新常量与用例（不允许悄悄加键后被前端无视）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { beforeEach, describe, expect, it } from 'bun:test';

import {
  aggregateProfileReadWindow,
  getProfileReadMetricsReport,
  PROFILE_READ_METRICS_OUTCOMES,
  PROFILE_READ_METRICS_REPORT_KEYS,
  PROFILE_READ_METRICS_WINDOW_KEYS,
  PROFILE_READ_METRICS_WINDOW_SIZE,
  profileReadMetricsSampleCount,
  recordProfileReadOutcome,
  resetProfileReadMetrics,
} from '../../src/bff/agents/profileReadMetrics';
import { PROFILE_READ_FAILURE_REASONS } from '../../src/bff/agents/healthProfileSource';

beforeEach(() => {
  resetProfileReadMetrics();
});

describe('S29-C1 读可观测 · 无数据', () => {
  it('零样本时 available=false + reason=no-reads-yet + window=null，不返回假零', () => {
    const report = getProfileReadMetricsReport();
    expect(report.available).toBe(false);
    expect(report.reason).toBe('no-reads-yet');
    expect(report.window).toBeNull();
    // 反证：响应体里不得出现 byReason / 任何一排 0 计数
    const serialized = JSON.stringify(report);
    expect(serialized.includes('byReason')).toBe(false);
    expect(serialized.includes('successRate')).toBe(false);
  });
});

describe('S29-C1 读可观测 · 有数据与分类计数', () => {
  it('成功与失败混合：successes/failures/byReason/successRate 全部来自逐条累加', () => {
    recordProfileReadOutcome('OK', '2026-12-13T12:00:00.000Z');
    recordProfileReadOutcome('OK', '2026-12-13T12:00:01.000Z');
    recordProfileReadOutcome('TIMEOUT', '2026-12-13T12:00:02.000Z');
    recordProfileReadOutcome('TRUNCATED', '2026-12-13T12:00:03.000Z');
    recordProfileReadOutcome('SOURCE_CLOSED', '2026-12-13T12:00:04.000Z');

    const report = getProfileReadMetricsReport();
    expect(report.available).toBe(true);
    expect(report.reason).toBeNull();
    const w = report.window;
    if (w === null) throw new Error('window 不应为 null');
    expect(w.windowSize).toBe(PROFILE_READ_METRICS_WINDOW_SIZE);
    expect(w.reads).toBe(5);
    expect(w.successes).toBe(2);
    expect(w.failures).toBe(3);
    expect(w.byReason.TIMEOUT).toBe(1);
    expect(w.byReason.TRUNCATED).toBe(1);
    expect(w.byReason.SOURCE_CLOSED).toBe(1);
    expect(w.byReason.CONNECTION).toBe(0);
    expect(w.byReason.QUERY).toBe(0);
    expect(w.byReason.CLOSE).toBe(0);
    expect(w.successRate).toBeCloseTo(0.4, 10);
    expect(w.lastReadAt).toBe('2026-12-13T12:00:04.000Z');
    expect(w.lastOutcome).toBe('SOURCE_CLOSED');
  });

  it('六类原因码各记一次：逐类可辨识且总数=6', () => {
    for (const reason of PROFILE_READ_FAILURE_REASONS) recordProfileReadOutcome(reason);
    const w = getProfileReadMetricsReport().window;
    if (w === null) throw new Error('window 不应为 null');
    expect(w.failures).toBe(6);
    expect(w.successes).toBe(0);
    for (const reason of PROFILE_READ_FAILURE_REASONS) expect(w.byReason[reason]).toBe(1);
    // 全部失败时 successRate 是真实 0（有样本），不是 null
    expect(w.successRate).toBe(0);
  });

  it('超时、截断、已关闭三者计数互不等于彼此（不合并成泛化错误）', () => {
    recordProfileReadOutcome('TIMEOUT');
    recordProfileReadOutcome('TIMEOUT');
    recordProfileReadOutcome('TRUNCATED');
    const w = getProfileReadMetricsReport().window;
    if (w === null) throw new Error('window 不应为 null');
    expect(w.byReason.TIMEOUT).toBe(2);
    expect(w.byReason.TRUNCATED).toBe(1);
    expect(w.byReason.SOURCE_CLOSED).toBe(0);
  });

  it('聚合纯函数：空输入 successRate=null（不编造百分比），有输入才给值', () => {
    const empty = aggregateProfileReadWindow([]);
    expect(empty.reads).toBe(0);
    expect(empty.successRate).toBeNull();
    expect(empty.lastReadAt).toBeNull();
    expect(empty.lastOutcome).toBeNull();
  });
});

describe('S29-C1 读可观测 · 环形缓冲滚动', () => {
  it('超出 50 条丢最旧：先 10 次 TIMEOUT 再 50 次 OK，窗口只剩 50 且 TIMEOUT 归零', () => {
    for (let i = 0; i < 10; i += 1) recordProfileReadOutcome('TIMEOUT', `t-old-${i}`);
    for (let i = 0; i < PROFILE_READ_METRICS_WINDOW_SIZE; i += 1) recordProfileReadOutcome('OK', `t-new-${i}`);

    expect(profileReadMetricsSampleCount()).toBe(PROFILE_READ_METRICS_WINDOW_SIZE);
    const w = getProfileReadMetricsReport().window;
    if (w === null) throw new Error('window 不应为 null');
    expect(w.reads).toBe(PROFILE_READ_METRICS_WINDOW_SIZE);
    expect(w.successes).toBe(PROFILE_READ_METRICS_WINDOW_SIZE);
    expect(w.byReason.TIMEOUT).toBe(0);
    expect(w.lastReadAt).toBe(`t-new-${PROFILE_READ_METRICS_WINDOW_SIZE - 1}`);
  });

  it('恰好等于容量时不丢弃（边界）', () => {
    for (let i = 0; i < PROFILE_READ_METRICS_WINDOW_SIZE; i += 1) recordProfileReadOutcome('QUERY');
    expect(profileReadMetricsSampleCount()).toBe(PROFILE_READ_METRICS_WINDOW_SIZE);
    const w = getProfileReadMetricsReport().window;
    if (w === null) throw new Error('window 不应为 null');
    expect(w.byReason.QUERY).toBe(PROFILE_READ_METRICS_WINDOW_SIZE);
  });
});

describe('S29-C1 读可观测 · 契约键只增不改棘轮', () => {
  it('report 顶层键逐字等于声明（3 键，顺序即契约）', () => {
    expect([...PROFILE_READ_METRICS_REPORT_KEYS]).toEqual(['available', 'reason', 'window']);
    resetProfileReadMetrics();
    expect(Object.keys(getProfileReadMetricsReport())).toEqual([...PROFILE_READ_METRICS_REPORT_KEYS]);

    recordProfileReadOutcome('OK');
    expect(Object.keys(getProfileReadMetricsReport())).toEqual([...PROFILE_READ_METRICS_REPORT_KEYS]);
  });

  it('window 键逐字等于声明（8 键，顺序即契约）', () => {
    expect([...PROFILE_READ_METRICS_WINDOW_KEYS]).toEqual([
      'windowSize',
      'reads',
      'successes',
      'failures',
      'byReason',
      'successRate',
      'lastReadAt',
      'lastOutcome',
    ]);
    recordProfileReadOutcome('OK');
    const w = getProfileReadMetricsReport().window;
    if (w === null) throw new Error('window 不应为 null');
    expect(Object.keys(w)).toEqual([...PROFILE_READ_METRICS_WINDOW_KEYS]);
  });

  it('结局集合 = OK + 六类失败原因码（新增原因码必须同时改这里与文档生成器）', () => {
    expect([...PROFILE_READ_METRICS_OUTCOMES]).toEqual(['OK', ...PROFILE_READ_FAILURE_REASONS]);
    expect(PROFILE_READ_METRICS_OUTCOMES.length).toBe(7);
    expect(PROFILE_READ_FAILURE_REASONS.length).toBe(6);
  });

  it('byReason 恒含六类原因码键（缺一类即失败）', () => {
    recordProfileReadOutcome('OK');
    const w = getProfileReadMetricsReport().window;
    if (w === null) throw new Error('window 不应为 null');
    expect(Object.keys(w.byReason)).toEqual([...PROFILE_READ_FAILURE_REASONS]);
  });
});
