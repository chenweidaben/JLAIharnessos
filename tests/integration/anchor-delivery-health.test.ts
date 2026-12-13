/**
 * S18-C1 值班健康度上屏（路由层，真实 PG）
 *
 * 覆盖：
 *  - 未登录 → 401（`/metrics/live` 与 `/metrics/delivery` 都是权限码之前先判登录）；
 *  - 进程启动后尚未扫描 → `/metrics/delivery` 503/50300，`/metrics/live` 的 delivery 段
 *    `available=false / reason=no-scans-yet / window=null`（**不返回假零**）；
 *  - 扫描一轮（off 模式，零外发）→ 两个端点的 delivery 段同时可用，且 breaker 段与
 *    进程级熔断器 `snapshot()` 逐字段相等（同一真相，前端不重算）；
 *  - 连续失败 3 轮 → 熔断跳闸：近窗 failed=3、breakerAlerted=1；第 4 轮被跳过
 *    （skippedByBreaker=1、fallback=circuit-open），一次性告警不重复。
 *
 * 隔离：本文件不写业务表，只读 `/metrics/live`（视图）与进程内状态；不触发任何外发
 * （off 模式 + 失败的 mock 适配器都在进程内，零网络）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import './_entry';

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';

import { newCtx } from '../../src/bff/middleware/auth.js';
import { AlertDeliveryDispatcher } from '../../src/bff/notify/alertDelivery.js';
import {
  deliverAnchorAlerts,
  getAnchorDeliveryBreaker,
  resetAnchorDeliveryBreaker,
  setAnchorDeliveryDispatcher,
} from '../../src/bff/notify/anchorAlertDelivery.js';
import { resetDeliveryHealth } from '../../src/bff/notify/deliveryHealth.js';
import { anchorReviewRoutes } from '../../src/bff/routes/anchorReview.js';
import type { Ctx } from '../../src/bff/types.js';
import { closeDbForTest } from '../../src/db/pool.js';

const METRICS = 'anchor_gap:metrics';
const ACTOR_METRICS = '00000000-0000-4000-8000-00000000f501';

interface ApiEnvelope { code: number; message?: string; data?: unknown }
interface CallUser { id: string; name: string; roles: string[]; permissions?: string[] }
interface DeliveryBreakerView {
  threshold: number;
  cooldownMs: number;
  consecutiveFailures: number;
  tripped: boolean;
  trippedAt: string | null;
  cooldownRemainingMs: number;
  alertsEmitted: number;
  lastFailureAt: string | null;
  lastSuccessAt: string | null;
}
interface DeliveryWindowView {
  windowSize: number;
  scans: number;
  attempted: number;
  delivered: number;
  deduped: number;
  failed: number;
  skippedByBreaker: number;
  fallbackTargetNotReady: number;
  fallbackCircuitOpen: number;
  breakerAlerted: number;
  /** S19-C3 趋势维度：跳闸事件数（= 一次性告警发出次数） */
  tripEvents: number;
  /** S19-C3 趋势维度：回落 off 的轮数（targetNotReady + circuitOpen） */
  degradedScans: number;
  /** S19-C3 趋势维度：近窗成功率 = delivered/attempted，attempted=0 时为 null */
  successRate: number | null;
  lastScanAt: string | null;
  lastMode: string | null;
}
interface DeliveryView {
  available: boolean;
  reason: string | null;
  mode: string | null;
  breaker: DeliveryBreakerView;
  window: DeliveryWindowView | null;
}

const METRICS_USER: CallUser = { id: ACTOR_METRICS, name: 'S18 值班健康度', roles: ['doctor'], permissions: [METRICS] };

function handlerOf(method: string, path: string) {
  const route = anchorReviewRoutes.find((r) => r.method === method && r.path === path);
  if (!route) throw new Error(`路由未找到：${method} ${path}`);
  return route.handle;
}

async function call(input: {
  method: string;
  path: string;
  query?: Record<string, string>;
  user?: CallUser | null;
}): Promise<{ status: number; body: ApiEnvelope }> {
  const query = new URLSearchParams(input.query ?? {});
  const req = new Request(`http://localhost${input.path}?${query.toString()}`, { method: input.method });
  const ctx: Ctx = newCtx(req, {}, query, null, '127.0.0.1');
  if (input.user !== null && input.user !== undefined) ctx.user = input.user;
  const res = await handlerOf(input.method, input.path)(ctx);
  return { status: res.status, body: (await res.json()) as ApiEnvelope };
}

function deliveryOf(body: ApiEnvelope): DeliveryView {
  const data = body.data as { delivery?: DeliveryView } | null;
  const view = data?.delivery;
  if (!view) throw new Error('响应里没有 delivery 段');
  return view;
}

