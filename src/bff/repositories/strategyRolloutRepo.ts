/**
 * 健澜科技 jlmedaios - S2 策略灰度 PostgreSQL Repository
 *
 * 实现 StrategyRolloutStore：
 *  - 版本表沿用 225-recommendation-strategy.sql；
 *  - 灰度状态存于 386-recommendation-strategy-rollout.sql 新增表；
 *  - 发布 / 灰度 / 转正 / 回滚在单事务内完成：
 *      版本插入 → active 唯一切换 → 灰度状态 upsert → audit.audit_logs 哈希链审计；
 *    任一步失败整体回滚，杜绝「版本切了审计没记」或「双 active」。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import type { DbExecutor } from '../../db/pool.js';
import { getDb } from '../../db/pool.js';
import { recordChainAudit } from '../../db/repositories/auditChainRepo.js';
import type {
  FeedbackCountRow,
  StrategyRolloutState,
  StrategyVersionRow,
} from '../aggregators/strategyRolloutAggregator';
import type {
  StrategyAuditEvent,
  StrategyCommitInput,
  StrategyRolloutStore,
} from '../services/strategyRolloutService';

/** iam.users.id 为 uuid；demo / SSO 用户降级为 nil uuid，身份明细仍在 actor_name / detail */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NIL_UUID = '00000000-0000-0000-0000-000000000000';

function actorUuid(id: string): string {
  const v = (id ?? '').trim();
  return UUID_RE.test(v) ? v : NIL_UUID;
}

/** DB 未知列安全转字符串：对象值直接降级为空，避免 "[object Object]" 进入业务数据 */
function asText(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (value instanceof Date) return value.toISOString();
  return fallback;
}

/** postgres.js 返回 snake_case；此处集中映射，避免上层感知列名 */
function mapVersion(row: Record<string, unknown>): StrategyVersionRow {
  const weights = row.weights_json;
  return {
    id: asText(row.id),
    strategyName: asText(row.strategy_name),
    targetRole: (row.target_role as string | null) ?? null,
    weights: weights && typeof weights === 'object' ? (weights as StrategyVersionRow['weights']) : {},
    version: Number(row.version ?? 0),
    active: Boolean(row.active),
    createdAt:
      row.created_at instanceof Date
        ? row.created_at.toISOString()
        : asText(row.created_at, new Date().toISOString()),
  };
}

function mapRollout(row: Record<string, unknown>): StrategyRolloutState {
  return {
    strategyName: asText(row.strategy_name),
    activeVersion: Number(row.active_version ?? 0),
    canaryVersion: row.canary_version === null || row.canary_version === undefined
      ? null
      : Number(row.canary_version),
    canaryBuckets: Number(row.canary_buckets ?? 0),
    salt: asText(row.salt, 'jl-s2-v1'),
    status: (row.status as StrategyRolloutState['status']) ?? 'stable',
    previousActiveVersion:
      row.previous_active_version === null || row.previous_active_version === undefined
        ? null
        : Number(row.previous_active_version),
    updatedAt:
      row.updated_at instanceof Date
        ? row.updated_at.toISOString()
        : asText(row.updated_at, new Date().toISOString()),
    updatedBy: (row.updated_by as string | null) ?? null,
  };
}

async function listVersionsImpl(
  db: DbExecutor,
  strategyName: string,
): Promise<StrategyVersionRow[]> {
  const rows = await db`
    SELECT id, strategy_name, target_role, weights_json, version, active, created_at
    FROM medmuse.recommendation_strategy
    WHERE strategy_name = ${strategyName}
    ORDER BY version DESC
  `;
  return (rows as Record<string, unknown>[]).map(mapVersion);
}

async function getRolloutImpl(
  db: DbExecutor,
  strategyName: string,
): Promise<StrategyRolloutState | null> {
  const rows = await db`
    SELECT strategy_name, active_version, canary_version, canary_buckets, salt,
           status, previous_active_version, updated_at, updated_by
    FROM medmuse.recommendation_strategy_rollout
    WHERE strategy_name = ${strategyName}
    LIMIT 1
  `;
  const row = (rows as Record<string, unknown>[])[0];
  return row ? mapRollout(row) : null;
}

