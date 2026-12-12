/**
 * S17-C2 权限面收尾：告警台账动作（`/alerts/ledger/:id/act`）与日快照（`/metrics/snapshot`）
 *
 * 口径：
 *  - `POST /alerts/ledger/:id/act` → `anchor_review:manage`；id 必须 UUID；
 *      body 需 {version:int>=0, action:ACK|ESCALATE|RESOLVE, note?}；非法 body → 400；
 *      状态机不允许（RESOLVED 再 ACK 等）→ 422/40000（先判状态机）；stale version → 409/40900；
 *      被拒路径**不得改坏 status / version / acked_by**；
 *      成功后 acked_by 必须等于**当前登录态** actor（不接受请求体里自报身份）。
 *  - `POST /metrics/snapshot` → `anchor_gap:metrics`；空 body 合法（默认当日 + hospital）；
 *      非空但 schema 非法（scope 不是 hospital/dept、snapshotDate 不是 YYYY-MM-DD、非法 JSON）→ 400；
 *      该端点**没有 version / 状态机语义**，因此不存在 409/422：对应风险用「非法 body 一律 400 且零写入」覆盖。
 *  - 未登录恒 401（权限判定之前先判登录）。
 *
 * 隔离：随机后缀科室造 4 条队列行 + 3 条台账行；日快照统一写 `2026-01-01` 这个隔离日期，
 * afterAll 按科室 / 按该日期精确清理（不清全表、不动其它数据）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import './_entry';

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';

import { newCtx } from '../../src/bff/middleware/auth.js';
import { anchorReviewRoutes } from '../../src/bff/routes/anchorReview.js';
import type { Ctx } from '../../src/bff/types.js';
import { closeDbForTest, execTestCleanup, getDb } from '../../src/db/pool.js';

const SUFFIX = Math.random().toString(36).slice(2, 8).toUpperCase();
const DEPT = `S17权限收尾-${SUFFIX}`;
const SNAPSHOT_DATE = '2026-01-01';
const HOUR = 3_600_000;

const READ = 'anchor_review:read';
const MANAGE = 'anchor_review:manage';
const METRICS = 'anchor_gap:metrics';

/** 登录态 actor（UUID 形态，便于落库字段断言） */
const ACTOR_MANAGE = '00000000-0000-4000-8000-00000000f401';
const ACTOR_READ = '00000000-0000-4000-8000-00000000f402';
const ACTOR_METRICS = '00000000-0000-4000-8000-00000000f403';

interface ApiEnvelope { code: number; message?: string; data?: unknown }
interface CallUser { id: string; name: string; roles: string[]; permissions?: string[] }

interface LedgerState {
  id: string;
  status: string;
  version: number;
  acked_by: string | null;
  resolved_by: string | null;
  escalation_level: number;
}

function handlerOf(method: string, path: string) {
  const route = anchorReviewRoutes.find((r) => r.method === method && r.path === path);
  if (!route) throw new Error(`路由未找到：${method} ${path}`);
  return route.handle;
}

async function call(input: {
  method: string;
  path: string;
  params?: Record<string, string>;
  query?: Record<string, string>;
  body?: unknown;
  rawBody?: string;
  user?: CallUser | null;
}): Promise<{ status: number; body: ApiEnvelope }> {
  const query = new URLSearchParams(input.query ?? {});
  const raw = input.rawBody ?? (input.body === undefined ? null : JSON.stringify(input.body));
  const req = new Request(`http://localhost${input.path}?${query.toString()}`, {
    method: input.method,
    headers: raw ? { 'content-type': 'application/json' } : undefined,
    body: raw ?? undefined,
  });
  const ctx: Ctx = newCtx(req, input.params ?? {}, query, raw, '127.0.0.1');
  if (input.user !== null && input.user !== undefined) ctx.user = input.user;
  const res = await handlerOf(input.method, input.path)(ctx);
  return { status: res.status, body: (await res.json()) as ApiEnvelope };
}

function userWith(permissions: string[], id: string, roles: string[] = ['doctor']): CallUser {
  return { id, name: 'S17 权限收尾验收', roles, permissions };
}

const MANAGE_USER = userWith([MANAGE], ACTOR_MANAGE);
const READ_USER = userWith([READ], ACTOR_READ);
const METRICS_USER = userWith([METRICS], ACTOR_METRICS);

function fingerprintOf(seed: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).toUpperCase().padStart(8, '0').repeat(2).slice(0, 16);
}

