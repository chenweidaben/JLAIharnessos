/**
 * 健澜科技 jlmedaios - S12 C3 告警留痕台账仓库
 *
 * 表：`medmuse.anchor_alert_ledger`（见 deploy/postgres/init/390-anchor-alert-ledger.sql）
 *
 * 契约：
 *  - 幂等：同 (kind,priority,department,window_start,window_hours) 重复扫描只累加 detections /
 *    trigger_count / sample_ids，不新增行；窗口内已被 RESOLVED 的告警再次命中会「重开」为 OPEN；
 *  - 动作：ACK / ESCALATE / RESOLVE 必须带 version（行级乐观锁），越级/终态后动作 → Conflict/POLICY；
 *  - **不写审计链**：本仓库不调用 recordChainAudit，也不触碰 audit.*；审计挂钩待
 *    「审计链 seq1647 备份授权」拍板后再接。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import {
  alertActionOutcome,
  type AnchorAlertAction,
  type AnchorAlertKind,
  type AnchorAlertLedgerEntryInput,
  type AnchorAlertLedgerRow,
  type AnchorAlertLedgerStatus,
  isAlertActionAllowed,
} from '../../bff/agents/anchorAlertLedger.js';
import { getDb } from '../pool.js';

export class AnchorAlertLedgerError extends Error {
  readonly code: 'NOT_FOUND' | 'CONFLICT' | 'POLICY_VIOLATION' | 'TABLE_MISSING';

  constructor(code: AnchorAlertLedgerError['code'], message: string) {
    super(message);
    this.name = 'AnchorAlertLedgerError';
    this.code = code;
  }
}

function iso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function mapRow(r: Record<string, unknown>): AnchorAlertLedgerRow {
  return {
    id: r.id as string,
    kind: r.kind as AnchorAlertKind,
    priority: r.priority as AnchorAlertLedgerRow['priority'],
    department: (r.department as string) ?? '-',
    windowStart: iso(r.window_start),
    windowHours: Number(r.window_hours ?? 24),
    triggerCount: Number(r.trigger_count ?? 0),
    sampleIds: ((r.sample_ids as string[] | null) ?? []).slice(),
    status: r.status as AnchorAlertLedgerStatus,
    escalationLevel: Number(r.escalation_level ?? 0),
    detections: Number(r.detections ?? 1),
    firstDetectedAt: iso(r.first_detected_at),
    lastDetectedAt: iso(r.last_detected_at),
    ackedBy: (r.acked_by as string | null) ?? null,
    ackedAt: r.acked_at == null ? null : iso(r.acked_at),
    resolvedBy: (r.resolved_by as string | null) ?? null,
    resolvedAt: r.resolved_at == null ? null : iso(r.resolved_at),
    note: (r.note as string | null) ?? null,
    version: Number(r.version ?? 0),
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

/** 台账表是否已迁移（缺表时路由返回 503，而不是 500 泄漏 SQL 错误） */
export async function anchorAlertLedgerReady(): Promise<boolean> {
  const rows = await getDb()`SELECT to_regclass('medmuse.anchor_alert_ledger') AS t`;
  const row = rows[0] as { t: string | null } | undefined;
  return Boolean(row && row.t !== null);
}

/**
 * 批量 upsert 台账条目（单事务，要么全写要么全不写）。
 * ON CONFLICT 语义：
 *  - trigger_count 取 GREATEST(旧值, 新值)：窗口内命中变多时更新，变少时保留峰值（异常抖动不掩盖峰值）；
 *  - sample_ids 取并集（保留最近一次的前 20 个 id 作为新样本）；
 *  - detections = detections + 1；last_detected_at = 新时刻；
 *  - RESOLVED 的行被同窗口再次命中 → 回到 OPEN（说明该窗口内告警并未真正消除）。
 */
export async function recordAnchorAlertLedger(
  entries: readonly AnchorAlertLedgerEntryInput[],
): Promise<AnchorAlertLedgerRow[]> {
  if (entries.length === 0) return [];
  const db = getDb();
  return db.begin(async (trx) => {
    const out: AnchorAlertLedgerRow[] = [];
    for (const entry of entries) {
      const rows = await trx`
        INSERT INTO medmuse.anchor_alert_ledger (
          kind, priority, department, window_start, window_hours,
          trigger_count, sample_ids, first_detected_at, last_detected_at
        ) VALUES (
          ${entry.kind}, ${entry.priority}, ${entry.department}, ${entry.windowStart}::timestamptz, ${entry.windowHours},
          ${entry.triggerCount}, ${trx.array(entry.sampleIds)}::text[],
          ${entry.firstDetectedAt}::timestamptz, ${entry.lastDetectedAt}::timestamptz
        )
        ON CONFLICT (kind, priority, department, window_start, window_hours) DO UPDATE SET
          trigger_count = GREATEST(medmuse.anchor_alert_ledger.trigger_count, EXCLUDED.trigger_count),
          sample_ids = EXCLUDED.sample_ids,
          detections = medmuse.anchor_alert_ledger.detections + 1,
          last_detected_at = EXCLUDED.last_detected_at,
          status = CASE WHEN medmuse.anchor_alert_ledger.status = 'RESOLVED' THEN 'OPEN'
                        ELSE medmuse.anchor_alert_ledger.status END,
          resolved_by = CASE WHEN medmuse.anchor_alert_ledger.status = 'RESOLVED' THEN NULL
                             ELSE medmuse.anchor_alert_ledger.resolved_by END,
          resolved_at = CASE WHEN medmuse.anchor_alert_ledger.status = 'RESOLVED' THEN NULL
                             ELSE medmuse.anchor_alert_ledger.resolved_at END,
          version = medmuse.anchor_alert_ledger.version + 1
        RETURNING *
      `;
      out.push(mapRow(rows[0]));
    }
    return out;
  });
}

