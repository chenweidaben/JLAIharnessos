/**
 * S15-C2 权限面收口：台账动作 / 指标快照 / 队列重开 的正反用例
 *
 * 口径（与 S14-C3 一致，扩展三个此前未覆盖的写/读端点）：
 *  - `POST /alerts/ledger/:id/act` → `anchor_review:manage`；带 version 乐观锁：
 *      状态机不允许 → 422 / 40000；版本过期 → 409 / 40900；
 *  - `POST /metrics/snapshot`     → `anchor_gap:metrics`；scope 非法 → 400 / 40000；
 *  - `POST /queue/:id/reopen`     → `anchor_review:manage`；仅 REVIEWED → OPEN 合法，
 *      OPEN 再重开 → 422 / 40000（且状态不被改坏）。
 * 安全口径：未登录一律 401；actor 只取登录态，body 伪造字段既不采纳也不落库。
 *
 * 隔离：随机后缀科室造一条队列行 + 一条台账行；afterAll 按外键顺序清理。
 * 连接串由 `./_entry` 基座强制校验（显式测试库，禁止院内主库）。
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
const DEPT = `S15权限面-${SUFFIX}`;
const REAL_ACTOR = '00000000-0000-4000-8000-00000000e3c1';
const FORGED_ACTOR = '00000000-0000-4000-8000-00000000beef';
const HOUR = 3_600_000;

const READ = 'anchor_review:read';
const MANAGE = 'anchor_review:manage';
const METRICS = 'anchor_gap:metrics';

interface ApiEnvelope { code: number; message?: string; data?: unknown }
interface CallUser { id: string; name: string; roles: string[]; permissions?: string[] }

function handlerOf(method: string, path: string) {
  const route = (anchorReviewRoutes).find((r) => r.method === method && r.path === path);
  if (!route) throw new Error(`路由未找到：${method} ${path}`);
  return route.handle;
}

async function call(input: {
  method: string;
  path: string;
  params?: Record<string, string>;
  query?: Record<string, string>;
  body?: unknown;
  user?: CallUser | null;
}): Promise<{ status: number; body: ApiEnvelope }> {
  const query = new URLSearchParams(input.query ?? {});
  const raw = input.body === undefined ? null : JSON.stringify(input.body);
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

function userWith(permissions: string[], roles: string[] = ['doctor']): CallUser {
  return { id: REAL_ACTOR, name: 'S15 权限面验收', roles, permissions };
}

function fingerprintOf(seed: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).toUpperCase().padStart(8, '0').repeat(2).slice(0, 16);
}

async function queueState(): Promise<{ status: string; version: number; claimed_by: string | null }> {
  const db = getDb();
  const rows = await db`SELECT status, version, claimed_by FROM medmuse.anchor_review_queue WHERE id = ${itemId}`;
  return rows[0] as unknown as { status: string; version: number; claimed_by: string | null };
}

async function ledgerRow(): Promise<{ status: string; version: number; acked_by: string | null }> {
  const db = getDb();
  const rows = await db`SELECT status, version, acked_by FROM medmuse.anchor_alert_ledger WHERE id = ${ledgerId}::uuid`;
  return rows[0] as unknown as { status: string; version: number; acked_by: string | null };
}

async function cleanDepartments(): Promise<void> {
  await execTestCleanup(async (sql) => {
    await sql`DELETE FROM medmuse.anchor_alert_ledger WHERE department = ${DEPT}`;
    await sql`
      DELETE FROM medmuse.anchor_review_events e
      USING medmuse.anchor_review_queue q
      WHERE e.queue_id = q.id AND q.department = ${DEPT}
    `;
    await sql`DELETE FROM medmuse.anchor_review_queue WHERE department = ${DEPT}`;
  });
}

let itemId = '';
let ledgerId = '';

beforeAll(async () => {
  const db = getDb();
  await cleanDepartments();
  const firstSeen = new Date(Date.now() - 30 * HOUR).toISOString();
  const fp = fingerprintOf(`SURFACE${SUFFIX}`);
  const locators = db.json([{ department: DEPT, clausePath: 'S15/permission', sourceName: 'S15' }]);
  const rows = await db`
    INSERT INTO medmuse.anchor_review_queue (
      dedupe_key, fingerprint, department, priority, status,
      first_seen_at, last_seen_at, status_since, reason_codes, locators, gap_count
    ) VALUES (
      ${`${fp}:${DEPT}`}, ${fp}, ${DEPT}, 'P1', 'OPEN',
      ${firstSeen}::timestamptz, ${firstSeen}::timestamptz, ${firstSeen}::timestamptz,
      ARRAY['MISSING_CITATION']::text[], ${locators}, 1
    ) RETURNING id
  `;
  itemId = (rows[0] as { id: string }).id;

  const windowStart = new Date(Math.floor(Date.now() / HOUR) * HOUR).toISOString();
  const ledgerRows = await db`
    INSERT INTO medmuse.anchor_alert_ledger (
      kind, priority, department, window_start, window_hours,
      trigger_count, sample_ids, first_detected_at, last_detected_at
    ) VALUES (
      'SLA_OVERDUE', 'P1', ${DEPT}, ${windowStart}::timestamptz, 24,
      1, ARRAY[]::text[], ${firstSeen}::timestamptz, ${firstSeen}::timestamptz
    ) RETURNING id
  `;
  ledgerId = (ledgerRows[0] as { id: string }).id;
});

afterAll(async () => {
  try {
    await cleanDepartments();
  } finally {
    await closeDbForTest();
  }
});

describe('S15-C2 未登录：三个端点一律 401（不是 403），伪造 actor 无效', () => {
  it('ledger act / metrics snapshot / reopen 未登录均 401，且不改变任何状态', async () => {
    const beforeQueue = await queueState();
    const beforeLedger = await ledgerRow();

    const targets = [
      {
        method: 'POST',
        path: '/api/v1/anchor-review/alerts/ledger/:id/act',
        params: { id: ledgerId },
        body: { version: 0, action: 'ACK', note: '匿名确认', actor: FORGED_ACTOR },
      },
      { method: 'POST', path: '/api/v1/anchor-review/metrics/snapshot', body: { snapshotDate: '2026-12-13' } },
      {
        method: 'POST',
        path: '/api/v1/anchor-review/queue/:id/reopen',
        params: { id: itemId },
        body: { version: 0, note: '匿名重开', actor: FORGED_ACTOR },
      },
    ];
    for (const target of targets) {
      const res = await call({ ...target, user: null });
      expect(res.status).toBe(401);
      expect(res.body.code).toBe(40100);
    }
    expect(await queueState()).toEqual(beforeQueue);
    expect(await ledgerRow()).toEqual(beforeLedger);
    expect((await ledgerRow()).acked_by).toBeNull();
  }, 30_000);
});

describe('S15-C2 无权限 / 单权限位：403 与「所需权限码」提示', () => {
  it('登录但无任何权限：三个端点 403，提示分别指向 manage / metrics', async () => {
    const user = userWith([]);
    const act = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/alerts/ledger/:id/act',
      params: { id: ledgerId },
      body: { version: 0, action: 'ACK' },
      user,
    });
    expect(act.status).toBe(403);
    expect(act.body.code).toBe(40300);
    expect(act.body.message ?? '').toContain(MANAGE);

    const snapshot = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/metrics/snapshot',
      body: { snapshotDate: '2026-12-13' },
      user,
    });
    expect(snapshot.status).toBe(403);
    expect(snapshot.body.message ?? '').toContain(METRICS);

    const reopen = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/queue/:id/reopen',
      params: { id: itemId },
      body: { version: 0, note: '无权限重开' },
      user,
    });
    expect(reopen.status).toBe(403);
    expect(reopen.body.message ?? '').toContain(MANAGE);
    expect((await ledgerRow()).status).toBe('OPEN');
    expect((await queueState()).status).toBe('OPEN');
  }, 30_000);

  it('只有 anchor_review:read：台账动作与重开、指标快照全部 403', async () => {
    const user = userWith([READ]);
    const cases = [
      { method: 'POST', path: '/api/v1/anchor-review/alerts/ledger/:id/act', params: { id: ledgerId }, body: { version: 0, action: 'ACK' }, code: MANAGE },
      { method: 'POST', path: '/api/v1/anchor-review/queue/:id/reopen', params: { id: itemId }, body: { version: 0, note: '只读重开' }, code: MANAGE },
      { method: 'POST', path: '/api/v1/anchor-review/metrics/snapshot', body: {}, code: METRICS },
    ];
    for (const target of cases) {
      const res = await call({ ...target, user });
      expect(res.status).toBe(403);
      expect(res.body.message ?? '').toContain(target.code);
    }
  }, 30_000);

  it('只有 anchor_gap:metrics：快照可生成（scope 非法仍 400），台账动作与重开 403', async () => {
    const user = userWith([METRICS]);
    const snapshot = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/metrics/snapshot',
      body: { snapshotDate: '2026-12-13', scope: 'hospital' },
      user,
    });
    expect(snapshot.status).toBe(200);
    expect(snapshot.body.code).toBe(0);

    const badScope = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/metrics/snapshot',
      body: { scope: 'ward' },
      user,
    });
    expect(badScope.status).toBe(400);
    expect(badScope.body.code).toBe(40000);

    const act = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/alerts/ledger/:id/act',
      params: { id: ledgerId },
      body: { version: 0, action: 'ACK' },
      user,
    });
    expect(act.status).toBe(403);
    expect(act.body.message ?? '').toContain(MANAGE);

    const reopen = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/queue/:id/reopen',
      params: { id: itemId },
      body: { version: 0, note: '仅指标权限重开' },
      user,
    });
    expect(reopen.status).toBe(403);
    expect((await ledgerRow()).status).toBe('OPEN');
  }, 30_000);
});

describe('S15-C2 只有 anchor_review:manage：写动作全绿，读/指标仍 403', () => {
  it('台账动作：ACK → 重复 ACK 422 → 过期版本 409 → 升级 → 关闭 → 关闭后再动作 422', async () => {
    const user = userWith([MANAGE]);
    const before = await ledgerRow();
    expect(before).toMatchObject({ status: 'OPEN', version: 0, acked_by: null });

    // 1) 合法 ACK（body 塞伪造 actor，必须不生效）
    const ack = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/alerts/ledger/:id/act',
      params: { id: ledgerId },
      body: { version: 0, action: 'ACK', note: '权限面验收确认', actor_id: FORGED_ACTOR, actor: FORGED_ACTOR },
      user,
    });
    expect(ack.status).toBe(200);
    const acked = ack.body.data as { status: string; version: number; ackedBy: string | null };
    expect(acked.status).toBe('ACKED');
    expect(acked.ackedBy).toBe(REAL_ACTOR);
    expect((await ledgerRow()).acked_by).toBe(REAL_ACTOR);
    expect((await ledgerRow()).acked_by).not.toBe(FORGED_ACTOR);

    // 2) 状态机不允许：ACKED 再来 ACK → 422 / 40000，状态不变
    const repeated = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/alerts/ledger/:id/act',
      params: { id: ledgerId },
      body: { version: 1, action: 'ACK' },
      user,
    });
    expect(repeated.status).toBe(422);
    expect(repeated.body.code).toBe(40000);
    expect((await ledgerRow()).status).toBe('ACKED');
    expect((await ledgerRow()).version).toBe(1);

    // 3) 版本过期（动作本身合法）→ 409 / 40900，状态不变
    const stale = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/alerts/ledger/:id/act',
      params: { id: ledgerId },
      body: { version: 0, action: 'ESCALATE' },
      user,
    });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe(40900);
    expect((await ledgerRow()).status).toBe('ACKED');

    // 4) 合法升级 → ESCALATED（level+1）
    const escalate = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/alerts/ledger/:id/act',
      params: { id: ledgerId },
      body: { version: 1, action: 'ESCALATE', note: '升级到科室主任' },
      user,
    });
    expect(escalate.status).toBe(200);
    const escalated = escalate.body.data as { status: string; escalationLevel: number };
    expect(escalated.status).toBe('ESCALATED');
    expect(escalated.escalationLevel).toBe(1);

    // 5) 合法关闭 → RESOLVED（resolvedBy 取登录态）
    const resolve = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/alerts/ledger/:id/act',
      params: { id: ledgerId },
      body: { version: 2, action: 'RESOLVE', note: '证据已补齐' },
      user,
    });
    expect(resolve.status).toBe(200);
    const resolved = resolve.body.data as { status: string; resolvedBy: string | null };
    expect(resolved.status).toBe('RESOLVED');
    expect(resolved.resolvedBy).toBe(REAL_ACTOR);

    // 6) RESOLVED 之后不再接受动作 → 422，状态与版本都不动
    const afterResolved = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/alerts/ledger/:id/act',
      params: { id: ledgerId },
      body: { version: 3, action: 'ACK' },
      user,
    });
    expect(afterResolved.status).toBe(422);
    expect((await ledgerRow()).status).toBe('RESOLVED');
    expect((await ledgerRow()).version).toBe(3);
  }, 40_000);

  it('重开：CLAIMED → REVIEWED → REOPENED 合法；OPEN 再重开 422 且状态不变；事件 actor 取登录态', async () => {
    const user = userWith([MANAGE]);
    const claim = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/queue/:id/claim',
      params: { id: itemId },
      body: { version: 0 },
      user,
    });
    expect(claim.status).toBe(200);
    expect((await queueState()).status).toBe('CLAIMED');

    const reviewed = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/queue/:id/review',
      params: { id: itemId },
      body: { version: 1, outcome: 'ESCALATED', note: '证据不足，需重开补证' },
      user,
    });
    expect(reviewed.status).toBe(200);
    expect((await queueState()).status).toBe('REVIEWED');

    const reopen = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/queue/:id/reopen',
      params: { id: itemId },
      body: { version: 2, note: '复核后仍需补证', actor: FORGED_ACTOR, actorId: FORGED_ACTOR },
      user,
    });
    expect(reopen.status).toBe(200);
    const state = await queueState();
    expect(state.status).toBe('OPEN');
    expect(state.version).toBe(3);

    const db = getDb();
    const events = await db`
      SELECT event, actor_id FROM medmuse.anchor_review_events
      WHERE queue_id = ${itemId} AND event = 'REOPENED' ORDER BY at DESC LIMIT 1
    `;
    expect(events.length).toBe(1);
    expect((events[0] as { actor_id: string }).actor_id).toBe(REAL_ACTOR);
    expect((events[0] as { actor_id: string }).actor_id).not.toBe(FORGED_ACTOR);

    // 已是 OPEN，再重开属越级动作 → 422，且状态/版本不被改坏
    const illegal = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/queue/:id/reopen',
      params: { id: itemId },
      body: { version: 3, note: '重复重开' },
      user,
    });
    expect(illegal.status).toBe(422);
    expect(illegal.body.code).toBe(40000);
    expect(await queueState()).toEqual({ status: 'OPEN', version: 3, claimed_by: null });
  }, 40_000);

  it('只有 manage：读队列、指标、快照一律 403', async () => {
    const user = userWith([MANAGE]);
    for (const path of ['/api/v1/anchor-review/queue', '/api/v1/anchor-review/metrics/live', '/api/v1/anchor-review/alerts/ledger']) {
      const res = await call({ method: 'GET', path, user });
      expect(res.status).toBe(403);
    }
    const snapshot = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/metrics/snapshot',
      body: {},
      user,
    });
    expect(snapshot.status).toBe(403);
  }, 30_000);
});

describe('S15-C2 admin 直通与未登录对照', () => {
  it('admin 角色：快照与队列可读；未登录仍 401', async () => {
    const admin = userWith([], ['admin']);
    const snapshot = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/metrics/snapshot',
      body: { snapshotDate: '2026-12-13' },
      user: admin,
    });
    expect(snapshot.status).toBe(200);
    const queue = await call({ method: 'GET', path: '/api/v1/anchor-review/queue', user: admin });
    expect(queue.status).toBe(200);

    const anonymous = await call({ method: 'POST', path: '/api/v1/anchor-review/metrics/snapshot', body: {}, user: null });
    expect(anonymous.status).toBe(401);
    expect(anonymous.body.code).toBe(40100);
  }, 30_000);
});