async function ledgerOf(id: string): Promise<LedgerState | null> {
  const db = getDb();
  const rows = await db`
    SELECT id, status, version, acked_by, resolved_by, escalation_level
    FROM medmuse.anchor_alert_ledger
    WHERE id = ${id}::uuid
  `;
  return (rows[0] as unknown as LedgerState | undefined) ?? null;
}

async function ledgerStates(): Promise<LedgerState[]> {
  const db = getDb();
  const rows = await db`
    SELECT id, status, version, acked_by, resolved_by, escalation_level
    FROM medmuse.anchor_alert_ledger
    WHERE department = ${DEPT}
    ORDER BY kind, priority
  `;
  return rows as unknown as LedgerState[];
}

async function metricsDailyCount(date: string): Promise<number> {
  const db = getDb();
  const rows = await db`
    SELECT count(*)::int AS n FROM medmuse.anchor_gap_metrics_daily WHERE snapshot_date = ${date}::date
  `;
  return Number((rows[0] as { n: number }).n);
}

let ledgerOpenP0 = '';
let ledgerStale = '';
let ledgerResolved = '';

async function cleanAll(): Promise<void> {
  // 顺序：事件表 FK ON DELETE RESTRICT 且无 department 列 → 先按 queue_id 关联删事件；
  // 台账按 department 删；日快照按隔离日期删。
  await execTestCleanup(async (sql) => {
    await sql`
      DELETE FROM medmuse.anchor_review_events e
      USING medmuse.anchor_review_queue q
      WHERE e.queue_id = q.id AND q.department = ${DEPT}
    `;
    await sql`DELETE FROM medmuse.anchor_alert_ledger WHERE department = ${DEPT}`;
    await sql`DELETE FROM medmuse.anchor_review_queue WHERE department = ${DEPT}`;
    await sql`DELETE FROM medmuse.anchor_gap_metrics_daily WHERE snapshot_date = ${SNAPSHOT_DATE}::date`;
  });
}

beforeAll(async () => {
  const db = getDb();
  await cleanAll();

  // 4 条 OPEN 队列行：给「科室维度实时视图」提供数据（snapshot 成功路径需要）
  const firstSeen = new Date(Date.now() - 30 * HOUR).toISOString();
  const locators = db.json([{ department: DEPT, clausePath: 'S17/permission', sourceName: 'S17' }]);
  for (const priority of ['P0', 'P1', 'P2', 'P1'] as const) {
    const fp = fingerprintOf(`S17P${SUFFIX}${priority}${Math.random()}`);
    await db`
      INSERT INTO medmuse.anchor_review_queue (
        dedupe_key, fingerprint, department, priority, status,
        first_seen_at, last_seen_at, status_since, reason_codes, locators, gap_count
      ) VALUES (
        ${`${fp}:${DEPT}`}, ${fp}, ${DEPT}, ${priority}, 'OPEN',
        ${firstSeen}::timestamptz, ${firstSeen}::timestamptz, ${firstSeen}::timestamptz,
        ARRAY['MISSING_CITATION']::text[], ${locators}, 1
      )
    `;
  }

  // 3 条台账行：OPEN(version 0) / OPEN(version 2，用来造 stale) / RESOLVED(终态)
  const windowStart = new Date(Date.now() - 24 * HOUR).toISOString();
  const insert = async (
    kind: 'SLA_OVERDUE' | 'P0_BACKLOG',
    priority: 'P0' | 'P1' | 'ALL',
    status: 'OPEN' | 'RESOLVED',
    version: number,
  ): Promise<string> => {
    // 两个分支写成两条完整语句，避免在 VALUES 里拼嵌套片段（postgres.js 对片段位置有约束）；
    // 带上 ON CONFLICT：fixture 重跑（同一进程内 beforeAll 重复执行）时按唯一窗口键覆盖为期望状态，
    // 保证用例可重入，而不是被 23505 打断整个文件。
    const openRows = await db`
      INSERT INTO medmuse.anchor_alert_ledger (
        kind, priority, department, window_start, window_hours, trigger_count,
        sample_ids, status, escalation_level, first_detected_at, last_detected_at,
        detections, version
      ) VALUES (
        ${kind}, ${priority}, ${DEPT}, ${windowStart}::timestamptz, 24, 2,
        ARRAY['s17-a']::text[], 'OPEN', 0, ${windowStart}::timestamptz, ${windowStart}::timestamptz,
        1, ${version}
      )
      ON CONFLICT ON CONSTRAINT uq_anchor_alert_window DO UPDATE
        SET status = 'OPEN', version = EXCLUDED.version,
            acked_by = NULL, acked_at = NULL, resolved_by = NULL, resolved_at = NULL
      RETURNING id
    `;
    if (status === 'OPEN') return String((openRows[0] as { id: string }).id);
    const resolvedRows = await db`
      INSERT INTO medmuse.anchor_alert_ledger (
        kind, priority, department, window_start, window_hours, trigger_count,
        sample_ids, status, escalation_level, first_detected_at, last_detected_at,
        detections, resolved_by, resolved_at, version
      ) VALUES (
        ${kind}, ${priority}, ${DEPT}, ${windowStart}::timestamptz, 24, 2,
        ARRAY['s17-a']::text[], 'RESOLVED', 0, ${windowStart}::timestamptz, ${windowStart}::timestamptz,
        1, 's17-fixture', now(), ${version}
      )
      ON CONFLICT ON CONSTRAINT uq_anchor_alert_window DO UPDATE
        SET status = 'RESOLVED', version = EXCLUDED.version,
            resolved_by = EXCLUDED.resolved_by, resolved_at = EXCLUDED.resolved_at
      RETURNING id
    `;
    return String((resolvedRows[0] as { id: string }).id);
  };

  ledgerOpenP0 = await insert('SLA_OVERDUE', 'P0', 'OPEN', 0);
  ledgerStale = await insert('SLA_OVERDUE', 'P1', 'OPEN', 2);
  ledgerResolved = await insert('P0_BACKLOG', 'ALL', 'RESOLVED', 1);
});

