/**
 * 健澜科技 jlmedaios - S10 证据锚定缺口复核队列 Repository
 *
 * 与 `src/bff/agents/anchorReviewQueue.ts`（纯策略层）的分工：
 *   纯策略层算定「聚合键 / 优先级 / 允许的迁移」；本文件只负责落库、并发控制与审计。
 *
 * 并发与完整性（对应 DDL 388 头注释）：
 *   - 入队：`dedupe_key` 唯一约束 + ON CONFLICT DO UPDATE（累加次数、优先级只升不降、原因码并集），
 *     天然幂等；同一缺口反复命中不会产生新工单；
 *   - 认领/复核/关闭/释放/重开：行级乐观锁 `version`（必须带上读到的版本），并发认领必有一方失败；
 *     失败分类为 NOT_FOUND / CONFLICT（附当前状态），调用方刷新后重试；
 *   - 每次迁移都在**同一事务**内写 `medmuse.anchor_review_events`（append-only）与
 *     `audit.audit_logs` 哈希链（recordChainAudit），业务变更与审计同提交/同回滚；
 *   - 有界重试：仅对 40001（序列化失败）/ 40P01（死锁）/ 23505（入队唯一冲突）重试（≤3 次，指数退避）；
 *     状态机非法迁移与版本冲突**不重试**（重试只会掩盖并发真相）。
 *
 * 医疗安全：队列只记录缺口原因码、科室/条款定位与拒答快照，不落患者标识符；
 * 队列动作不改变任何医嘱、处方或质控结论。
 *
 * 实现取舍：五条迁移各自写**显式 SQL**（不用动态拼接 SET），列名常量、值参数化，
 * 既避免注入面，也让 SQL 可直接被 DBA 审阅。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import type postgres from 'postgres';

import {
  type AnchorCloseReason,
  type AnchorEnqueueSeed,
  type AnchorReviewEvent,
  type AnchorReviewOutcome,
  type AnchorReviewPriority,
  type AnchorReviewStatus,
  isCloseReasonConsistentWithOutcome,
  transitionStatus,
} from '../../bff/agents/anchorReviewQueue.js';
import { type DbExecutor,getDb } from '../pool.js';
import { recordChainAudit } from './auditChainRepo.js';

/** 队列行（camelCase 映射） */
export interface AnchorQueueItem {
  id: string;
  dedupeKey: string;
  fingerprint: string;
  department: string | null;
  priority: AnchorReviewPriority;
  status: AnchorReviewStatus;
  reasonCodes: string[];
  locators: unknown[];
  gapCount: number;
  refusalSnapshot: string | null;
  occurrenceCount: number;
  firstSeenAt: string;
  lastSeenAt: string;
  /**
   * 进入当前状态的时刻（S12-C1）：SLA 与滞留时长以它为准。
   * 列未迁移（<389）时退化为 null，读取方按 firstSeenAt 兜底。
   */
  statusSince: string | null;
  claimedBy: string | null;
  claimedAt: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  reviewOutcome: AnchorReviewOutcome | null;
  reviewNote: string | null;
  closedBy: string | null;
  closedAt: string | null;
  closeReason: AnchorCloseReason | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

/** 入队结果：inserted=false 表示命中去重键、累加了 occurrence_count */
export interface AnchorEnqueueResult {
  item: AnchorQueueItem;
  inserted: boolean;
}

export type AnchorQueueErrorCode = 'NOT_FOUND' | 'CONFLICT' | 'POLICY_VIOLATION' | 'OUTCOME_MISMATCH';

/** 队列领域错误：调用方按 code 决定提示刷新/回滚，不做静默重试 */
export class AnchorQueueError extends Error {
  readonly code: AnchorQueueErrorCode;
  readonly current?: Pick<AnchorQueueItem, 'id' | 'status' | 'version' | 'claimedBy'>;

