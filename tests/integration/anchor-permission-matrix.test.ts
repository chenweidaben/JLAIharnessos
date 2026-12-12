/**
 * S14-C3 复核队列 / 缺口指标权限矩阵（真实 PG + 路由层）
 *
 * 三个权限位逐条给正反例：
 *  - `anchor_review:read`    → GET /queue、GET /queue/:id 可读；写动作与指标一律 403；
 *  - `anchor_review:manage`  → 写动作（claim / release / review / close / reopen / claim-next）可做；读与指标 403；
 *  - `anchor_gap:metrics`    → 指标与告警（GET /metrics/*、/alerts*）可读；队列读与写 403。
 *
 * 另外守住两条安全口径：
 *  1) 未登录一律 401（不是 403），未登录时任何 body 里的伪造 actor 都无效；
 *  2) actor **只取登录态**：请求体里塞 `actor` / `actorId` 等字段既不会被 zod 采纳，
 *     也不会写进事件表——落库的 actor_id 必须等于登录用户的 id。
 *
 * 隔离：只用随机后缀科室造数；afterAll 按队列外键顺序清理（事件 → 台账 → 队列）。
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
const DEPT = `S14权限-${SUFFIX}`;
const REAL_ACTOR = '00000000-0000-4000-8000-00000000e2c1';
const FORGED_ACTOR = '00000000-0000-4000-8000-00000000dead';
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
  return { id: REAL_ACTOR, name: 'S14 权限验收', roles, permissions };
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

async function cleanDepartments(): Promise<void> {  // 事件表无 department 列且 queue_id 是 ON DELETE RESTRICT → 先按关联删事件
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

let itemId = '';

beforeAll(async () => {
  const db = getDb();
  await cleanDepartments();
  const firstSeen = new Date(Date.now() - 30 * HOUR).toISOString();
  const fp = fingerprintOf(`PERM${SUFFIX}`);
  const locators = db.json([{ department: DEPT, clausePath: 'S14/permission', sourceName: 'S14' }]);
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
});

afterAll(async () => {
  try {
    await cleanDepartments();
  } finally {
    await closeDbForTest();
  }
});

describe('S14-C3 权限矩阵：未登录 / 无权限', () => {
  it('未登录：三个端点一律 401（UNAUTHORIZED=40100），不是 403', async () => {
    const targets = [
      { method: 'GET', path: '/api/v1/anchor-review/queue' },
      { method: 'POST', path: '/api/v1/anchor-review/queue/:id/claim', params: { id: itemId }, body: { version: 0, actor: FORGED_ACTOR } },
      { method: 'GET', path: '/api/v1/anchor-review/metrics/live' },
    ];
    for (const target of targets) {
      const res = await call({ ...target, user: null });
      expect(res.status).toBe(401);
      expect(res.body.code).toBe(40100);
    }
    // 未登录时伪造 actor 也不会落库：队列仍是 OPEN、无认领人
    const db = getDb();
    const rows = await db`SELECT status, claimed_by FROM medmuse.anchor_review_queue WHERE id = ${itemId}`;
    expect((rows[0] as { status: string }).status).toBe('OPEN');
    expect((rows[0] as { claimed_by: string | null }).claimed_by).toBeNull();
  }, 30_000);

  it('登录但无任何权限：读 / 写 / 指标一律 403（FORBIDDEN=40300）', async () => {
    const user = userWith([]);
    const read = await call({ method: 'GET', path: '/api/v1/anchor-review/queue', user });
    expect(read.status).toBe(403);
    expect(read.body.code).toBe(40300);
    expect(read.body.message ?? '').toContain(READ);

    const write = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/queue/:id/claim',
      params: { id: itemId },
      body: { version: 0 },
      user,
    });
    expect(write.status).toBe(403);
    expect(write.body.message ?? '').toContain(MANAGE);

    const metrics = await call({ method: 'GET', path: '/api/v1/anchor-review/metrics/live', user });
    expect(metrics.status).toBe(403);
    expect(metrics.body.message ?? '').toContain(METRICS);

    const alerts = await call({ method: 'GET', path: '/api/v1/anchor-review/alerts', user });
    expect(alerts.status).toBe(403);
    expect(alerts.body.message ?? '').toContain(METRICS);
  }, 30_000);
});

describe('S14-C3 权限矩阵：单权限位的最小授权', () => {
  it('只有 anchor_review:read：可读队列，但不能写、不能看指标', async () => {
    const user = userWith([READ]);
    const queue = await call({ method: 'GET', path: '/api/v1/anchor-review/queue', user });
    expect(queue.status).toBe(200);
    expect(queue.body.code).toBe(0);

    const detail = await call({ method: 'GET', path: '/api/v1/anchor-review/queue/:id', params: { id: itemId }, user });
    expect(detail.status).toBe(200);

    const claim = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/queue/:id/claim',
      params: { id: itemId },
      body: { version: 0 },
      user,
    });
    expect(claim.status).toBe(403);
    expect(claim.body.message ?? '').toContain(MANAGE);

    const review = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/queue/:id/review',
      params: { id: itemId },
      body: { version: 0, outcome: 'REMEDIATED', note: '越权复核应被拒绝' },
      user,
    });
    expect(review.status).toBe(403);

    const claimNext = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/queue/claim-next',
      body: { limit: 1 },
      user,
    });
    expect(claimNext.status).toBe(403);

    const metrics = await call({ method: 'GET', path: '/api/v1/anchor-review/metrics/live', user });
    expect(metrics.status).toBe(403);
  }, 30_000);

  it('只有 anchor_review:manage：可执行写动作，但读队列与看指标 403', async () => {
    const user = userWith([MANAGE]);
    // 读被拦（manage 不等于 read）
    const queue = await call({ method: 'GET', path: '/api/v1/anchor-review/queue', user });
    expect(queue.status).toBe(403);
    expect(queue.body.message ?? '').toContain(READ);

    const metrics = await call({ method: 'GET', path: '/api/v1/anchor-review/metrics/live', user });
    expect(metrics.status).toBe(403);

    // 写动作放行：claim 成功
    const claim = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/queue/:id/claim',
      params: { id: itemId },
      body: { version: 0, note: '权限矩阵用例认领' },
      user,
    });
    expect(claim.status).toBe(200);
    expect((claim.body.data as { status: string }).status).toBe('CLAIMED');

    // 写动作同样受状态机约束：CLAIMED（version 已推进到 1）直接关单必须被策略拒绝（422）
    // ——权限通过 ≠ 动作合法，这里刻意见证「有权限但越级」被驳回，且状态不被改坏
    const illegal = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/queue/:id/close',
      params: { id: itemId },
      body: { version: 1, closeReason: 'REMEDIATED', note: '越级关闭' },
      user,
    });
    expect(illegal.status).toBe(422);
    expect(illegal.body.code).toBe(40000);
    expect((await queueState()).status).toBe('CLAIMED');
  }, 30_000);

  it('只有 anchor_gap:metrics：指标与告警可读，队列读 / 写 403', async () => {
    const user = userWith([METRICS]);
    const live = await call({ method: 'GET', path: '/api/v1/anchor-review/metrics/live', user });
    expect(live.status).toBe(200);
    expect(live.body.code).toBe(0);

    const daily = await call({
      method: 'GET',
      path: '/api/v1/anchor-review/metrics/daily',
      query: { from: '2026-12-01', to: '2026-12-13' },
      user,
    });
    expect(daily.status).toBe(200);

    const alerts = await call({ method: 'GET', path: '/api/v1/anchor-review/alerts', user });
    expect(alerts.status).toBe(200);

    const queue = await call({ method: 'GET', path: '/api/v1/anchor-review/queue', user });
    expect(queue.status).toBe(403);
    expect(queue.body.message ?? '').toContain(READ);

    const claim = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/queue/:id/claim',
      params: { id: itemId },
      body: { version: 0 },
      user,
    });
    expect(claim.status).toBe(403);
    expect(claim.body.message ?? '').toContain(MANAGE);
  }, 30_000);
});

describe('S14-C3 actor 只取登录态，不可伪造', () => {
  it('请求体里的 actor/actorId 被丢弃：事件表 actor_id == 登录用户 id', async () => {
    const user = userWith([READ, MANAGE]);
    const before = await queueState();
    expect(before.status).toBe('CLAIMED');
    expect(before.claimed_by).toBe(REAL_ACTOR);
    // 先释放，再把伪造字段塞进 body 重新认领（合法动作 + 伪造 actor）
    const release = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/queue/:id/release',
      params: { id: itemId },
      body: { version: before.version },
      user,
    });
    expect(release.status).toBe(200);
    const afterRelease = await queueState();
    expect(afterRelease.status).toBe('OPEN');

    const claim = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/queue/:id/claim',
      params: { id: itemId },
      body: { version: afterRelease.version, actor: FORGED_ACTOR, actorId: FORGED_ACTOR, user: { id: FORGED_ACTOR } },
      user,
    });
    expect(claim.status).toBe(200);
    const claimed = claim.body.data as { status: string; claimedBy: string | null };
    expect(claimed.status).toBe('CLAIMED');
    expect(claimed.claimedBy).toBe(REAL_ACTOR);
    const afterClaim = await queueState();
    expect(afterClaim.status).toBe('CLAIMED');
    expect(afterClaim.claimed_by).toBe(REAL_ACTOR);
    expect(afterClaim.claimed_by).not.toBe(FORGED_ACTOR);

    const db = getDb();
    const events = await db`
      SELECT event, actor_id FROM medmuse.anchor_review_events
      WHERE queue_id = ${itemId} AND event = 'CLAIMED'
      ORDER BY at DESC LIMIT 1
    `;
    expect(events.length).toBe(1);
    expect((events[0] as { actor_id: string }).actor_id).toBe(REAL_ACTOR);
    expect((events[0] as { actor_id: string }).actor_id).not.toBe(FORGED_ACTOR);
  }, 30_000);

  it('actor 优先级：登录态为准，body 即便完全像事件字段也不影响落库 actor', async () => {
    const user = userWith([READ, MANAGE]);
    const before = await queueState();
    expect(before.status).toBe('CLAIMED');
    const review = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/queue/:id/review',
      params: { id: itemId },
      body: { version: before.version, outcome: 'REMEDIATED', note: '伪造 actor 的复核', actor_id: FORGED_ACTOR },
      user,
    });
    expect(review.status).toBe(200);

    const db = getDb();
    const events = await db`
      SELECT event, actor_id FROM medmuse.anchor_review_events
      WHERE queue_id = ${itemId} AND event = 'REVIEWED'
      ORDER BY at DESC LIMIT 1
    `;
    expect(events.length).toBe(1);
    expect((events[0] as { actor_id: string }).actor_id).toBe(REAL_ACTOR);
  }, 30_000);

  it('admin 角色直通（角色而非 permissions 授权），但未登录仍 401', async () => {
    const admin = userWith([], ['admin']);
    const queue = await call({ method: 'GET', path: '/api/v1/anchor-review/queue', user: admin });
    expect(queue.status).toBe(200);

    const anonymous = await call({ method: 'GET', path: '/api/v1/anchor-review/queue', user: null });
    expect(anonymous.status).toBe(401);
    expect(anonymous.body.code).toBe(40100);
  }, 30_000);
});