afterAll(async () => {
  try {
    await cleanAll();
  } finally {
    await closeDbForTest();
  }
});

const ACT_PATH = '/api/v1/anchor-review/alerts/ledger/:id/act';
const SNAPSHOT_PATH = '/api/v1/anchor-review/metrics/snapshot';

describe('S17-C2 台账动作：401 / 403 / 400 / 409 / 422', () => {
  it('未登录 → 401/40100，台账行状态与版本不变', async () => {
    const before = await ledgerOf(ledgerOpenP0);
    const res = await call({
      method: 'POST',
      path: ACT_PATH,
      params: { id: ledgerOpenP0 },
      body: { version: 0, action: 'ACK' },
      user: null,
    });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe(40100);
    expect(await ledgerOf(ledgerOpenP0)).toEqual(before);
  });

  it('仅 anchor_review:read → 403/40300，且不写入任何 actor', async () => {
    const before = await ledgerOf(ledgerOpenP0);
    const res = await call({
      method: 'POST',
      path: ACT_PATH,
      params: { id: ledgerOpenP0 },
      body: { version: 0, action: 'ACK' },
      user: READ_USER,
    });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe(40300);
    const after = await ledgerOf(ledgerOpenP0);
    expect(after).toEqual(before);
    expect(after?.acked_by).toBeNull();
  });

  it('仅 anchor_gap:metrics（错域）→ 403/40300，状态不变', async () => {
    const before = await ledgerOf(ledgerOpenP0);
    const res = await call({
      method: 'POST',
      path: ACT_PATH,
      params: { id: ledgerOpenP0 },
      body: { version: 0, action: 'ESCALATE' },
      user: METRICS_USER,
    });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe(40300);
    expect(await ledgerOf(ledgerOpenP0)).toEqual(before);
  });

  it('非法 action / 缺 version / 非法 JSON / 非 UUID id → 均 400 且不改库', async () => {
    const before = await ledgerOf(ledgerOpenP0);
    const cases: Array<{ label: string; params?: { id: string }; body?: unknown; rawBody?: string }> = [
      { label: 'action 非法', body: { version: 0, action: 'BAD' } },
      { label: '缺 version', body: { action: 'ACK' } },
      { label: 'version 为负', body: { version: -1, action: 'ACK' } },
      { label: '非法 JSON', rawBody: '{"version":0,' },
      { label: 'id 非 UUID', params: { id: 'not-a-uuid' }, body: { version: 0, action: 'ACK' } },
    ];
    for (const item of cases) {
      const res = await call({
        method: 'POST',
        path: ACT_PATH,
        params: item.params ?? { id: ledgerOpenP0 },
        body: item.body,
        rawBody: item.rawBody,
        user: MANAGE_USER,
      });
      expect(res.status, item.label).toBe(400);
      expect(res.body.code, item.label).toBe(40000);
      expect(await ledgerOf(ledgerOpenP0), item.label).toEqual(before);
    }
  });

  it('stale version → 409/40900，状态与版本保持不变', async () => {
    const before = await ledgerOf(ledgerStale);
    expect(before?.version).toBe(2);
    const res = await call({
      method: 'POST',
      path: ACT_PATH,
      params: { id: ledgerStale },
      body: { version: 1, action: 'ESCALATE' },
      user: MANAGE_USER,
    });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe(40900);
    expect(await ledgerOf(ledgerStale)).toEqual(before);
  });

  it('RESOLVED 终态再 ACK → 422/40000（先判状态机再判版本）', async () => {
    const before = await ledgerOf(ledgerResolved);
    expect(before?.status).toBe('RESOLVED');
    const res = await call({
      method: 'POST',
      path: ACT_PATH,
      params: { id: ledgerResolved },
      body: { version: before?.version, action: 'ACK' },
      user: MANAGE_USER,
    });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe(40000);
    expect(await ledgerOf(ledgerResolved)).toEqual(before);
  });

  it('manage 身份 ACK 成功：status=ACKED、version+1、acked_by=登录态 actor', async () => {
    const res = await call({
      method: 'POST',
      path: ACT_PATH,
      params: { id: ledgerOpenP0 },
      body: { version: 0, action: 'ACK', note: 'S17 验收：已确认处置人' },
      user: MANAGE_USER,
    });
    expect(res.status).toBe(200);
    const after = await ledgerOf(ledgerOpenP0);
    expect(after?.status).toBe('ACKED');
    expect(after?.version).toBe(1);
    // actor 恒等登录态：不接受请求体自报身份
    expect(after?.acked_by).toBe(ACTOR_MANAGE);
  });

  it('成功后再用旧 version 提交 → 409 且不回滚已生效变更', async () => {
    const before = await ledgerOf(ledgerOpenP0);
    const res = await call({
      method: 'POST',
      path: ACT_PATH,
      params: { id: ledgerOpenP0 },
      body: { version: 0, action: 'ESCALATE' },
      user: MANAGE_USER,
    });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe(40900);
    expect(await ledgerOf(ledgerOpenP0)).toEqual(before);
  });
});