  constructor(
    code: AnchorQueueErrorCode,
    message: string,
    current?: Pick<AnchorQueueItem, 'id' | 'status' | 'version' | 'claimedBy'>,
  ) {
    super(message);
    this.name = 'AnchorQueueError';
    this.code = code;
    this.current = current;
  }
}

const MAX_RETRY = 3;
const RETRYABLE_CODES = new Set(['40001', '40P01', '23505']);
const ACTION_PREFIX = 'anchor.review';

function iso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function mapRow(r: Record<string, unknown>): AnchorQueueItem {
  return {
    id: r.id as string,
    dedupeKey: r.dedupe_key as string,
    fingerprint: (r.fingerprint as string).trim(),
    department: (r.department as string | null) ?? null,
    priority: r.priority as AnchorReviewPriority,
    status: r.status as AnchorReviewStatus,
    reasonCodes: ((r.reason_codes as string[] | null) ?? []).slice(),
    locators: (r.locators as unknown[] | null) ?? [],
    gapCount: Number(r.gap_count ?? 0),
    refusalSnapshot: (r.refusal_snapshot as string | null) ?? null,
    occurrenceCount: Number(r.occurrence_count ?? 1),
    firstSeenAt: iso(r.first_seen_at),
    lastSeenAt: iso(r.last_seen_at),
    statusSince: r.status_since == null ? null : iso(r.status_since),
    claimedBy: (r.claimed_by as string | null) ?? null,
    claimedAt: r.claimed_at ? iso(r.claimed_at) : null,
    reviewedBy: (r.reviewed_by as string | null) ?? null,
    reviewedAt: r.reviewed_at ? iso(r.reviewed_at) : null,
    reviewOutcome: (r.review_outcome as AnchorReviewOutcome | null) ?? null,
    reviewNote: (r.review_note as string | null) ?? null,
    closedBy: (r.closed_by as string | null) ?? null,
    closedAt: r.closed_at ? iso(r.closed_at) : null,
    closeReason: (r.close_reason as AnchorCloseReason | null) ?? null,
    version: Number(r.version ?? 0),
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

/** 原因码编码：全部为大写标识符，逗号拼接后由 SQL 侧 string_to_array 还原，规避数组参数类型坑 */
function encodeCodes(codes: string[]): string {
  return codes
    .filter((c) => typeof c === 'string' && c.trim() !== '')
    .map((c) => c.trim())
    .join(',');
}

/** 有界重试：仅对可重试的数据库错误码 */
async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= MAX_RETRY; attempt += 1) {
    try {
      return await fn();
    } catch (e) {
      lastError = e;
      const code = (e as { code?: string }).code;
      if (!code || !RETRYABLE_CODES.has(code) || attempt === MAX_RETRY) throw e;
      await new Promise((resolve) => setTimeout(resolve, 20 * 2 ** (attempt - 1)));
    }
  }
  throw lastError;
}

/** 审计动作：与队列事件一一对应，便于按 action 精确检索 */
function auditActionFor(event: AnchorReviewEvent): string {
  return `${ACTION_PREFIX}.${event.toLowerCase()}`;
}

/** 读当前行并做「状态机合法性 + 版本」双重校验（在事务内执行） */
async function loadAndCheck(
  trx: DbExecutor,
  id: string,
  expectedVersion: number,
  event: Exclude<AnchorReviewEvent, 'ENQUEUED'>,
  context: { closeReason?: AnchorCloseReason } = {},
): Promise<AnchorQueueItem> {
  const rows = await trx`SELECT * FROM medmuse.anchor_review_queue WHERE id = ${id}`;
  if (rows.length === 0) throw new AnchorQueueError('NOT_FOUND', `队列项不存在：${id}`);
  const current = mapRow(rows[0]);

  // 先判版本：并发下「别人已经动过这行」应报 CONFLICT（提示刷新），而不是 POLICY_VIOLATION
  if (current.version !== expectedVersion) {
    throw new AnchorQueueError(
      'CONFLICT',
      `版本冲突：期望 ${expectedVersion}，当前 ${current.version}，请刷新后重试`,
      { id: current.id, status: current.status, version: current.version, claimedBy: current.claimedBy },
    );
  }
  // 再判状态机（纯策略层）：版本最新但迁移越级/跳步 → POLICY_VIOLATION
  try {
    transitionStatus(current.status, event, context);
  } catch (e) {
    throw new AnchorQueueError('POLICY_VIOLATION', (e as Error).message, {
      id: current.id,
      status: current.status,
      version: current.version,
      claimedBy: current.claimedBy,
    });
  }
  return current;
}

/** 迁移后置：事件留痕 + 哈希链审计（必须与业务 UPDATE 同一事务） */
async function afterTransition(
  trx: DbExecutor,
  item: AnchorQueueItem,
  event: AnchorReviewEvent,
  from: AnchorReviewStatus,
  actorId: string,
  note: string | null,
  payload: Record<string, unknown>,
): Promise<void> {
  await trx`
    INSERT INTO medmuse.anchor_review_events (queue_id, event, from_status, to_status, actor_id, note, payload)
    VALUES (
      ${item.id}, ${event}, ${from}, ${item.status}, ${actorId}, ${note},
      ${trx.json(payload as postgres.JSONValue)}
    )
  `;
  await recordChainAudit(
    {
      actorId,
      action: auditActionFor(event),
      resourceType: 'anchor_review_queue',
      resourceId: item.id,
      riskLevel: item.priority === 'P0' ? 'high' : 'medium',
      result: 'success',
      detail: {
        dedupeKey: item.dedupeKey,
        fingerprint: item.fingerprint,
        department: item.department,
        priority: item.priority,
        fromStatus: from,
        toStatus: item.status,
        version: item.version,
        ...payload,
      },
    },
    trx,
  );
}

/**
 * 入队（幂等）：同一 `dedupe_key` 只累加 occurrence_count 并刷新 last_seen_at，
 * 优先级只升不降（P0 一旦出现不会被 P1/P2 覆盖），原因码取并集。
 * 仅在**首次插入**时写一条审计；重复观测只累加计数，不制造审计噪声。
 */
export async function enqueueAnchorGap(
  seed: AnchorEnqueueSeed,
  actorId: string,
): Promise<AnchorEnqueueResult> {
  const exec = getDb();
  const codes = encodeCodes(seed.reasonCodes);
  return withRetry(async () =>
    exec.begin(async (trx) => {
      const rows = await trx`
        INSERT INTO medmuse.anchor_review_queue (
          dedupe_key, fingerprint, department, priority,
          reason_codes, locators, gap_count, refusal_snapshot
        ) VALUES (
          ${seed.dedupeKey}, ${seed.fingerprint}, ${seed.department}, ${seed.priority},
          COALESCE(string_to_array(NULLIF(${codes}, ''), ','), '{}'::text[]),
          ${trx.json(seed.locators as unknown as postgres.JSONValue)}, ${seed.gapCount}, ${seed.refusalSnapshot}
        )
        ON CONFLICT (dedupe_key) DO UPDATE SET
          occurrence_count = medmuse.anchor_review_queue.occurrence_count + 1,
          last_seen_at = now(),
          -- 文本序 P0 < P1 < P2，LEAST 即「只升不降」
          priority = LEAST(medmuse.anchor_review_queue.priority, EXCLUDED.priority),
          reason_codes = ARRAY(
            SELECT DISTINCT unnest(
              medmuse.anchor_review_queue.reason_codes
              || COALESCE(string_to_array(NULLIF(${codes}, ''), ','), '{}'::text[])
            )
          ),
          locators = EXCLUDED.locators,
          gap_count = GREATEST(medmuse.anchor_review_queue.gap_count, EXCLUDED.gap_count),
          refusal_snapshot = COALESCE(EXCLUDED.refusal_snapshot, medmuse.anchor_review_queue.refusal_snapshot),
          updated_at = now()
        RETURNING *
      `;
      const item = mapRow(rows[0]);
      // occurrence_count === 1 才可能是插入：唯一约束保证并发下也只有一个胜者
      const inserted = item.occurrenceCount === 1;
      if (inserted) {
        await afterTransition(trx, item, 'ENQUEUED', 'OPEN', actorId, '缺口入队', {
          dedupeKey: item.dedupeKey,
          fingerprint: item.fingerprint,
          department: item.department,
          priority: item.priority,
          reasonCodes: item.reasonCodes,
          gapCount: item.gapCount,
        });
      }
      return { item, inserted };
    }),
  );
}

/** 队列查询：按状态/优先级/科室过滤，排序与取件一致（P0 先、同级最早先到） */
export async function listAnchorQueue(
  filters: {
    status?: AnchorReviewStatus;
    priority?: AnchorReviewPriority;
    department?: string;
    limit?: number;
  } = {},
): Promise<AnchorQueueItem[]> {
  const exec = getDb();
  const limit = Math.min(Math.max(filters.limit ?? 50, 1), 200);
  const status = filters.status ?? null;
  const priority = filters.priority ?? null;
  const department = filters.department ?? null;
  const rows = await exec`
    SELECT * FROM medmuse.anchor_review_queue
    WHERE (${status}::text IS NULL OR status = ${status})
      AND (${priority}::text IS NULL OR priority = ${priority})
      AND (${department}::text IS NULL OR department = ${department})
    ORDER BY priority ASC, first_seen_at ASC, id
    LIMIT ${limit}
  `;
  return (rows as Record<string, unknown>[]).map(mapRow);
}

/**
 * 批量取件：`FOR UPDATE SKIP LOCKED` + 排序，供多工人并行认领不撞行。
 * 返回认领后的行（已置 CLAIMED），每条都留痕 + 审计（同一事务）。
 */
export async function claimNextAnchorItems(
  actorId: string,
  limit = 5,
  scope: { department?: string } = {},
): Promise<AnchorQueueItem[]> {
  const exec = getDb();
  const n = Math.min(Math.max(limit, 1), 50);
  const trimmed = scope.department?.trim();
  const department = trimmed === undefined || trimmed === '' ? null : trimmed;
  return withRetry(async () =>
    exec.begin(async (trx) => {
      const rows = await trx`
        WITH picked AS (
          SELECT id FROM medmuse.anchor_review_queue
          WHERE status = 'OPEN'
            AND (${department}::text IS NULL OR department = ${department}::text)
          ORDER BY priority ASC, first_seen_at ASC
          LIMIT ${n}
          FOR UPDATE SKIP LOCKED
        )
        UPDATE medmuse.anchor_review_queue q
        SET status = 'CLAIMED', claimed_by = ${actorId}, claimed_at = now(),
            status_since = now(), version = q.version + 1, updated_at = now()
        FROM picked
        WHERE q.id = picked.id AND q.status = 'OPEN'
        RETURNING q.*
      `;
      const items = (rows as Record<string, unknown>[]).map(mapRow);
      for (const item of items) {
        await afterTransition(trx, item, 'CLAIMED', 'OPEN', actorId, null, { batch: true });
      }
      return items;
    }),
  );
}

/** 认领（OPEN → CLAIMED）：并发下只有一方成功，另一方 CONFLICT */
export async function claimAnchorItem(
  id: string,
  actorId: string,
  expectedVersion: number,
  note: string | null = null,
): Promise<AnchorQueueItem> {
  const exec = getDb();
  return withRetry(async () =>
    exec.begin(async (trx) => {
      const current = await loadAndCheck(trx, id, expectedVersion, 'CLAIMED');
      const updated = await trx`
        UPDATE medmuse.anchor_review_queue
        SET status = 'CLAIMED', claimed_by = ${actorId}, claimed_at = now(),
            status_since = now(), version = version + 1, updated_at = now()
        WHERE id = ${id} AND version = ${expectedVersion} AND status = 'OPEN'
        RETURNING *
      `;
      if (updated.length === 0) await classifyConflict(trx, id);
      const item = mapRow(updated[0]);
      await afterTransition(trx, item, 'CLAIMED', current.status, actorId, note, {
        claimedBy: actorId,
      });
      return item;
    }),
  );
}

/** 释放（CLAIMED → OPEN）：认领人放弃，回到待办 */
export async function releaseAnchorItem(
  id: string,
  actorId: string,
  expectedVersion: number,
  note: string | null = null,
): Promise<AnchorQueueItem> {
  const exec = getDb();
  return withRetry(async () =>
    exec.begin(async (trx) => {
      const current = await loadAndCheck(trx, id, expectedVersion, 'RELEASED');
      const updated = await trx`
        UPDATE medmuse.anchor_review_queue
        SET status = 'OPEN', claimed_by = null, claimed_at = null,
            status_since = now(), version = version + 1, updated_at = now()
        WHERE id = ${id} AND version = ${expectedVersion} AND status = 'CLAIMED'
        RETURNING *
      `;
      if (updated.length === 0) await classifyConflict(trx, id);
      const item = mapRow(updated[0]);
      await afterTransition(trx, item, 'RELEASED', current.status, actorId, note, {
        releasedBy: actorId,
      });
      return item;
    }),
  );
}

/** 复核（CLAIMED → REVIEWED）：必须给结论与说明 */
export async function reviewAnchorItem(
  id: string,
  actorId: string,
  expectedVersion: number,
  outcome: AnchorReviewOutcome,
  note: string,
): Promise<AnchorQueueItem> {
  const trimmed = (note ?? '').trim();
  if (trimmed === '') {
    throw new AnchorQueueError('POLICY_VIOLATION', '复核必须写明依据与结论说明（note 不得为空）');
  }
  const exec = getDb();
  return withRetry(async () =>
    exec.begin(async (trx) => {
      const current = await loadAndCheck(trx, id, expectedVersion, 'REVIEWED');
      const updated = await trx`
        UPDATE medmuse.anchor_review_queue
        SET status = 'REVIEWED', reviewed_by = ${actorId}, reviewed_at = now(),
            review_outcome = ${outcome}, review_note = ${trimmed},
            status_since = now(), version = version + 1, updated_at = now()
        WHERE id = ${id} AND version = ${expectedVersion} AND status = 'CLAIMED'
        RETURNING *
      `;
      if (updated.length === 0) await classifyConflict(trx, id);
      const item = mapRow(updated[0]);
      await afterTransition(trx, item, 'REVIEWED', current.status, actorId, trimmed, {
        outcome,
      });
      return item;
    }),
  );
}

/** 关闭（REVIEWED → CLOSED，或 OPEN → CLOSED 仅限 DUP/SUPERSEDED）：结论与关闭原因须语义一致 */
export async function closeAnchorItem(
  id: string,
  actorId: string,
  expectedVersion: number,
  closeReason: AnchorCloseReason,
  note: string | null = null,
): Promise<AnchorQueueItem> {
  const exec = getDb();
  return withRetry(async () =>
    exec.begin(async (trx) => {
      const rows = await trx`SELECT * FROM medmuse.anchor_review_queue WHERE id = ${id}`;
      if (rows.length === 0) throw new AnchorQueueError('NOT_FOUND', `队列项不存在：${id}`);
      const current = mapRow(rows[0]);
      if (
        current.status === 'REVIEWED'
        && current.reviewOutcome !== null
        && !isCloseReasonConsistentWithOutcome(current.reviewOutcome, closeReason)
      ) {
        throw new AnchorQueueError(
          'OUTCOME_MISMATCH',
          `关闭原因 ${closeReason} 与复核结论 ${current.reviewOutcome} 不一致`,
          { id: current.id, status: current.status, version: current.version, claimedBy: current.claimedBy },
        );
      }
      const checked = await loadAndCheck(trx, id, expectedVersion, 'CLOSED', { closeReason });
      const updated = await trx`
        UPDATE medmuse.anchor_review_queue
        SET status = 'CLOSED', closed_by = ${actorId}, closed_at = now(), close_reason = ${closeReason},
            status_since = now(), version = version + 1, updated_at = now()
        WHERE id = ${id} AND version = ${expectedVersion} AND status = ${checked.status}
        RETURNING *
      `;
      if (updated.length === 0) await classifyConflict(trx, id);
      const item = mapRow(updated[0]);
      await afterTransition(trx, item, 'CLOSED', checked.status, actorId, note, { closeReason });
      return item;
    }),
  );
}

/** 重开（REVIEWED → OPEN）：复核发现整改不到位，退回待办 */
export async function reopenAnchorItem(
  id: string,
  actorId: string,
  expectedVersion: number,
  note: string,
): Promise<AnchorQueueItem> {
  const trimmed = (note ?? '').trim();
  if (trimmed === '') {
    throw new AnchorQueueError('POLICY_VIOLATION', '重开必须写明理由（note 不得为空）');
  }
  const exec = getDb();
  return withRetry(async () =>
    exec.begin(async (trx) => {
      const current = await loadAndCheck(trx, id, expectedVersion, 'REOPENED');
      const updated = await trx`
        UPDATE medmuse.anchor_review_queue
        SET status = 'OPEN', claimed_by = null, claimed_at = null,
            reviewed_by = null, reviewed_at = null, review_outcome = null, review_note = null,
            status_since = now(), version = version + 1, updated_at = now()
        WHERE id = ${id} AND version = ${expectedVersion} AND status = 'REVIEWED'
        RETURNING *
      `;
      if (updated.length === 0) await classifyConflict(trx, id);
      const item = mapRow(updated[0]);
      await afterTransition(trx, item, 'REOPENED', current.status, actorId, trimmed, {
        reopenedBy: actorId,
      });
      return item;
    }),
  );
}

/** UPDATE 命中 0 行时：重读当前行给出准确的 CONFLICT / NOT_FOUND（不静默重试） */
async function classifyConflict(trx: DbExecutor, id: string): Promise<never> {
  const rows = await trx`SELECT * FROM medmuse.anchor_review_queue WHERE id = ${id}`;
  if (rows.length === 0) throw new AnchorQueueError('NOT_FOUND', `队列项不存在：${id}`);
  const current = mapRow(rows[0]);
  throw new AnchorQueueError(
    'CONFLICT',
    `队列项状态已变更（当前 status=${current.status} version=${current.version} claimedBy=${current.claimedBy ?? '-'}），请刷新后重试`,
    { id: current.id, status: current.status, version: current.version, claimedBy: current.claimedBy },
  );
}

/** 供测试与巡检脚本使用：表是否已迁移 */
export async function anchorQueueTableReady(): Promise<boolean> {
  const rows = await getDb()`SELECT to_regclass('medmuse.anchor_review_queue') AS t`;
  const row = rows[0] as { t: string | null } | undefined;
  return Boolean(row && row.t !== null);
}

/** 队列项是否存在（测试清理用，不做业务判据） */
export async function countAnchorQueue(): Promise<number> {
  const rows = await getDb()`SELECT count(*)::int AS n FROM medmuse.anchor_review_queue`;
  return Number((rows[0] as { n: number }).n);
}

/* ------------------------------------------------------------------------- */
/* S11：分页查询 / 单条详情 / 事件回放 / 告警扫描取件                          */
/* ------------------------------------------------------------------------- */

/** 分页查询条件（page/pageSize 已由 anchorQueueQuery.parseAnchorQueueQuery 归一） */
export interface AnchorQueuePageFilters {
  status?: AnchorReviewStatus;
  priority?: AnchorReviewPriority;
  department?: string;
  /** 只看未关闭且滞留超 SLA 阈值（阈值 P0 24h / P1 72h / P2 168h） */
  slaOverdue?: boolean;
  sort?: 'backlog' | 'recent';
  page: number;
  pageSize: number;
}

/** 分页结果：total 由库侧 COUNT 提供，前端不本地分页 */
export interface AnchorQueuePageResult {
  items: AnchorQueueItem[];
  total: number;
}

/**
 * SLA 阈值（写在上面的 SQL 里）：P0 24h / P1 72h / P2 168h，
 * 与 `anchorQueueQuery.slaHoursForPriority` 逐项对齐，由单测比对边界。
 */

/**
 * 分页查询队列。
 *
 * 排序口径必须与 `anchorQueueQuery.compareBacklogOrder` / `compareRecentOrder` 一致：
 *   - backlog：`priority ASC, first_seen_at ASC, id ASC`
 *   - recent：`last_seen_at DESC, id ASC`
 * 两条 ORDER BY 都是静态 SQL 常量（不拼接用户输入），LIMIT/OFFSET 走参数化。
 */
export async function pageAnchorQueue(
  filters: AnchorQueuePageFilters,
  now: Date = new Date(),
): Promise<AnchorQueuePageResult> {
  const exec = getDb();
  const status = filters.status ?? null;
  const priority = filters.priority ?? null;
  const department = filters.department ?? null;
  const slaOverdue = filters.slaOverdue === true;
  const nowIso = now.toISOString();
  const limit = filters.pageSize;
  const offset = (filters.page - 1) * filters.pageSize;

  const where = exec`
    WHERE (${status}::text IS NULL OR status = ${status}::text)
      AND (${priority}::text IS NULL OR priority = ${priority}::text)
      AND (${department}::text IS NULL OR department = ${department}::text)
      AND (
        ${slaOverdue}::boolean IS FALSE
        OR (
          status <> 'CLOSED'
          AND status_since < ${nowIso}::timestamptz - (
            CASE priority
              WHEN 'P0' THEN interval '24 hours'
              WHEN 'P1' THEN interval '72 hours'
              ELSE interval '168 hours'
            END
          )
        )
      )
  `;

  // 同一只读事务内取 COUNT 与数据页，避免两个快照对不上（并发入队/关闭时 total 抖动）
  return exec.begin('read only', async (trx) => {
    const countRows = await trx`SELECT count(*)::int AS n FROM medmuse.anchor_review_queue ${where}`;
    const total = Number((countRows[0] as { n: number }).n);
    // 两条 ORDER BY 都是静态 SQL（不拼接用户输入），分支只决定用哪一条
    const rows =
      filters.sort === 'recent'
        ? await trx`
            SELECT * FROM medmuse.anchor_review_queue
            ${where}
            ORDER BY last_seen_at DESC, id ASC
            LIMIT ${limit} OFFSET ${offset}
          `
        : await trx`
            SELECT * FROM medmuse.anchor_review_queue
            ${where}
            ORDER BY priority ASC, first_seen_at ASC, id ASC
            LIMIT ${limit} OFFSET ${offset}
          `;
    return { items: (rows as Record<string, unknown>[]).map(mapRow), total };
  });
}

/** 单条详情（不含事件）；不存在返回 null，由路由层转 404 */
export async function getAnchorQueueItem(id: string): Promise<AnchorQueueItem | null> {
  const rows = await getDb()`SELECT * FROM medmuse.anchor_review_queue WHERE id = ${id}`;
  return rows.length === 0 ? null : mapRow(rows[0]);
}

/** 事件行（append-only 迁移留痕） */
export interface AnchorQueueEventRow {
  seq: string;
  event: AnchorReviewEvent;
  fromStatus: AnchorReviewStatus | null;
  toStatus: AnchorReviewStatus;
  actorId: string;
  note: string | null;
  payload: Record<string, unknown>;
  at: string;
}

/** 事件回放：按 seq 升序，limit 上限 200 */
export async function listAnchorQueueEvents(queueId: string, limit = 50): Promise<AnchorQueueEventRow[]> {
  const n = Math.min(Math.max(limit, 1), 200);
  const rows = await getDb()`
    SELECT seq, event, from_status, to_status, actor_id, note, payload, at
    FROM medmuse.anchor_review_events
    WHERE queue_id = ${queueId}::uuid
    ORDER BY seq ASC
    LIMIT ${n}
  `;
  return (rows as Record<string, unknown>[]).map((r) => ({
    seq: String(r.seq),
    event: r.event as AnchorReviewEvent,
    fromStatus: (r.from_status as AnchorReviewStatus | null) ?? null,
    toStatus: r.to_status as AnchorReviewStatus,
    actorId: r.actor_id as string,
    note: (r.note as string | null) ?? null,
    payload: (r.payload as Record<string, unknown> | null) ?? {},
    at: iso(r.at),
  }));
}

/**
 * 告警扫描取件：未关闭项按 backlog 排序取前 N（上限 500，避免一次拉全表）。
 * 返回 truncated 标记——真被截断时调用方必须把计数表述为「≥」，不得当成精确总量。
 */
export async function listAnchorQueueForAlerts(
  limit = 500,
): Promise<{ items: AnchorQueueItem[]; truncated: boolean }> {
  const exec = getDb();
  const n = Math.min(Math.max(limit, 1), 500);
  return exec.begin('read only', async (trx) => {
    const countRows = await trx`
      SELECT count(*)::int AS n FROM medmuse.anchor_review_queue WHERE status <> 'CLOSED'
    `;
    const openTotal = Number((countRows[0] as { n: number }).n);
    const rows = await trx`
      SELECT * FROM medmuse.anchor_review_queue
      WHERE status <> 'CLOSED'
      ORDER BY priority ASC, first_seen_at ASC, id ASC
      LIMIT ${n}
    `;
    return {
      items: (rows as Record<string, unknown>[]).map(mapRow),
      truncated: openTotal > n,
    };
  });
}

