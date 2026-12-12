/**
 * 健澜科技 jlmedaios - S10 证据锚定缺口「人工复核队列」纯策略层
 *
 * 职责边界（本文件只放纯函数，不碰数据库、不碰 HTTP）：
 *   - 聚合键：`dedupeKeyFor` 以 S9 缺口指纹 + 责任科室组成去重键（同一缺口反复命中只累加次数）；
 *   - 排序：P0 > P1 > P2，同级按最早观测先到先办；
 *   - 状态机：OPEN → CLAIMED → REVIEWED → CLOSED 四态，越级/跳步迁移一律拒绝；
 *   - 入队种子：把 `AnchorGapReport` 投影成队列行所需的不可变字段。
 *
 * 落库与并发（认领乐观锁、审计链同事务、重试）由 `src/db/repositories/anchorReviewRepo.ts` 负责；
 * DDL 见 `deploy/postgres/init/388-evidence-anchor-review-queue.sql`。
 *
 * 医疗安全口径：队列只驱动「补证据/复核」的人工作业，不改变任何医嘱、处方或质控结论；
 * 关闭项必须写明原因，禁止无理由关闭。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import type { AnchorGap, AnchorGapReport, AnchorLocator } from './evidenceAnchorPolicy';

/** 复核优先级：与 S9 缺口严重度一一对应 */
export type AnchorReviewPriority = 'P0' | 'P1' | 'P2';

/** 队列四态；CLOSED 为终态（不复开，重开必须由新缺口重新入队） */
export type AnchorReviewStatus = 'OPEN' | 'CLAIMED' | 'REVIEWED' | 'CLOSED';

/** 复核结论 */
export type AnchorReviewOutcome = 'ACCEPTED' | 'REMEDIATED' | 'ESCALATED' | 'WAIVED';

/** 关闭原因；DUPLICATE / SUPERSEDED 仅用于 OPEN 态的台账清理 */
export type AnchorCloseReason = 'REMEDIATED' | 'ESCALATED' | 'DUPLICATE' | 'SUPERSEDED' | 'WAIVED';

/** 迁移事件（与 medmuse.anchor_review_events.event 取值一致） */
export type AnchorReviewEvent =
  | 'ENQUEUED'
  | 'CLAIMED'
  | 'RELEASED'
  | 'REVIEWED'
  | 'REOPENED'
  | 'CLOSED';

/** 优先级排序权重：数值越小越先办 */
export const PRIORITY_RANK: Readonly<Record<AnchorReviewPriority, number>> = {
  P0: 0,
  P1: 1,
  P2: 2,
};

const FINGERPRINT_RE = /^[0-9a-f]{16}$/;
/** 允许 OPEN 直接关闭的清理原因（其余必须走复核） */
const OPEN_CLOSE_REASONS: readonly AnchorCloseReason[] = ['DUPLICATE', 'SUPERSEDED'];

/** 入队种子：队列行的最小不可变投影（不含库生成列与并发列） */
export interface AnchorEnqueueSeed {
  /** 去重键 = fingerprint + ':' + (department ?? '-') */
  dedupeKey: string;
  fingerprint: string;
  department: string | null;
  priority: AnchorReviewPriority;
  reasonCodes: string[];
  locators: AnchorLocator[];
  gapCount: number;
  refusalSnapshot: string | null;
}

export interface BuildEnqueueSeedOptions {
  /** 调用方声明的科室上下文；缺省用首个定位里的科室 */
  department?: string | null;
}

/** 状态迁移上下文 */
export interface TransitionContext {
  /** 关闭原因（仅 CLOSED 事件需要；OPEN→CLOSED 时必须为 DUPLICATE / SUPERSEDED） */
  closeReason?: AnchorCloseReason;
}

/** 队列排序键（取库行或内存对象的最小字段集） */
export interface QueueOrderKey {
  priority: AnchorReviewPriority;
  firstSeenAt: string | Date;
}

/** 去重键：指纹 + 责任科室；科室缺失用 '-' 占位，避免多条无科室缺口互相合并 */
export function dedupeKeyFor(fingerprint: string, department?: string | null): string {
  const fp = (fingerprint ?? '').trim().toLowerCase();
  if (!FINGERPRINT_RE.test(fp)) {
    throw new Error(`[anchorReviewQueue] 非法缺口指纹：期望 16 位小写 hex，实际 "${fingerprint}"`);
  }
  const dept = (department ?? '').trim();
  return `${fp}:${dept === '' ? '-' : dept}`;
}

/** 缺口集合里的最高严重度（P0 > P1 > P2）；无缺口返回 null（PASS 不入队） */
export function highestPriority(gaps: AnchorGap[]): AnchorReviewPriority | null {
  let best: AnchorReviewPriority | null = null;
  for (const gap of Array.isArray(gaps) ? gaps : []) {
    const severity = gap?.severity;
    if (severity !== 'P0' && severity !== 'P1' && severity !== 'P2') continue;
    if (best === null || PRIORITY_RANK[severity] < PRIORITY_RANK[best]) best = severity;
  }
  return best;
}

