/**
 * 健澜科技 jlmedaios - S11 复核队列查询口径（纯函数层）
 *
 * 分工：本文件只做「入参解析 / 分页归一 / SLA 超期判定 / 排序 / 告警快照」，
 * 不碰数据库、不发通知；`src/db/repositories/anchorReviewRepo.ts` 的 SQL 排序与
 * 本文件 `compareBacklogOrder` / `compareRecentOrder` 逐项对齐，二者由单测比对。
 *
 * SLA 口径（与 `anchorGapMetrics.ts` 的 SLA_HOURS 一致）：
 *   P0 = 24h，P1 = 72h，P2 = 168h；CLOSED 不参与超期。
 *   近似说明：队列缺「进入当前状态的时刻」列，S11 用 `first_seen_at` 作为滞留起点。
 *   对「复核后重开」的条目这会高估滞留时长——宁可高估提醒人工作业，也不漏报；
 *   待 S12 增列 `status_since` 后收紧，在此之前不得把它当成精确计时器。
 *
 * 医疗安全：查询与告警只围绕「补证据 / 复核」人工作业，不改变任何医嘱、
 * 处方或质控结论；告警文案不含患者标识符。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { SLA_HOURS } from './anchorGapMetrics.js';
import { type AnchorReviewPriority, type AnchorReviewStatus, PRIORITY_RANK } from './anchorReviewQueue.js';

/** 队列排序口径 */
export type AnchorQueueSort = 'backlog' | 'recent';

/** 允许的排序值（供入参校验与文档） */
export const ANCHOR_QUEUE_SORTS: readonly AnchorQueueSort[] = ['backlog', 'recent'];

/** 允许筛选的状态 / 优先级 */
export const ANCHOR_QUEUE_STATUSES: readonly AnchorReviewStatus[] = ['OPEN', 'CLAIMED', 'REVIEWED', 'CLOSED'];
export const ANCHOR_QUEUE_PRIORITIES: readonly AnchorReviewPriority[] = ['P0', 'P1', 'P2'];

/** 分页边界 */
export const QUEUE_DEFAULT_PAGE_SIZE = 20;
export const QUEUE_MAX_PAGE_SIZE = 100;
/** 科室名最大长度（与 DDL text 列保持宽松但可校验） */
const DEPARTMENT_MAX_LENGTH = 64;

/** 归一后的队列查询条件 */
export interface AnchorQueueQuery {
  page: number;
  pageSize: number;
  status?: AnchorReviewStatus;
  priority?: AnchorReviewPriority;
  /** 科室精确匹配；缺省 = 全院 */
  department?: string;
  /** 只看未关闭且滞留超 SLA 阈值 */
  slaOverdue: boolean;
  sort: AnchorQueueSort;
}

/** 入参校验错误（字段 + 中文提示，路由层原样回 400） */
export interface AnchorQueueQueryError {
  field: string;
  message: string;
}

export type ParseAnchorQueueQueryResult =
  | { ok: true; query: AnchorQueueQuery }
  | { ok: false; errors: AnchorQueueQueryError[] };

