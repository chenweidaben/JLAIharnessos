/**
 * 健澜AI原生医院操作系统OS - 证据缺口看板指标落库与查询
 *
 * S10 C3：把人工复核队列的指标写到既有数据层，并给看板提供稳定的查询口径。
 * - 实时口径：`medmuse.anchor_gap_metrics_live`（视图，永远反映当前队列）
 * - 日快照：`medmuse.anchor_gap_metrics_daily`（按 日期/范围/科室/优先级 幂等 upsert）
 *
 * 边界：
 * - 快照只写「派生指标」，不写审计链（不改变权威业务状态）；权威状态的迁移留痕
 *   由 anchorReviewRepo 的同事务 events + 审计链负责。
 * - 同一 snapshot_date 重复快照按 PK 覆盖，天然幂等；不做删除历史快照的清理动作。
 *
 * @module db/repositories/anchorGapMetricsRepo
 */



import {
  aggregateGapMetrics,
  type GapMetricBucket,
  type GapMetricInputRow,
  type GapMetricPriority,
  type GapPriority,
  type GapQueueStatus,
  metricRowKey,
} from '../../bff/agents/anchorGapMetrics.js';
import { getDb } from '../pool.js';

export interface AnchorGapMetricsRow {
  snapshotDate: string;
  scope: 'hospital' | 'dept';
  department: string;
  priority: GapMetricPriority;
  openCount: number;
  claimedCount: number;
  reviewedCount: number;
  closedCount: number;
  newCount: number;
  occurrences: number;
  avgAgeHours: number | null;
  medianAgeHours: number | null;
  snapshotAt: string | null;
}

export interface AnchorGapMetricsFilter {
  scope?: 'hospital' | 'dept';
  department?: string | null;
  priority?: GapMetricPriority;
  limit?: number;
}

export interface DailySnapshotResult {
  snapshotDate: string;
  rows: AnchorGapMetricsRow[];
}

function toIsoDate(value: unknown): string {
  // postgres.js 可能把 date 解析成 Date（本地时区）或直接给 'YYYY-MM-DD' 串，两种都要归一到 ISO 日期
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === 'string') return value.slice(0, 10);
  if (typeof value === 'number') return new Date(value).toISOString().slice(0, 10);
  throw new Error(`[anchorGapMetrics] snapshot_date 类型不可识别：${typeof value}`);
}

function textOf(value: unknown, fallback: string): string {
  if (typeof value === 'string') return value.length > 0 ? value : fallback;
  if (value === null || value === undefined) return fallback;
  throw new Error(`[anchorGapMetrics] 期望文本列，实际类型：${typeof value}`);
}

function mapRow(row: Record<string, unknown>): AnchorGapMetricsRow {
  const num = (value: unknown): number => Number(value ?? 0);
  const numOrNull = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));
  return {
    snapshotDate: toIsoDate(row.snapshot_date),
    scope: textOf(row.scope, 'hospital') as 'hospital' | 'dept',
    department: textOf(row.department, '-'),
    priority: textOf(row.priority, 'ALL') as GapMetricPriority,
    openCount: num(row.open_count),
    claimedCount: num(row.claimed_count),
    reviewedCount: num(row.reviewed_count),
    closedCount: num(row.closed_count),
    newCount: num(row.new_count),
    occurrences: num(row.occurrences),
    avgAgeHours: numOrNull(row.avg_age_hours),
    medianAgeHours: numOrNull(row.median_age_hours),
    snapshotAt: row.snapshot_at ? new Date(row.snapshot_at as string | Date).toISOString() : null,
  };
}