const LIVE = '/api/v1/anchor-review/metrics/live';
const HEALTH = '/api/v1/anchor-review/metrics/delivery';

function event(overdueTotal = 1): Parameters<typeof deliverAnchorAlerts>[0] {
  return {
    overdueTotal,
    overdueByPriority: { P0: overdueTotal, P1: 0, P2: 0 },
    p0Backlog: 0,
    topOverdue: overdueTotal > 0 ? ['S18 样本'] : [],
  };
}

beforeAll(() => {
  resetAnchorDeliveryBreaker();
  resetDeliveryHealth();
});

afterAll(() => {
  setAnchorDeliveryDispatcher(null);
  resetAnchorDeliveryBreaker();
  resetDeliveryHealth();
  closeDbForTest();
});

describe('S18-C1 值班健康度：鉴权与缺数降级', () => {
  it('未登录 → 两个端点都 401/40100，且不产生任何数据', async () => {
    for (const path of [LIVE, HEALTH]) {
      const res = await call({ method: 'GET', path, user: null });
      expect(res.status).toBe(401);
      expect(res.body.code).toBe(40100);
    }
  }, 30000);

  it('进程启动后尚未扫描 → /metrics/delivery 503；/metrics/live 的 delivery 段显式不可用', async () => {
    const health = await call({ method: 'GET', path: HEALTH, user: METRICS_USER });
    expect(health.status).toBe(503);
    expect(health.body.code).toBe(50300);
    expect(health.body.message ?? '').toContain('尚未执行');

    const live = await call({ method: 'GET', path: LIVE, user: METRICS_USER });
    expect(live.status).toBe(200);
    const view = deliveryOf(live.body);
    expect(view.available).toBe(false);
    expect(view.reason).toBe('no-scans-yet');
    expect(view.window).toBeNull();
    expect(view.mode).toBeNull();
    // 缺数时熔断态仍可展示（服务端真相），但计数不能被"补齐"成假的
    expect(view.breaker).toEqual(getAnchorDeliveryBreaker().snapshot() as unknown as DeliveryBreakerView);
  }, 30000);

  it('三态语义正反例：200+available=false 只属于 /metrics/live；503 只属于 /metrics/delivery；永不用 501', async () => {
    const live = await call({ method: 'GET', path: LIVE, user: METRICS_USER });
    expect(live.status).toBe(200); // A/B 态都不得把看板整体打成 5xx
    expect(live.body.code).toBe(0);
    expect(deliveryOf(live.body).available).toBe(false);

    const health = await call({ method: 'GET', path: HEALTH, user: METRICS_USER });
    expect(health.status).toBe(503);
    expect(health.body.code).toBe(50300);
    // C 态不得夹带任何 window（否则前端可能误读成"可用但有 0"）
    expect(health.body.data ?? null).toBeNull();
    expect(health.body.message ?? '').toContain('暂不可用');

    for (const res of [live, health]) {
      expect(res.status).not.toBe(501);
      expect(String(res.body.code).startsWith('501')).toBe(false);
    }
  }, 30000);
});

