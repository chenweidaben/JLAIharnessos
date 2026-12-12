/**
 * S16-C1 投递出口可观测：`/alerts/scan` 报告里的 transport 留痕 + 连续失败熔断
 *
 * 覆盖：
 *  1) transport：真实出口适配器的 calls/lastRequest 原样进报告，url 已脱敏（不含 token）；
 *     dry-run 与 off 时 transport 为 null（没有传输层动作）；
 *  2) 熔断：连续 3 轮全失败后跳闸，第 4 轮不再发起任何投递（适配器 calls 不增、attempted=0、
 *     skippedByBreaker 体现被跳过的信封数），且「一次性告警」只在跳闸那一轮 breakerAlerted=true；
 *  3) 失败计数可复位：成功后清零，再失败从 1 重新累计，不会粘死在熔断态；
 *  4) 人工 reset 后恢复投递。
 *
 * 全部用例零网络：适配器是注入桩，绝不调用全局 fetch。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import {
  type AlertDeliveryAdapter,
  type AlertDeliveryAttemptResult,
  AlertDeliveryDispatcher,
  type AlertDeliveryEnvelope,
  type DeliveryClock,
} from '../../src/bff/notify/alertDelivery.js';
import {
  deliverAnchorAlerts,
  getAnchorDeliveryBreaker,
  resetAnchorDeliveryBreaker,
  setAnchorDeliveryDispatcher,
} from '../../src/bff/notify/anchorAlertDelivery.js';
import { type AnchorSlaAlertEvent,setNotifyConfig } from '../../src/bff/notify/notifyChannels.js';

const EVENT: AnchorSlaAlertEvent = {
  overdueTotal: 2,
  overdueByPriority: { P0: 0, P1: 2, P2: 0 },
  p0Backlog: 0,
  topOverdue: ['P1(丙科) 超 90h'],
};

/** 只开 SLA 开关 → 每次扫描恰好 1 个信封，便于按「轮」计数 */
const SWITCHES = { anchorSla: true, anchorP0Backlog: false };

function fakeClock(start = 1_700_000_000_000): DeliveryClock & { advance(ms: number): void } {
  let now = start;
  return {
    now: () => now,
    sleep: async (ms: number) => {
      if (ms > 0) now += ms;
    },
    advance: (ms: number) => {
      now += ms;
    },
  };
}

interface ProbeAdapter extends AlertDeliveryAdapter {
  calls(): number;
  lastRequest(): { url: string; bodyBytes: number; at: string } | null;
}

/**
 * 可编排的适配器桩：`failFirst` 次投递失败，之后成功；`alwaysFail` 恒失败。
 * 留痕里刻意带一个已被脱敏的 URL（`token=***`），用于证明报告不回显凭据。
 */
function probeAdapter(opts: { failFirst?: number; alwaysFail?: boolean } = {}): ProbeAdapter {
  const failFirst = opts.failFirst ?? 0;
  let calls = 0;
  let last: { url: string; bodyBytes: number; at: string } | null = null;
  return {
    channel: 'webhook',
    external: true,
    async deliver(envelope: AlertDeliveryEnvelope): Promise<AlertDeliveryAttemptResult> {
      calls += 1;
      last = {
        url: 'http://127.0.0.1:9/hook?token=***',
        bodyBytes: JSON.stringify({ idempotencyKey: envelope.idempotencyKey }).length,
        at: new Date().toISOString(),
      };
      if (opts.alwaysFail === true || calls <= failFirst) {
        return { ok: false, reason: `桩失败（第 ${calls} 次）` };
      }
      return { ok: true };
    },
    calls: () => calls,
    lastRequest: () => (last === null ? null : { ...last }),
  };
}

/** 单次投递、零抑制窗口的编排器（避免幂等抑制干扰熔断计数） */
function dispatcherWith(adapter: AlertDeliveryAdapter, clock: DeliveryClock): AlertDeliveryDispatcher {
  return new AlertDeliveryDispatcher(
    adapter,
    { maxAttempts: 1, backoffMs: 0, timeoutMs: 0, suppressionMs: 0 },
    clock,
  );
}

beforeEach(() => {
  setAnchorDeliveryDispatcher(null);
  resetAnchorDeliveryBreaker();
});

afterEach(() => {
  setAnchorDeliveryDispatcher(null);
  resetAnchorDeliveryBreaker();
  setNotifyConfig({ enabled: { anchorSla: false, anchorP0Backlog: false } });
});