/** 实时口径：视图直接读，供看板刷新（永远反映当前队列状态） */
export async function readAnchorGapMetricsLive(
  filter: AnchorGapMetricsFilter = {},
): Promise<AnchorGapMetricsRow[]> {
  const db = getDb();
  const limit = Math.min(Math.max(filter.limit ?? 4, 1), 200);
  const rows = await db`
    SELECT snapshot_date, scope, department, priority,
           open_count, claimed_count, reviewed_count, closed_count, new_count, occurrences,
           avg_age_hours, median_age_hours,
           NULL::timestamptz AS snapshot_at
    FROM medmuse.anchor_gap_metrics_live
    WHERE (${filter.priority ?? null}::text IS NULL OR priority = ${filter.priority ?? null}::text)
    ORDER BY CASE priority WHEN 'P0' THEN 0 WHEN 'P1' THEN 1 WHEN 'P2' THEN 2 ELSE 3 END
    LIMIT ${limit}
  `;
  return (rows as unknown as Record<string, unknown>[]).map(mapRow);
}

/** 科室维度实时口径（S12-C2）：科室 × P0/P1/P2/ALL，department 精确过滤可选 */
export async function readAnchorDeptMetricsLive(options: {
  department?: string | null;
  limit?: number;
} = {}): Promise<AnchorGapMetricsRow[]> {
  const db = getDb();
  const limit = Math.min(Math.max(options.limit ?? 200, 4), 400);
  const department = options.department == null || options.department.trim() === ''
    ? null
    : options.department.trim();
  const rows = await db`
    SELECT snapshot_date, scope, department, priority,
           open_count, claimed_count, reviewed_count, closed_count, new_count, occurrences,
           avg_age_hours, median_age_hours,
           NULL::timestamptz AS snapshot_at
    FROM medmuse.anchor_gap_metrics_dept_live
    WHERE (${department}::text IS NULL OR department = ${department}::text)
    ORDER BY department ASC,
      CASE priority WHEN 'P0' THEN 0 WHEN 'P1' THEN 1 WHEN 'P2' THEN 2 ELSE 3 END
    LIMIT ${limit}
  `;
  return (rows as unknown as Record<string, unknown>[]).map(mapRow);
}

/** 日快照口径：按日期区间读历史，供趋势图/周报使用 */
export async function readAnchorGapMetricsDaily(options: {
  from: string;
  to?: string;
  scope?: 'hospital' | 'dept';
  department?: string | null;
  priority?: GapMetricPriority;
  limit?: number;
}): Promise<AnchorGapMetricsRow[]> {
  const db = getDb();
  const to = options.to ?? options.from;
  const limit = Math.min(Math.max(options.limit ?? 200, 1), 1000);
  const department = options.department == null || options.department.trim() === ''
    ? null
    : options.department.trim();
  const rows = await db`
    SELECT snapshot_date, scope, department, priority,
           open_count, claimed_count, reviewed_count, closed_count, new_count, occurrences,
           avg_age_hours, median_age_hours, snapshot_at
    FROM medmuse.anchor_gap_metrics_daily
    WHERE snapshot_date BETWEEN ${options.from}::date AND ${to}::date
      AND (${options.scope ?? null}::text IS NULL OR scope = ${options.scope ?? null}::text)
      AND (${department}::text IS NULL OR department = ${department}::text)
      AND (${options.priority ?? null}::text IS NULL OR priority = ${options.priority ?? null}::text)
    ORDER BY snapshot_date DESC,
      CASE priority WHEN 'P0' THEN 0 WHEN 'P1' THEN 1 WHEN 'P2' THEN 2 ELSE 3 END
    LIMIT ${limit}
  `;
  return (rows as unknown as Record<string, unknown>[]).map(mapRow);
}

/**
 * 把实时指标落成当日（或指定日期）的日快照，幂等：同键整行覆盖。
 * 使用单事务，保证「要么全部卡片落库，要么一张都不落」。
 */
