/**
 * S13-C2 端到端验收（真实 PostgreSQL + BFF 路由层）
 *
 * 一条链路走完「证据缺口入队 → 科室取件 → 认领 → 复核 → 关闭 → 指标回落 →
 * 告警扫描留痕 → 台账 ACK/ESCALATE/RESOLVE」，并覆盖两类拒绝路径：
 *   - 409 版本冲突（并发/陈旧 version）
 *   - 422 状态机拒绝（越级迁移、RESOLVED 后再动作）
 *
 * 口径：
 *  - 只连 `DATABASE_URL` 指向的独立集成库（jl_s10_it），**不触碰院内主库 jlmedaios**；
 *  - beforeAll / afterAll 均 TRUNCATE 四张表（队列 / 事件 / 台账 / 日指标）恢复空表，
 *    使前后指标对比不受历史夹具残留干扰；
 *  - 断言全部走真实仓库 + 真实路由 handler（newCtx + admin 权限），不回显任何凭据；
 *  - 台账刻意**不写审计链**（audit.* 挂钩仍等 seq1647 备份授权）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { LEDGER_HOSPITAL_DEPARTMENT } from '../../src/bff/agents/anchorAlertLedger.js';
import { anchorReviewRoutes } from '../../src/bff/routes/anchorReview.js';
import { newCtx } from '../../src/bff/middleware/auth.js';
import type { Ctx, RouteDef } from '../../src/bff/types.js';
import { splitSqlStatements } from '../../src/db/migrate.js';
import { closeDbForTest, execTestCleanup, getDb } from '../../src/db/pool.js';
import { enqueueAnchorGap } from '../../src/db/repositories/anchorReviewRepo.js';

const DB_URL = process.env.DATABASE_URL ?? '';
/** 院内主库标识：本用例会 TRUNCATE 队列/台账，绝不能落在 jlmedaios 上 */
const IS_MAIN_DB = /\/jlmedaios(\?|$)/.test(DB_URL);
if (IS_MAIN_DB) {
  // fail-closed：宁可整文件报错，也不允许「跳过」掩盖误连主库（r31 事故复盘）
  throw new Error(
    'anchor-e2e-acceptance 拒绝在院内主库 jlmedaios 上运行：请显式设置 DATABASE_URL 指向独立集成库（jl_s10_it）。'
    + '注意仓库根 .env 的默认 DATABASE_URL 指向主库，直接 bun test 会被本守卫拦下。',
  );
}
const HAS_DB = Boolean(DB_URL);
const SUFFIX = Math.random().toString(36).slice(2, 8);
const DEPT_A = `S13E2E甲-${SUFFIX}`;
const DEPT_B = `S13E2E乙-${SUFFIX}`;
const ACTOR = '00000000-0000-4000-8000-00000000e2e1';
const HOUR = 3_600_000;

interface ApiEnvelope { code: number; message?: string; data?: unknown }

interface CallResult { status: number; body: ApiEnvelope }

/** 从路由表取 handler，保证断言走的是真实 API 层（而不是仓库直连） */
function handlerOf(method: string, path: string): RouteDef['handle'] {
  const route = anchorReviewRoutes.find((r) => r.method === method && r.path === path);
  if (!route) throw new Error(`路由不存在：${method} ${path}`);
  return route.handle;
}

/** 构造带管理员身份的真实 Ctx（admin 角色直通权限守卫，不绕过任何业务分支） */
function makeCtx(input: {
  method: string;
  params?: Record<string, string>;
  query?: Record<string, string>;
  body?: unknown;
}): Ctx {
  const search = new URLSearchParams(input.query ?? {}).toString();
  const raw = input.body === undefined ? null : JSON.stringify(input.body);
  const req = new Request(`http://localhost/api/v1/anchor-review/probe${search ? `?${search}` : ''}`, {
    method: input.method,
    headers: { 'content-type': 'application/json' },
    body: raw ?? undefined,
  });
  const ctx = newCtx(req, input.params ?? {}, new URLSearchParams(input.query ?? {}), raw, '127.0.0.1');
  ctx.user = { id: ACTOR, name: 'S13 E2E', roles: ['admin'] };
  return ctx;
}

