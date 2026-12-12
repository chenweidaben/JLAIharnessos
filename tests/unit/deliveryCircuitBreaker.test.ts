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

describe('进程重启语义（S18-C3：内存态重启清零，不持久化）', () => {
  it('重启等价于新实例：失败计数、跳闸标记、告警计数与时间戳全不继承', () => {
    const c = clock();
    const before = new DeliveryCircuitBreaker({ ...quiet, now: c.now });
    for (let i = 0; i < 4; i += 1) before.recordFailure();
    expect(before.snapshot().tripped).toBe(true);
    expect(before.snapshot().consecutiveFailures).toBe(4);
    expect(before.snapshot().alertsEmitted).toBe(1);

    // 模拟进程重启：同一时钟下新建实例（无任何持久化恢复）
    const after = new DeliveryCircuitBreaker({ ...quiet, now: c.now });
    const snap = after.snapshot();
    expect(snap.tripped).toBe(false);
    expect(snap.consecutiveFailures).toBe(0);
    expect(snap.alertsEmitted).toBe(0);
    expect(snap.trippedAt).toBeNull();
    expect(snap.lastFailureAt).toBeNull();
    expect(snap.lastSuccessAt).toBeNull();
    // 出口修复后首轮即可真实探测（不被陈旧跳闸挡住）
    expect(after.allowAttempt()).toBe(true);
  });

  it('冷却窗口不跨重启：新实例 cooldownRemainingMs 恒为 0', () => {
    const c = clock();
    const before = new DeliveryCircuitBreaker({ ...quiet, now: c.now, cooldownMs: 60_000 });
    for (let i = 0; i < 3; i += 1) before.recordFailure();
    expect(before.snapshot().cooldownRemainingMs).toBe(60_000);

    const after = new DeliveryCircuitBreaker({ ...quiet, now: c.now, cooldownMs: 60_000 });
    expect(after.snapshot().cooldownRemainingMs).toBe(0);
    expect(after.snapshot().tripped).toBe(false);
  });

  it('同一跳闸事件内一次性告警至多 1 次（多轮失败不重复发）', () => {
    const c = clock();
    const breaker = new DeliveryCircuitBreaker({ ...quiet, now: c.now });
    const alerted: boolean[] = [];
    for (let round = 0; round < 6; round += 1) {
      c.advance(1_000);
      alerted.push(breaker.recordFailure());
    }
    // 只有第 3 轮（刚好达阈值）返回 true
    expect(alerted).toEqual([false, false, true, false, false, false]);
    expect(breaker.snapshot().alertsEmitted).toBe(1);
    expect(breaker.consecutiveFailures).toBe(6);
  });

  it('冷却半开后再失败 = 新的一次跳闸事件，告警计数 +1（不是重复发旧告警）', () => {
    const c = clock();
    const breaker = new DeliveryCircuitBreaker({ ...quiet, now: c.now, cooldownMs: 1_000 });
    for (let i = 0; i < 3; i += 1) breaker.recordFailure();
    expect(breaker.snapshot().alertsEmitted).toBe(1);

    c.advance(1_000);
    expect(breaker.allowAttempt()).toBe(true); // 半开放行一次
    expect(breaker.consecutiveFailures).toBe(0);
    // 试探性投递再次全失败：需重新累计到阈值才构成第二次跳闸事件
    expect(breaker.recordFailure()).toBe(false);
    expect(breaker.recordFailure()).toBe(false);
    expect(breaker.recordFailure()).toBe(true);
    expect(breaker.snapshot().alertsEmitted).toBe(2);
  });

  it('重启后告警计数从 0 重算：新进程再次达阈值视为新事件并再次返回 true', () => {
    const c = clock();
    const before = new DeliveryCircuitBreaker({ ...quiet, now: c.now });
    for (let i = 0; i < 3; i += 1) before.recordFailure();
    expect(before.snapshot().alertsEmitted).toBe(1);

    const after = new DeliveryCircuitBreaker({ ...quiet, now: c.now });
    expect(after.recordFailure()).toBe(false);
    expect(after.recordFailure()).toBe(false);
    expect(after.recordFailure()).toBe(true); // 新进程的新跳闸事件
    expect(after.snapshot().alertsEmitted).toBe(1);
  });
});