export async function snapshotAnchorGapMetricsDaily(
  snapshotDate?: string,
  scope: 'hospital' | 'dept' = 'hospital',
): Promise<DailySnapshotResult> {
  const db = getDb();
  const live = await readAnchorGapMetricsLive({ limit: 200 });
  const rows = live.filter((row) => row.scope === scope);
  if (rows.length === 0) {
    throw new Error('[anchorGapMetrics] 实时视图无数据，拒绝写入空快照（避免看板出现假零）');
  }
  const date = snapshotDate ?? rows[0].snapshotDate;
  const written = await db.begin(async (trx) => {
    const out: AnchorGapMetricsRow[] = [];
    for (const row of rows) {
      // 口径校验：dept 范围缺科室会抛错，避免脏维度写进快照
      metricRowKey({
        snapshotDate: date,
        scope: row.scope,
        department: row.department,
        priority: row.priority,
      });
      const result = await trx`
        INSERT INTO medmuse.anchor_gap_metrics_daily (
          snapshot_date, scope, department, priority,
          open_count, claimed_count, reviewed_count, closed_count, new_count, occurrences,
          avg_age_hours, median_age_hours, snapshot_at
        ) VALUES (
          ${date}::date, ${row.scope}, ${row.department}, ${row.priority},
          ${row.openCount}, ${row.claimedCount}, ${row.reviewedCount}, ${row.closedCount},
          ${row.newCount}, ${row.occurrences},
          ${row.avgAgeHours}, ${row.medianAgeHours}, now()
        )
        ON CONFLICT (snapshot_date, scope, department, priority) DO UPDATE SET
          open_count = EXCLUDED.open_count,
          claimed_count = EXCLUDED.claimed_count,
          reviewed_count = EXCLUDED.reviewed_count,
          closed_count = EXCLUDED.closed_count,
          new_count = EXCLUDED.new_count,
          occurrences = EXCLUDED.occurrences,
          avg_age_hours = EXCLUDED.avg_age_hours,
          median_age_hours = EXCLUDED.median_age_hours,
          snapshot_at = now()
        RETURNING snapshot_date, scope, department, priority, open_count, claimed_count, reviewed_count, closed_count, new_count, occurrences, avg_age_hours, median_age_hours, snapshot_at
      `;
      out.push(...(result as unknown as Record<string, unknown>[]).map(mapRow));
    }
    return out;
  });
  return { snapshotDate: date, rows: written };
}

/**
 * 用纯策略层对队列行做一次离线复算，用于校验「视图口径」与「代码口径」一致。
 * 生产不依赖它，但让口径漂移在单测/对账脚本里能立刻暴露。
 */
export async function recomputeAnchorGapMetricsFromQueue(
  now: Date = new Date(),
): Promise<{ buckets: GapMetricBucket[]; mismatched: GapMetricPriority[] }> {
  const db = getDb();
  const rows = await db`
    SELECT priority, status, first_seen_at, status_since, occurrence_count
    FROM medmuse.anchor_review_queue
  `;
  const inputs: GapMetricInputRow[] = (rows as unknown as Record<string, unknown>[]).map((row) => ({
    priority: row.priority as GapPriority,
    status: row.status as GapQueueStatus,
    firstSeenAt: new Date(row.first_seen_at as string | Date),
    statusSince: row.status_since == null ? null : new Date(row.status_since as string | Date),
    occurrenceCount: Number(row.occurrence_count ?? 0),
  }));
  const buckets = aggregateGapMetrics(inputs, now);
  const live = await readAnchorGapMetricsLive({ limit: 200 });
  const liveByPriority = new Map(live.map((row) => [row.priority, row]));
  const mismatched: GapMetricPriority[] = [];
  for (const bucket of buckets) {
    const view = liveByPriority.get(bucket.priority);
    if (!view) {
      mismatched.push(bucket.priority);
      continue;
    }
    if (
      view.openCount !== bucket.openCount ||
      view.claimedCount !== bucket.claimedCount ||
      view.reviewedCount !== bucket.reviewedCount ||
      view.closedCount !== bucket.closedCount ||
      view.occurrences !== bucket.occurrences
    ) {
      mismatched.push(bucket.priority);
    }
  }
  return { buckets, mismatched };
}

export async function anchorGapMetricsTablesReady(sql: ReturnType<typeof getDb> = getDb()): Promise<boolean> {
  const rows = await sql`
    SELECT to_regclass('medmuse.anchor_gap_metrics_daily') IS NOT NULL AS daily,
           to_regclass('medmuse.anchor_gap_metrics_live') IS NOT NULL AS live
  `;
  const row = (rows as unknown as { daily: boolean; live: boolean }[])[0];
  return Boolean(row?.daily && row?.live);
}