async function call(input: {
  method: string;
  path: string;
  params?: Record<string, string>;
  query?: Record<string, string>;
  body?: unknown;
}): Promise<CallResult> {
  const res = await handlerOf(input.method, input.path)(makeCtx(input));
  const body = (await res.json()) as ApiEnvelope;
  return { status: res.status, body };
}

/** 断言 HTTP 状态 + 业务错误码（不用 expect(promise).rejects：Bun 1.2 + 事务会卡连接） */
function expectFailure(result: CallResult, status: number, code: number): void {
  expect(result.status).toBe(status);
  expect(result.body.code).toBe(code);
}

async function applyInit(): Promise<void> {
  const db = getDb();
  for (const file of ['388-evidence-anchor-review-queue.sql', '389-anchor-status-since.sql', '390-anchor-alert-ledger.sql']) {
    const sql = readFileSync(join(process.cwd(), 'deploy', 'postgres', 'init', file), 'utf8');
    for (const statement of splitSqlStatements(sql)) await db.unsafe(statement);
  }
}

const TRUNCATE_SQL = `
  TRUNCATE TABLE
    medmuse.anchor_review_events,
    medmuse.anchor_review_queue,
    medmuse.anchor_alert_ledger,
    medmuse.anchor_gap_metrics_daily
  RESTART IDENTITY
`;

async function tableCounts(): Promise<Record<string, number>> {
  const db = getDb();
  const rows = await db`
    SELECT
      (SELECT count(*) FROM medmuse.anchor_review_queue)::int      AS queue,
      (SELECT count(*) FROM medmuse.anchor_review_events)::int     AS events,
      (SELECT count(*) FROM medmuse.anchor_alert_ledger)::int      AS ledger,
      (SELECT count(*) FROM medmuse.anchor_gap_metrics_daily)::int AS metrics_daily
  `;
  return rows[0] as unknown as Record<string, number>;
}

interface LiveMetricRow {
  priority: string;
  openCount: number;
  claimedCount: number;
  reviewedCount: number;
  closedCount: number;
  medianAgeHours: number | null;
  avgAgeHours: number | null;
}

/** 医院级实时指标（ALL 行；空表时视图不产出行，缺省补零便于前后对比） */
async function hospitalMetrics(): Promise<LiveMetricRow> {
  const res = await call({ method: 'GET', path: '/api/v1/anchor-review/metrics/live' });
  expect(res.status).toBe(200);
  const rows = (res.body.data as { rows: LiveMetricRow[] }).rows;
  return rows.find((r) => r.priority === 'ALL')
    ?? { priority: 'ALL', openCount: 0, claimedCount: 0, reviewedCount: 0, closedCount: 0, medianAgeHours: null, avgAgeHours: null };
}

function fingerprintOf(tag: string): string {
  const hex = Buffer.from(tag).toString('hex');
  return hex.padEnd(16, '0').slice(0, 16);
}

interface Seeded { id: string; version: number; status: string }

const seeded: Record<string, Seeded> = {};

async function enqueue(tag: string, department: string, priority: 'P0' | 'P1' | 'P2'): Promise<Seeded> {
  const fp = fingerprintOf(`${tag}-${SUFFIX}`);
  const result = await enqueueAnchorGap(
    {
      dedupeKey: `${fp}:${department}`,
      fingerprint: fp,
      department,
      priority,
      reasonCodes: ['MISSING_CITATION'],
      locators: [{ department, clausePath: `S13/${tag}`, sourceName: '端到端验收夹具' }],
      gapCount: 1,
      refusalSnapshot: null,
    },
    ACTOR,
  );
  seeded[tag] = { id: result.item.id, version: result.item.version, status: result.item.status };
  return seeded[tag];
}