/**
 * 把 S9 缺口报告投影为入队种子。
 * - `gaps` 为空（PASS）→ 返回 null：没有缺口就不该产生复核工单；
 * - 原因码去重并稳定排序，保证同一缺口集合生成同一种子（便于对账）；
 * - 科室优先取调用方口径，其次取首个定位，最后为 null。
 */
export function buildEnqueueSeed(
  report: AnchorGapReport,
  options: BuildEnqueueSeedOptions = {},
): AnchorEnqueueSeed | null {
  const gaps = Array.isArray(report?.gaps) ? report.gaps : [];
  if (gaps.length === 0) return null;
  const priority = highestPriority(gaps);
  if (priority === null) return null;

  const declared = (options.department ?? '').trim();
  const locatorDept = (report.locators ?? []).find((l) => (l?.department ?? '').trim() !== '');
  const department = declared !== '' ? declared : ((locatorDept?.department ?? '').trim() || null);

  const reasonCodes = Array.from(new Set(gaps.map((g) => g.code))).sort();
  const locators = (report.locators ?? []).map((l) => ({ ...l }));

  return {
    dedupeKey: dedupeKeyFor(report.fingerprint, department),
    fingerprint: report.fingerprint,
    department,
    priority,
    reasonCodes,
    locators: dedupeLocators(locators),
    gapCount: gaps.length,
    refusalSnapshot: report.refusal ?? null,
  };
}

/** 定位去重：科室 + 条款 + 来源三元组完全相同才算重复 */
function dedupeLocators(locators: AnchorLocator[]): AnchorLocator[] {
  const seen = new Map<string, AnchorLocator>();
  for (const locator of locators) {
    const key = [locator.department ?? '', locator.clausePath ?? '', locator.sourceName ?? ''].join('|');
    if (!seen.has(key)) seen.set(key, locator);
  }
  return Array.from(seen.values());
}

/** 队列取件排序：先优先级（P0 先办），再最早观测（先到先办） */
export function compareQueueOrder(a: QueueOrderKey, b: QueueOrderKey): number {
  const rank = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
  if (rank !== 0) return rank;
  const at = new Date(a.firstSeenAt).getTime();
  const bt = new Date(b.firstSeenAt).getTime();
  if (Number.isNaN(at) || Number.isNaN(bt)) return 0;
  return at - bt;
}

/** 迁移表：允许的 (from, event) 组合；未列出的组合一律非法 */
const TRANSITIONS: Readonly<Record<AnchorReviewStatus, readonly AnchorReviewEvent[]>> = {
  OPEN: ['CLAIMED', 'CLOSED'],
  CLAIMED: ['RELEASED', 'REVIEWED'],
  REVIEWED: ['REOPENED', 'CLOSED'],
  CLOSED: [],
};

/** 事件对应的目标状态（映射见 DDL 头注释的状态图） */
const TARGET_STATUS: Readonly<Record<AnchorReviewEvent, AnchorReviewStatus>> = {
  ENQUEUED: 'OPEN',
  CLAIMED: 'CLAIMED',
  RELEASED: 'OPEN',
  REVIEWED: 'REVIEWED',
  REOPENED: 'OPEN',
  CLOSED: 'CLOSED',
};

/**
 * 判断迁移是否合法。`CLOSED` 事件额外要求：从 OPEN 关闭时只能是清理原因（DUP/SUPERSEDED），
 * 从 REVIEWED 关闭必须是复核结论类原因（REMEDIATED/ESCALATED/WAIVED）。
 */
export function isTransitionAllowed(
  from: AnchorReviewStatus,
  event: AnchorReviewEvent,
  context: TransitionContext = {},
): boolean {
  if (event === 'ENQUEUED') return false;
  if (!TRANSITIONS[from].includes(event)) return false;
  if (event !== 'CLOSED') return true;
  const reason = context.closeReason;
  if (reason === undefined) return false;
  if (from === 'OPEN') return OPEN_CLOSE_REASONS.includes(reason);
  return reason === 'REMEDIATED' || reason === 'ESCALATED' || reason === 'WAIVED';
}

/** 执行迁移并返回目标状态；非法迁移抛错（错误信息带 from/event，便于审计排障） */
export function transitionStatus(
  from: AnchorReviewStatus,
  event: AnchorReviewEvent,
  context: TransitionContext = {},
): AnchorReviewStatus {
  if (!isTransitionAllowed(from, event, context)) {
    throw new Error(
      `[anchorReviewQueue] 非法状态迁移：${from} --${event}--> ?（closeReason=${context.closeReason ?? '未提供'}）`,
    );
  }
  return TARGET_STATUS[event];
}

/** 复核结论与关闭原因的语义对齐：ACCEPTED 不能直接关闭（需先 REMEDIATED/WAIVED） */
export function isCloseReasonConsistentWithOutcome(
  outcome: AnchorReviewOutcome,
  closeReason: AnchorCloseReason,
): boolean {
  if (outcome === 'REMEDIATED') return closeReason === 'REMEDIATED';
  if (outcome === 'ESCALATED') return closeReason === 'ESCALATED';
  if (outcome === 'WAIVED') return closeReason === 'WAIVED';
  // ACCEPTED 表示「缺口成立、已登记为历史问题」，关闭必须显式走 ESCALATED/WAIVED 等渠道
  return false;
}
