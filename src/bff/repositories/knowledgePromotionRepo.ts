/**
 * 健澜科技 jlmedaios - S3 知识晋升 PostgreSQL Repository
 *
 * 实现 KnowledgePromotionStore：
 *  - 科室层读：medmuse.dept_knowledge（387 迁移增补 source_role / is_lesson /
 *    origin_entry_id / author_id）；
 *  - 医院层读写：medmuse.hospital_knowledge（按标题唯一，同名合并）；
 *  - 留痕：medmuse.knowledge_promotion_lineage（append-only）；
 *  - 审计：audit.audit_logs 哈希链，与业务同事务提交。
 *
 * 一致性口径：
 *  - 「晋升 + 留痕 + 审计」在同一事务内完成，任一步失败整体回滚；
 *  - 合并成功率按使用次数加权、教训取或，与纯函数 mergeHospitalEntry 同口径；
 *  - 医院层不写个人标识符（作者仅存科室层）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import type { DbExecutor } from '../../db/pool.js';
import { getDb } from '../../db/pool.js';
import { recordChainAudit } from '../../db/repositories/auditChainRepo.js';
import {
  type DeptKnowledgeSource,
  type HospitalKnowledgeRow,
  type LineageTraceItem,
  normalizeKnowledgeRole,
  type PromotionSummary,
} from '../aggregators/knowledgePromotionAggregator';
import type {
  KnowledgePromotionStore,
  PromotionCommit,
} from '../services/knowledgePromotionService';

/** iam.users.id 为 uuid；demo / SSO 用户降级为 nil uuid，身份明细仍在 detail */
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

function mapDeptRow(row: Record<string, unknown>): DeptKnowledgeSource {
  return {
    id: asText(row.id),
    deptCode: asText(row.dept_code),
    knowledgeType: asText(row.knowledge_type, 'pathway') as DeptKnowledgeSource['knowledgeType'],
    title: asText(row.title),
    content: asText(row.content),
    sourceRole: normalizeKnowledgeRole(asText(row.source_role) || 'doctor'),
    isLesson: Boolean(row.is_lesson),
    successRate: Number(row.success_rate ?? 0),
    usageCount: Number(row.usage_count ?? 0),
    originEntryId: row.origin_entry_id ? asText(row.origin_entry_id) : null,
    authorId: row.author_id ? asText(row.author_id) : null,
    updatedAt: asText(row.updated_at),
  };
}

function mapHospitalRow(row: Record<string, unknown>): HospitalKnowledgeRow {
  return {
    id: asText(row.id),
    title: asText(row.title),
    content: asText(row.content),
    knowledgeType: asText(row.knowledge_type, 'pathway') as HospitalKnowledgeRow['knowledgeType'],
    sourceRole: normalizeKnowledgeRole(asText(row.source_role) || 'doctor'),
    isLesson: Boolean(row.is_lesson),
    priority: Number(row.priority ?? 2),
    successRate: Number(row.success_rate ?? 0),
    usageCount: Number(row.usage_count ?? 0),
    sourceDeptCode: row.source_dept_code ? asText(row.source_dept_code) : null,
    sourceEntryId: row.source_entry_id ? asText(row.source_entry_id) : null,
    promotedAt: asText(row.promoted_at),
  };
}

/** 医院层 upsert 入参 */
interface HospitalUpsertInput {
  title: string;
  content: string;
  knowledgeType: string;
  sourceRole: string;
  isLesson: boolean;
  priority: number;
  successRate: number;
  usageCount: number;
  sourceDeptCode: string | null;
  sourceEntryId: string | null;
  promotedBy: string;
}

/**
 * upsertHospitalKnowledge：写入 / 合并一条医院层知识。
 *
 * 合并口径与纯函数 mergeHospitalEntry 一致：
 *  - 使用次数累加；
 *  - 成功率按使用次数加权；
 *  - 教训标记取或、优先级取较小值（1=教训，置顶）；
 *  - 正文保留成功率更高的一方。
 */