describe.skipIf(!HAS_DB)('S13-C2 全链路端到端验收（真实 PG + 路由层）', () => {
  let metricsBeforeClose: LiveMetricRow | null = null;
  let metricsAfterClose: LiveMetricRow | null = null;

  beforeAll(async () => {
    await applyInit();
    const db = getDb();
    for (const statement of splitSqlStatements(TRUNCATE_SQL)) await db.unsafe(statement);
    const counts = await tableCounts();
    // 清空后起点：四张表均为 0（历史夹具残留不参与本轮指标对比）
    expect(counts.queue).toBe(0);
    expect(counts.events).toBe(0);
    expect(counts.ledger).toBe(0);
    expect(counts.metrics_daily).toBe(0);
    const base = await hospitalMetrics();
    expect(base.openCount).toBe(0);
    expect(base.closedCount).toBe(0);
  }, 30_000);

  afterAll(async () => {
    // 清理统一收口到 afterAll（用例内嵌套 execTestCleanup 会触发 bun 堆崩溃）
    await execTestCleanup(async (sql) => {
      for (const statement of splitSqlStatements(TRUNCATE_SQL)) await sql.unsafe(statement);
      const rows = await sql`
        SELECT
          (SELECT count(*) FROM medmuse.anchor_review_queue)::int      AS queue,
          (SELECT count(*) FROM medmuse.anchor_review_events)::int     AS events,
          (SELECT count(*) FROM medmuse.anchor_alert_ledger)::int      AS ledger,
          (SELECT count(*) FROM medmuse.anchor_gap_metrics_daily)::int AS metrics_daily
      `;
      console.log('[S13-E2E] 清理后表计数（应全为 0）:', JSON.stringify(rows[0]));
    });
    await closeDbForTest();
  });

  it('步骤1 入队：三条缺口幂等落库，重复命中只累加次数', async () => {
    await enqueue('A1', DEPT_A, 'P0');
    await enqueue('A2', DEPT_A, 'P1');
    await enqueue('B1', DEPT_B, 'P1');

    for (const tag of ['A1', 'A2', 'B1']) {
      expect(seeded[tag].status).toBe('OPEN');
      expect(seeded[tag].id).toMatch(/^[0-9a-f-]{36}$/);
    }

    // 同 dedupe_key 再次入队：不新建工单，只累加 occurrence_count 并刷新 last_seen_at
    const again = await enqueue('A1', DEPT_A, 'P0');
    expect(again.id).toBe(seeded.A1.id);
    const db = getDb();
    const occ = await db`
      SELECT occurrence_count FROM medmuse.anchor_review_queue WHERE id = ${seeded.A1.id}
    `;
    expect(Number((occ[0] as { occurrence_count: number }).occurrence_count)).toBe(2);

    const metrics = await hospitalMetrics();
    expect(metrics.openCount).toBe(3);
    expect(metrics.claimedCount).toBe(0);
    expect(metrics.closedCount).toBe(0);
    expect(metrics.medianAgeHours ?? 0).toBeLessThan(0.1); // 刚入队，滞留≈0

    const deptRows = await call({ method: 'GET', path: '/api/v1/anchor-review/metrics/live', query: { scope: 'dept' } });
    expect(deptRows.status).toBe(200);
    const departments = (deptRows.body.data as { departments: string[] }).departments;
    expect(departments).toContain(DEPT_A);
    expect(departments).toContain(DEPT_B);

    const events = await db`SELECT event, count(*)::int AS n FROM medmuse.anchor_review_events GROUP BY event`;
    const byEvent = new Map((events as unknown as { event: string; n: number }[]).map((r) => [r.event, r.n]));
    expect(byEvent.get('ENQUEUED')).toBe(3);
  }, 30_000);

  it('步骤2 科室取件：claim-next 只吃本科室 OPEN，事件同事务留痕', async () => {
    const claim = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/queue/claim-next',
      body: { department: DEPT_A, limit: 5 },
    });
    expect(claim.status).toBe(200);
    const data = claim.body.data as { items: { id: string; status: string; claimedBy: string | null }[]; claimed: number };
    expect(data.claimed).toBe(2);
    expect(data.items.map((i) => i.id).sort()).toEqual([seeded.A1.id, seeded.A2.id].sort());
    for (const item of data.items) {
      expect(item.status).toBe('CLAIMED');
      expect(item.claimedBy).toBe(ACTOR);
    }
    seeded.A1.version = 1;
    seeded.A2.version = 1;

    // 本科室已无 OPEN：再次取件拿不到东西（不会越界吃别的科室）
    const second = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/queue/claim-next',
      body: { department: DEPT_A, limit: 5 },
    });
    expect((second.body.data as { claimed: number }).claimed).toBe(0);

    // DEGT_B 的缺口仍是 OPEN，未被 A 科室取件影响
    const bQueue = await call({ method: 'GET', path: '/api/v1/anchor-review/queue', query: { department: DEPT_B } });
    const bItems = (bQueue.body.data as { items: { id: string; status: string }[] }).items;
    expect(bItems.map((i) => i.id)).toEqual([seeded.B1.id]);
    expect(bItems[0].status).toBe('OPEN');

    const db = getDb();
    const ev = await db`SELECT event, count(*)::int AS n FROM medmuse.anchor_review_events GROUP BY event`;
    const byEvent = new Map((ev as unknown as { event: string; n: number }[]).map((r) => [r.event, r.n]));
    expect(byEvent.get('CLAIMED')).toBe(2);

    const metrics = await hospitalMetrics();
    expect(metrics.openCount).toBe(1);
    expect(metrics.claimedCount).toBe(2);
  }, 30_000);

  it('步骤3 认领与拒绝路径：释放→认领；陈旧 version 409；越级迁移 422', async () => {
    const released = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/queue/:id/release',
      params: { id: seeded.A1.id },
      body: { version: seeded.A1.version, note: '本轮先释放，模拟换人接手' },
    });
    expect(released.status).toBe(200);
    const rel = released.body.data as { status: string; version: number };
    expect(rel.status).toBe('OPEN');
    seeded.A1.version = rel.version;

    // 409：用释放前的旧 version 去认领 → 版本冲突（提示刷新而非静默成功）
    const staleClaim = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/queue/:id/claim',
      params: { id: seeded.A1.id },
      body: { version: rel.version - 1 },
    });
    expectFailure(staleClaim, 409, 40900);

    const claimed = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/queue/:id/claim',
      params: { id: seeded.A1.id },
      body: { version: seeded.A1.version, note: 'E2E 认领' },
    });
    expect(claimed.status).toBe(200);
    const cl = claimed.body.data as { status: string; claimedBy: string; statusSince: string; version: number };
    expect(cl.status).toBe('CLAIMED');
    expect(cl.claimedBy).toBe(ACTOR);
    expect(Date.now() - new Date(cl.statusSince).getTime()).toBeLessThan(60_000);
    seeded.A1.version = cl.version;

    // 422：版本最新但状态机不允许（CLAIMED 再 claim / OPEN 直接 review）
    const doubleClaim = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/queue/:id/claim',
      params: { id: seeded.A1.id },
      body: { version: seeded.A1.version },
    });
    expectFailure(doubleClaim, 422, 40000);

    const reviewOpen = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/queue/:id/review',
      params: { id: seeded.B1.id },
      body: { version: 0, outcome: 'REMEDIATED', note: 'OPEN 直接复核应被拒' },
    });
    expectFailure(reviewOpen, 422, 40000);
  }, 30_000);

  it('步骤4 复核 → 关闭 → 指标回落：closed 上升、open 下降、滞留归零', async () => {
    metricsBeforeClose = await hospitalMetrics();
    expect(metricsBeforeClose.claimedCount).toBe(2);
    expect(metricsBeforeClose.closedCount).toBe(0);

    for (const [tag, note] of [['A1', '已补齐 [2] 指南引用'], ['A2', '已补齐 [1] 院内规程引用']] as const) {
      const reviewed = await call({
        method: 'POST',
        path: '/api/v1/anchor-review/queue/:id/review',
        params: { id: seeded[tag].id },
        body: { version: seeded[tag].version, outcome: 'REMEDIATED', note },
      });
      expect(reviewed.status).toBe(200);
      const rv = reviewed.body.data as { status: string; reviewOutcome: string; reviewNote: string; version: number };
      expect(rv.status).toBe('REVIEWED');
      expect(rv.reviewOutcome).toBe('REMEDIATED');
      expect(rv.reviewNote).toBe(note);
      seeded[tag].version = rv.version;

      const closed = await call({
        method: 'POST',
        path: '/api/v1/anchor-review/queue/:id/close',
        params: { id: seeded[tag].id },
        body: { version: seeded[tag].version, closeReason: 'REMEDIATED', note: '复核通过，关闭' },
      });
      expect(closed.status).toBe(200);
      const cd = closed.body.data as { status: string; closedBy: string; closeReason: string; version: number };
      expect(cd.status).toBe('CLOSED');
      expect(cd.closedBy).toBe(ACTOR);
      expect(cd.closeReason).toBe('REMEDIATED');
      seeded[tag].version = cd.version;
    }

    // 422：OPEN 状态直接以 REMEDIATED 关闭属越级（只允许 DUPLICATE / SUPERSEDED）
    const closeOpen = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/queue/:id/close',
      params: { id: seeded.B1.id },
      body: { version: 0, closeReason: 'REMEDIATED', note: '越级关闭应被拒' },
    });
    expectFailure(closeOpen, 422, 40000);

    metricsAfterClose = await hospitalMetrics();
    expect(metricsAfterClose.closedCount).toBe(2);
    expect(metricsAfterClose.openCount).toBe(1);
    expect(metricsAfterClose.claimedCount).toBe(0);
    // 仅剩 B1（刚入队）未关闭，滞留仍接近 0
    expect(metricsAfterClose.medianAgeHours ?? 0).toBeLessThan(0.1);

    console.log('[S13-E2E] 指标前后对比(ALL) before=', JSON.stringify(metricsBeforeClose), ' after=', JSON.stringify(metricsAfterClose));

    const db = getDb();
    const ev = await db`SELECT event, count(*)::int AS n FROM medmuse.anchor_review_events GROUP BY event`;
    const byEvent = new Map((ev as unknown as { event: string; n: number }[]).map((r) => [r.event, r.n]));
    expect(byEvent.get('REVIEWED')).toBe(2);
    expect(byEvent.get('CLOSED')).toBe(2);
    expect(byEvent.get('RELEASED')).toBe(1);
  }, 30_000);

  it('步骤5 告警扫描：SLA 超期与 P0 积压落台账（幂等窗口、不写审计链）', async () => {
    const db = getDb();
    // 造一条「200h 前首次观测、从未重开」的 P0 缺口：SLA 24h → 必然超期
    const fp = fingerprintOf(`OV${SUFFIX}`);
    const firstSeen = new Date(Date.now() - 200 * HOUR).toISOString();
    const locators = db.json([{ department: `${DEPT_B}-overdue`, clausePath: 'S13/overdue', sourceName: 'E2E' }]);
    const rows = await db`
      INSERT INTO medmuse.anchor_review_queue (
        dedupe_key, fingerprint, department, priority, status,
        first_seen_at, last_seen_at, status_since, reason_codes, locators, gap_count
      ) VALUES (
        ${`${fp}:${DEPT_B}-overdue`}, ${fp}, ${`${DEPT_B}-overdue`}, 'P0', 'OPEN',
        ${firstSeen}::timestamptz, ${firstSeen}::timestamptz, ${firstSeen}::timestamptz,
        ARRAY['MISSING_CITATION']::text[], ${locators}, 1
      ) RETURNING id
    `;
    seeded.OV = { id: (rows[0] as { id: string }).id, version: 0, status: 'OPEN' };

    const scan = await call({ method: 'POST', path: '/api/v1/anchor-review/alerts/scan', query: { windowHours: '24' } });
    expect(scan.status).toBe(200);
    const snap = scan.body.data as {
      slaOverdue: { id: string; priority: string; department: string | null; overdueHours: number }[];
      slaOverdueByPriority: { P0: number; P1: number; P2: number };
      p0Backlog: number;
      windowHours: number;
      ledgerCount: number;
      ledgerIds: string[];
    };
    expect(snap.slaOverdue.some((e) => e.id === seeded.OV.id)).toBe(true);
    expect(snap.slaOverdueByPriority.P0).toBeGreaterThanOrEqual(1);
    expect(snap.p0Backlog).toBeGreaterThanOrEqual(1);
    expect(snap.windowHours).toBe(24);
    expect(snap.ledgerCount).toBeGreaterThanOrEqual(2); // 科室行 + 医院级汇总行
    expect(snap.ledgerIds.length).toBe(snap.ledgerCount);

    const ledger = await call({
      method: 'GET',
      path: '/api/v1/anchor-review/alerts/ledger',
      query: { department: `${DEPT_B}-overdue`, limit: '20' },
    });
    expect(ledger.status).toBe(200);
    const ledgerRows = (ledger.body.data as { rows: { id: string; kind: string; priority: string; status: string; version: number; detections: number }[] }).rows;
    const slaRow = ledgerRows.find((r) => r.kind === 'SLA_OVERDUE' && r.priority === 'P0');
    expect(slaRow).toBeDefined();
    expect(slaRow!.status).toBe('OPEN');
    seeded.LEDGER_SLA = { id: slaRow!.id, version: slaRow!.version, status: slaRow!.status };

    // P0 积压是**医院级汇总**行（department = '-'），不挂在具体科室，按 sampleIds 归因
    const backlog = await call({
      method: 'GET',
      path: '/api/v1/anchor-review/alerts/ledger',
      query: { kind: 'P0_BACKLOG', limit: '20' },
    });
    expect(backlog.status).toBe(200);
    const backlogRows = (backlog.body.data as {
      rows: { id: string; department: string; priority: string; status: string; triggerCount: number }[];
    }).rows;
    // P0 积压只记「全院总量」，sampleIds 按设计为空（不携带具体工单 id）
    const backlogRow = backlogRows.find((r) => r.department === LEDGER_HOSPITAL_DEPARTMENT && r.priority === 'P0');
    expect(backlogRow).toBeDefined();
    expect(backlogRow!.triggerCount).toBe(snap.p0Backlog);
    expect(backlogRow!.status).toBe('OPEN');

    // 台账不写审计链：audit_logs 行数在扫描前后不变（SLA 只入台账与服务内事件总线）
    const auditBefore = await db`SELECT count(*)::int AS n FROM audit.audit_logs`;
    const scanAgain = await call({ method: 'POST', path: '/api/v1/anchor-review/alerts/scan', query: { windowHours: '24' } });
    expect(scanAgain.status).toBe(200);
    const auditAfter = await db`SELECT count(*)::int AS n FROM audit.audit_logs`;
    expect(Number((auditAfter[0] as { n: number }).n)).toBe(Number((auditBefore[0] as { n: number }).n));

    // 幂等：同一窗口重复扫描不新增行，只累加 detections
    const again = scanAgain.body.data as { ledgerCount: number; ledgerIds: string[] };
    expect(again.ledgerCount).toBe(snap.ledgerCount);
    const refreshed = await call({
      method: 'GET',
      path: '/api/v1/anchor-review/alerts/ledger',
      query: { department: `${DEPT_B}-overdue`, kind: 'SLA_OVERDUE', limit: '20' },
    });
    const refreshedRows = (refreshed.body.data as { rows: { id: string; detections: number; version: number }[] }).rows;
    const sameRow = refreshedRows.find((r) => r.id === seeded.LEDGER_SLA.id)!;
    expect(sameRow.detections).toBe(2);
    expect(sameRow.version).toBeGreaterThan(seeded.LEDGER_SLA.version);
    seeded.LEDGER_SLA.version = sameRow.version;
  }, 30_000);

  it('步骤6 台账处置：ACK → ESCALATE → RESOLVE，含 409 与 422 拒绝路径', async () => {
    const acked = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/alerts/ledger/:id/act',
      params: { id: seeded.LEDGER_SLA.id },
      body: { version: seeded.LEDGER_SLA.version, action: 'ACK', note: '已通知科室并安排复核' },
    });
    expect(acked.status).toBe(200);
    const ack = acked.body.data as { status: string; ackedBy: string; ackedAt: string; version: number; escalationLevel: number };
    expect(ack.status).toBe('ACKED');
    expect(ack.ackedBy).toBe(ACTOR);
    expect(ack.escalationLevel).toBe(0);
    seeded.LEDGER_SLA.version = ack.version;

    // 409：ACK 后旧 version 再动作
    const staleAct = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/alerts/ledger/:id/act',
      params: { id: seeded.LEDGER_SLA.id },
      body: { version: ack.version - 1, action: 'ESCALATE' },
    });
    expectFailure(staleAct, 409, 40900);

    const escalated = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/alerts/ledger/:id/act',
      params: { id: seeded.LEDGER_SLA.id },
      body: { version: seeded.LEDGER_SLA.version, action: 'ESCALATE', note: '科室 24h 未回应，升级至医务处' },
    });
    expect(escalated.status).toBe(200);
    const esc = escalated.body.data as { status: string; escalationLevel: number; version: number };
    expect(esc.status).toBe('ESCALATED');
    expect(esc.escalationLevel).toBe(1);
    seeded.LEDGER_SLA.version = esc.version;

    const resolved = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/alerts/ledger/:id/act',
      params: { id: seeded.LEDGER_SLA.id },
      body: { version: seeded.LEDGER_SLA.version, action: 'RESOLVE', note: '证据已补齐并复核通过' },
    });
    expect(resolved.status).toBe(200);
    const rs = resolved.body.data as { status: string; resolvedBy: string; resolvedAt: string; version: number };
    expect(rs.status).toBe('RESOLVED');
    expect(rs.resolvedBy).toBe(ACTOR);
    seeded.LEDGER_SLA.version = rs.version;

    // 422：RESOLVED 之后任何动作都被状态机拒绝（版本正确也不行）
    const actOnResolved = await call({
      method: 'POST',
      path: '/api/v1/anchor-review/alerts/ledger/:id/act',
      params: { id: seeded.LEDGER_SLA.id },
      body: { version: seeded.LEDGER_SLA.version, action: 'ACK' },
    });
    expectFailure(actOnResolved, 422, 40000);

    // 同窗口再次扫描：RESOLVED 行按设计重开为 OPEN（下一窗口的处置入口）
    const rescan = await call({ method: 'POST', path: '/api/v1/anchor-review/alerts/scan', query: { windowHours: '24' } });
    expect(rescan.status).toBe(200);
    const rowsAfter = await call({
      method: 'GET',
      path: '/api/v1/anchor-review/alerts/ledger',
      query: { department: `${DEPT_B}-overdue`, kind: 'SLA_OVERDUE', limit: '20' },
    });
    const reopened = (rowsAfter.body.data as { rows: { id: string; status: string; resolvedAt: string | null }[] }).rows
      .find((r) => r.id === seeded.LEDGER_SLA.id)!;
    expect(reopened.status).toBe('OPEN');
    expect(reopened.resolvedAt).toBeNull();
  }, 30_000);
});