/** 分页响应体（前端不做本地分页） */
export interface AnchorQueuePage<T> {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

/** 解析正整数（非法 / 越界返回 null，由调用方决定默认值或报错） */
function parsePositiveInt(raw: string | null): number | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (trimmed === '' || !/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/** 解析枚举筛选值（空串视为未筛选；非法值返回 undefined 并由调用方记录错误） */
function isStatus(value: string): value is AnchorReviewStatus {
  return (ANCHOR_QUEUE_STATUSES as readonly string[]).includes(value);
}

function isPriority(value: string): value is AnchorReviewPriority {
  return (ANCHOR_QUEUE_PRIORITIES as readonly string[]).includes(value);
}

function isSort(value: string): value is AnchorQueueSort {
  return (ANCHOR_QUEUE_SORTS as readonly string[]).includes(value);
}

/**
 * 解析 `GET /anchor-review/queue` 的 query。
 * 约定：未出现的参数用默认值；出现了但非法 → 收集错误后整体拒绝（不做静默纠偏）。
 */
export function parseAnchorQueueQuery(search: URLSearchParams): ParseAnchorQueueQueryResult {
  const errors: AnchorQueueQueryError[] = [];

  const pageRaw = search.get('page');
  const page = parsePositiveInt(pageRaw);
  if (pageRaw !== null && page === null) {
    errors.push({ field: 'page', message: 'page 必须是 ≥1 的整数' });
  }

  const sizeRaw = search.get('pageSize');
  const pageSize = parsePositiveInt(sizeRaw);
  if (sizeRaw !== null && pageSize === null) {
    errors.push({ field: 'pageSize', message: 'pageSize 必须是 ≥1 的整数' });
  }
  if (pageSize !== null && pageSize > QUEUE_MAX_PAGE_SIZE) {
    errors.push({ field: 'pageSize', message: `pageSize 上限为 ${QUEUE_MAX_PAGE_SIZE}` });
  }

  const statusRaw = search.get('status')?.trim() ?? '';
  let status: AnchorReviewStatus | undefined;
  if (statusRaw !== '') {
    if (isStatus(statusRaw)) status = statusRaw;
    else errors.push({ field: 'status', message: 'status 只能是 OPEN / CLAIMED / REVIEWED / CLOSED' });
  }

  const priorityRaw = search.get('priority')?.trim() ?? '';
  let priority: AnchorReviewPriority | undefined;
  if (priorityRaw !== '') {
    if (isPriority(priorityRaw)) priority = priorityRaw;
    else errors.push({ field: 'priority', message: 'priority 只能是 P0 / P1 / P2' });
  }

  const departmentRaw = search.get('department')?.trim() ?? '';
  if (departmentRaw.length > DEPARTMENT_MAX_LENGTH) {
    errors.push({ field: 'department', message: `department 长度不得超过 ${DEPARTMENT_MAX_LENGTH}` });
  }

  const slaRaw = search.get('slaOverdue')?.trim().toLowerCase() ?? '';
  let slaOverdue = false;
  if (slaRaw !== '') {
    if (slaRaw === 'true' || slaRaw === '1') slaOverdue = true;
    else if (slaRaw === 'false' || slaRaw === '0') slaOverdue = false;
    else errors.push({ field: 'slaOverdue', message: 'slaOverdue 只能是 true / false' });
  }

  const sortRaw = search.get('sort')?.trim() ?? '';
  let sort: AnchorQueueSort = 'backlog';
  if (sortRaw !== '') {
    if (isSort(sortRaw)) sort = sortRaw;
    else errors.push({ field: 'sort', message: 'sort 只能是 backlog / recent' });
  }

  if (errors.length > 0) return { ok: false, errors };

  return {
    ok: true,
    query: {
      page: page ?? 1,
      pageSize: pageSize ?? QUEUE_DEFAULT_PAGE_SIZE,
      status,
      priority,
      department: departmentRaw === '' ? undefined : departmentRaw,
      slaOverdue,
      sort,
    },
  };
}

/** 优先级对应的 SLA 小时数（P0/P1/P2 一定有值；防御性兜底为 P2 的 168h） */
export function slaHoursForPriority(priority: AnchorReviewPriority): number {
  const hours = SLA_HOURS[priority];
  return hours ?? 168;
}

/** 告警用的最小行投影（库行与内存对象都能满足） */
export interface AnchorSlaCandidate {
  id: string;
  priority: AnchorReviewPriority;
  status: AnchorReviewStatus;
  department: string | null;
  firstSeenAt: string | Date;
  lastSeenAt?: string | Date;
  /** 进入当前状态的时刻（S12-C1）；缺失时按 firstSeenAt 兜底（旧库/旧夹具） */
  statusSince?: string | Date | null;
}

/** 时间归一（非法输入返回 null，避免 NaN 参与比较） */
function instantOf(value: string | Date): number | null {
  const ts = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ts) ? ts : null;
}

/** 滞留起点：优先「进入当前状态的时刻」，缺失/不可解析时回退 first_seen_at */
export function ageAnchorOf(item: Pick<AnchorSlaCandidate, 'firstSeenAt' | 'statusSince'>): {
  at: number | null;
  basis: 'status_since' | 'first_seen_at' | 'none';
} {
  const since = item.statusSince == null ? null : instantOf(item.statusSince);
  if (since !== null) return { at: since, basis: 'status_since' };
  const seen = instantOf(item.firstSeenAt);
  if (seen !== null) return { at: seen, basis: 'first_seen_at' };
  return { at: null, basis: 'none' };
}

/**
 * 滞留小时数（未关闭项从 status_since 起算；缺列/缺值时回退 first_seen_at）。
 * S12-C1：重开（REVIEWED → OPEN）后不再把上一次复核前的时间算进当前等待。
 */
export function ageHoursOf(
  item: Pick<AnchorSlaCandidate, 'firstSeenAt' | 'statusSince'>,
  now: Date,
): number | null {
  const { at } = ageAnchorOf(item);
  if (at === null) return null;
  return (now.getTime() - at) / 3_600_000;
}

/**
 * 是否超 SLA：仅未关闭项参与；严格大于阈值才算超期（等于阈值不算，给到点前的宽限）。
 */
export function isSlaOverdue(item: AnchorSlaCandidate, now: Date): boolean {
  if (item.status === 'CLOSED') return false;
  const age = ageHoursOf(item, now);
  if (age === null) return false;
  return age > slaHoursForPriority(item.priority);
}

/** 超期小时数（未超期 / 无法解析返回 0，便于看板直接展示） */
export function overdueHoursOf(item: AnchorSlaCandidate, now: Date): number {
  if (item.status === 'CLOSED') return 0;
  const age = ageHoursOf(item, now);
  if (age === null) return 0;
  const over = age - slaHoursForPriority(item.priority);
  return over > 0 ? Math.round(over * 100) / 100 : 0;
}

/**
 * backlog 排序：优先级 P0→P1→P2、同级滞留最久优先（first_seen_at 升序）、再按 id 升序。
 * SQL 侧对应 `ORDER BY priority ASC, first_seen_at ASC, id ASC`，与本函数逐项一致。
 */
export function compareBacklogOrder(a: AnchorSlaCandidate, b: AnchorSlaCandidate): number {
  const rankDiff = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
  if (rankDiff !== 0) return rankDiff;
  const aSeen = instantOf(a.firstSeenAt) ?? Number.POSITIVE_INFINITY;
  const bSeen = instantOf(b.firstSeenAt) ?? Number.POSITIVE_INFINITY;
  if (aSeen !== bSeen) return aSeen - bSeen;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** recent 排序：最近被观测优先（last_seen_at 降序），再按 id 升序 */
export function compareRecentOrder(a: AnchorSlaCandidate, b: AnchorSlaCandidate): number {
  const aSeen = instantOf(a.lastSeenAt ?? a.firstSeenAt) ?? Number.NEGATIVE_INFINITY;
  const bSeen = instantOf(b.lastSeenAt ?? b.firstSeenAt) ?? Number.NEGATIVE_INFINITY;
  if (aSeen !== bSeen) return bSeen - aSeen;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** 按排序口径比较（路由/测试共用一处入口） */
export function compareBySort(
  sort: AnchorQueueSort,
  a: AnchorSlaCandidate,
  b: AnchorSlaCandidate,
): number {
  return sort === 'recent' ? compareRecentOrder(a, b) : compareBacklogOrder(a, b);
}

/** 组装分页响应：page/pageSize 已归一，total 由库侧 COUNT 提供 */
export function toAnchorQueuePage<T>(
  items: readonly T[],
  total: number,
  page: number,
  pageSize: number,
): AnchorQueuePage<T> {
  const safeTotal = Number.isFinite(total) && total > 0 ? Math.floor(total) : 0;
  return {
    items: items.slice(),
    page,
    pageSize,
    total: safeTotal,
    totalPages: safeTotal === 0 ? 0 : Math.ceil(safeTotal / pageSize),
  };
}

/** SLA 超期条目（告警与看板共用投影） */
export interface AnchorSlaOverdueEntry {
  id: string;
  priority: AnchorReviewPriority;
  status: AnchorReviewStatus;
  department: string | null;
  firstSeenAt: string;
  slaHours: number;
  ageHours: number;
  overdueHours: number;
}

/** 告警快照（派生量：不落库、不写审计链） */
export interface AnchorAlertSnapshot {
  generatedAt: string;
  slaOverdue: AnchorSlaOverdueEntry[];
  slaOverdueByPriority: Record<AnchorReviewPriority, number>;
  p0Backlog: number;
  backlog: number;
  breached: boolean;
}

/** ISO 时间归一（无法解析时回退到原值，避免看板空白） */
function isoOf(value: string | Date): string {
  const ts = instantOf(value);
  return ts === null ? String(value) : new Date(ts).toISOString();
}

/**
 * 构建告警快照：SLA 超期清单（按 backlog 排序）、各优先级超期计数、P0 未关闭积压。
 * `breached = slaOverdue.length > 0 || p0Backlog > 0`，供出口判断是否需要发通知。
 */
export function buildAnchorAlertSnapshot(items: readonly AnchorSlaCandidate[], now: Date): AnchorAlertSnapshot {
  const byPriority: Record<AnchorReviewPriority, number> = { P0: 0, P1: 0, P2: 0 };
  const overdue: AnchorSlaOverdueEntry[] = [];
  let p0Backlog = 0;
  let backlog = 0;

  for (const item of items) {
    if (item.status !== 'CLOSED') {
      backlog += 1;
      if (item.priority === 'P0') p0Backlog += 1;
    }
    if (!isSlaOverdue(item, now)) continue;
    byPriority[item.priority] += 1;
    overdue.push({
      id: item.id,
      priority: item.priority,
      status: item.status,
      department: item.department,
      firstSeenAt: isoOf(item.firstSeenAt),
      slaHours: slaHoursForPriority(item.priority),
      ageHours: Math.round((ageHoursOf(item, now) ?? 0) * 100) / 100,
      overdueHours: overdueHoursOf(item, now),
    });
  }

  overdue.sort(compareBacklogOrder);

  return {
    generatedAt: now.toISOString(),
    slaOverdue: overdue,
    slaOverdueByPriority: byPriority,
    p0Backlog,
    backlog,
    breached: overdue.length > 0 || p0Backlog > 0,
  };
}

/** 告警通知文案（不含患者标识符；标题与正文供 notifyChannels 组装） */
export function buildAnchorAlertMessage(snapshot: AnchorAlertSnapshot): { title: string; text: string } {
  const p0 = snapshot.slaOverdueByPriority.P0;
  const p1 = snapshot.slaOverdueByPriority.P1;
  const p2 = snapshot.slaOverdueByPriority.P2;
  const top = snapshot.slaOverdue.slice(0, 5);
  const lines = [
    `未关闭积压：${snapshot.backlog} 条（其中 P0 ${snapshot.p0Backlog} 条）`,
    `SLA 超期：P0 ${p0} / P1 ${p1} / P2 ${p2} 条`,
    '请登录「证据锚定缺口复核队列」看板处理。',
  ];
  if (top.length > 0) {
    lines.push(
      `最久超期前 ${top.length} 条：${top
        .map((e) => `${e.priority}${e.department ? `(${e.department})` : ''} 超 ${e.overdueHours}h`)
        .join('；')}`,
    );
  }
  return { title: '【证据锚定缺口复核提醒】', text: lines.join('\n') };
}
