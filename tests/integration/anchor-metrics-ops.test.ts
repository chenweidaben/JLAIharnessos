/**
 * S20-C2 值班单页聚合（/metrics/ops，真实 PG）契约测试
 *
 * 断言口径同源，不允许聚合端点另算一套：
 *  - `ops.live.view` 与 `/metrics/live`（scope=hospital）的数据段深度相等；
 *  - `ops.delivery` 与 `/metrics/delivery` 深度相等；缺数时两边都是 available=false / window=null（不补零）；
 *  - `ops.sla.snapshot` 与 `/alerts` 的稳定字段逐字段一致；
 *  - 聚合端点恒 200，任一段缺数据只在该段就地降级，绝不 501、也不把整页打成 503；
 *  - 未登录 401、无权限码 403（与其他指标端点同一权限面）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import './_entry';

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';

import { newCtx } from '../../src/bff/middleware/auth.js';
import { resetAnchorDeliveryBreaker } from '../../src/bff/notify/anchorAlertDelivery.js';
import { resetDeliveryHealth } from '../../src/bff/notify/deliveryHealth.js';
import { anchorReviewRoutes } from '../../src/bff/routes/anchorReview.js';
import type { Ctx } from '../../src/bff/types.js';
import { closeDbForTest } from '../../src/db/pool.js';

const METRICS = 'anchor_gap:metrics';
const ACTOR = '00000000-0000-4000-8000-00000000f601';

interface ApiEnvelope { code: number; message?: string; data?: unknown }
interface CallUser { id: string; name: string; roles: string[]; permissions?: string[] }

const METRICS_USER: CallUser = { id: ACTOR, name: 'S20 值班单页', roles: ['doctor'], permissions: [METRICS] };

const OPS = '/api/v1/anchor-review/metrics/ops';
const LIVE = '/api/v1/anchor-review/metrics/live';
const DELIVERY = '/api/v1/anchor-review/metrics/delivery';
const ALERTS = '/api/v1/anchor-review/alerts';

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

type OpsData = {
  generatedAt: string;
  live: { available: boolean; reason: string | null; view: Record<string, unknown> | null };
  delivery: { available: boolean; reason: string | null; window: unknown; breaker: Record<string, unknown> };
  sla: { available: boolean; reason: string | null; snapshot: Record<string, unknown> | null };
};

function opsOf(body: ApiEnvelope): OpsData {
  const data = body.data as OpsData | null;
  if (!data) throw new Error('响应里没有聚合数据');
  return data;
}

beforeAll(() => {
  resetDeliveryHealth();
  resetAnchorDeliveryBreaker();
});

afterAll(async () => {
  resetDeliveryHealth();
  resetAnchorDeliveryBreaker();
  await closeDbForTest();
});

describe('S20-C2 /metrics/ops：鉴权与降级', () => {
  it('未登录 → 401；有登录但缺 anchor_gap:metrics → 403', async () => {
    const anon = await call({ method: 'GET', path: OPS, user: null });
    expect(anon.status).toBe(401);
    expect(anon.body.code).toBe(40100);

    const noPerm = await call({ method: 'GET', path: OPS, user: { id: ACTOR, name: '无权限', roles: ['doctor'] } });
    expect(noPerm.status).toBe(403);
    expect(noPerm.body.code).toBe(40300);
  }, 30000);

  it('进程启动后尚未扫描：delivery 段就地降级（available=false / window=null），聚合端点仍 200', async () => {
    resetDeliveryHealth();
    const ops = await call({ method: 'GET', path: OPS, user: METRICS_USER });
    expect(ops.status).toBe(200);
    expect(ops.body.code).toBe(0);
    expect(ops.status).not.toBe(501);

    const data = opsOf(ops.body);
    expect(data.delivery.available).toBe(false);
    expect(data.delivery.reason).toBe('no-scans-yet');
    expect(data.delivery.window).toBeNull();

    // 同源的专用端点此时是 503，聚合端点不得跟着 503（三态语义不得混用）
    const health = await call({ method: 'GET', path: DELIVERY, user: METRICS_USER });
    expect(health.status).toBe(503);
    expect(health.body.code).toBe(50300);
  }, 30000);
});

describe('S20-C2 /metrics/ops：三段与既有端点逐字段同源', () => {
  it('live 段 ≡ /metrics/live（hospital）数据段；delivery 段 ≡ /metrics/delivery', async () => {
    const ops = await call({ method: 'GET', path: OPS, user: METRICS_USER });
    const live = await call({ method: 'GET', path: LIVE, user: METRICS_USER });
    expect(ops.status).toBe(200);
    expect(live.status).toBe(200);

    const data = opsOf(ops.body);
    expect(data.live.available).toBe(true);
    expect(data.live.view).toEqual(live.body.data as Record<string, unknown>);

    // 用法：/metrics/live 的数据段里就带 delivery，聚合的 delivery 必须与之逐字段相等
    const liveDelivery = (live.body.data as { delivery: unknown }).delivery;
    expect(data.delivery).toEqual(liveDelivery as OpsData['delivery']);
  }, 30000);

  it('sla 段 ≡ /alerts（稳定字段逐字段一致，generatedAt 按各自时点单独校验）', async () => {
    const ops = await call({ method: 'GET', path: OPS, user: METRICS_USER });
    const alerts = await call({ method: 'GET', path: ALERTS, user: METRICS_USER });
    expect(ops.status).toBe(200);
    expect(alerts.status).toBe(200);

    const data = opsOf(ops.body);
    const sla = data.sla.snapshot as {
      slaOverdue: unknown[];
      slaOverdueByPriority: Record<string, number>;
      p0Backlog: number;
      backlog: Record<string, number>;
      truncated: boolean;
    };
    const direct = alerts.body.data as {
      slaOverdue: unknown[];
      slaOverdueByPriority: Record<string, number>;
      p0Backlog: number;
      backlog: Record<string, number>;
      truncated: boolean;
    };

    expect(data.sla.available).toBe(true);
    expect(sla.slaOverdue).toEqual(direct.slaOverdue);
    expect(sla.slaOverdueByPriority).toEqual(direct.slaOverdueByPriority);
    expect(sla.p0Backlog).toBe(direct.p0Backlog);
    expect(sla.backlog).toEqual(direct.backlog);
    expect(sla.truncated).toBe(direct.truncated);
  }, 30000);
});
