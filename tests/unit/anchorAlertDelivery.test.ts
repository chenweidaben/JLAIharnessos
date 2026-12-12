/**
 * 告警投递适配器契约用例（S14-C2）
 *
 * 覆盖四类契约（全部零网络、零等待，用注入时钟驱动）：
 *  1) 幂等：同幂等键在抑制窗口内只投递一次；
 *  2) 重试：失败按指数退避重试，成功即停、耗尽即失败并给出原因；
 *  3) 超时：单次投递超时视为该次失败，不悬挂调用方；
 *  4) 重复抑制 + 默认关闭：`off` 模式与运营开关关闭时绝不产生外发。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { afterEach, describe, expect, it } from 'bun:test';

import {
  AlertDeliveryDispatcher,
  type AlertDeliveryEnvelope,
  createDryRunAdapter,
  DEFAULT_DELIVERY_POLICY,
  type DeliveryClock,
} from '../../src/bff/notify/alertDelivery.js';
import {
  anchorDeliveryModeFromEnv,
  buildAnchorDeliveryEnvelopes,
  deliverAnchorAlerts,
  deliveryBucketStart,
  getAnchorDeliveryDispatcher,
  setAnchorDeliveryDispatcher,
} from '../../src/bff/notify/anchorAlertDelivery.js';
import { type AnchorSlaAlertEvent,setNotifyConfig } from '../../src/bff/notify/notifyChannels.js';

const EVENT: AnchorSlaAlertEvent = {
  overdueTotal: 3,
  overdueByPriority: { P0: 1, P1: 1, P2: 1 },
  p0Backlog: 2,
  topOverdue: ['P0(甲科) 超 200h', 'P1(乙科) 超 80h'],
};

/** 可推进的假时钟：sleep 只推进时间，不真等 */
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

const quiet = { log: (line: string) => void line };

afterEach(() => {
  setAnchorDeliveryDispatcher(null);
  setNotifyConfig({ enabled: { anchorSla: false, anchorP0Backlog: false } });
});

describe('投递模式与信封组装（纯函数）', () => {
  it('默认 off：未设置环境变量即不外发', () => {
    expect(anchorDeliveryModeFromEnv({})).toBe('off');
    expect(anchorDeliveryModeFromEnv({ ANCHOR_ALERT_DELIVERY: 'off' })).toBe('off');
    expect(anchorDeliveryModeFromEnv({ ANCHOR_ALERT_DELIVERY: 'DRY-RUN' })).toBe('dry-run');
    // 未知值一律 fail-safe 回落 off，避免拼错开关就真外发
    expect(anchorDeliveryModeFromEnv({ ANCHOR_ALERT_DELIVERY: 'on' })).toBe('off');
  });

  it('运营开关关闭时不组装任何信封（双保险的第二道）', () => {
    const envelopes = buildAnchorDeliveryEnvelopes(
      EVENT,
      { now: new Date('2026-12-13T02:00:00.000Z') },
      { anchorSla: false, anchorP0Backlog: false },
    );
    expect(envelopes).toEqual([]);
  });

  it('两类事件各自独立：只开 P0 开关时只产出 P0 信封', () => {
    const envelopes = buildAnchorDeliveryEnvelopes(
      EVENT,
      { now: new Date('2026-12-13T02:00:00.000Z') },
      { anchorSla: false, anchorP0Backlog: true },
    );
    expect(envelopes).toHaveLength(1);
    expect(envelopes[0]?.kind).toBe('anchorP0Backlog');
    expect(envelopes[0]?.text).toContain('P0 未关闭积压：2 条');
  });

  it('幂等键按抑制窗口分桶：同桶稳定、跨桶变化', () => {
    const suppressionMs = 30 * 60 * 1_000;
    const base = Date.parse('2026-12-13T02:00:00.000Z');
    const a = buildAnchorDeliveryEnvelopes(EVENT, { now: new Date(base) }, { anchorSla: true, anchorP0Backlog: false });
    const b = buildAnchorDeliveryEnvelopes(EVENT, { now: new Date(base + 60_000) }, { anchorSla: true, anchorP0Backlog: false });
    const c = buildAnchorDeliveryEnvelopes(EVENT, { now: new Date(base + suppressionMs) }, { anchorSla: true, anchorP0Backlog: false });
    expect(a[0]?.idempotencyKey).toBe(b[0]?.idempotencyKey);
    expect(a[0]?.idempotencyKey).not.toBe(c[0]?.idempotencyKey);
    expect(deliveryBucketStart(base, suppressionMs)).toBe(base);
    expect(deliveryBucketStart(base + suppressionMs, suppressionMs)).toBe(base + suppressionMs);
    // 抑制窗口为 0 时不做分桶（键随时间变化），避免「关闭抑制」被误当成永久去重
    expect(deliveryBucketStart(base, 0)).toBe(base);
  });
});

