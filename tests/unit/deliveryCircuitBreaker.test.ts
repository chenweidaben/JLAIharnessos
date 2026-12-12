/**
 * S16-C1 告警投递「连续失败熔断」器单测
 *
 * 断言五条不变量：
 *  1) 连续失败达阈值才跳闸，`recordFailure` 只在跳闸那一次返回 true（一次性告警的触发点）；
 *  2) 跳闸后继续失败不再重复告警，但失败计数继续累加（可观测）；
 *  3) 任意一次成功即清零并解除熔断（失败计数不粘死）；
 *  4) 冷却期内阻断投递；冷却到期半开放行一次试探；
 *  5) `reset()` 人工复位后计数、跳闸标记与告警计数全部归零。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, it } from 'bun:test';

import {
  DEFAULT_BREAKER_COOLDOWN_MS,
  DEFAULT_BREAKER_THRESHOLD,
  DeliveryCircuitBreaker,
} from '../../src/bff/notify/deliveryCircuitBreaker.js';

function clock(start = 1_700_000_000_000) {
  let now = start;
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

const quiet = { log: (line: string) => void line };

describe('连续失败熔断器（纯内存状态机）', () => {
  it('默认阈值 3、冷却 5 分钟，初始未熔断', () => {
    const breaker = new DeliveryCircuitBreaker(quiet);
    const snap = breaker.snapshot();
    expect(snap.threshold).toBe(DEFAULT_BREAKER_THRESHOLD);
    expect(snap.cooldownMs).toBe(DEFAULT_BREAKER_COOLDOWN_MS);
    expect(snap.tripped).toBe(false);
    expect(snap.consecutiveFailures).toBe(0);
    expect(snap.alertsEmitted).toBe(0);
    expect(breaker.allowAttempt()).toBe(true);
  });

  it('未达阈值不跳闸：前 2 次全失败仍放行', () => {
    const c = clock();
    const breaker = new DeliveryCircuitBreaker({ ...quiet, now: c.now });
    expect(breaker.recordFailure()).toBe(false);
    expect(breaker.recordFailure()).toBe(false);
    expect(breaker.tripped).toBe(false);
    expect(breaker.consecutiveFailures).toBe(2);
    expect(breaker.allowAttempt()).toBe(true);
  });

  it('达阈值跳闸：只有跳闸那一次返回 true（一次性告警），其后不再重复', () => {
    const c = clock();
    const breaker = new DeliveryCircuitBreaker({ ...quiet, now: c.now });
    breaker.recordFailure();
    breaker.recordFailure();
    expect(breaker.recordFailure()).toBe(true); // 第 3 次：跳闸 + 告警
    expect(breaker.tripped).toBe(true);
    expect(breaker.consecutiveFailures).toBe(3);
    expect(breaker.snapshot().alertsEmitted).toBe(1);
    // 跳闸后继续失败：false（不重复告警）且计数仍累加
    expect(breaker.recordFailure()).toBe(false);
    expect(breaker.consecutiveFailures).toBe(4);
    expect(breaker.snapshot().alertsEmitted).toBe(1);
    // 熔断期间阻断投递
    expect(breaker.allowAttempt()).toBe(false);
  });

  it('一次成功即复位：失败计数清零、熔断解除（不粘死）', () => {
    const c = clock();
    const breaker = new DeliveryCircuitBreaker({ ...quiet, now: c.now });
    breaker.recordFailure();
    breaker.recordFailure();
    breaker.recordSuccess();
    expect(breaker.consecutiveFailures).toBe(0);
    expect(breaker.tripped).toBe(false);
    expect(breaker.snapshot().lastSuccessAt).not.toBeNull();
    // 复位后再失败需重新累计到阈值才跳闸
    breaker.recordFailure();
    breaker.recordFailure();
    expect(breaker.tripped).toBe(false);
    expect(breaker.recordFailure()).toBe(true);
  });

  it('冷却期半开：到期自动解除熔断并清零，放行一次试探', () => {
    const c = clock();
    const breaker = new DeliveryCircuitBreaker({ ...quiet, now: c.now, cooldownMs: 1_000 });
    breaker.recordFailure();
    breaker.recordFailure();
    breaker.recordFailure();
    expect(breaker.allowAttempt()).toBe(false);
    expect(breaker.snapshot().cooldownRemainingMs).toBe(1_000);
    c.advance(999);
    expect(breaker.allowAttempt()).toBe(false);
    c.advance(1);
    expect(breaker.allowAttempt()).toBe(true);
    expect(breaker.tripped).toBe(false);
    expect(breaker.consecutiveFailures).toBe(0);
  });

  it('冷却为 0 时只能人工复位（不会自动半开）', () => {
    const c = clock();
    const breaker = new DeliveryCircuitBreaker({ ...quiet, now: c.now, cooldownMs: 0 });
    for (let i = 0; i < 3; i += 1) breaker.recordFailure();
    c.advance(24 * 60 * 60 * 1_000);
    expect(breaker.allowAttempt()).toBe(false);
  });

  it('reset() 人工复位：计数、跳闸与告警计数全部归零', () => {
    const c = clock();
    const breaker = new DeliveryCircuitBreaker({ ...quiet, now: c.now });
    breaker.recordFailure();
    breaker.recordFailure();
    breaker.recordFailure();
    expect(breaker.snapshot().alertsEmitted).toBe(1);
    breaker.reset();
    const snap = breaker.snapshot();
    expect(snap.tripped).toBe(false);
    expect(snap.consecutiveFailures).toBe(0);
    expect(snap.alertsEmitted).toBe(0);
    expect(snap.trippedAt).toBeNull();
    expect(snap.lastFailureAt).toBeNull();
    expect(snap.lastSuccessAt).toBeNull();
  });

  it('多失败计数（整轮 2 条全失败）按条数累加，阈值按失败条数而非轮数判定', () => {
    const c = clock();
    const breaker = new DeliveryCircuitBreaker({ ...quiet, now: c.now, threshold: 3 });
    expect(breaker.recordFailure(2)).toBe(false);
    expect(breaker.consecutiveFailures).toBe(2);
    expect(breaker.recordFailure(2)).toBe(true);
    expect(breaker.consecutiveFailures).toBe(4);
  });
});