async function upsertHospitalKnowledge(
  tx: DbExecutor,
  input: HospitalUpsertInput,
): Promise<string> {
  const rows = await tx`
    INSERT INTO medmuse.hospital_knowledge (
      title, content, knowledge_type, source_role, is_lesson, priority,
      success_rate, usage_count, source_dept_code, source_entry_id,
      promoted_by, promoted_at, updated_at
    ) VALUES (
      ${input.title},
      ${input.content},
      ${input.knowledgeType},
      ${input.sourceRole},
      ${input.isLesson},
      ${input.priority},
      ${input.successRate},
      ${input.usageCount},
      ${input.sourceDeptCode},
      ${input.sourceEntryId},
      ${input.promotedBy}::uuid,
      now(),
      now()
    )
    ON CONFLICT (title) DO UPDATE SET
      usage_count = medmuse.hospital_knowledge.usage_count + EXCLUDED.usage_count,
      success_rate = CASE
        WHEN (medmuse.hospital_knowledge.usage_count + EXCLUDED.usage_count) > 0
        THEN (
          medmuse.hospital_knowledge.success_rate * medmuse.hospital_knowledge.usage_count
          + EXCLUDED.success_rate * EXCLUDED.usage_count
        ) / (medmuse.hospital_knowledge.usage_count + EXCLUDED.usage_count)
        ELSE EXCLUDED.success_rate
      END,
      is_lesson = medmuse.hospital_knowledge.is_lesson OR EXCLUDED.is_lesson,
      priority = LEAST(medmuse.hospital_knowledge.priority, EXCLUDED.priority),
      content = CASE
        WHEN EXCLUDED.success_rate > medmuse.hospital_knowledge.success_rate
        THEN EXCLUDED.content
        ELSE medmuse.hospital_knowledge.content
      END,
      updated_at = now()
    RETURNING id
  `;
  return asText((rows[0] as Record<string, unknown>)?.id);
}

