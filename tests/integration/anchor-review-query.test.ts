/**
 * S11 C2 集成测试：复核队列分页 / 科室作用域 / SLA 超期筛选 / 告警取件（真实 PostgreSQL）
 *
 * 验证（对应蓝图 §17 契约表 #1 #2 #12 #13 的数据层）：
 *  - 分页：page/pageSize/total/totalPages 由库侧计算，SQL 排序与纯函数排序逐项一致；
 *  - 科室作用域：department 精确过滤，不串其它科室；
 *  - SLA 超期筛选：P0 24h / P1 72h / P2 168h，CLOSED 永不超期；
 *  - 单条详情与事件回放；
 *  - 告警取件：未关闭项 + truncated 标记，配合 buildAnchorAlertSnapshot 出快照。
 *
 * 夹具全部走「直接 INSERT」构造（不写 audit 链）：本机 pgcrypto.dll 被 Application Control
 * 拦截（58P01）属机器级环境问题，本套件不依赖审计链，也不据此放宽任何断言。
 * 每次运行使用独立部门名 + 随机指纹，afterAll 走独立短连接清理（避免 bun/Windows 主池挂死）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import './_entry';

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';

import { buildAnchorAlertSnapshot, compareBacklogOrder } from '../../src/bff/agents/anchorQueueQuery.js';
import { closeDbForTest, execTestCleanup, getDb } from '../../src/db/pool.js';
import {
  getAnchorQueueItem,
  listAnchorQueueEvents,
  listAnchorQueueForAlerts,
  pageAnchorQueue,
} from '../../src/db/repositories/anchorReviewRepo.js';

// 基座 tests/integration/_entry 在 import 阶段强制校验显式测试库：无库/主库即抛错，不做 skip
const HAS_DB = true;
const DEPT = `S11查询科-${Math.random().toString(36).slice(2, 8)}`;
const OTHER_DEPT = `${DEPT}-其它`;

function newFingerprint(): string {
  return Math.random().toString(36).replace(/[^0-9a-f]/g, '0').padEnd(16, '0').slice(0, 16);
}

const createdIds: string[] = [];

/** 插入一条夹具行（直接 SQL，不走 enqueue 的审计路径） */
async function insertRow(input: {
  priority: 'P0' | 'P1' | 'P2';
  status: 'OPEN' | 'CLAIMED' | 'REVIEWED' | 'CLOSED';
  hoursAgo: number;
  lastHoursAgo?: number;
  department?: string;
  /** S12-C1：进入当前状态的时刻；缺省等于 first_seen_at（与旧口径一致） */
  statusSinceHoursAgo?: number;
}): Promise<{ id: string; version: number }> {
  const db = getDb();
  const now = Date.now();
  const firstSeen = new Date(now - input.hoursAgo * 3_600_000).toISOString();
  const lastSeen = new Date(now - (input.lastHoursAgo ?? input.hoursAgo) * 3_600_000).toISOString();
  const statusSince = new Date(now - (input.statusSinceHoursAgo ?? input.hoursAgo) * 3_600_000).toISOString();
  const fp = newFingerprint();
  const dept = input.department ?? DEPT;
  const dedupe = `${fp}:${dept}:${Math.random().toString(36).slice(2, 8)}`;
  const claimedBy = input.status === 'OPEN' ? null : '00000000-0000-4000-8000-0000000000b1';
  const claimedAt = input.status === 'OPEN' ? null : firstSeen;
  const reviewedBy = input.status === 'REVIEWED' || input.status === 'CLOSED' ? '00000000-0000-4000-8000-0000000000b1' : null;
  const reviewedAt = input.status === 'REVIEWED' || input.status === 'CLOSED' ? lastSeen : null;
  const reviewOutcome = input.status === 'REVIEWED' || input.status === 'CLOSED' ? 'REMEDIATED' : null;
  const closedAt = input.status === 'CLOSED' ? lastSeen : null;
  const closedBy = input.status === 'CLOSED' ? '00000000-0000-4000-8000-0000000000b1' : null;
  const closeReason = input.status === 'CLOSED' ? 'REMEDIATED' : null;

  const rows = await db`
    INSERT INTO medmuse.anchor_review_queue (
      dedupe_key, fingerprint, department, priority, status,
      first_seen_at, last_seen_at, status_since,
      claimed_by, claimed_at, reviewed_by, reviewed_at, review_outcome,
      closed_by, closed_at, close_reason
    ) VALUES (
      ${dedupe}, ${fp}, ${dept}, ${input.priority}, ${input.status},
      ${firstSeen}::timestamptz, ${lastSeen}::timestamptz, ${statusSince}::timestamptz,
      ${claimedBy}, ${claimedAt}::timestamptz, ${reviewedBy}, ${reviewedAt}::timestamptz, ${reviewOutcome},
      ${closedBy}, ${closedAt}::timestamptz, ${closeReason}
    )
    RETURNING id, version
  `;
  const row = rows[0] as { id: string; version: number };
  createdIds.push(row.id);
  return row;
}

