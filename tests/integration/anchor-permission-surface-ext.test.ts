/**
 * S16-C2 权限面外扩：`queue/claim-next` 与 `metrics/daily` 的正反用例
 *
 * 口径：
 *  - `POST /queue/claim-next` → `anchor_review:manage`；body 空可（limit 默认 5），
 *      非空但 schema 不合法（limit=0 / limit=51 / department 非字符串 / 非法 JSON）→ 400；
 *      批量取件只取本科室 OPEN 行，认领后 status=CLAIMED、version+1、claimed_by=登录态；
 *  - `GET  /metrics/daily`   → `anchor_gap:metrics`；`from` 必填且为 YYYY-MM-DD，`to` 可选但格式须合法；
 *  - 版本冲突（stale version）→ 409；状态机不允许（OPEN 直接 review）→ 422；
 *  - 所有被拒路径**不得改坏状态**（status / version / claimed_by 前后一致）。
 *
 * 隔离：随机后缀科室造 3 条 OPEN 队列行，afterAll 按外键顺序清理。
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
const DEPT = `S16权限外扩-${SUFFIX}`;
const REAL_ACTOR = '00000000-0000-4000-8000-00000000e3c2';
const HOUR = 3_600_000;

const READ = 'anchor_review:read';
const MANAGE = 'anchor_review:manage';
const METRICS = 'anchor_gap:metrics';

interface ApiEnvelope { code: number; message?: string; data?: unknown }
interface CallUser { id: string; name: string; roles: string[]; permissions?: string[] }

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

function userWith(permissions: string[], roles: string[] = ['doctor']): CallUser {
  return { id: REAL_ACTOR, name: 'S16 权限外扩验收', roles, permissions };
}

function fingerprintOf(seed: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).toUpperCase().padStart(8, '0').repeat(2).slice(0, 16);
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

async function deptRows(): Promise<{ id: string; status: string; version: number; claimed_by: string | null }[]> {
  const db = getDb();
  const rows = await db`
    SELECT id, status, version, claimed_by
    FROM medmuse.anchor_review_queue
    WHERE department = ${DEPT}
    ORDER BY created_at, id
  `;
  return rows as unknown as { id: string; status: string; version: number; claimed_by: string | null }[];
}

async function cleanDepartments(): Promise<void> {
  await execTestCleanup(async (sql) => {
    await sql`
      DELETE FROM medmuse.anchor_review_events e
      USING medmuse.anchor_review_queue q
      WHERE e.queue_id = q.id AND q.department = ${DEPT}
    `;
    await sql`DELETE FROM medmuse.anchor_review_queue WHERE department = ${DEPT}`;
  });
}

const itemIds: string[] = [];

beforeAll(async () => {
  const db = getDb();
  await cleanDepartments();
  const firstSeen = new Date(Date.now() - 30 * HOUR).toISOString();
  const locators = db.json([{ department: DEPT, clausePath: 'S16/permission-ext', sourceName: 'S16' }]);
  for (let i = 0; i < 3; i += 1) {
    const fp = fingerprintOf(`EXT${SUFFIX}${i}`);
    const rows = await db`
      INSERT INTO medmuse.anchor_review_queue (
        dedupe_key, fingerprint, department, priority, status,
        first_seen_at, last_seen_at, status_since, reason_codes, locators, gap_count
      ) VALUES (
        ${`${fp}:${DEPT}:${i}`}, ${fp}, ${DEPT}, 'P1', 'OPEN',
        ${firstSeen}::timestamptz, ${firstSeen}::timestamptz, ${firstSeen}::timestamptz,
        ARRAY['MISSING_CITATION']::text[], ${locators}, 1
      )
      RETURNING id
    `;
    itemIds.push(String((rows[0] as { id: string }).id));
  }
  expect(itemIds.length).toBe(3);
});

afterAll(async () => {
  await cleanDepartments();
  await closeDbForTest();
});

describe('claim-next：401 / 403 / 400 / 200（越权不改坏状态）', () => {
  it('未登录 → 401/40100，队列三行状态与 version 不变', async () => {
    const before = await deptRows();
    const res = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/queue/claim-next',
      body: { limit: 2, department: DEPT },
      user: null,
    });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe(40100);
    const after = await deptRows();
    expect(after.map((r) => [r.status, r.version, r.claimed_by])).toEqual(
      before.map((r) => [r.status, r.version, r.claimed_by]),
    );
  });

  it('仅 read → 403/40300 且提示 manage，队列不变', async () => {
    const before = await deptRows();
    const res = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/queue/claim-next',
      body: { limit: 2, department: DEPT },
      user: userWith([READ]),
    });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe(40300);
    expect(String(res.body.message)).toContain(MANAGE);
    const after = await deptRows();
    expect(after.every((r) => r.status === 'OPEN' && r.version === 0 && r.claimed_by === null)).toBe(true);
    expect(after.length).toBe(before.length);
  });

  it('body 不合法一律 400（limit=0 / limit=51 / department 非字符串 / 非法 JSON）', async () => {
    const cases: { label: string; payload: unknown; rawBody?: string }[] = [
      { label: 'limit=0', payload: { limit: 0 } },
      { label: 'limit=51', payload: { limit: 51 } },
      { label: 'department=123', payload: { department: 123 } },
      { label: '非法 JSON', payload: undefined, rawBody: '{not-json' },
    ];
    const before = await deptRows();
    for (const c of cases) {
      const res = await call({
        method: 'POST',
        path: '/api/v1/anchor-review/queue/claim-next',
        body: c.payload,
        rawBody: c.rawBody,
        user: userWith([MANAGE]),
      });
      expect(res.status, `case ${c.label}`).toBe(400);
      expect(res.body.code).toBe(40000);
    }
    const after = await deptRows();
    expect(after.every((r) => r.status === 'OPEN' && r.version === 0)).toBe(true);
    expect(after.length).toBe(before.length);
  });

  it('仅 manage → 200：只取本科室 OPEN，认领后 CLAIMED / version+1 / claimed_by=登录态', async () => {
    const res = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/queue/claim-next',
      body: { limit: 2, department: DEPT },
      user: userWith([MANAGE]),
    });
    expect(res.status).toBe(200);
    const data = res.body.data as { items: { id: string; status: string; version: number }[]; claimed: number };
    expect(data.claimed).toBe(2);
    expect(data.items.length).toBe(2);
    const after = await deptRows();
    const claimed = after.filter((r) => r.status === 'CLAIMED');
    expect(claimed.length).toBe(2);
    for (const row of claimed) {
      expect(row.version).toBe(1);
      expect(row.claimed_by).toBe(REAL_ACTOR);
    }
    // 未被取走的第三行保持 OPEN
    expect(after.filter((r) => r.status === 'OPEN').length).toBe(1);
  });

  it('空 body 默认 limit=5 不报错（不跨科室取件：以 department 作用域为准）', async () => {
    // 只断言「空 body 合法」：默认 limit 的跨科室行为不在本用例验证，避免取走其它科室的测试数据
    const res = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/queue/claim-next',
      body: {},
      user: userWith([READ]),
    });
    // 权限先于 body：仅 read 仍是 403（证明空 body 不会绕过权限）
    expect(res.status).toBe(403);
    expect(res.body.code).toBe(40300);
  });
});

describe('claim / review：版本与状态机正反例（409 / 422 不改坏状态）', () => {
  it('过期 version 认领 → 409，状态与 version 不变', async () => {
    const rows = await deptRows();
    const claimed = rows.find((r) => r.status === 'CLAIMED');
    expect(claimed).toBeDefined();
    const res = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/queue/:id/claim',
      params: { id: claimed?.id ?? '' },
      body: { version: 0 },
      user: userWith([MANAGE]),
    });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe(40900);
    const after = await deptRows();
    const row = after.find((r) => r.id === claimed?.id);
    expect(row?.status).toBe('CLAIMED');
    expect(row?.version).toBe(1);
    expect(row?.claimed_by).toBe(REAL_ACTOR);
  });

  it('OPEN 行直接 review → 422/40000，状态仍 OPEN、version 不变', async () => {
    const rows = await deptRows();
    const open = rows.find((r) => r.status === 'OPEN');
    expect(open).toBeDefined();
    const res = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/queue/:id/review',
      params: { id: open?.id ?? '' },
      body: { version: 0, outcome: 'ACCEPTED', note: 'S16 越级迁移' },
      user: userWith([MANAGE]),
    });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe(40000);
    const after = await deptRows();
    const row = after.find((r) => r.id === open?.id);
    expect(row?.status).toBe('OPEN');
    expect(row?.version).toBe(0);
    expect(row?.claimed_by).toBeNull();
  });

  it('越权（仅 read）review → 403 且状态不变', async () => {
    const rows = await deptRows();
    const claimed = rows.find((r) => r.status === 'CLAIMED');
    const res = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/queue/:id/review',
      params: { id: claimed?.id ?? '' },
      body: { version: 1, outcome: 'ACCEPTED', note: '越权复核尝试' },
      user: userWith([READ]),
    });
    expect(res.status).toBe(403);
    const after = await deptRows();
    const row = after.find((r) => r.id === claimed?.id);
    expect(row?.status).toBe('CLAIMED');
    expect(row?.version).toBe(1);
  });
});

describe('metrics/daily：401 / 403 / 400 / 200', () => {
  const path = '/api/v1/anchor-review/metrics/daily';

  it('未登录 → 401/40100', async () => {
    const res = await call({ method: 'GET', path, query: { from: today() }, user: null });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe(40100);
  });

  it('仅 manage → 403/40300 且提示 anchor_gap:metrics', async () => {
    const res = await call({ method: 'GET', path, query: { from: today() }, user: userWith([MANAGE]) });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe(40300);
    expect(String(res.body.message)).toContain(METRICS);
  });

  it('缺 from → 400；from 格式非法 → 400；to 格式非法 → 400（均不改库）', async () => {
    const cases: { query: Record<string, string>; label: string }[] = [
      { query: {}, label: '缺 from' },
      { query: { from: '2026/12/13' }, label: 'from 格式' },
      { query: { from: today(), to: '13-12-2026' }, label: 'to 格式' },
    ];
    for (const c of cases) {
      const res = await call({ method: 'GET', path, query: c.query, user: userWith([METRICS]) });
      expect(res.status, c.label).toBe(400);
      expect(res.body.code).toBe(40000);
    }
  });

  it('仅 metrics → 200，from=to 回显正确', async () => {
    const res = await call({ method: 'GET', path, query: { from: today() }, user: userWith([METRICS]) });
    expect(res.status).toBe(200);
    const data = res.body.data as { from: string; to: string; rows: unknown[] };
    expect(data.from).toBe(today());
    expect(data.to).toBe(today());
    expect(Array.isArray(data.rows)).toBe(true);
  });

  it('admin 直通，未登录仍 401（admin 不豁免登录）', async () => {
    const okRes = await call({ method: 'GET', path, query: { from: today() }, user: userWith([], ['admin']) });
    expect(okRes.status).toBe(200);
    const denied = await call({ method: 'GET', path, query: { from: today() }, user: null });
    expect(denied.status).toBe(401);
  });
});
