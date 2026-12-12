/**
 * S12 C2 集成测试：科室维度实时视图与纯函数口径逐项一致（真实 PostgreSQL）
 *
 * 验证点：
 *  1) `anchor_gap_metrics_dept_live` 按科室 × P0/P1/P2/ALL 出桶，科室过滤精确不串科；
 *  2) 无科室归属（'-' / null）的行不进入科室视图，但仍计入全院视图；
 *  3) 同一批行：科室视图读数 == `aggregateGapMetricsByDepartment` 纯函数读数（计数/滞留全部逐项）；
 *  4) 各科室桶相加 == 全院视图桶（滞留中位数不可相加，不做该断言）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import './_entry';

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  aggregateGapMetrics,
  aggregateGapMetricsByDepartment,
  type GapDeptMetricInputRow,
} from '../../src/bff/agents/anchorGapMetrics.js';
import { closeDbForTest, execTestCleanup, getDb } from '../../src/db/pool.js';
import { splitSqlStatements } from '../../src/db/migrate.js';
import { readAnchorDeptMetricsLive, readAnchorGapMetricsLive } from '../../src/db/repositories/anchorGapMetricsRepo.js';

// 基座 tests/integration/_entry 在 import 阶段强制校验显式测试库：无库/主库即抛错，不做 skip
const HAS_DB = true;
const DEPT_A = `S12C2甲科-${Math.random().toString(36).slice(2, 8)}`;
const DEPT_B = `S12C2乙科-${Math.random().toString(36).slice(2, 8)}`;

const createdIds: string[] = [];

function newFingerprint(): string {
  return Math.random().toString(36).replace(/[^0-9a-f]/g, '0').padEnd(16, '0').slice(0, 16);
}

async function insertRow(input: {
  priority: 'P0' | 'P1' | 'P2';
  status: 'OPEN' | 'CLAIMED' | 'REVIEWED' | 'CLOSED';
  hoursAgo: number;
  department: string | null;
  occurrenceCount?: number;
}): Promise<string> {
  const db = getDb();
  const now = Date.now();
  const ts = new Date(now - input.hoursAgo * 3_600_000).toISOString();
  const fp = newFingerprint();
  const dedupe = `${fp}:${input.department ?? '-'}:${Math.random().toString(36).slice(2, 8)}`;
  const closed = input.status === 'CLOSED';
  const reviewed = closed || input.status === 'REVIEWED';
  const rows = await db`
    INSERT INTO medmuse.anchor_review_queue (
      dedupe_key, fingerprint, department, priority, status,
      first_seen_at, last_seen_at, status_since, occurrence_count,
      claimed_by, claimed_at, reviewed_by, reviewed_at, review_outcome, review_note,
      closed_by, closed_at, close_reason
    ) VALUES (
      ${dedupe}, ${fp}, ${input.department}, ${input.priority}, ${input.status},
      ${ts}::timestamptz, ${ts}::timestamptz, ${ts}::timestamptz, ${input.occurrenceCount ?? 1},
      ${input.status === 'OPEN' ? null : '00000000-0000-4000-8000-0000000000c2'},
      ${input.status === 'OPEN' ? null : ts}::timestamptz,
      ${reviewed ? '00000000-0000-4000-8000-0000000000c2' : null},
      ${reviewed ? ts : null}::timestamptz,
      ${reviewed ? 'REMEDIATED' : null},
      ${reviewed ? '夹具结论' : null},
      ${closed ? '00000000-0000-4000-8000-0000000000c2' : null},
      ${closed ? ts : null}::timestamptz,
      ${closed ? 'REMEDIATED' : null}
    )
    RETURNING id
  `;
  const id = (rows[0] as { id: string }).id;
  createdIds.push(id);
  return id;
}

describe('S12-C2 科室维度指标（真实 PG）', () => {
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
    const hasDeptView = await db`SELECT to_regclass('medmuse.anchor_gap_metrics_dept_live') AS v`;
    if ((hasDeptView[0] as { v: string | null }).v === null) {
      const ddl = readFileSync(
        join(process.cwd(), 'deploy', 'postgres', 'init', '389-anchor-status-since.sql'),
        'utf8',
      );
      for (const statement of splitSqlStatements(ddl)) await db.unsafe(statement);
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

  it('科室视图与纯函数逐项一致（计数 + 滞留 + 四桶齐全）', async () => {
    await insertRow({ priority: 'P0', status: 'OPEN', hoursAgo: 2, department: DEPT_A });
    await insertRow({ priority: 'P1', status: 'CLAIMED', hoursAgo: 10, department: DEPT_A, occurrenceCount: 3 });
    await insertRow({ priority: 'P2', status: 'CLOSED', hoursAgo: 80, department: DEPT_A });
    await insertRow({ priority: 'P2', status: 'OPEN', hoursAgo: 30, department: DEPT_B });

    const db = getDb();
    const rawRows = await db`
      SELECT priority, status, first_seen_at, status_since, occurrence_count, department
      FROM medmuse.anchor_review_queue
      WHERE department = ${DEPT_A}
    `;
    const inputs: GapDeptMetricInputRow[] = (rawRows as unknown as Record<string, unknown>[]).map((r) => ({
      priority: r.priority as GapDeptMetricInputRow['priority'],
      status: r.status as GapDeptMetricInputRow['status'],
      firstSeenAt: new Date(r.first_seen_at as string),
      statusSince: new Date(r.status_since as string),
      occurrenceCount: Number(r.occurrence_count ?? 0),
      department: r.department as string,
    }));

    const now = new Date();
    const pure = aggregateGapMetricsByDepartment(inputs, now).filter((b) => b.department === DEPT_A);
    const view = await readAnchorDeptMetricsLive({ department: DEPT_A, limit: 40 });

    // 四桶齐全：P0/P1/P2/ALL 各一行
    expect(view.map((r) => r.priority)).toEqual(['P0', 'P1', 'P2', 'ALL']);
    expect(view.every((r) => r.scope === 'dept' && r.department === DEPT_A)).toBe(true);

    for (const bucket of pure) {
      const row = view.find((r) => r.priority === bucket.priority)!;
      expect(row.openCount).toBe(bucket.openCount);
      expect(row.claimedCount).toBe(bucket.claimedCount);
      expect(row.reviewedCount).toBe(bucket.reviewedCount);
      expect(row.closedCount).toBe(bucket.closedCount);
      expect(row.occurrences).toBe(bucket.occurrences);
      if (bucket.medianAgeHours === null || row.medianAgeHours === null) {
        expect(row.medianAgeHours).toBe(bucket.medianAgeHours);
      } else {
        // 视图用 now()、纯函数用测试时刻，允许秒级偏差
        expect(Math.abs((row.medianAgeHours ?? 0) - (bucket.medianAgeHours ?? 0))).toBeLessThanOrEqual(0.5);
        expect(Math.abs((row.avgAgeHours ?? 0) - (bucket.avgAgeHours ?? 0))).toBeLessThanOrEqual(0.5);
      }
    }
  }, 20_000);

  it('科室过滤精确：不串其它科室，也不返回无科室归属行', async () => {
    await insertRow({ priority: 'P0', status: 'OPEN', hoursAgo: 1, department: null });
    const onlyA = await readAnchorDeptMetricsLive({ department: DEPT_A, limit: 40 });
    expect(onlyA.every((r) => r.department === DEPT_A)).toBe(true);
    expect(onlyA.some((r) => r.department === null)).toBe(false);
    expect(onlyA.some((r) => r.department === '-')).toBe(false);
  }, 20_000);

  it('各科室桶相加 == 全院视图桶（滞留中位数不作相加断言）', async () => {
    const db = getDb();
    const rawRows = await db`
      SELECT priority, status, first_seen_at, status_since, occurrence_count, department
      FROM medmuse.anchor_review_queue
    `;
    const inputs = (rawRows as unknown as Record<string, unknown>[]).map((r) => ({
      priority: r.priority as GapDeptMetricInputRow['priority'],
      status: r.status as GapDeptMetricInputRow['status'],
      firstSeenAt: new Date(r.first_seen_at as string),
      statusSince: new Date(r.status_since as string),
      occurrenceCount: Number(r.occurrence_count ?? 0),
      department: r.department as string | null,
    }));
    const hospital = aggregateGapMetrics(inputs, new Date());
    const dept = aggregateGapMetricsByDepartment(inputs, new Date());
    const hospitalView = await readAnchorGapMetricsLive({ limit: 200 });
    const deptView = await readAnchorDeptMetricsLive({ limit: 400 });

    for (const priority of ['P0', 'P1', 'P2', 'ALL'] as const) {
      const h = hospital.find((b) => b.priority === priority)!;
      const deptSumOpen = dept.filter((b) => b.priority === priority).reduce((s, b) => s + b.openCount, 0);
      const deptSumClosed = dept.filter((b) => b.priority === priority).reduce((s, b) => s + b.closedCount, 0);
      const deptSumOcc = dept.filter((b) => b.priority === priority).reduce((s, b) => s + b.occurrences, 0);
      // 无科室归属的行只进全院，因此科室之和 <= 全院（差值即无归属部分）
      const rowsWithoutDept = inputs.filter((r) => (r.department ?? '').trim() === '' || r.department === '-');
      const lostOpen = rowsWithoutDept.filter((r) => (priority === 'ALL' || r.priority === priority) && r.status === 'OPEN').length;
      if (rowsWithoutDept.length === 0) {
        expect(deptSumOpen).toBe(h.openCount);
        expect(deptSumClosed).toBe(h.closedCount);
        expect(deptSumOcc).toBe(h.occurrences);
      } else {
        expect(deptSumOpen + lostOpen).toBe(h.openCount);
        expect(deptSumClosed).toBeLessThanOrEqual(h.closedCount);
        expect(deptSumOcc).toBeLessThanOrEqual(h.occurrences);
      }
      const hv = hospitalView.find((r) => r.priority === priority)!;
      expect(hv.openCount).toBe(h.openCount);
      expect(hv.closedCount).toBe(h.closedCount);
      const deptViewRows = deptView.filter((r) => r.priority === priority);
      expect(deptViewRows.reduce((s, r) => s + r.openCount, 0)).toBe(deptSumOpen);
    }
  }, 30_000);
});
