/**
 * S22-C1 值班单页（/metrics/ops）端到端验收（真实 PostgreSQL）
 *
 * 覆盖面：
 *  1) 鉴权：未登录 401 / 缺 `anchor_gap:metrics` 403（与其它指标端点同一权限面）；
 *  2) 空表基线：live 段不产出行（**不补零**）、delivery 段 B 态降级（available=false / window=null）、
 *     而专用 `/metrics/delivery` 是 503（三态语义不混用）、聚合端点恒 200；
 *  3) SLA 边界：24h/72h/168h 阈值与 `anchorGapMetrics.SLA_HOURS` 同源——临界前后各造一条，
 *     严格大于才算超期（等于阈值有宽限），且各优先级计数与 `/alerts` 逐字段一致；
 *  4) 成功率 null：投递开关默认关闭时 attempted=0 → `successRate === null`（不编造 0% 或 100%）；
 *  5) 零外发证明：mode=off、attempted=0、熔断器 lastSuccess/lastFailure 均为 null、alertsEmitted=0；
 *  6) 逐字段同源：`ops.live.view ≡ /metrics/live`、`ops.delivery ≡ /metrics/delivery`、
 *     `ops.sla.snapshot ≡ /alerts`（稳定字段）、`ops.sla.thresholds ≡ SLA_HOURS` 投影。
 *
 * 运行方式：**独占批次**（含全局 TRUNCATE）——
 *   bun run scripts/ci/run-integration-tests.ts --batch=anchor-e
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import './_entry';

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';

import { SLA_HOURS } from '../../src/bff/agents/anchorGapMetrics.js';
import { newCtx } from '../../src/bff/middleware/auth.js';
import { resetAnchorDeliveryBreaker } from '../../src/bff/notify/anchorAlertDelivery.js';
import { resetDeliveryHealth } from '../../src/bff/notify/deliveryHealth.js';
import { anchorReviewRoutes } from '../../src/bff/routes/anchorReview.js';
import type { Ctx } from '../../src/bff/types.js';
import { closeDbForTest, getDb } from '../../src/db/pool.js';
import { enqueueAnchorGap } from '../../src/db/repositories/anchorReviewRepo.js';

const METRICS = 'anchor_gap:metrics';
const ACTOR = '00000000-0000-4000-8000-00000000e701';
const SUFFIX = Math.random().toString(36).slice(2, 8);

const OPS = '/api/v1/anchor-review/metrics/ops';
const LIVE = '/api/v1/anchor-review/metrics/live';
const DELIVERY = '/api/v1/anchor-review/metrics/delivery';
const ALERTS = '/api/v1/anchor-review/alerts';
const SCAN = '/api/v1/anchor-review/alerts/scan';

interface ApiEnvelope { code: number; message?: string; data?: unknown }
interface CallUser { id: string; name: string; roles: string[]; permissions?: string[] }

const METRICS_USER: CallUser = { id: ACTOR, name: 'S22 值班单页 E2E', roles: ['doctor'], permissions: [METRICS] };

interface OpsSlaSnapshotView {
  slaOverdue: unknown[];
  slaOverdueByPriority: { P0: number; P1: number; P2: number };
  p0Backlog: number;
  backlog: number;
  truncated: boolean;
}

interface OpsData {
  generatedAt: string;
  live: { available: boolean; reason: string | null; view: { rows: unknown[]; delivery: unknown } | null };
  delivery: {
    available: boolean;
    reason: string | null;
    mode: string | null;
    window: {
      attempted: number;
      delivered: number;
      successRate: number | null;
      lastMode: string | null;
    } | null;
    breaker: {
      consecutiveFailures: number;
      tripped: boolean;
      alertsEmitted: number;
      lastSuccessAt: string | null;
      lastFailureAt: string | null;
    };
  };
  sla: {
    available: boolean;
    reason: string | null;
    snapshot: OpsSlaSnapshotView | null;
    thresholds: { P0: number; P1: number; P2: number };
  };
}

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

function opsOf(body: ApiEnvelope): OpsData {
  const data = body.data as OpsData | null;
  if (!data) throw new Error('响应里没有聚合数据');
  return data;
}

const TRUNCATE_SQL = `
  TRUNCATE TABLE
    medmuse.anchor_review_events,
    medmuse.anchor_review_queue,
    medmuse.anchor_alert_ledger,
    medmuse.anchor_gap_metrics_daily
  RESTART IDENTITY
`;

/** 入队一条缺口，然后把滞留起点回拨到指定小时数（boundary 用 +60s / -60s 逼近阈值） */
async function seedStaleGap(input: {
  tag: string;
  priority: 'P0' | 'P1' | 'P2';
  hours: number;
  /** 相对阈值的偏移秒数：正数=多滞留（应超期），负数=未到阈值（不应超期） */
  offsetSeconds?: number;
}): Promise<string> {
  const fp = Buffer.from(`${input.tag}-${SUFFIX}`).toString('hex').padEnd(16, '0').slice(0, 16);
  const created = await enqueueAnchorGap(
    {
      dedupeKey: `${fp}:S22E2E`,
      fingerprint: fp,
      department: 'S22E2E',
      priority: input.priority,
      reasonCodes: ['MISSING_CITATION'],
      locators: [{ department: 'S22E2E', clausePath: `S22/${input.tag}`, sourceName: 'S22 端到端验收夹具' }],
      gapCount: 1,
      refusalSnapshot: null,
    },
    ACTOR,
  );
  const seconds = Math.round(input.hours * 3600) + (input.offsetSeconds ?? 0);
  const db = getDb();
  await db`
    UPDATE medmuse.anchor_review_queue
       SET first_seen_at = now() - (${seconds}::text || ' seconds')::interval,
           status_since = now() - (${seconds}::text || ' seconds')::interval
     WHERE id = ${created.item.id}::uuid
  `;
  return created.item.id;
}