describe('S18-C1 值班健康度：扫描后可用且同源', () => {
  it('off 模式扫描一轮（零外发）→ 两端点都可用，breaker 与进程级熔断器逐字段相等', async () => {
    const report = await deliverAnchorAlerts(event(), { mode: 'off' });
    expect(report.mode).toBe('off');
    expect(report.attempted).toBe(0);

    const health = await call({ method: 'GET', path: HEALTH, user: METRICS_USER });
    expect(health.status).toBe(200);
    expect(health.body.code).toBe(0);
    const view = health.body.data as DeliveryView;
    expect(view.available).toBe(true);
    expect(view.reason).toBeNull();
    expect(view.mode).toBe('off');
    expect(view.window?.scans).toBe(1);
    expect(view.window?.attempted).toBe(0);
    expect(view.window?.lastMode).toBe('off');
    // S19-C3：off 模式没有真实投递尝试 → 成功率必须是 null（不编造 0%/100%），降级 0 轮
    expect(view.window?.successRate).toBeNull();
    expect(view.window?.tripEvents).toBe(0);
    expect(view.window?.degradedScans).toBe(0);
    expect(view.breaker).toEqual(getAnchorDeliveryBreaker().snapshot() as unknown as DeliveryBreakerView);

    const live = await call({ method: 'GET', path: LIVE, user: METRICS_USER });
    expect(deliveryOf(live.body)).toEqual(view);
    // /metrics/live 原有队列指标形状不受影响（集成库队列可能为空 → 视图返回 0 行也合法）
    const liveRows = (live.body.data as { rows: unknown[] }).rows;
    expect(Array.isArray(liveRows)).toBe(true);
  }, 30000);

  it('scope=dept（含科室下钻）与 hospital 共享同一份 delivery 快照；非法 scope 不静默回落', async () => {
    const hospital = await call({ method: 'GET', path: LIVE, user: METRICS_USER });
    expect(hospital.status).toBe(200);
    const hospitalView = deliveryOf(hospital.body);
    expect(hospitalView.available).toBe(true);

    const dept = await call({ method: 'GET', path: LIVE, query: { scope: 'dept' }, user: METRICS_USER });
    expect(dept.status).toBe(200);
    const deptData = dept.body.data as { scope: string; departments: string[]; rows: unknown[] };
    expect(deptData.scope).toBe('dept');
    expect(Array.isArray(deptData.departments)).toBe(true);
    expect(Array.isArray(deptData.rows)).toBe(true);
    // 同一份进程内真相：不同 scope 不得各自算一套（前端因此不需要重算）
    expect(deliveryOf(dept.body)).toEqual(hospitalView);

    const drill = await call({
      method: 'GET',
      path: LIVE,
      query: { scope: 'dept', department: 'no-such-dept-s18' },
      user: METRICS_USER,
    });
    expect(drill.status).toBe(200);
    const drillData = drill.body.data as { scope: string; rows: unknown[] };
    expect(drillData.scope).toBe('dept');
    expect(Array.isArray(drillData.rows)).toBe(true);
    expect(deliveryOf(drill.body)).toEqual(hospitalView);

    const bad = await call({ method: 'GET', path: LIVE, query: { scope: 'ward' }, user: METRICS_USER });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe(40000);
  }, 30000);

  it('连续 3 轮全失败 → 跳闸一次告警；第 4 轮被熔断跳过且不重复告警', async () => {
    // 进程内失败适配器（零网络）：每次 deliver 直接返回失败，并用闭包计数证明"熔断后不再触达"
    let mockCalls = 0;
    setAnchorDeliveryDispatcher(new AlertDeliveryDispatcher(
      {
        channel: 'failing-mock',
        external: false,
        deliver: async () => {
          mockCalls += 1;
          return { ok: false, reason: 'mock-down' };
        },
      },
      { maxAttempts: 1, backoffMs: 0, timeoutMs: 0, suppressionMs: 30_000 },
      { now: () => Date.now(), sleep: async () => {} },
    ));
    const switches = { anchorSla: true, anchorP0Backlog: false };

    const r1 = await deliverAnchorAlerts(event(), { mode: 'dry-run', switches });
    const r2 = await deliverAnchorAlerts(event(), { mode: 'dry-run', switches });
    const r3 = await deliverAnchorAlerts(event(), { mode: 'dry-run', switches });
    expect(r1.failed).toBe(1);
    expect(r2.failed).toBe(1);
    expect(r3.failed).toBe(1);
    expect(r3.breakerAlerted).toBe(true); // 跳闸这一次告警
    expect(r3.breaker.tripped).toBe(true);
    expect(r3.breaker.alertsEmitted).toBe(1);

    const r4 = await deliverAnchorAlerts(event(), { mode: 'dry-run', switches });
    expect(r4.attempted).toBe(0);
    expect(r4.fallback).toBe('circuit-open');
    expect(r4.skippedByBreaker).toBe(1);
    expect(r4.breakerAlerted).toBe(false); // 一次性告警不重复
    expect(r4.breaker.alertsEmitted).toBe(1);
    // 熔断期不触达适配器：transport 为 null（本轮无请求），且 mock 只被前 3 轮各调一次
    expect(r4.transport).toBeNull();
    expect(mockCalls).toBe(3);

    const health = await call({ method: 'GET', path: HEALTH, user: METRICS_USER });
    expect(health.status).toBe(200);
    const view = health.body.data as DeliveryView;
    expect(view.window?.scans).toBe(5); // 1 轮 off + 4 轮失败/跳过
    expect(view.window?.failed).toBe(3);
    expect(view.window?.skippedByBreaker).toBe(1);
    expect(view.window?.fallbackCircuitOpen).toBe(1);
    expect(view.window?.breakerAlerted).toBe(1);
    // S19-C3 趋势维度：4 轮 attempted=1 全失败 + 1 轮被跳过 → successRate=0、tripEvents=1、degradedScans=1
    expect(view.window?.successRate).toBe(0);
    expect(view.window?.tripEvents).toBe(1);
    expect(view.window?.degradedScans).toBe(1);
    expect(view.breaker.tripped).toBe(true);
    expect(view.breaker.cooldownRemainingMs).toBeGreaterThan(0);
    expect(view.breaker.consecutiveFailures).toBe(3);
  }, 30000);
});
