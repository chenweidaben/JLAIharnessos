/**
 * S14-C2 告警投递适配器 × 台账联动（真实 PostgreSQL + 路由层）
 *
 * 验的是「接线」而不是「纯函数」（纯函数契约在 tests/unit/anchorAlertDelivery.test.ts）：
 *  1) 默认 off：扫描照常落台账，但 `delivery.mode=off`、`notified=0`、适配器零调用（不外发）；
 *  2) dry-run + 运营开关打开：SLA 超期 / P0 积压各投递一次，台账同时落行（留痕与外发解耦）；
 *  3) 同窗口重复扫描：投递被幂等抑制（deduped），台账按窗口幂等（不新增行、detections+1）；
 *  4) 全程零外发：把 fetch 换成「一调用就计数并抛」的探针，断言 dry-run 不触网；
 *  5) 台账不写审计链：扫描前后 audit.audit_logs 行数不变。
 *
 * 隔离：本用例只用随机后缀科室造数，afterAll 精确删除这些科室的行（不做全局 TRUNCATE），
 * 因此可与其它 anchor 集成文件同批运行；连接串由 `./_entry` 基座强制校验（禁止院内主库）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import './_entry';

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';

import { newCtx } from '../../src/bff/middleware/auth.js';
import {
  AlertDeliveryDispatcher,
  type AlertDeliveryEnvelope,
  createDryRunAdapter,
} from '../../src/bff/notify/alertDelivery.js';
import { setAnchorDeliveryDispatcher } from '../../src/bff/notify/anchorAlertDelivery.js';
import { setNotifyConfig } from '../../src/bff/notify/notifyChannels.js';
import { anchorReviewRoutes } from '../../src/bff/routes/anchorReview.js';
import type { Ctx } from '../../src/bff/types.js';
import { closeDbForTest, execTestCleanup, getDb } from '../../src/db/pool.js';

const SUFFIX = Math.random().toString(36).slice(2, 8).toUpperCase();
const DEPT = `S14交付-${SUFFIX}`;
const ACTOR = '00000000-0000-4000-8000-00000000e2b2';
const HOUR = 3_600_000;
const WINDOW_HOURS = 23;

interface ApiEnvelope { code: number; message?: string; data?: unknown }

interface ScanData {
  slaOverdue: { id: string; department: string | null; priority: string; overdueHours: number }[];
  slaOverdueByPriority: { P0: number; P1: number; P2: number };
  p0Backlog: number;
  windowHours: number;
  notified: number;
  ledgerCount: number;
  ledgerIds: string[];
  delivery: { mode: string; channel: string; attempted: number; delivered: number; deduped: number; failed: number };
}

interface LedgerRow { id: string; kind: string; priority: string; status: string; detections: number; version: number }

function fingerprintOf(seed: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).toUpperCase().padStart(8, '0').repeat(2).slice(0, 16);
}

function handlerOf(method: string, path: string) {
  const route = (anchorReviewRoutes).find((r) => r.method === method && r.path === path);
  if (!route) throw new Error(`路由未找到：${method} ${path}`);
  return route.handle;
}

async function call(input: {
  method: string;
  path: string;
  query?: Record<string, string>;
}): Promise<{ status: number; body: ApiEnvelope }> {
  const query = new URLSearchParams(input.query ?? {});
  const req = new Request(`http://localhost${input.path}?${query.toString()}`, { method: input.method });
  const ctx: Ctx = newCtx(req, {}, query, null, '127.0.0.1');
  ctx.user = { id: ACTOR, name: 'S14 交付验收', roles: ['admin'] };
  const res = await handlerOf(input.method, input.path)(ctx);
  return { status: res.status, body: (await res.json()) as ApiEnvelope };
}

async function cleanDepartments(): Promise<void> {
  // 顺序很重要：anchor_review_events.queue_id 是 ON DELETE RESTRICT，且事件表无 department 列，
  // 必须先按 queue_id 关联删除事件、再删队列；否则会撞 FK 约束，
  // 而 execTestCleanup 会吞错，表现为「删了但没删掉」。
  await execTestCleanup(async (sql) => {
    await sql`
      DELETE FROM medmuse.anchor_review_events e
      USING medmuse.anchor_review_queue q
      WHERE e.queue_id = q.id AND q.department = ${DEPT}
    `;
    await sql`DELETE FROM medmuse.anchor_alert_ledger WHERE department = ${DEPT}`;
    await sql`DELETE FROM medmuse.anchor_review_queue WHERE department = ${DEPT}`;
  });
}

async function deptLedgerRows(): Promise<LedgerRow[]> {
  const db = getDb();
  const rows = await db`
    SELECT id, kind, priority, status, detections, version
    FROM medmuse.anchor_alert_ledger
    WHERE department = ${DEPT} AND window_hours = ${WINDOW_HOURS}
    ORDER BY kind, priority
  `;
  return rows as unknown as LedgerRow[];
}

async function auditLogCount(): Promise<number> {
  const db = getDb();
  const rows = await db`SELECT count(*)::int AS n FROM audit.audit_logs`;
  return Number((rows[0] as { n: number }).n);
}

const adapter = createDryRunAdapter({ log: (line: string) => void line });
let scanOff: ScanData | null = null;
let scanDryRun: ScanData | null = null;

beforeAll(async () => {
  const db = getDb();
  await cleanDepartments();

  // 两条「200h 前首次观测」的 OPEN 缺口：P0 与 P1，SLA 24h → 必然超期
  const firstSeen = new Date(Date.now() - 200 * HOUR).toISOString();
  const fp = fingerprintOf(`DLV${SUFFIX}`);
  const locators = db.json([{ department: DEPT, clausePath: 'S14/delivery', sourceName: 'S14' }]);
  for (const priority of ['P0', 'P1'] as const) {
    await db`
      INSERT INTO medmuse.anchor_review_queue (
        dedupe_key, fingerprint, department, priority, status,
        first_seen_at, last_seen_at, status_since, reason_codes, locators, gap_count
      ) VALUES (
        ${`${fp}:${DEPT}:${priority}`}, ${fp}, ${DEPT}, ${priority}, 'OPEN',
        ${firstSeen}::timestamptz, ${firstSeen}::timestamptz, ${firstSeen}::timestamptz,
        ARRAY['MISSING_CITATION']::text[], ${locators}, 1
      )
    `;
  }
});

afterAll(async () => {
  setAnchorDeliveryDispatcher(null);
  delete process.env.ANCHOR_ALERT_DELIVERY;
  setNotifyConfig({ enabled: { anchorSla: false, anchorP0Backlog: false } });
  try {
    await cleanDepartments();
  } finally {
    await closeDbForTest();
  }
});

describe('S14-C2 告警投递适配器与台账联动', () => {
  it('步骤1 默认 off：台账照常落行，但适配器零调用（不外发）', async () => {
    delete process.env.ANCHOR_ALERT_DELIVERY;
    setNotifyConfig({ enabled: { anchorSla: true, anchorP0Backlog: true } });
    setAnchorDeliveryDispatcher(new AlertDeliveryDispatcher(adapter));
    const auditBefore = await auditLogCount();

    const res = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/alerts/scan',
      query: { windowHours: String(WINDOW_HOURS) },
    });
    expect(res.status).toBe(200);
    const data = res.body.data as ScanData;
    scanOff = data;

    expect(data.slaOverdue.some((e) => e.department === DEPT)).toBe(true);
    expect(data.delivery.mode).toBe('off');
    expect(data.notified).toBe(0);
    expect(data.delivery.delivered).toBe(0);
    expect(data.delivery.attempted).toBe(2); // 两类事件均已组装，只是被 off 模式拦住
    // S15 起 channel 语义收紧：off 模式没有渠道（none）。此前硬编码 dry-run 与「未投递」自相矛盾，
    // 这里改为断言真实语义，并在步骤 2 继续断言 dry-run 模式确实回 dry-run 渠道。
    expect(data.delivery.channel).toBe('none');
    expect(adapter.calls()).toBe(0);
    expect(data.ledgerIds.length).toBe(data.ledgerCount);

    const rows = await deptLedgerRows();
    expect(rows.filter((r) => r.kind === 'SLA_OVERDUE').length).toBe(2); // P0 + P1 两行科室行
    expect(rows.every((r) => r.detections === 1)).toBe(true);
    expect(rows.every((r) => r.status === 'OPEN')).toBe(true);

    expect(await auditLogCount()).toBe(auditBefore);
  }, 30_000);

  it('步骤2 dry-run + 开关打开：两类事件各投递一次，且全程不触网', async () => {
    process.env.ANCHOR_ALERT_DELIVERY = 'dry-run';
    setAnchorDeliveryDispatcher(new AlertDeliveryDispatcher(adapter));

    const originalFetch = globalThis.fetch;
    let fetchProbe = 0;
    // 一调用就计数并抛：dry-run 只要发起网络请求，本用例必然失败
     
    const fetchHost = globalThis as unknown as { fetch: unknown }; fetchHost.fetch = async () => {
      fetchProbe += 1;
      throw new Error('dry-run 不允许发起网络请求');
    };
    let res: { status: number; body: ApiEnvelope };
    try {
      res = await call({
        method: 'POST',
        path: '/api/v1/anchor-review/alerts/scan',
        query: { windowHours: String(WINDOW_HOURS) },
      });
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(res.status).toBe(200);
    const data = res.body.data as ScanData;
    scanDryRun = data;

    expect(data.delivery.mode).toBe('dry-run');
    expect(data.delivery.channel).toBe('dry-run');
    expect(data.delivery.delivered).toBe(2); // anchorSla + anchorP0Backlog
    expect(data.notified).toBe(2);
    expect(data.delivery.deduped).toBe(0);
    expect(data.delivery.failed).toBe(0);
    expect(fetchProbe).toBe(0);

    const records: AlertDeliveryEnvelope[] = adapter.records();
    expect(records.map((r) => r.kind)).toEqual(['anchorSla', 'anchorP0Backlog']);
    expect(records[0]?.idempotencyKey.startsWith('anchorSla:')).toBe(true);

    // 台账在同一窗口幂等：不新增行，只累加 detections（留痕与外发相互独立）
    expect(data.ledgerCount).toBe((scanOff ?? data).ledgerCount);
    const rows = await deptLedgerRows();
    expect(rows.every((r) => r.detections === 2)).toBe(true);
  }, 30_000);

  it('步骤3 同窗口重复扫描：投递被幂等抑制，台账 detections 继续累加', async () => {
    const res = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/alerts/scan',
      query: { windowHours: String(WINDOW_HOURS) },
    });
    expect(res.status).toBe(200);
    const data = res.body.data as ScanData;

    expect(data.delivery.mode).toBe('dry-run');
    expect(data.delivery.delivered).toBe(0);
    expect(data.delivery.deduped).toBe(2);
    expect(data.notified).toBe(0);
    // 前两次扫描已投递 2 条；第三次全部被抑制，渠道调用次数不增长
    expect(adapter.calls()).toBe(2);
    expect(data.ledgerCount).toBe((scanDryRun ?? data).ledgerCount);

    const rows = await deptLedgerRows();
    expect(rows.every((r) => r.detections === 3)).toBe(true);
  }, 30_000);

  it('步骤4 收尾：本用例科室行清空，队列无残留', async () => {
    await cleanDepartments();
    const rows = await deptLedgerRows();
    expect(rows.length).toBe(0);
    const db = getDb();
    const queue = await db`SELECT count(*)::int AS n FROM medmuse.anchor_review_queue WHERE department = ${DEPT}`;
    expect(Number((queue[0] as { n: number }).n)).toBe(0);
  }, 30_000);
});