async function Ops(): Promise<OpsData> {
  const res = await call({ method: 'GET', path: OPS, user: METRICS_USER });
  expect(res.status).toBe(200);
  expect(res.body.code).toBe(0);
  return opsOf(res.body);
}

beforeAll(async () => {
  resetDeliveryHealth();
  resetAnchorDeliveryBreaker();
  await getDb().unsafe(TRUNCATE_SQL);
});

afterAll(async () => {
  resetDeliveryHealth();
  resetAnchorDeliveryBreaker();
  await getDb().unsafe(TRUNCATE_SQL);
  await closeDbForTest();
});

describe('S22-C1 /metrics/ops 端到端：鉴权与空表基线', () => {
  it('未登录 → 401；缺权限码 → 403（三段任一段都不得先于鉴权暴露）', async () => {
    const anon = await call({ method: 'GET', path: OPS, user: null });
    expect(anon.status).toBe(401);
    expect(anon.body.code).toBe(40100);

    const noPerm = await call({ method: 'GET', path: OPS, user: { id: ACTOR, name: '无权限', roles: ['doctor'] } });
    expect(noPerm.status).toBe(403);
    expect(noPerm.body.code).toBe(40300);
  }, 30000);

  it('空表基线：live 不补零、delivery B 态降级、专用端点 503、聚合端点恒 200', async () => {
    resetDeliveryHealth();
    const ops = await Ops();

    // live：没有任何缺口行时视图不产出行——不能凭空造 0 行
    expect(ops.live.available).toBe(true);
    expect(ops.live.view?.rows).toEqual([]);

    // delivery：进程内还没扫描过 → available=false / window=null（不是全 0 的假窗口）
    expect(ops.delivery.available).toBe(false);
    expect(ops.delivery.reason).toBe('no-scans-yet');
    expect(ops.delivery.window).toBeNull();

    // 专用端点保持 503/50300，聚合端点不得跟着 503
    const health = await call({ method: 'GET', path: DELIVERY, user: METRICS_USER });
    expect(health.status).toBe(503);
    expect(health.body.code).toBe(50300);

    // sla：空队列 → 计数全 0，但这是「数据本身就是 0」，不是补零；阈值恒在
    expect(ops.sla.available).toBe(true);
    expect(ops.sla.snapshot?.slaOverdueByPriority).toEqual({ P0: 0, P1: 0, P2: 0 });
    expect(ops.sla.snapshot?.p0Backlog).toBe(0);
    expect(ops.sla.snapshot?.truncated).toBe(false);
    expect(ops.sla.thresholds).toEqual({ P0: 24, P1: 72, P2: 168 });
  }, 30000);
});

