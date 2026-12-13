/**
 * S18-C1 值班健康度聚合单测
 *
 * 口径：
 *  - 没扫描过 → available=false / reason='no-scans-yet' / window=null（**绝不返回假零**）；
 *  - 近窗计数只做样本求和（attempted / delivered / deduped / failed / skippedByBreaker /
 *    回落 off 次数 / 一次性熔断告警次数），不做任何推算或时间衰减；
 *  - 环形缓冲满 50 轮丢最旧，`scans` 恒 ≤ windowSize；
 *  - `breaker` 段必须与熔断器 `snapshot()` 逐字段相等（同一真相，不允许看板另算一套）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, it } from 'bun:test';

import { DeliveryCircuitBreaker } from '../../src/bff/notify/deliveryCircuitBreaker.js';
import {
  aggregateDeliveryWindow,
  DELIVERY_HEALTH_WINDOW_SIZE,
  deliveryHealthSampleCount,
  getDeliveryHealthReport,
  recordDeliveryScan,
  resetDeliveryHealth,
  type DeliveryScanSample,
} from '../../src/bff/notify/deliveryHealth.js';

function sample(over: Partial<DeliveryScanSample> = {}): DeliveryScanSample {
  return {
    mode: 'off',
    attempted: 0,
    delivered: 0,
    deduped: 0,
    failed: 0,
    skippedByBreaker: 0,
    fallback: null,
    breakerAlerted: false,
    at: '2026-12-13T05:00:00.000Z',
    ...over,
  };
}

describe('值班健康度：缺数不编造', () => {
  it('从未扫描 → available=false、window=null，熔断快照仍可展示', () => {
    resetDeliveryHealth();
    const breaker = new DeliveryCircuitBreaker({ now: () => 0 });
    const report = getDeliveryHealthReport(breaker);
    expect(report.available).toBe(false);
    expect(report.reason).toBe('no-scans-yet');
    expect(report.mode).toBeNull();
    expect(report.window).toBeNull();
    expect(report.breaker.threshold).toBe(3);
    expect(report.breaker.tripped).toBe(false);
    expect(report.breaker.consecutiveFailures).toBe(0);
  });

  it('记录一轮后 available=true，mode 取最近一轮声明值', () => {
    resetDeliveryHealth();
    const breaker = new DeliveryCircuitBreaker({ now: () => 0 });
    recordDeliveryScan(sample({ mode: 'dry-run', attempted: 2, delivered: 2, at: '2026-12-13T05:01:00.000Z' }));
    const report = getDeliveryHealthReport(breaker);
    expect(report.available).toBe(true);
    expect(report.reason).toBeNull();
    expect(report.mode).toBe('dry-run');
    expect(report.window?.scans).toBe(1);
    expect(report.window?.attempted).toBe(2);
    expect(report.window?.delivered).toBe(2);
    expect(report.window?.lastScanAt).toBe('2026-12-13T05:01:00.000Z');
  });
});

describe('近窗聚合：逐字段求和', () => {
  it('attempted/delivered/deduped/failed/skippedByBreaker 与回落计数', () => {
    const stats = aggregateDeliveryWindow([
      sample({ attempted: 2, delivered: 1, failed: 1 }),
      sample({ attempted: 2, deduped: 4, fallback: 'target-not-ready' }),
      sample({ attempted: 0, skippedByBreaker: 3, fallback: 'circuit-open', breakerAlerted: true }),
      sample({ attempted: 1, failed: 1, at: '2026-12-13T05:04:00.000Z', mode: 'webhook' }),
    ]);
    expect(stats.scans).toBe(4);
    expect(stats.attempted).toBe(5);
    expect(stats.delivered).toBe(1);
    expect(stats.deduped).toBe(4);
    expect(stats.failed).toBe(2);
    expect(stats.skippedByBreaker).toBe(3);
    expect(stats.fallbackTargetNotReady).toBe(1);
    expect(stats.fallbackCircuitOpen).toBe(1);
    expect(stats.breakerAlerted).toBe(1);
    // S19-C3 趋势维度
    expect(stats.tripEvents).toBe(1);
    expect(stats.degradedScans).toBe(2);
    expect(stats.successRate).toBeCloseTo(1 / 5, 10);
    expect(stats.lastScanAt).toBe('2026-12-13T05:04:00.000Z');
    expect(stats.lastMode).toBe('webhook');
  });

  it('空样本 → 全零计数但 available 由调用方判定（此处只测纯函数形状）', () => {
    const stats = aggregateDeliveryWindow([]);
    expect(stats.scans).toBe(0);
    expect(stats.attempted).toBe(0);
    expect(stats.lastScanAt).toBeNull();
    expect(stats.lastMode).toBeNull();
  });

  it('环形缓冲按轮数滚动：超出容量丢最旧，scans 恒 ≤ 容量', () => {
    resetDeliveryHealth();
    for (let i = 0; i < DELIVERY_HEALTH_WINDOW_SIZE + 5; i += 1) {
      recordDeliveryScan(sample({ attempted: 1, delivered: 1, at: `2026-12-13T06:00:${String(i).padStart(2, '0')}.000Z` }));
    }
    expect(deliveryHealthSampleCount()).toBe(DELIVERY_HEALTH_WINDOW_SIZE);
    const report = getDeliveryHealthReport(new DeliveryCircuitBreaker({ now: () => 0 }));
    expect(report.window?.scans).toBe(DELIVERY_HEALTH_WINDOW_SIZE);
    expect(report.window?.attempted).toBe(DELIVERY_HEALTH_WINDOW_SIZE);
    // 最旧 5 条被丢弃：最近一条是第 54 号样本
    expect(report.window?.lastScanAt).toBe('2026-12-13T06:00:54.000Z');
  });
});

describe('S19-C3 趋势维度：成功率 / 跳闸 / 降级（不编造）', () => {
  it('attempted=0 的窗口 successRate 必须是 null，不得补成 0% 或 100%', () => {
    const stats = aggregateDeliveryWindow([
      sample({ mode: 'off', attempted: 0 }),
      sample({ mode: 'off', attempted: 0, fallback: 'target-not-ready' }),
    ]);
    expect(stats.attempted).toBe(0);
    expect(stats.successRate).toBeNull();
    expect(stats.degradedScans).toBe(1);
  });

  it('successRate = delivered / attempted，跳闸与告警 1:1，降级 = 两种回落之和', () => {
    const stats = aggregateDeliveryWindow([
      sample({ attempted: 4, delivered: 3, failed: 1, mode: 'webhook' }),
      sample({ attempted: 2, delivered: 1, failed: 1, mode: 'webhook', fallback: 'circuit-open', breakerAlerted: true }),
      sample({ attempted: 0, skippedByBreaker: 2, fallback: 'circuit-open', breakerAlerted: true }),
      sample({ attempted: 1, deduped: 1, fallback: 'target-not-ready' }),
    ]);
    expect(stats.attempted).toBe(7);
    expect(stats.delivered).toBe(4);
    expect(stats.successRate).toBeCloseTo(4 / 7, 10);
    expect(stats.tripEvents).toBe(2);
    expect(stats.breakerAlerted).toBe(2);
    expect(stats.fallbackTargetNotReady).toBe(1);
    expect(stats.fallbackCircuitOpen).toBe(2);
    expect(stats.degradedScans).toBe(3);
  });

  it('成功率随环形滚动重算：窗口只剩失败样本时归零而非沿用旧值', () => {
    resetDeliveryHealth();
    recordDeliveryScan(sample({ attempted: 2, delivered: 2 }));
    recordDeliveryScan(sample({ attempted: 2, delivered: 2 }));
    const ok = getDeliveryHealthReport(new DeliveryCircuitBreaker({ now: () => 0 }));
    expect(ok.window?.successRate).toBe(1);

    resetDeliveryHealth();
    recordDeliveryScan(sample({ attempted: 2, failed: 2 }));
    const bad = getDeliveryHealthReport(new DeliveryCircuitBreaker({ now: () => 0 }));
    expect(bad.window?.successRate).toBe(0);
    expect(bad.window?.degradedScans).toBe(0);
  });
});

describe('熔断快照与健康度同源', () => {
  it('report.breaker 与 breaker.snapshot() 逐字段相等（含跳闸与冷却剩余）', () => {
    resetDeliveryHealth();
    let nowMs = 1_000;
    const breaker = new DeliveryCircuitBreaker({ now: () => nowMs });
    breaker.recordFailure(1);
    breaker.recordFailure(1);
    expect(breaker.recordFailure(1)).toBe(true); // 第三次跳闸
    recordDeliveryScan(sample({ attempted: 1, failed: 1, at: new Date(nowMs).toISOString() }));
    nowMs += 60_000; // 过 1 分钟，冷却剩余应减少
    const report = getDeliveryHealthReport(breaker);
    const snap = breaker.snapshot();
    expect(report.breaker).toEqual(snap);
    expect(report.breaker.tripped).toBe(true);
    expect(report.breaker.alertsEmitted).toBe(1);
    expect(report.breaker.cooldownRemainingMs).toBe(240_000);
    expect(report.window?.failed).toBe(1);
  });

  it('resetDeliveryHealth 只清近窗，不动熔断状态（两者生命周期独立）', () => {
    const breaker = new DeliveryCircuitBreaker({ now: () => 0 });
    recordDeliveryScan(sample());
    breaker.recordFailure(3);
    resetDeliveryHealth();
    expect(getDeliveryHealthReport(breaker).available).toBe(false);
    expect(breaker.snapshot().tripped).toBe(true);
  });
});
