/**
 * S12 C1 集成测试：status_since 口径修正（真实 PostgreSQL）
 *
 * 验证点：
 *  1) 迁移幂等：连续两次应用 389 不报错，且无 NULL、无遗留可空列；
 *  2) 回填口径：历史行（status_since 为空）重跑迁移后按「状态 + 历史时间戳」正确回填
 *     （OPEN 重开取 updated_at、CLAIMED 取 claimed_at、REVIEWED 取 reviewed_at、CLOSED 取 closed_at）；
 *  3) 迁移推进：claim → review → reopen 在同一事务内把 status_since 推到 now()，
 *     而 first_seen_at 保持不变；
 *  4) 新旧口径对比：同一批行里「首次观测 200h 前、2h 前重开」的条目在 SQL 的
 *     slaOverdue 筛选中不再命中（旧口径必命中），且 SQL 结果与纯函数 isSlaOverdue 逐项一致；
 *  5) 实时视图 median/avg 与纯函数（按 status_since 起算）一致（容差 0.5h，覆盖两个 now() 取数时刻的秒级偏差）。
 *
 * 夹具全部直接 INSERT / 走仓库迁移接口；不写主库（jlmedaios）任何数据。
 * 清理走 execTestCleanup（独立短连接），不使用主池 afterAll。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import './_entry';

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { aggregateGapMetrics, type GapMetricInputRow } from '../../src/bff/agents/anchorGapMetrics.js';
import { isSlaOverdue } from '../../src/bff/agents/anchorQueueQuery.js';
import { closeDbForTest, execTestCleanup, getDb } from '../../src/db/pool.js';
import { splitSqlStatements } from '../../src/db/migrate.js';
import { readAnchorGapMetricsLive } from '../../src/db/repositories/anchorGapMetricsRepo.js';
import {
  claimAnchorItem,
  getAnchorQueueItem,
  pageAnchorQueue,
  reopenAnchorItem,
  reviewAnchorItem,
} from '../../src/db/repositories/anchorReviewRepo.js';

// 基座 tests/integration/_entry 在 import 阶段强制校验显式测试库：无库/主库即抛错，不做 skip
const HAS_DB = true;
const DEPT = `S12C1科-${Math.random().toString(36).slice(2, 8)}`;
const ACTOR = '00000000-0000-4000-8000-0000000000c1';

const createdIds: string[] = [];

function migrationSql(): string {
  return readFileSync(
    join(process.cwd(), 'deploy', 'postgres', 'init', '389-anchor-status-since.sql'),
    'utf8',
  );
}

async function apply389(): Promise<void> {
  const db = getDb();
  for (const statement of splitSqlStatements(migrationSql())) await db.unsafe(statement);
}

function newFingerprint(): string {
  return Math.random().toString(36).replace(/[^0-9a-f]/g, '0').padEnd(16, '0').slice(0, 16);
}

const HOUR = 3_600_000;

async function insertRow(input: {
  priority: 'P0' | 'P1' | 'P2';
  status: 'OPEN' | 'CLAIMED' | 'REVIEWED' | 'CLOSED';
  firstSeenHoursAgo: number;
  statusSinceHoursAgo: number | null;
  department?: string;
}): Promise<string> {
  const db = getDb();
  const now = Date.now();
  const firstSeen = new Date(now - input.firstSeenHoursAgo * HOUR).toISOString();
  const statusSince = input.statusSinceHoursAgo == null
    ? null
    : new Date(now - input.statusSinceHoursAgo * HOUR).toISOString();
  const fp = newFingerprint();
  const dept = input.department ?? DEPT;
  const dedupe = `${fp}:${dept}:${Math.random().toString(36).slice(2, 8)}`;
  const closed = input.status === 'CLOSED';
  const rows = await db`
    INSERT INTO medmuse.anchor_review_queue (
      dedupe_key, fingerprint, department, priority, status,
      first_seen_at, last_seen_at, status_since,
      claimed_by, claimed_at, reviewed_by, reviewed_at, review_outcome, review_note,
      closed_by, closed_at, close_reason
    ) VALUES (
      ${dedupe}, ${fp}, ${dept}, ${input.priority}, ${input.status},
      ${firstSeen}::timestamptz, ${firstSeen}::timestamptz, ${statusSince}::timestamptz,
      ${input.status === 'OPEN' ? null : ACTOR}, ${input.status === 'OPEN' ? null : firstSeen}::timestamptz,
      ${closed || input.status === 'REVIEWED' ? ACTOR : null},
      ${closed || input.status === 'REVIEWED' ? firstSeen : null}::timestamptz,
      ${closed || input.status === 'REVIEWED' ? 'REMEDIATED' : null},
      ${closed || input.status === 'REVIEWED' ? '夹具结论' : null},
      ${closed ? ACTOR : null}, ${closed ? firstSeen : null}::timestamptz,
      ${closed ? 'REMEDIATED' : null}
    )
    RETURNING id
  `;
  const id = (rows[0] as { id: string }).id;
  createdIds.push(id);
  return id;
}

describe('S12-C1 status_since（真实 PG）', () => {
  beforeAll(async () => {
    const db = getDb();
    const ready = await db`SELECT to_regclass('medmuse.anchor_review_queue') AS t`;
    if ((ready[0] as { t: string | null }).t === null) {
      const base = readFileSync(
        join(process.cwd(), 'deploy', 'postgres', 'init', '388-evidence-anchor-review-queue.sql'),
        'utf8',
      );
      for (const statement of splitSqlStatements(base)) await db.unsafe(statement);
    }
    await apply389();
  });

  afterAll(async () => {
    await execTestCleanup(async (sql) => {
      if (createdIds.length === 0) return;
      await sql`DELETE FROM medmuse.anchor_review_events WHERE queue_id = ANY(${sql.array(createdIds)}::uuid[])`;
      await sql`DELETE FROM medmuse.anchor_review_queue WHERE id = ANY(${sql.array(createdIds)}::uuid[])`;
    });
    await closeDbForTest();
  });

  it('迁移幂等：连续应用两次不报错，列非空且无 NULL 遗留', async () => {
    const db = getDb();
    await apply389();
    await apply389();
    const probe = await db`
      SELECT is_nullable, data_type
      FROM information_schema.columns
      WHERE table_schema = 'medmuse' AND table_name = 'anchor_review_queue'
        AND column_name = 'status_since'
    `;
    const col = probe[0] as { is_nullable: string; data_type: string } | undefined;
    expect(col?.is_nullable).toBe('NO');
    expect(col?.data_type).toBe('timestamp with time zone');
    const nulls = await db`
      SELECT count(*)::int AS n FROM medmuse.anchor_review_queue WHERE status_since IS NULL
    `;
    expect(Number((nulls[0] as { n: number }).n)).toBe(0);
  }, 20_000);

  it('回填口径：历史空值行重跑迁移后按状态与历史时间戳回填', async () => {
    const db = getDb();
    const now = Date.now();
    const firstSeen = new Date(now - 100 * HOUR).toISOString();
    const claimedAt = new Date(now - 80 * HOUR).toISOString();
    const reviewedAt = new Date(now - 10 * HOUR).toISOString();
    const reopenedAt = new Date(now - 5 * HOUR).toISOString();
    const closedAt = new Date(now - 1 * HOUR).toISOString();
    const fp = newFingerprint();

    // 四条历史行：OPEN（中间复核后被重开）、CLAIMED、REVIEWED、CLOSED，status_since 置空
    const ids: Record<string, string> = {};
    for (const status of ['OPEN', 'CLAIMED', 'REVIEWED', 'CLOSED'] as const) {
      const dedupe = `${fp}:${DEPT}-backfill:${status}`;
      const rows = await db`
        INSERT INTO medmuse.anchor_review_queue (
          dedupe_key, fingerprint, department, priority, status,
          first_seen_at, last_seen_at, status_since,
          claimed_by, claimed_at, reviewed_by, reviewed_at, review_outcome, review_note,
          closed_by, closed_at, close_reason
        ) VALUES (
          ${dedupe}, ${fp}, ${`${DEPT}-backfill`}, 'P1', ${status},
          ${firstSeen}::timestamptz, ${firstSeen}::timestamptz, now(),
          ${status === 'OPEN' ? null : ACTOR}, ${status === 'OPEN' ? null : claimedAt}::timestamptz,
          ${status === 'REVIEWED' || status === 'CLOSED' ? ACTOR : null},
          ${status === 'REVIEWED' || status === 'CLOSED' ? reviewedAt : null}::timestamptz,
          ${status === 'REVIEWED' || status === 'CLOSED' ? 'REMEDIATED' : null},
          ${status === 'REVIEWED' || status === 'CLOSED' ? '回填夹具' : null},
          ${status === 'CLOSED' ? ACTOR : null},
          ${status === 'CLOSED' ? closedAt : null}::timestamptz,
          ${status === 'CLOSED' ? 'REMEDIATED' : null}
        )
        RETURNING id
      `;
      ids[status] = (rows[0] as { id: string }).id;
      createdIds.push(ids[status]);
    }

    // 重开过的 OPEN 行：复核后被重开会清空 reviewed_at，只剩事件留痕——正是回填的首选证据
    await db`
      INSERT INTO medmuse.anchor_review_events (queue_id, event, from_status, to_status, actor_id, note, at)
      VALUES (${ids.OPEN}::uuid, 'REOPENED', 'REVIEWED', 'OPEN', ${ACTOR}, '回填夹具：重开', ${reopenedAt}::timestamptz)
    `;

    // 临时放宽 NOT NULL，模拟「迁移前未加列」的历史行，再跑迁移验证回填分支
    try {
      await db`ALTER TABLE medmuse.anchor_review_queue ALTER COLUMN status_since DROP NOT NULL`;
      await db`UPDATE medmuse.anchor_review_queue SET status_since = NULL WHERE id = ANY(${db.array(Object.values(ids))}::uuid[])`;
      await apply389();
    } finally {
      await apply389();
    }

    const rows = await db`
      SELECT status, status_since, first_seen_at FROM medmuse.anchor_review_queue
      WHERE id = ANY(${db.array(Object.values(ids))}::uuid[])
    `;
    const byStatus = new Map(
      (rows as unknown as { status: string; status_since: string; first_seen_at: string }[]).map((r) => [r.status, r]),
    );
    const at = (s: string): number => new Date(s).getTime();
    // OPEN 且事件表有 REOPENED 留痕 → 取事件时刻（不是 first_seen_at，防高估）
    expect(at(byStatus.get('OPEN')!.status_since)).toBe(at(reopenedAt));
    expect(at(byStatus.get('CLAIMED')!.status_since)).toBe(at(claimedAt));
    expect(at(byStatus.get('REVIEWED')!.status_since)).toBe(at(reviewedAt));
    expect(at(byStatus.get('CLOSED')!.status_since)).toBe(at(closedAt));
    // first_seen_at 不被回填改写
    expect(at(byStatus.get('OPEN')!.first_seen_at)).toBe(at(firstSeen));
  }, 20_000);

  it('迁移推进：claim → review → reopen 把 status_since 推到 now()，first_seen_at 不变', async () => {
    const id = await insertRow({ priority: 'P0', status: 'OPEN', firstSeenHoursAgo: 200, statusSinceHoursAgo: 200 });
    const before = (await getAnchorQueueItem(id))!;
    expect(before.statusSince).not.toBeNull();
    expect(new Date(before.statusSince!).getTime()).toBeLessThan(Date.now() - 100 * HOUR);

    const claimed = await claimAnchorItem(id, ACTOR, before.version, '认领复现重开口径');
    expect(claimed.status).toBe('CLAIMED');
    expect(Date.now() - new Date(claimed.statusSince!).getTime()).toBeLessThan(60_000);

    const reviewed = await reviewAnchorItem(id, ACTOR, claimed.version, 'REMEDIATED', '首次整改说明');
    expect(reviewed.status).toBe('REVIEWED');
    expect(Date.now() - new Date(reviewed.statusSince!).getTime()).toBeLessThan(60_000);

    const reopened = await reopenAnchorItem(id, ACTOR, reviewed.version, '复测仍缺证据锚点');
    expect(reopened.status).toBe('OPEN');
    expect(Date.now() - new Date(reopened.statusSince!).getTime()).toBeLessThan(60_000);
    // 首次观测时间保持不变（只推进 status_since）
    expect(new Date(reopened.firstSeenAt).getTime()).toBe(new Date(before.firstSeenAt).getTime());

    const item = (await getAnchorQueueItem(id))!;
    expect(isSlaOverdue({ ...item }, new Date())).toBe(false);
  }, 30_000);

  it('新旧口径对比：同批行 SQL 筛选结果 == 纯函数 isSlaOverdue 结果', async () => {
    const dept = `${DEPT}-对比`;
    const legacy = await insertRow({ priority: 'P1', status: 'OPEN', firstSeenHoursAgo: 190, statusSinceHoursAgo: 190, department: dept });
    const reopened = await insertRow({ priority: 'P1', status: 'OPEN', firstSeenHoursAgo: 200, statusSinceHoursAgo: 2, department: dept });
    const fresh = await insertRow({ priority: 'P2', status: 'OPEN', firstSeenHoursAgo: 100, statusSinceHoursAgo: 1, department: dept });
    const closed = await insertRow({ priority: 'P0', status: 'CLOSED', firstSeenHoursAgo: 500, statusSinceHoursAgo: 500, department: dept });

    const now = new Date();
    const all = await pageAnchorQueue({ department: dept, page: 1, pageSize: 100 }, now);
    expect(all.items.map((r) => r.id).sort()).toEqual([legacy, reopened, fresh, closed].sort());

    const pureOverdue = all.items.filter((r) => isSlaOverdue(r, now)).map((r) => r.id).sort();
    const sqlOverdue = await pageAnchorQueue({ department: dept, slaOverdue: true, page: 1, pageSize: 100 }, now);
    expect(sqlOverdue.items.map((r) => r.id).sort()).toEqual(pureOverdue);
    // 只有 190h 未重开的那条超期；重开的（2h）即便首次观测 200h 前也不算超期
    expect(pureOverdue).toEqual([legacy]);
    expect(sqlOverdue.items.some((r) => r.id === reopened)).toBe(false);
    expect(sqlOverdue.items.some((r) => r.id === closed)).toBe(false);
  }, 20_000);

  it('实时视图滞留按 status_since：视图 median/avg 与纯函数复算一致（容差 0.5h）', async () => {
    const db = getDb();
    const rows = await db`
      SELECT priority, status, first_seen_at, status_since, occurrence_count
      FROM medmuse.anchor_review_queue
    `;
    const inputs: GapMetricInputRow[] = (rows as unknown as Record<string, unknown>[]).map((r) => ({
      priority: r.priority as GapMetricInputRow['priority'],
      status: r.status as GapMetricInputRow['status'],
      firstSeenAt: new Date(r.first_seen_at as string),
      statusSince: new Date(r.status_since as string),
      occurrenceCount: Number(r.occurrence_count ?? 0),
    }));
    const now = new Date();
    const pure = aggregateGapMetrics(inputs, now);
    const live = await readAnchorGapMetricsLive({ limit: 200 });
    const liveAll = live.find((r) => r.priority === 'ALL')!;
    const pureAll = pure.find((r) => r.priority === 'ALL')!;

    expect(liveAll.openCount).toBe(pureAll.openCount);
    expect(liveAll.claimedCount).toBe(pureAll.claimedCount);
    expect(liveAll.reviewedCount).toBe(pureAll.reviewedCount);
    expect(liveAll.closedCount).toBe(pureAll.closedCount);
    const tolerance = 0.5;
    if (pureAll.medianAgeHours === null || liveAll.medianAgeHours === null) {
      expect(liveAll.medianAgeHours).toBe(pureAll.medianAgeHours);
    } else {
      expect(Math.abs((liveAll.medianAgeHours ?? 0) - (pureAll.medianAgeHours ?? 0))).toBeLessThanOrEqual(tolerance);
      expect(Math.abs((liveAll.avgAgeHours ?? 0) - (pureAll.avgAgeHours ?? 0))).toBeLessThanOrEqual(tolerance);
    }
  }, 20_000);
});