describe('S22-C1 /metrics/ops 端到端：SLA 阈值边界 + 零外发', () => {
  it('24h/72h/168h 边界：阈值内不算超期、超阈值 1 分钟才算；开关关闭时零外发、成功率 null', async () => {
    await getDb().unsafe(TRUNCATE_SQL);
    resetDeliveryHealth();
    resetAnchorDeliveryBreaker();

    // 每组「刚好在阈值内 60s」+「超阈值 60s」各一条，用严格大于边界证明与 SLA_HOURS 同源
    await seedStaleGap({ tag: 'p0-under', priority: 'P0', hours: SLA_HOURS.P0 ?? 24, offsetSeconds: -60 });
    await seedStaleGap({ tag: 'p0-over', priority: 'P0', hours: SLA_HOURS.P0 ?? 24, offsetSeconds: 60 });
    await seedStaleGap({ tag: 'p1-under', priority: 'P1', hours: SLA_HOURS.P1 ?? 72, offsetSeconds: -60 });
    await seedStaleGap({ tag: 'p1-over', priority: 'P1', hours: SLA_HOURS.P1 ?? 72, offsetSeconds: 60 });
    await seedStaleGap({ tag: 'p2-under', priority: 'P2', hours: SLA_HOURS.P2 ?? 168, offsetSeconds: -60 });
    await seedStaleGap({ tag: 'p2-over', priority: 'P2', hours: SLA_HOURS.P2 ?? 168, offsetSeconds: 60 });

    // 触发一轮真实扫描：默认投递关闭（ANCHOR_ALERT_DELIVERY 未设置 / anchorSla=false / anchorP0Backlog=false）
    const scan = await call({ method: 'POST', path: SCAN, user: METRICS_USER });
    expect(scan.status).toBe(200);
    expect(scan.body.code).toBe(0);

    const ops = await Ops();

    // 每个优先级只算「超出阈值的那一条」
    expect(ops.sla.snapshot?.slaOverdueByPriority).toEqual({ P0: 1, P1: 1, P2: 1 });
    expect(ops.sla.snapshot?.slaOverdue.length).toBe(3);
    // 三条 P0 里 1 条未关闭（under 也算 backlog）→ p0Backlog 以未关闭 P0 计，不按超期推算
    expect(ops.sla.snapshot?.p0Backlog).toBe(2);

    // 成功率：没有真实投递尝试 → null（不是 0，也不是 100）
    expect(ops.delivery.available).toBe(true);
    expect(ops.delivery.mode).toBe('off');
    expect(ops.delivery.window?.attempted).toBe(0);
    expect(ops.delivery.window?.delivered).toBe(0);
    expect(ops.delivery.window?.successRate).toBeNull();
    expect(ops.delivery.window?.lastMode).toBe('off');

    // 零外发证据：熔断器从未记录成功/失败、没有跳闸、没有一次性告警
    expect(ops.delivery.breaker.tripped).toBe(false);
    expect(ops.delivery.breaker.consecutiveFailures).toBe(0);
    expect(ops.delivery.breaker.alertsEmitted).toBe(0);
    expect(ops.delivery.breaker.lastSuccessAt).toBeNull();
    expect(ops.delivery.breaker.lastFailureAt).toBeNull();

    // 专用端点此时也是 200，且与聚合段逐字段相等
    const health = await call({ method: 'GET', path: DELIVERY, user: METRICS_USER });
    expect(health.status).toBe(200);
    expect(health.body.data).toEqual(ops.delivery as unknown as Record<string, unknown>);
  }, 40000);
});

describe('S22-C1 /metrics/ops 端到端：三段逐字段同源', () => {
  it('live ≡ /metrics/live、delivery ≡ /metrics/delivery、sla ≡ /alerts、thresholds ≡ SLA_HOURS', async () => {
    const ops = await Ops();
    const live = await call({ method: 'GET', path: LIVE, user: METRICS_USER });
    const delivery = await call({ method: 'GET', path: DELIVERY, user: METRICS_USER });
    const alerts = await call({ method: 'GET', path: ALERTS, user: METRICS_USER });

    expect(live.status).toBe(200);
    expect(delivery.status).toBe(200);
    expect(alerts.status).toBe(200);

    // live 数据段深度相等（同一份仓库读取 + 同一份 delivery 快照）
    expect(ops.live.view as unknown).toEqual(live.body.data as unknown);
    expect(ops.delivery).toEqual(delivery.body.data as OpsData['delivery']);

    // sla 稳定字段逐字段一致（generatedAt 各端各时点，单独由各端点自证）
    const direct = alerts.body.data as OpsSlaSnapshotView;
    expect(ops.sla.snapshot?.slaOverdue).toEqual(direct.slaOverdue);
    expect(ops.sla.snapshot?.slaOverdueByPriority).toEqual(direct.slaOverdueByPriority);
    expect(ops.sla.snapshot?.p0Backlog).toBe(direct.p0Backlog);
    expect(ops.sla.snapshot?.backlog).toEqual(direct.backlog);
    expect(ops.sla.snapshot?.truncated).toBe(direct.truncated);

    // 阈值不另立一套：必须等于 anchorGapMetrics.SLA_HOURS 的 P0/P1/P2 投影
    expect(ops.sla.thresholds).toEqual({
      P0: SLA_HOURS.P0 as number,
      P1: SLA_HOURS.P1 as number,
      P2: SLA_HOURS.P2 as number,
    });
    expect(Object.keys(ops.sla.thresholds).sort()).toEqual(['P0', 'P1', 'P2']);
  }, 30000);
});
