/**
 * S10 证据缺口看板指标（纯策略层，无 IO）
 *
 * 口径与 `medmuse.anchor_gap_metrics_live`（deploy/postgres/init/388）保持一致：
 * - 维度：priority（P0 / P1 / P2 / ALL 合计）
 * - 计数：open / claimed / reviewed / closed 按 status 分桶
 * - newCount：first_seen_at 落在当日 0 点之后的条目数（服务端 `date_trunc('day', now())` 口径）
 * - occurrences：occurrence_count 求和（同键重复出现的累计次数）
 * - 滞留时长 avg / median 只统计**未关闭**（status <> 'CLOSED'）的条目；
 *   median 按 `percentile_cont(0.5)`（线性插值）口径，空集为 null
 *
 * 本模块只做计算，取数与落库由 `src/db/repositories/anchorGapMetricsRepo.ts` 负责，
 * 这样口径可在无库环境下被单测直接覆盖，看板/离线分析也能复用同一套算法。
 */

export type GapPriority = 'P0' | 'P1' | 'P2';
export type GapMetricPriority = GapPriority | 'ALL';
export type GapQueueStatus = 'OPEN' | 'CLAIMED' | 'REVIEWED' | 'CLOSED';

export const METRIC_PRIORITIES: readonly GapMetricPriority[] = ['P0', 'P1', 'P2', 'ALL'];

/** 看板滞留告警阈值（小时）：P0 24h / P1 72h / P2 168h；ALL 不设阈值 */
export const SLA_HOURS: Readonly<Record<GapMetricPriority, number | null>> = {
  P0: 24,
  P1: 72,
  P2: 168,
  ALL: null,
};

export interface GapMetricInputRow {
  priority: GapPriority;
  status: GapQueueStatus;
  firstSeenAt: Date | string;
  /** 进入当前状态的时刻（S12-C1）；缺失时滞留按 firstSeenAt 兜底 */
  statusSince?: Date | string | null;
  occurrenceCount?: number;
}

export interface GapMetricBucket {
  priority: GapMetricPriority;
  openCount: number;
  claimedCount: number;
  reviewedCount: number;
  closedCount: number;
  newCount: number;
  occurrences: number;
  avgAgeHours: number | null;
  medianAgeHours: number | null;
}

export interface GapDashboardCard extends GapMetricBucket {
  /** 未关闭条目按 SLA 阈值判定的滞留告警 */
  slaBreach: boolean;
  /** 未关闭积压（open + claimed + reviewed），看板排序的主键之一 */
  backlog: number;
}

const HOUR_MS = 3_600_000;