/** 生产实现：所有方法均可用 DbExecutor，便于事务内复用与单测注入 */
export const pgKnowledgePromotionStore: KnowledgePromotionStore = {
  async listDeptKnowledge(deptCode): Promise<DeptKnowledgeSource[]> {
    const rows = await getDb()`
      SELECT id, dept_code, knowledge_type, title, content, source_role,
             is_lesson, success_rate, usage_count, origin_entry_id, author_id, updated_at
      FROM medmuse.dept_knowledge
      WHERE dept_code = ${deptCode}
      ORDER BY is_lesson DESC, success_rate DESC, usage_count DESC
    `;
    return (rows as Record<string, unknown>[]).map(mapDeptRow);
  },

  async listHospitalKnowledge(): Promise<HospitalKnowledgeRow[]> {
    const rows = await getDb()`
      SELECT id, title, content, knowledge_type, source_role, is_lesson, priority,
             success_rate, usage_count, source_dept_code, source_entry_id, promoted_at
      FROM medmuse.hospital_knowledge
      ORDER BY priority, success_rate DESC, usage_count DESC
    `;
    return (rows as Record<string, unknown>[]).map(mapHospitalRow);
  },

  async listPromotedEntryIds(deptCode): Promise<Set<string>> {
    const rows = await getDb()`
      SELECT DISTINCT source_entry_id
      FROM medmuse.knowledge_promotion_lineage
      WHERE dept_code = ${deptCode}
        AND action IN ('promoted', 'merged')
    `;
    const ids = new Set<string>();
    for (const row of rows as Record<string, unknown>[]) {
      const id = asText(row.source_entry_id);
      if (id) ids.add(id);
    }
    return ids;
  },

  async commitPromotion(commit: PromotionCommit): Promise<PromotionSummary> {
    const { deptCode, accepted, plan, actor } = commit;
    const promoted = plan.counts.promoted;
    const merged = plan.counts.merged;
    const skipped = plan.counts.skipped;

    const summary = await getDb().begin(async (tx: DbExecutor) => {
      // 1) 医院层 upsert：逐条写入（同名自动合并），记录回填的条目 id
      const idByTitle = new Map<string, string>();
      for (const { item, source } of accepted) {
        const target = item.targetTitle ?? item.sourceTitle;
        const id = await upsertHospitalKnowledge(tx, {
          title: target,
          content: source.content,
          knowledgeType: source.knowledgeType,
          sourceRole: source.sourceRole,
          isLesson: source.isLesson,
          priority: source.isLesson ? 1 : 2,
          successRate: source.successRate,
          usageCount: source.usageCount,
          sourceDeptCode: source.deptCode,
          sourceEntryId: source.id,
          promotedBy: actorUuid(actor.id),
        });
        idByTitle.set(target, id);
      }

      // 2) 留痕：append-only，含被跳过的条目与原因，保证决策链完整
      for (const item of plan.items) {
        const target = item.targetTitle;
        const hospitalEntryId = target ? idByTitle.get(target) : undefined;
        await tx`
          INSERT INTO medmuse.knowledge_promotion_lineage (
            dept_code, source_tier, source_entry_id, source_title,
            hospital_entry_id, hospital_title, action,
            actor_id, actor_role, note, promoted_at, detail
          ) VALUES (
            ${deptCode}, 'dept', ${item.sourceEntryId}::uuid, ${item.sourceTitle},
            ${hospitalEntryId ?? null}::uuid,
            ${target ?? ''}, ${item.action},
            ${actorUuid(actor.id)}::uuid, ${actor.roles.join(',') || null},
            ${typeof commit.note === 'string' ? commit.note.slice(0, 200) : null},
            now(), ${tx.json({
              reason: item.reason,
              isLesson: item.isLesson,
              sourceRole: item.sourceRole,
              usageCount: item.usageCount,
              successRate: item.successRate,
              originEntryId: item.originEntryId,
            })}
          )
        `;
      }

      // 3) 审计：哈希链，与业务同事务提交
      await recordChainAudit(
        {
          actorId: actorUuid(actor.id),
          actorRole: actor.roles.join(','),
          action: 'knowledge.promote',
          resourceType: 'hospital_knowledge',
          resourceId: deptCode,
          result: 'success',
          riskLevel: 'low',
          ip: actor.ip ?? null,
          userAgent: actor.userAgent ?? null,
          detail: {
            deptCode,
            promoted,
            merged,
            skipped,
            note: typeof commit.note === 'string' ? commit.note.slice(0, 200) : '',
            traceId: actor.traceId ?? null,
          },
        },
        tx,
      );

      const totalRows = await tx`
        SELECT count(*)::int AS n FROM medmuse.hospital_knowledge
      `;
      const hospitalTotal = Number((totalRows[0] as Record<string, unknown>)?.n ?? 0);

      return {
        deptCode,
        promoted,
        merged,
        skipped,
        hospitalTotal,
        noop: promoted === 0 && merged === 0,
      } satisfies PromotionSummary;
    });

    return summary;
  },

  async listLineage(deptCode, limit): Promise<LineageTraceItem[]> {
    const rows = deptCode
      ? await getDb()`
          SELECT l.dept_code, l.source_entry_id, l.source_title,
                 l.hospital_title, l.action, l.actor_role, l.promoted_at,
                 d.origin_entry_id, d.source_role AS origin_role
          FROM medmuse.knowledge_promotion_lineage l
          LEFT JOIN medmuse.dept_knowledge d ON d.id = l.source_entry_id
          WHERE l.dept_code = ${deptCode}
          ORDER BY l.promoted_at DESC
          LIMIT ${limit}
        `
      : await getDb()`
          SELECT l.dept_code, l.source_entry_id, l.source_title,
                 l.hospital_title, l.action, l.actor_role, l.promoted_at,
                 d.origin_entry_id, d.source_role AS origin_role
          FROM medmuse.knowledge_promotion_lineage l
          LEFT JOIN medmuse.dept_knowledge d ON d.id = l.source_entry_id
          ORDER BY l.promoted_at DESC
          LIMIT ${limit}
        `;
    return (rows as Record<string, unknown>[]).map((r) => ({
      deptCode: asText(r.dept_code),
      sourceEntryId: asText(r.source_entry_id),
      sourceTitle: asText(r.source_title),
      hospitalTitle: asText(r.hospital_title),
      action: asText(r.action) as LineageTraceItem['action'],
      originEntryId: r.origin_entry_id ? asText(r.origin_entry_id) : null,
      originRole: r.origin_role ? asText(r.origin_role) : null,
      actorRole: r.actor_role ? asText(r.actor_role) : null,
      promotedAt: asText(r.promoted_at),
    }));
  },
};