describe('S17-C2 日快照：401 / 403 / 400（无 version 语义，故无 409/422）', () => {
  it('未登录 → 401/40100，且不写任何快照行', async () => {
    const res = await call({
      method: 'POST',
      path: SNAPSHOT_PATH,
      body: { snapshotDate: SNAPSHOT_DATE, scope: 'dept' },
      user: null,
    });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe(40100);
    expect(await metricsDailyCount(SNAPSHOT_DATE)).toBe(0);
  });

  it('仅 anchor_review:manage（缺 metrics 码）→ 403/40300，零写入', async () => {
    const res = await call({
      method: 'POST',
      path: SNAPSHOT_PATH,
      body: { snapshotDate: SNAPSHOT_DATE, scope: 'dept' },
      user: MANAGE_USER,
    });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe(40300);
    expect(await metricsDailyCount(SNAPSHOT_DATE)).toBe(0);
  });

  it('非法 body（scope 拼错 / 日期格式错 / 非法 JSON）→ 400/40000 且零写入', async () => {
    const cases: Array<{ label: string; body?: unknown; rawBody?: string }> = [
      { label: 'scope=ward', body: { snapshotDate: SNAPSHOT_DATE, scope: 'ward' } },
      { label: '日期格式错', body: { snapshotDate: '2026-1-1', scope: 'dept' } },
      { label: '非法 JSON', rawBody: '{"scope":' },
    ];
    for (const item of cases) {
      const res = await call({
        method: 'POST',
        path: SNAPSHOT_PATH,
        body: item.body,
        rawBody: item.rawBody,
        user: METRICS_USER,
      });
      expect(res.status, item.label).toBe(400);
      expect(res.body.code, item.label).toBe(40000);
      // 拼错的 body 不得被静默当成默认值执行（零写入是最好的证据）
      expect(await metricsDailyCount(SNAPSHOT_DATE), item.label).toBe(0);
    }
  });

  it('metrics 身份 + 隔离日期（hospital 范围）→ 200，写入行数与返回一致', async () => {
    // 成功路径固定用 hospital 范围：实时视图的 hospital 行由队列数据聚合而来，永远存在；
    // dept 范围取决于科室视图是否有行，与本用例的权限口径无关，故不作为成功路径依赖。
    const res = await call({
      method: 'POST',
      path: SNAPSHOT_PATH,
      body: { snapshotDate: SNAPSHOT_DATE },
      user: METRICS_USER,
    });
    expect(res.status).toBe(200);
    const data = res.body.data as { snapshotDate: string | null; scope: string; rows: unknown[] };
    expect(data.scope).toBe('hospital');
    expect(data.rows.length).toBeGreaterThan(0);
    // 落库行数 = 返回行数（同一次事务写入）
    expect(await metricsDailyCount(SNAPSHOT_DATE)).toBe(data.rows.length);
  });
});
