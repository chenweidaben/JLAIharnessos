/**
 * 健澜科技 jlmedaios - S12 C3 告警台账纯函数（无 IO）
 *
 * 职责：把「一次告警扫描的内存快照」折算成**幂等台账条目**——同 kind/priority/department
 * 在同一个去重窗口内只对应一条台账行。
 *
 * 与审计链的关系：本模块与台账表都**不写** audit.*，审计链挂钩（seq1647 备份授权）
 * 待用户拍板后再接，禁止先斩后奏写主库审计。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import type { AnchorAlertSnapshot } from './anchorQueueQuery.js';
import type { AnchorReviewPriority } from './anchorReviewQueue.js';

export type AnchorAlertKind = 'SLA_OVERDUE' | 'P0_BACKLOG';
export type AnchorAlertLedgerStatus = 'OPEN' | 'ACKED' | 'ESCALATED' | 'RESOLVED';

/** 台账医院级科室占位（与指标快照的 hospital 范围一致） */
export const LEDGER_HOSPITAL_DEPARTMENT = '-';

/** 默认去重窗口（小时）：同一窗口内重复扫描只累加命中次数 */
export const DEFAULT_ALERT_WINDOW_HOURS = 24;

/** 允许的动作（状态机见 390 DDL 注释） */
export const ANCHOR_ALERT_ACTIONS = ['ACK', 'ESCALATE', 'RESOLVE'] as const;
export type AnchorAlertAction = (typeof ANCHOR_ALERT_ACTIONS)[number];

/** 台账条目（写入用；id/version 由库生成） */
export interface AnchorAlertLedgerEntryInput {
  kind: AnchorAlertKind;
  priority: AnchorReviewPriority | 'ALL';
  department: string;
  windowStart: string;
  windowHours: number;
  triggerCount: number;
  sampleIds: string[];
  firstDetectedAt: string;
  lastDetectedAt: string;
}