/** 解析时间戳；不可解析返回 null（坏数据不参与统计，也不让整批聚合失败） */
export function parseInstant(value: Date | string): number | null {
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** percentile_cont(0.5) 口径：已排序数组上做线性插值；空集 null */
export function medianOfSorted(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const n = values.length;
  const mid = (n - 1) / 2;
  const lower = Math.floor(mid);
  const upper = Math.ceil(mid);
  if (lower === upper) return values[lower];
  return values[lower] + (values[upper] - values[lower]) * (mid - lower);
}

export function round2(value: number | null): number | null {
  if (value === null || !Number.isFinite(value)) return null;
  return Math.round(value * 100) / 100;
}

/** 当日 0 点（默认 UTC，与 PG `date_trunc('day', now())` 在 UTC 会话时一致） */
function dayStartMs(now: Date, utc = true): number {
  if (utc) {
    return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  }
  return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
}

/**
 * 聚合缺口队列行 → 按 priority 分桶的看板指标（含 ALL 合计行）。
 * 与 388 视图同一口径，可在无 PG 环境复算校验。
 */
export function aggregateGapMetrics(
  rows: readonly GapMetricInputRow[],
  now: Date = new Date(),
  dayStart = dayStartMs(now),
): GapMetricBucket[] {
  const nowMs = now.getTime();
  return METRIC_PRIORITIES.map((priority) => {
    const matched = rows.filter((row) => priority === 'ALL' || row.priority === priority);
    let openCount = 0;
    let claimedCount = 0;
    let reviewedCount = 0;
    let closedCount = 0;
    let newCount = 0;
    let occurrences = 0;
    const ages: number[] = [];
    for (const row of matched) {
      if (row.status === 'OPEN') openCount += 1;
      else if (row.status === 'CLAIMED') claimedCount += 1;
      else if (row.status === 'REVIEWED') reviewedCount += 1;
      else closedCount += 1;
      const seen = parseInstant(row.firstSeenAt);
      if (seen !== null) {
        if (seen >= dayStart) newCount += 1;
      }
      if (row.status !== 'CLOSED') {
        // S12-C1：滞留以「进入当前状态的时刻」起算，缺列时回退 first_seen_at
        const since = row.statusSince == null ? null : parseInstant(row.statusSince);
        const anchor = since ?? seen;
        if (anchor !== null) ages.push(Math.max(nowMs - anchor, 0) / HOUR_MS);
      }
      occurrences += row.occurrenceCount ?? 0;
    }
    const sorted = ages.slice().sort((a, b) => a - b);
    return {
      priority,
      openCount,
      claimedCount,
      reviewedCount,
      closedCount,
      newCount,
      occurrences,
      avgAgeHours: round2(sorted.length === 0 ? null : sorted.reduce((a, b) => a + b, 0) / sorted.length),
      medianAgeHours: round2(medianOfSorted(sorted)),
    };
  });
}

/** 科室维度输入行：在指标行基础上带科室归属 */
export interface GapDeptMetricInputRow extends GapMetricInputRow {
  department?: string | null;
}

/** 科室维度分桶（与全院桶同口径，额外带 department） */
export interface GapDeptMetricBucket extends GapMetricBucket {
  department: string;
}

/**
 * 按科室分组聚合（S12-C2，与 389 的 `anchor_gap_metrics_dept_live` 同一口径）：
 *  - 无科室归属（null / 空串 / '-'）的行不进入科室维度（仍计入全院视图）；
 *  - 每个科室都恒定输出 P0/P1/P2/ALL 四个桶，缺数据时为零值而不是缺席；
 *  - 滞留仍按 statusSince 起算（与 aggregateGapMetrics 完全复用同一实现，避免第二套口径）。
 */
export function aggregateGapMetricsByDepartment(
  rows: readonly GapDeptMetricInputRow[],
  now: Date = new Date(),
  dayStart = dayStartMs(now),
): GapDeptMetricBucket[] {
  const groups = new Map<string, GapMetricInputRow[]>();
  for (const row of rows) {
    const dept = (row.department ?? '').trim();
    if (dept === '' || dept === HOSPITAL_SCOPE_DEPARTMENT) continue;
    const bucketRows = groups.get(dept);
    if (bucketRows) bucketRows.push(row);
    else groups.set(dept, [row]);
  }
  const out: GapDeptMetricBucket[] = [];
  for (const [department, deptRows] of groups) {
    for (const bucket of aggregateGapMetrics(deptRows, now, dayStart)) {
      out.push({ ...bucket, department });
    }
  }
  return out.sort((a, b) => (a.department < b.department ? -1 : a.department > b.department ? 1 : 0));
}

/**
 * 看板卡片排序：P0 → P1 → P2 → ALL；同优先级按未关闭积压降序、再按中位滞留降序。
 * 输入缺失优先级时按 METRIC_PRIORITIES 顺序补齐（保证看板四个卡片恒定存在）。
 */
export function buildDashboardCards(buckets: readonly GapMetricBucket[]): GapDashboardCard[] {
  const byPriority = new Map<GapMetricPriority, GapMetricBucket>();
  for (const bucket of buckets) byPriority.set(bucket.priority, bucket);
  const cards: GapDashboardCard[] = [];
  for (const priority of METRIC_PRIORITIES) {
    const bucket = byPriority.get(priority) ?? {
      priority,
      openCount: 0,
      claimedCount: 0,
      reviewedCount: 0,
      closedCount: 0,
      newCount: 0,
      occurrences: 0,
      avgAgeHours: null,
      medianAgeHours: null,
    };
    const backlog = bucket.openCount + bucket.claimedCount + bucket.reviewedCount;
    const threshold = SLA_HOURS[priority];
    cards.push({
      ...bucket,
      backlog,
      slaBreach: threshold !== null && bucket.medianAgeHours !== null && bucket.medianAgeHours > threshold,
    });
  }
  const rank = (p: GapMetricPriority): number => METRIC_PRIORITIES.indexOf(p);
  return cards.sort((a, b) => {
    const order = rank(a.priority) - rank(b.priority);
    if (order !== 0) return order;
    if (a.backlog !== b.backlog) return b.backlog - a.backlog;
    return (b.medianAgeHours ?? -1) - (a.medianAgeHours ?? -1);
  });
}

/** 日快照主键（与 388 的 PK 一致）：日期 + 范围 + 科室 + 优先级 */
export interface GapMetricScopeKey {
  snapshotDate: string;
  scope: 'hospital' | 'dept';
  department?: string | null;
  priority: GapMetricPriority;
}

export const HOSPITAL_SCOPE_DEPARTMENT = '-';

export function metricRowKey(key: GapMetricScopeKey): string {
  const department = key.scope === 'hospital' ? HOSPITAL_SCOPE_DEPARTMENT : key.department?.trim();
  if (!department) throw new Error('[anchorGapMetrics] dept 范围的科室不能为空');
  return `${key.snapshotDate}|${key.scope}|${department}|${key.priority}`;
}