/** 台账检索：按窗口时间倒序；status/kind/department 可选精确过滤 */
export async function listAnchorAlertLedger(options: {
  from?: string;
  to?: string;
  status?: AnchorAlertLedgerStatus;
  kind?: AnchorAlertKind;
  department?: string | null;
  limit?: number;
} = {}): Promise<AnchorAlertLedgerRow[]> {
  const db = getDb();
  const limit = Math.min(Math.max(options.limit ?? 20, 1), 200);
  const status = options.status ?? null;
  const kind = options.kind ?? null;
  const department = options.department == null || options.department.trim() === ''
    ? null
    : options.department.trim();
  const to = options.to ?? null;
  const from = options.from ?? null;
  const rows = await db`
    SELECT *
    FROM medmuse.anchor_alert_ledger
    WHERE (${from}::timestamptz IS NULL OR window_start >= ${from}::timestamptz)
      AND (${to}::timestamptz IS NULL OR window_start <= ${to}::timestamptz)
      AND (${status}::text IS NULL OR status = ${status}::text)
      AND (${kind}::text IS NULL OR kind = ${kind}::text)
      AND (${department}::text IS NULL OR department = ${department}::text)
    ORDER BY window_start DESC, kind ASC, department ASC,
      CASE priority WHEN 'P0' THEN 0 WHEN 'P1' THEN 1 WHEN 'P2' THEN 2 ELSE 3 END
    LIMIT ${limit}
  `;
  return rows.map(mapRow);
}

/**
 * 台账动作（ACK / ESCALATE / RESOLVE）：在同一事务内读当前状态 → 校验状态机 → 带 version 条件更新。
 * 版本不符抛 CONFLICT（调用方提示刷新）；状态机不允许抛 POLICY_VIOLATION。
 */
export async function actOnAnchorAlertLedger(
  id: string,
  actorId: string,
  expectedVersion: number,
  action: AnchorAlertAction,
  note: string | null = null,
): Promise<AnchorAlertLedgerRow> {
  const db = getDb();
  return db.begin(async (trx) => {
    const rows = await trx`SELECT * FROM medmuse.anchor_alert_ledger WHERE id = ${id}::uuid`;
    if (rows.length === 0) throw new AnchorAlertLedgerError('NOT_FOUND', `告警台账项不存在：${id}`);
    const current = mapRow(rows[0]);
    if (!isAlertActionAllowed(current.status, action)) {
      throw new AnchorAlertLedgerError(
        'POLICY_VIOLATION',
        `台账项当前状态 ${current.status} 不允许动作 ${action}（RESOLVED 需等下一窗口扫描重开）`,
      );
    }
    const outcome = alertActionOutcome(current.status, current.escalationLevel, action);
    const trimmed = (note ?? '').trim();
    const noteValue = trimmed === '' ? current.note : trimmed;
    const updated = await trx`
      UPDATE medmuse.anchor_alert_ledger
      SET status = ${outcome.status},
          escalation_level = ${outcome.escalationLevel},
          acked_by = CASE WHEN ${action} = 'ACK' THEN ${actorId} ELSE acked_by END,
          acked_at = CASE WHEN ${action} = 'ACK' THEN now() ELSE acked_at END,
          resolved_by = CASE WHEN ${action} = 'RESOLVE' THEN ${actorId} ELSE resolved_by END,
          resolved_at = CASE WHEN ${action} = 'RESOLVE' THEN now() ELSE resolved_at END,
          note = ${noteValue},
          version = version + 1
      WHERE id = ${id}::uuid AND version = ${expectedVersion}
      RETURNING *
    `;
    if (updated.length === 0) {
      throw new AnchorAlertLedgerError('CONFLICT', `台账项版本已变更（当前 version=${current.version}），请刷新后重试`);
    }
    return mapRow(updated[0]);
  });
}