/** 台账行（查询/动作返回） */
export interface AnchorAlertLedgerRow extends AnchorAlertLedgerEntryInput {
  id: string;
  status: AnchorAlertLedgerStatus;
  escalationLevel: number;
  detections: number;
  ackedBy: string | null;
  ackedAt: string | null;
  resolvedBy: string | null;
  resolvedAt: string | null;
  note: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

/**
 * 去重窗口起点：按 epoch 对齐的固定窗口（默认 24h）。
 * 用固定窗口而不是「首次告警 + 24h 滑动」，避免两次扫描的窗口错位导致同一次告警重复留痕。
 */
export function alertWindowStart(now: Date, windowHours: number = DEFAULT_ALERT_WINDOW_HOURS): Date {
  const hours = Number.isFinite(windowHours) && windowHours > 0 ? Math.floor(windowHours) : DEFAULT_ALERT_WINDOW_HOURS;
  const windowMs = hours * 3_600_000;
  return new Date(Math.floor(now.getTime() / windowMs) * windowMs);
}

/** 窗口参数归一：合法范围 1–720 小时，非法回落到默认 24h（不静默接受脏值） */
export function normalizeAlertWindowHours(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_ALERT_WINDOW_HOURS;
  const hours = Math.floor(value);
  if (hours < 1 || hours > 720) return DEFAULT_ALERT_WINDOW_HOURS;
  return hours;
}

/** 台账幂等键：kind|priority|department|windowStart|windowHours（与 390 的 UNIQUE 约束一一对应） */
export function alertLedgerKey(entry: Pick<AnchorAlertLedgerEntryInput, 'kind' | 'priority' | 'department' | 'windowStart' | 'windowHours'>): string {
  return `${entry.kind}|${entry.priority}|${entry.department}|${entry.windowStart}|${entry.windowHours}`;
}

/** 科室归一：空串与医院级占位统一成 '-', 其余去空白 */
export function normalizeLedgerDepartment(value: string | null | undefined): string {
  const dept = (value ?? '').trim();
  return dept === '' ? LEDGER_HOSPITAL_DEPARTMENT : dept;
}

/**
 * 把告警快照折算成台账条目（纯函数，便于单测与「视图/快照一致」校验）：
 *  - SLA_OVERDUE：按「科室 × 优先级」逐条计数（科室为空的归到医院级 '-'）；
 *    同时产出一行医院级汇总（department='-'）便于院级台账检索；
 *  - P0_BACKLOG：医院级一行（快照只给全院 P0 未关闭积压总量）。
 *  - 只对「触发数 > 0」的桶产出台账，避免空告警刷行。
 *  - 输出按键去重合并：无科室归属的超期行折算出的桶 key 与医院级汇总行 key 相同，
 *    必须合并成一行（否则同一窗口会写出重复 key，撞 390 的 UNIQUE 约束）。
 */
export function buildAlertLedgerEntries(
  snapshot: AnchorAlertSnapshot,
  now: Date = new Date(),
  windowHours: number = DEFAULT_ALERT_WINDOW_HOURS,
): AnchorAlertLedgerEntryInput[] {
  const hours = normalizeAlertWindowHours(windowHours);
  const windowStart = alertWindowStart(now, hours).toISOString();
  const detectedAt = now.toISOString();
  const byKey = new Map<string, AnchorAlertLedgerEntryInput>();

  /** 同键合并：两个数据源描述的是同一批行，计数取最大值（相加会重复计数），样本并集截断，探测时间取最大 */
  const merge = (entry: AnchorAlertLedgerEntryInput): void => {
    const key = alertLedgerKey(entry);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, entry);
      return;
    }
    existing.triggerCount = Math.max(existing.triggerCount, entry.triggerCount);
    const merged = [...new Set([...existing.sampleIds, ...entry.sampleIds])].slice(0, 20);
    existing.sampleIds = merged;
    if (entry.lastDetectedAt > existing.lastDetectedAt) existing.lastDetectedAt = entry.lastDetectedAt;
  };

  const byDeptPriority = new Map<string, { priority: AnchorReviewPriority; department: string; ids: string[] }>();
  for (const overdue of snapshot.slaOverdue) {
    const department = normalizeLedgerDepartment(overdue.department);
    const key = `${department}|${overdue.priority}`;
    const bucket = byDeptPriority.get(key);
    if (bucket) bucket.ids.push(overdue.id);
    else byDeptPriority.set(key, { priority: overdue.priority, department, ids: [overdue.id] });
  }
  for (const bucket of byDeptPriority.values()) {
    merge({
      kind: 'SLA_OVERDUE',
      priority: bucket.priority,
      department: bucket.department,
      windowStart,
      windowHours: hours,
      triggerCount: bucket.ids.length,
      sampleIds: bucket.ids.slice(0, 20),
      firstDetectedAt: detectedAt,
      lastDetectedAt: detectedAt,
    });
  }
  // 医院级汇总行（与科室行的数据来源完全一致，只是 department='-'）
  for (const priority of ['P0', 'P1', 'P2'] as const) {
    const count = snapshot.slaOverdueByPriority[priority] ?? 0;
    if (count <= 0) continue;
    merge({
      kind: 'SLA_OVERDUE',
      priority,
      department: LEDGER_HOSPITAL_DEPARTMENT,
      windowStart,
      windowHours: hours,
      triggerCount: count,
      sampleIds: snapshot.slaOverdue.filter((e) => e.priority === priority).map((e) => e.id).slice(0, 20),
      firstDetectedAt: detectedAt,
      lastDetectedAt: detectedAt,
    });
  }
  if (snapshot.p0Backlog > 0) {
    merge({
      kind: 'P0_BACKLOG',
      priority: 'P0',
      department: LEDGER_HOSPITAL_DEPARTMENT,
      windowStart,
      windowHours: hours,
      triggerCount: snapshot.p0Backlog,
      sampleIds: [],
      firstDetectedAt: detectedAt,
      lastDetectedAt: detectedAt,
    });
  }
  return [...byKey.values()];
}

/**
 * 动作是否被允许（纯函数，路由与仓库共用一处判断）：
 *   ACK       ← OPEN / ESCALATED（已经有动作记录的升级项可以再确认）
 *   ESCALATE  ← OPEN / ACKED / ESCALATED（升级后可继续升级，最多 5 级）
 *   RESOLVE   ← OPEN / ACKED / ESCALATED
 *   RESOLVED 之后不再接受动作（需要新扫描在同一窗口内重开）。
 */
export function isAlertActionAllowed(status: AnchorAlertLedgerStatus, action: AnchorAlertAction): boolean {
  if (status === 'RESOLVED') return false;
  if (action === 'ACK') return status === 'OPEN' || status === 'ESCALATED';
  return true;
}

/** 动作后的目标状态与升级级别（纯函数，与仓库 UPDATE 完全一致） */
export function alertActionOutcome(
  status: AnchorAlertLedgerStatus,
  escalationLevel: number,
  action: AnchorAlertAction,
): { status: AnchorAlertLedgerStatus; escalationLevel: number } {
  if (action === 'ACK') return { status: 'ACKED', escalationLevel };
  if (action === 'ESCALATE') return { status: 'ESCALATED', escalationLevel: Math.min(escalationLevel + 1, 5) };
  return { status: 'RESOLVED', escalationLevel };
}