describe('编排器：幂等 / 重试 / 超时', () => {
  const envelope = (key: string): AlertDeliveryEnvelope => ({
    idempotencyKey: key,
    kind: 'anchorSla',
    title: '标题',
    text: '正文',
    occurredAt: new Date(0).toISOString(),
  });

  it('幂等：同键第二次投递被抑制（attempts=0、adaptor 只被调用一次）', async () => {
    const adapter = createDryRunAdapter(quiet);
    const dispatcher = new AlertDeliveryDispatcher(adapter, { suppressionMs: 60_000 }, fakeClock());
    const first = await dispatcher.deliver(envelope('k1'));
    const second = await dispatcher.deliver(envelope('k1'));
    expect(first.delivered).toBe(true);
    expect(first.attempts).toBe(1);
    expect(second.deduped).toBe(true);
    expect(second.attempts).toBe(0);
    expect(adapter.calls()).toBe(1);
    expect(dispatcher.recent()).toHaveLength(2);
  });

  it('抑制窗口过期后允许再次投递', async () => {
    const adapter = createDryRunAdapter(quiet);
    const clock = fakeClock();
    const dispatcher = new AlertDeliveryDispatcher(adapter, { suppressionMs: 60_000 }, clock);
    await dispatcher.deliver(envelope('k2'));
    clock.advance(60_000);
    const again = await dispatcher.deliver(envelope('k2'));
    expect(again.delivered).toBe(true);
    expect(again.deduped).toBe(false);
    expect(adapter.calls()).toBe(2);
  });

  it('失败不写抑制表：下一轮扫描仍可重试', async () => {
    const adapter = createDryRunAdapter({ ...quiet, failFirst: 3 });
    const dispatcher = new AlertDeliveryDispatcher(adapter, { maxAttempts: 3, backoffMs: 0 }, fakeClock());
    const failed = await dispatcher.deliver(envelope('k3'));
    expect(failed.delivered).toBe(false);
    expect(failed.attempts).toBe(3);
    expect(failed.reason).toContain('重试耗尽');
    const retried = await dispatcher.deliver(envelope('k3'));
    expect(retried.delivered).toBe(true);
    expect(retried.attempts).toBe(1);
  });

  it('重试：前两次失败、第三次成功（指数退避按策略推进）', async () => {
    const adapter = createDryRunAdapter({ ...quiet, failFirst: 2 });
    const clock = fakeClock();
    const dispatcher = new AlertDeliveryDispatcher(adapter, { maxAttempts: 3, backoffMs: 100 }, clock);
    const outcome = await dispatcher.deliver(envelope('k4'));
    expect(outcome.delivered).toBe(true);
    expect(outcome.attempts).toBe(3);
    // 第 2 次前退避 100ms，第 3 次前退避 200ms（2^(n-2)）
    expect(outcome.elapsedMs).toBe(300);
    expect(adapter.records()).toHaveLength(1);
  });

  it('超时：单次投递超过 timeoutMs 视为失败，最终重试耗尽且不悬挂', async () => {
    const adapter = createDryRunAdapter({ ...quiet, latencyMs: 200 });
    const dispatcher = new AlertDeliveryDispatcher(
      adapter,
      { maxAttempts: 2, backoffMs: 0, timeoutMs: 20 },
      fakeClock(),
    );
    const outcome = await dispatcher.deliver(envelope('k5'));
    expect(outcome.delivered).toBe(false);
    expect(outcome.attempts).toBe(2);
    expect(outcome.reason).toContain('投递超时');
    expect(adapter.records()).toHaveLength(0);
  });

  it('适配器抛异常也会被兜住（不把异常抛给扫描请求）', async () => {
    const dispatcher = new AlertDeliveryDispatcher(
      {
        channel: 'boom',
        external: true,
        deliver: async () => {
          throw new Error('channel broke');
        },
      },
      { maxAttempts: 2, backoffMs: 0, timeoutMs: 0 },
      fakeClock(),
    );
    const outcome = await dispatcher.deliver(envelope('k6'));
    expect(outcome.delivered).toBe(false);
    expect(outcome.attempts).toBe(2);
    expect(outcome.reason).toContain('channel broke');
  });

  it('dry-run 适配器 external=false，且全程不触网', async () => {
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    // 只要被测代码发起任何网络请求，用例就会失败
     
    const fetchHost = globalThis as unknown as { fetch: unknown }; fetchHost.fetch = async () => {
      fetchCalls += 1;
      throw new Error('dry-run 不允许发起网络请求');
    };
    try {
      const adapter = createDryRunAdapter(quiet);
      const dispatcher = new AlertDeliveryDispatcher(adapter, {}, fakeClock());
      const outcome = await dispatcher.deliver(envelope('k7'));
      expect(outcome.delivered).toBe(true);
      expect(adapter.external).toBe(false);
      expect(adapter.channel).toBe('dry-run');
      expect(fetchCalls).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('接线层：deliverAnchorAlerts 的开关语义', () => {
  it('mode=off：即使运营开关打开也不投递', async () => {
    const adapter = createDryRunAdapter(quiet);
    setAnchorDeliveryDispatcher(new AlertDeliveryDispatcher(adapter, {}, fakeClock()));
    const report = await deliverAnchorAlerts(EVENT, {
      mode: 'off',
      switches: { anchorSla: true, anchorP0Backlog: true },
      now: new Date('2026-12-13T02:00:00.000Z'),
    });
    expect(report.mode).toBe('off');
    expect(report.attempted).toBe(2);
    expect(report.delivered).toBe(0);
    expect(adapter.calls()).toBe(0);
  });

  it('dry-run + 开关打开：两类事件各投递一次（dry-run 留痕）', async () => {
    const adapter = createDryRunAdapter(quiet);
    setAnchorDeliveryDispatcher(new AlertDeliveryDispatcher(adapter, {}, fakeClock()));
    const report = await deliverAnchorAlerts(EVENT, {
      mode: 'dry-run',
      switches: { anchorSla: true, anchorP0Backlog: true },
      now: new Date('2026-12-13T02:00:00.000Z'),
    });
    expect(report.delivered).toBe(2);
    expect(report.deduped).toBe(0);
    expect(report.failed).toBe(0);
    expect(adapter.records().map((e) => e.kind)).toEqual(['anchorSla', 'anchorP0Backlog']);
  });

  it('dry-run + 同窗口重复扫描：第二次全部被抑制', async () => {
    const adapter = createDryRunAdapter(quiet);
    setAnchorDeliveryDispatcher(new AlertDeliveryDispatcher(adapter, { suppressionMs: 30 * 60_000 }, fakeClock()));
    const switches = { anchorSla: true, anchorP0Backlog: true };
    const now = new Date('2026-12-13T02:00:00.000Z');
    const first = await deliverAnchorAlerts(EVENT, { mode: 'dry-run', switches, now });
    const second = await deliverAnchorAlerts(EVENT, { mode: 'dry-run', switches, now });
    expect(first.delivered).toBe(2);
    expect(second.delivered).toBe(0);
    expect(second.deduped).toBe(2);
    expect(adapter.calls()).toBe(2);
  });

  it('运营开关全关时即使 mode=dry-run 也不投递', async () => {
    const adapter = createDryRunAdapter(quiet);
    setAnchorDeliveryDispatcher(new AlertDeliveryDispatcher(adapter, {}, fakeClock()));
    const report = await deliverAnchorAlerts(EVENT, {
      mode: 'dry-run',
      switches: { anchorSla: false, anchorP0Backlog: false },
    });
    expect(report.attempted).toBe(0);
    expect(adapter.calls()).toBe(0);
  });

  it('进程级编排器默认即 dry-run（external=false），策略与默认口径一致', () => {
    const dispatcher = getAnchorDeliveryDispatcher();
    expect(dispatcher.channel).toBe('dry-run');
    expect(dispatcher.external).toBe(false);
    expect(dispatcher.getPolicy()).toEqual(DEFAULT_DELIVERY_POLICY);
  });
});
