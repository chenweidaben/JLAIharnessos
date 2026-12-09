/**
 * 健澜科技 jlmedaios - M108 诊疗反馈学习闭环路由
 *
 *  - POST /api/v1/medmuse/feedback        接收医生对 AI 建议的处置反馈；
 *    写库采用 fire-and-forget：先立刻响应客户端，后台异步落 medmuse.ai_feedback_log，
 *    写失败仅记录日志、不回吐给医生、绝不阻塞主诊疗流程。
 *  - GET  /api/v1/medmuse/feedback/stats   按建议类型聚合 采纳/修改/拒绝 次数与当前权重，
 *    供推荐链路与运营看板观测学习闭环效果。
 *
 * 两个端点均需登录（auth:true）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { getDb } from '../../db/pool.js';
import { type Ctx, ErrorCode, fail, json, ok, type RouteDef } from '../types';
import {
  aggregateByType,
  type DoctorDecision,
  type Feedback,
} from '../aggregators/aiFeedbackAggregator';
import { rootLogger } from '../../core/logging/Logger.js';

/** 允许的医生决策取值（与表 CHECK 约束一致） */
const DECISIONS: readonly DoctorDecision[] = ['adopted', 'modified', 'rejected'];

/**
 * iam.users.id 为 uuid；demo / SSO 账户的 user.id 可能并非 uuid。
 * 只有合法 uuid 才写入 doctor_id 外键列，其余降级为 null——
 * 否则整条反馈插入会被外键 / 类型转换拒绝，反而丢失学习信号。
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 把 user.id 归一化为可写的 doctor_id（非 uuid 返回 null） */
function toDoctorId(id: string | null | undefined): string | null {
  const v = (id ?? '').trim();
  return UUID_RE.test(v) ? v : null;
}

/** POST /feedback 请求体 */
interface FeedbackBody {
  agentRole?: string;
  suggestionType?: string;
  patientId?: string;
  contextSnapshot?: unknown;
  doctorDecision?: string;
  modificationNote?: string;
  /** 反馈归属医生（服务端从会话注入，不接受客户端伪造） */
  doctorId?: string;
}

/**
 * 把一条反馈异步写入 medmuse.ai_feedback_log。
 * 任何异常都吞掉并打印告警——反馈是旁路学习信号，绝不能反向影响主流程。
 */
function persistFeedback(input: Required<Pick<FeedbackBody, 'doctorDecision'>> & FeedbackBody): void {
  void (async () => {
    try {
      const db = getDb();
      // doctor_id 是反馈进化的主键维度：写入后 getAgentContext 第四路才能按医生
      // 聚合出「本医生更信任哪类建议」并回注 system prompt（宪法第三章闭环）。
      const doctorId = toDoctorId(input.doctorId);
      await db`
        INSERT INTO medmuse.ai_feedback_log
          (agent_role, suggestion_type, patient_id, context_snapshot, doctor_decision, modification_note, doctor_id)
        VALUES (
          ${input.agentRole ?? null},
          ${input.suggestionType ?? null},
          ${input.patientId ?? null},
          ${input.contextSnapshot == null ? null : JSON.stringify(input.contextSnapshot)}::jsonb,
          ${input.doctorDecision},
          ${input.modificationNote ?? null},
          ${doctorId}::uuid
        )
      `;
    } catch (err) {
      // fire-and-forget：记录但不抛出，不阻塞诊疗主流程
      rootLogger.error('[aiFeedback] 反馈落库失败（已忽略）', {
        agentRole: input.agentRole ?? null,
        suggestionType: input.suggestionType ?? null,
        patientId: input.patientId ?? null,
        error: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
      });
    }
  })();
}

export const aiFeedbackRoutes: RouteDef[] = [
  {
    method: 'POST',
    path: '/api/v1/medmuse/feedback',
    auth: true,
    handle: async (c: Ctx): Promise<Response> => {
      let body: FeedbackBody;
      try {
        body = await c.body<FeedbackBody>();
      } catch {
        return json(fail(ErrorCode.BAD_REQUEST, '请求体不是合法 JSON'), 400);
      }
      if (!body || typeof body.suggestionType !== 'string' || !body.suggestionType) {
        return json(fail(ErrorCode.BAD_REQUEST, 'suggestionType 不能为空'), 400);
      }
      if (!body.doctorDecision || !DECISIONS.includes(body.doctorDecision as DoctorDecision)) {
        return json(
          fail(ErrorCode.BAD_REQUEST, `doctorDecision 必须为 ${DECISIONS.join('/')}`),
          400,
        );
      }

      // 异步落库，不 await：立刻返回，写失败在 persistFeedback 内部吞掉。
      // doctorId 一律取会话身份覆盖请求体，防止客户端伪造他人反馈污染个性化权重。
      persistFeedback({
        ...body,
        doctorDecision: body.doctorDecision,
        doctorId: c.user?.id,
      });
      return json(
        ok({ accepted: true }, '反馈已接收，将异步用于推荐权重学习'),
      );
    },
  },
  {
    method: 'GET',
    path: '/api/v1/medmuse/feedback/stats',
    auth: true,
    handle: async (): Promise<Response> => {
      try {
        const db = getDb();
        // 只读学习所需的两列，避免拉回大 jsonb 快照；
        // 反馈只用于近期权重聚合，固定取最近 500 条（按创建时间倒序），
        // 防止长期运行后全表扫描拖慢 stats 接口（配合 idx_ai_feedback_role_created）。
        const rows = await db`
          SELECT suggestion_type AS suggestionType, doctor_decision AS doctorDecision
          FROM medmuse.ai_feedback_log
          ORDER BY created_at DESC
          LIMIT 500
        `;
        const history: Feedback[] = (
          rows as unknown as { suggestionType: string; doctorDecision: DoctorDecision }[]
        )
          .filter((r) => r && r.doctorDecision)
          .map((r) => ({ suggestionType: r.suggestionType ?? 'unknown', doctorDecision: r.doctorDecision }));
        const byType = aggregateByType(history);
        return json(ok({ byType, total: history.length }));
      } catch (err) {
        return json(
          fail(ErrorCode.INTERNAL_ERROR, err instanceof Error ? err.message : '统计失败'),
          500,
        );
      }
    },
  },
];