describe('投递出口可观测（transport 留痕）', () => {
  it('dry-run：只有调用计数、无 lastRequest（没有传输层动作，也绝不记地址）', async () => {
    setAnchorDeliveryDispatcher(null);
    const report = await deliverAnchorAlerts(EVENT, { mode: 'dry-run', switches: SWITCHES });
    expect(report.channel).toBe('dry-run');
    expect(report.delivered).toBe(1);
    // dry-run 适配器实现了 calls()（便于断言重试次数），但没有任何 HTTP 留痕
    expect(report.transport?.calls).toBe(1);
    expect(report.transport?.lastRequest).toBeNull();
    expect(report.breaker.tripped).toBe(false);
    expect(report.fallback).toBeNull();
  });

  it('真实出口：calls 与 lastRequest 进报告，且 url 已脱敏（不含凭据）', async () => {
    const adapter = probeAdapter();
    setAnchorDeliveryDispatcher(dispatcherWith(adapter, fakeClock()));
    const report = await deliverAnchorAlerts(EVENT, { mode: 'dry-run', switches: SWITCHES });
    expect(report.transport).not.toBeNull();
    expect(report.transport?.calls).toBe(1);
    const last = report.transport?.lastRequest as { url: string; bodyBytes: number; at: string };
    expect(last.url).toContain('token=***');
    expect(last.url).not.toContain('secret');
    expect(last.bodyBytes).toBeGreaterThan(0);
    expect(last.at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('off：无信封可投时 transport 亦为 null（不假装发过请求）', async () => {
    const report = await deliverAnchorAlerts(EVENT, { mode: 'off', switches: SWITCHES });
    expect(report.mode).toBe('off');
    expect(report.attempted).toBe(1);
    expect(report.transport).toBeNull();
    expect(report.breaker.tripped).toBe(false);
  });
});

describe('连续失败熔断（自动回落 off + 一次性告警 + 可复位）', () => {
  it('连续 3 轮全失败后跳闸：第 4 轮零投递，且只告警一次', async () => {
    const adapter = probeAdapter({ alwaysFail: true });
    setAnchorDeliveryDispatcher(dispatcherWith(adapter, fakeClock()));

    const first = await deliverAnchorAlerts(EVENT, { mode: 'dry-run', switches: SWITCHES });
    const second = await deliverAnchorAlerts(EVENT, { mode: 'dry-run', switches: SWITCHES });
    const third = await deliverAnchorAlerts(EVENT, { mode: 'dry-run', switches: SWITCHES });

    expect(first.failed).toBe(1);
    expect(first.breakerAlerted).toBe(false);
    expect(second.breakerAlerted).toBe(false);
    // 第 3 轮：跳闸 + 一次性告警
    expect(third.breakerAlerted).toBe(true);
    expect(third.breaker.tripped).toBe(true);
    expect(third.breaker.alertsEmitted).toBe(1);
    expect(adapter.calls()).toBe(3);

    const fourth = await deliverAnchorAlerts(EVENT, { mode: 'dry-run', switches: SWITCHES });
    expect(fourth.attempted).toBe(0);
    expect(fourth.skippedByBreaker).toBe(1);
    expect(fourth.fallback).toBe('circuit-open');
    expect(fourth.breakerAlerted).toBe(false); // 不重复告警
    expect(fourth.attempted).toBe(0); // 熔断后不再发起
    expect(adapter.calls()).toBe(3); // 关键：适配器调用次数不变 → 真的没发请求
    expect(fourth.transport).toBeNull();
  });

  it('成功后失败计数复位：不会把熔断粘死', async () => {
    const state = { failing: true };
    const adapter: AlertDeliveryAdapter & { calls(): number } = {
      channel: 'webhook',
      external: true,
      async deliver(): Promise<AlertDeliveryAttemptResult> {
        adapterCalls += 1;
        return state.failing ? { ok: false, reason: '桩失败' } : { ok: true };
      },
      calls: () => adapterCalls,
    };
    let adapterCalls = 0;
    setAnchorDeliveryDispatcher(dispatcherWith(adapter, fakeClock()));

    const a = await deliverAnchorAlerts(EVENT, { mode: 'dry-run', switches: SWITCHES });
    const b = await deliverAnchorAlerts(EVENT, { mode: 'dry-run', switches: SWITCHES });
    expect(a.failed).toBe(1);
    expect(b.failed).toBe(1);
    expect(b.breaker.tripped).toBe(false);
    expect(b.breaker.consecutiveFailures).toBe(2);

    state.failing = false;
    const c = await deliverAnchorAlerts(EVENT, { mode: 'dry-run', switches: SWITCHES });
    expect(c.delivered).toBe(1);
    expect(c.breaker.consecutiveFailures).toBe(0); // 复位
    expect(c.breaker.tripped).toBe(false);

    state.failing = true;
    const d = await deliverAnchorAlerts(EVENT, { mode: 'dry-run', switches: SWITCHES });
    expect(d.failed).toBe(1);
    expect(d.breaker.consecutiveFailures).toBe(1); // 从 1 重新累计
    expect(d.breaker.tripped).toBe(false);
  });

  it('人工 reset 后恢复投递（冷却期内也可立即放行）', async () => {
    const adapter = probeAdapter({ alwaysFail: true });
    setAnchorDeliveryDispatcher(dispatcherWith(adapter, fakeClock()));
    for (let i = 0; i < 3; i += 1) {
      await deliverAnchorAlerts(EVENT, { mode: 'dry-run', switches: SWITCHES });
    }
    expect(getAnchorDeliveryBreaker().tripped).toBe(true);
    const blocked = await deliverAnchorAlerts(EVENT, { mode: 'dry-run', switches: SWITCHES });
    expect(blocked.attempted).toBe(0);

    resetAnchorDeliveryBreaker();
    expect(getAnchorDeliveryBreaker().tripped).toBe(false);
    const resumed = await deliverAnchorAlerts(EVENT, { mode: 'dry-run', switches: SWITCHES });
    expect(resumed.attempted).toBe(1);
    expect(adapter.calls()).toBe(4); // 复位后确实又发了一次
  });

  it('出口未就绪（模式 webhook 但无地址）→ 回落 off 且标注 target-not-ready，不触发熔断计数', async () => {
    const report = await deliverAnchorAlerts(EVENT, { mode: 'webhook', switches: SWITCHES });
    expect(report.mode).toBe('off');
    expect(report.channel).toBe('none');
    expect(report.fallback).toBe('target-not-ready');
    expect(report.transport).toBeNull();
    expect(report.breaker.consecutiveFailures).toBe(0);
    expect(report.breaker.tripped).toBe(false);
  });
});