describe('S11 复核队列查询（真实 PG）', () => {
  beforeAll(async () => {
    const db = getDb();
    // 表缺失时自行应用 388 迁移，保证任何已连库环境都能自证（幂等 DDL）
    const ready = await db`SELECT to_regclass('medmuse.anchor_review_queue') AS t`;
    const t = (ready[0] as { t: string | null }).t;
    if (t === null) {
      const { readFileSync } = await import('node:fs');
      const { join } = await import('node:path');
      const { splitSqlStatements } = await import('../../src/db/migrate.js');
      const sqlText = readFileSync(
        join(process.cwd(), 'deploy', 'postgres', 'init', '388-evidence-anchor-review-queue.sql'),
        'utf8',
      );
      for (const statement of splitSqlStatements(sqlText)) await db.unsafe(statement);
    }
    // S12-C1 的 389 迁移（status_since + 视图口径）：任何环境都必须已应用，缺失时自证应用
    const hasSince = await db`
      SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'medmuse' AND table_name = 'anchor_review_queue'
          AND column_name = 'status_since'
      ) AS ok
    `;
    if (!(hasSince[0] as { ok: boolean }).ok) {
      const { readFileSync } = await import('node:fs');
      const { join } = await import('node:path');
      const { splitSqlStatements } = await import('../../src/db/migrate.js');
      const sqlText = readFileSync(
        join(process.cwd(), 'deploy', 'postgres', 'init', '389-anchor-status-since.sql'),
        'utf8',
      );
      for (const statement of splitSqlStatements(sqlText)) await db.unsafe(statement);
    }
  });

  afterAll(async () => {
    await execTestCleanup(async (sql) => {
      if (createdIds.length === 0) return;
      await sql`DELETE FROM medmuse.anchor_review_events WHERE queue_id = ANY(${sql.array(createdIds)}::uuid[])`;
      await sql`DELETE FROM medmuse.anchor_review_queue WHERE id = ANY(${sql.array(createdIds)}::uuid[])`;
    });
    await closeDbForTest();
  });

  it('分页：total/totalPages 由库侧计算，排序与纯函数逐项一致', async () => {
    // P0×2（新旧各一）、P1×2、P2×1，另有 2 条 CLOSED（仍计入 total，因为未按 status 过滤）
    await insertRow({ priority: 'P0', status: 'OPEN', hoursAgo: 10 });
    await insertRow({ priority: 'P0', status: 'CLAIMED', hoursAgo: 40 });
    await insertRow({ priority: 'P1', status: 'OPEN', hoursAgo: 5 });
    await insertRow({ priority: 'P1', status: 'OPEN', hoursAgo: 90 });
    await insertRow({ priority: 'P2', status: 'OPEN', hoursAgo: 1 });
    await insertRow({ priority: 'P2', status: 'CLOSED', hoursAgo: 200 });
    await insertRow({ priority: 'P1', status: 'CLOSED', hoursAgo: 300 });

    const now = new Date();
    const all = await pageAnchorQueue({ department: DEPT, page: 1, pageSize: 100 }, now);
    expect(all.total).toBe(7);

    // SQL 返回的顺序必须与「纯函数对同一批行排序」的结果一致
    const expected = all.items.slice().sort(compareBacklogOrder).map((r) => r.id);
    expect(all.items.map((r) => r.id)).toEqual(expected);

    const p1 = await pageAnchorQueue({ department: DEPT, page: 1, pageSize: 3 }, now);
    expect(p1.items).toHaveLength(3);
    expect(p1.total).toBe(7);

    const p3 = await pageAnchorQueue({ department: DEPT, page: 3, pageSize: 3 }, now);
    expect(p3.items).toHaveLength(1);
    expect(p3.total).toBe(7);

    const beyond = await pageAnchorQueue({ department: DEPT, page: 9, pageSize: 3 }, now);
    expect(beyond.items).toHaveLength(0);
    expect(beyond.total).toBe(7);
  }, 20_000);

  it('科室作用域：只返回本科室行，不串其它科室', async () => {
    await insertRow({ priority: 'P0', status: 'OPEN', hoursAgo: 2, department: OTHER_DEPT });
    const scoped = await pageAnchorQueue({ department: DEPT, page: 1, pageSize: 100 }, new Date());
    expect(scoped.items.every((r) => r.department === DEPT)).toBe(true);
    expect(scoped.items.some((r) => r.department === OTHER_DEPT)).toBe(false);

    const other = await pageAnchorQueue({ department: OTHER_DEPT, page: 1, pageSize: 100 }, new Date());
    expect(other.total).toBeGreaterThanOrEqual(1);
    expect(other.items.every((r) => r.department === OTHER_DEPT)).toBe(true);
  }, 20_000);

  it('SLA 超期筛选：P0 24h / P1 72h / P2 168h，CLOSED 不参与', async () => {
    const dept = `${DEPT}-SLA`;
    const p0Over = await insertRow({ priority: 'P0', status: 'OPEN', hoursAgo: 30, department: dept });
    const p0Fresh = await insertRow({ priority: 'P0', status: 'OPEN', hoursAgo: 1, department: dept });
    const p1Over = await insertRow({ priority: 'P1', status: 'CLAIMED', hoursAgo: 80, department: dept });
    const p2NotYet = await insertRow({ priority: 'P2', status: 'OPEN', hoursAgo: 100, department: dept });
    const p0Closed = await insertRow({ priority: 'P0', status: 'CLOSED', hoursAgo: 500, department: dept });

    const overdue = await pageAnchorQueue({ department: dept, slaOverdue: true, page: 1, pageSize: 100 }, new Date());
    const ids = overdue.items.map((r) => r.id);
    expect(ids).toContain(p0Over.id);
    expect(ids).toContain(p1Over.id);
    expect(ids).not.toContain(p0Fresh.id);
    expect(ids).not.toContain(p2NotYet.id);
    expect(ids).not.toContain(p0Closed.id);

    // 未筛选时同一科室 5 条全在（CLOSED 也算 total）
    const allRows = await pageAnchorQueue({ department: dept, page: 1, pageSize: 100 }, new Date());
    expect(allRows.total).toBe(5);
  }, 20_000);

  it('sort=recent 按 last_seen_at 降序', async () => {
    const dept = `${DEPT}-RECENT`;
    await insertRow({ priority: 'P2', status: 'OPEN', hoursAgo: 50, lastHoursAgo: 1, department: dept });
    await insertRow({ priority: 'P0', status: 'OPEN', hoursAgo: 20, lastHoursAgo: 20, department: dept });
    await insertRow({ priority: 'P1', status: 'OPEN', hoursAgo: 5, lastHoursAgo: 5, department: dept });

    const rows = await pageAnchorQueue({ department: dept, sort: 'recent', page: 1, pageSize: 100 }, new Date());
    const hours = rows.items.map((r) => Date.parse(r.lastSeenAt));
    expect(hours).toEqual(hours.slice().sort((a, b) => b - a));
    // recent 排序忽略优先级：最新观测的 P2 排在 P0 之前
    expect(rows.items[0]?.priority).toBe('P2');
  }, 20_000);

  it('单条详情 + 事件回放（按 seq 升序）', async () => {
    const dept = `${DEPT}-DETAIL`;
    const { id, version } = await insertRow({ priority: 'P1', status: 'OPEN', hoursAgo: 3, department: dept });
    const db = getDb();
    await db`
      INSERT INTO medmuse.anchor_review_events (queue_id, event, from_status, to_status, actor_id, note)
      VALUES (${id}::uuid, 'ENQUEUED', NULL, 'OPEN', '00000000-0000-4000-8000-0000000000b1', 'S11 查询套件夹具')
    `;
    const item = await getAnchorQueueItem(id);
    expect(item?.id).toBe(id);
    expect(item?.version).toBe(version);
    expect(item?.department).toBe(dept);

    const events = await listAnchorQueueEvents(id);
    expect(events).toHaveLength(1);
    expect(events[0]?.event).toBe('ENQUEUED');
    expect(events[0]?.toStatus).toBe('OPEN');

    expect(await getAnchorQueueItem('00000000-0000-4000-8000-00000000dead')).toBeNull();
  }, 20_000);

  it('告警取件：只取未关闭项且给出 truncated 标记', async () => {
    const dept = `${DEPT}-ALERT`;
    const oldP0 = await insertRow({ priority: 'P0', status: 'OPEN', hoursAgo: 40, department: dept });
    await insertRow({ priority: 'P2', status: 'CLOSED', hoursAgo: 400, department: dept });

    const scan = await listAnchorQueueForAlerts();
    expect(typeof scan.truncated).toBe('boolean');
    expect(scan.items.every((r) => r.status !== 'CLOSED')).toBe(true);

    const mine = scan.items.filter((r) => r.department === dept);
    expect(mine.map((r) => r.id)).toContain(oldP0.id);
    expect(mine.some((r) => r.status === 'CLOSED')).toBe(false);

    const snap = buildAnchorAlertSnapshot(mine, new Date());
    expect(snap.slaOverdue.map((e) => e.id)).toContain(oldP0.id);
    expect(snap.p0Backlog).toBeGreaterThanOrEqual(1);
    expect(snap.breached).toBe(true);
  }, 20_000);
});