/** 生产实现：所有方法均可传入 DbExecutor，便于事务内复用与单测注入 */
export const pgStrategyRolloutStore: StrategyRolloutStore = {
  listVersions: (strategyName) => listVersionsImpl(getDb(), strategyName),

  getRollout: (strategyName) => getRolloutImpl(getDb(), strategyName),

  async feedbackCounts(from, to): Promise<FeedbackCountRow[]> {
    const rows = await getDb()`
      SELECT suggestion_type AS "suggestionType",
             doctor_decision AS "doctorDecision",
             count(*)::int AS count
      FROM medmuse.ai_feedback_log
      WHERE created_at >= ${from}::timestamptz
        AND created_at < ${to}::timestamptz
      GROUP BY suggestion_type, doctor_decision
    `;
    return (rows as Record<string, unknown>[]).map((r) => ({
      suggestionType: (r.suggestionType as string | null) ?? null,
      doctorDecision: (r.doctorDecision as string | null) ?? null,
      count: Number(r.count ?? 0),
    }));
  },

  async commit(input: StrategyCommitInput): Promise<void> {
    await getDb().begin(async (tx: DbExecutor) => {
      if (input.insertVersion) {
        const v = input.insertVersion;
        await tx`
          INSERT INTO medmuse.recommendation_strategy
            (strategy_name, target_role, weights_json, version, active)
          VALUES (
            ${input.strategyName}, ${v.targetRole}, ${JSON.stringify(v.weights)}::jsonb,
            ${v.version}, false
          )
        `;
      }

      // 唯一索引 uq_recommendation_strategy_one_active 兜底；这里先清后置，
      // 事务提交前外部看不到中间态。
      await tx`
        UPDATE medmuse.recommendation_strategy
        SET active = false
        WHERE strategy_name = ${input.strategyName} AND active
      `;
      const activated = await tx`
        UPDATE medmuse.recommendation_strategy
        SET active = true
        WHERE strategy_name = ${input.strategyName} AND version = ${input.next.activeVersion}
        RETURNING version
      `;
      if (activated.length !== 1) {
        throw new Error(
          `[strategy-rollout] 目标版本 ${input.next.activeVersion} 不存在，事务回滚`,
        );
      }

      const next = input.next;
      await tx`
        INSERT INTO medmuse.recommendation_strategy_rollout (
          strategy_name, active_version, canary_version, canary_buckets,
          salt, status, previous_active_version, updated_at, updated_by
        ) VALUES (
          ${input.strategyName}, ${next.activeVersion}, ${next.canaryVersion},
          ${next.canaryBuckets}, ${next.salt}, ${next.status},
          ${next.previousActiveVersion}, now(), ${actorUuid(next.updatedBy ?? '')}::uuid
        )
        ON CONFLICT (strategy_name) DO UPDATE SET
          active_version = EXCLUDED.active_version,
          canary_version = EXCLUDED.canary_version,
          canary_buckets = EXCLUDED.canary_buckets,
          salt = EXCLUDED.salt,
          status = EXCLUDED.status,
          previous_active_version = EXCLUDED.previous_active_version,
          updated_at = now(),
          updated_by = EXCLUDED.updated_by
      `;

      const actor = input.audit.actor;
      await recordChainAudit(
        {
          actorId: actorUuid(actor.id),
          actorName: actor.name,
          actorRole: actor.roles.join(','),
          action: input.audit.action,
          resourceType: 'recommendation_strategy',
          resourceId: input.strategyName,
          result: 'success',
          riskLevel: 'medium',
          ip: actor.ip ?? null,
          userAgent: actor.userAgent ?? null,
          detail: {
            ...input.audit.detail,
            strategyName: input.strategyName,
            traceId: actor.traceId ?? null,
          },
        },
        tx,
      );
    });
  },

  async listAudit(strategyName, limit): Promise<StrategyAuditEvent[]> {
    const rows = await getDb()`
      SELECT seq::int AS seq, action, actor_name AS "actorName",
             result, detail, created_at AS "createdAt"
      FROM audit.audit_logs
      WHERE action LIKE 'strategy.%'
        AND detail->>'strategyName' = ${strategyName}
      ORDER BY seq DESC
      LIMIT ${limit}
    `;
    return (rows as Record<string, unknown>[]).map((r) => {
      const detail = r.detail;
      return {
        seq: Number(r.seq ?? 0),
        action: asText(r.action),
        actorName: (r.actorName as string | null) ?? null,
        result: asText(r.result),
        detail: detail && typeof detail === 'object'
          ? (detail as Record<string, unknown>)
          : {},
        createdAt:
          r.createdAt instanceof Date
            ? r.createdAt.toISOString()
            : asText(r.createdAt),
      };
    });
  },
};
