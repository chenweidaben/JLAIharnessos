/**
 * 健澜科技 jlmedaios - MEDMUSE agent 学习上下文装配（依据宪法第三章）
 *
 * 依据宪法第三章（医疗数据安全与患者权益）：agent 每轮调用模型前，异步读取
 * 三路「自学习」数据并拼装为 system prompt 上下文——
 *   1. 医生偏好：medmuse.doctor_preference（doctorPreferenceAggregator 已沉淀）；
 *   2. 患者画像：medmuse.patient_learning_profile（patientProfileAggregator 已沉淀）；
 *   3. 科室知识：medmuse.dept_knowledge（deptKnowledgeAggregator 已沉淀）。
 *
 * 医疗安全 / 降级口径：
 *  - 三路读取各自独立 try/catch，任一断库 / 表未迁移 / 无记录时该路降级为空，
 *    不阻断、不污染主诊疗流程；
 *  - 患者数据只取已沉淀的脱敏标签，绝不在本层二次拉取原始临床数据；
 *  - agent 回答后由 recordAgentTurnFeedback 把本回合以 fire-and-forget 方式
 *    记入 medmuse.ai_feedback_log（222），写失败仅告警，绝不阻塞主流程。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { getDb } from '../../db/pool.js';
import { buildAgentContext } from '../aggregators/agentContextAggregator';
import type { Feedback } from '../aggregators/aiFeedbackAggregator';
import type {
  DeptKnowledgeEntry,
  KnowledgeType,
} from '../aggregators/deptKnowledgeAggregator';
import {
  type DoctorPreference,
  getStoredPreference,
} from '../aggregators/doctorPreferenceAggregator';
import {
  aggregateFeedbackWeights,
  renderFeedbackWeightSection,
} from '../aggregators/feedbackWeightAggregator';
import { renderHospitalKnowledgeSection } from '../aggregators/knowledgePromotionAggregator';
import type { PatientProfile } from '../aggregators/patientProfileAggregator';
import { renderStrategySection } from '../aggregators/strategyRolloutAggregator';
import { pgKnowledgePromotionStore } from '../repositories/knowledgePromotionRepo';
import { pgStrategyRolloutStore } from '../repositories/strategyRolloutRepo';
import { listHospitalKnowledge } from '../services/knowledgePromotionService';
import { resolveDefaultStrategy } from '../services/strategyRolloutService';
import { createCache } from '../utils/queryCache.js';

/* ------------------------------------------------------------------ */
/* 类型                                                                */
/* ------------------------------------------------------------------ */

/** getAgentContext 返回值 */
export interface AgentContextBundle {
  /** 拼装好、可直接拼到 system prompt 的学习上下文文本（空数据时为兜底文案） */
  contextText: string;
  /** 三路学习数据是否全部为空（观测冷启动场景用） */
  empty: boolean;
}

/** medmuse.patient_learning_profile 行（postgres.js 返回形态） */
interface PatientProfileRow {
  chronic_conditions: string[] | null;
  drug_reactions: string[] | null;
  preferred_treatment: string | null;
  recent_visits_summary: string | null;
  risk_flags: string[] | null;
  updated_at: string | Date;
}

/** medmuse.dept_knowledge 行（只取上下文渲染所需列） */
interface DeptKnowledgeRow {
  title: string | null;
  content: string | null;
  knowledge_type: string;
}

/** medmuse.ai_feedback_log 行（反馈进化路只取类型与决策，绝不取患者标识） */
interface FeedbackRow {
  suggestion_type: string | null;
  doctor_decision: string | null;
}

/* ------------------------------------------------------------------ */
/* 读取缓存：同一 doctor+patient 组合 30s 内不重复聚合                    */
/* ------------------------------------------------------------------ */

/**
 * 学习上下文读取缓存 TTL：30 秒。
 *
 * 学习快照（患者画像 / 医生偏好 / 科室知识）按学习节奏异步沉淀，
 * 30s 窗口内视为不变；同一会话内连续多轮 agent 调用直接复用上次
 * 聚合结果，避免三路重复打库。缓存的是已脱敏快照，不触碰患者直接标识符。
 */
const AGENT_CONTEXT_TTL_MS = 30_000;

/** 进程级读取缓存（闭包私有 Map，进程重启即回收） */
const agentContextCache = createCache<AgentContextBundle>(AGENT_CONTEXT_TTL_MS);

/**
 * 归一化缓存键：把可空入参 trim 后拼接，空值统一按空串处理。
 *
 * 去重主单元为「医生 + 患者」；科室编码一并折入键——同一 doctor+patient
 * 但切换科室时必须重聚合科室知识路，避免跨科室串味。
 *
 * @param doctorId 医生用户 ID（可空）
 * @param patientId 院内脱敏患者主键（可空）
 * @param deptCode 科室编码（可空）
 * @returns 稳定字符串键
 */
function contextCacheKey(
  doctorId: string | null | undefined,
  patientId: string | null | undefined,
  deptCode: string | null | undefined,
): string {
  const norm = (s: string | null | undefined): string => (s ?? '').trim();
  return `${norm(doctorId)}|${norm(patientId)}|${norm(deptCode)}`;
}

/**
 * 清空学习上下文读取缓存（学习数据手动重算沉淀后调用，强制下轮重聚合）。
 */
export function clearAgentContextCache(): void {
  agentContextCache.clear();
}

/* ------------------------------------------------------------------ */
/* 三路读取：各自降级为空，绝不抛错                                     */
/* ------------------------------------------------------------------ */

/**
 * 读取医生已沉淀偏好。
 *
 * 复用 doctorPreferenceAggregator.getStoredPreference——其内部已对断库 / 表未
 * 迁移做了 try/catch 降级（返回 null）；此处仅在 doctorId 为空时短路。
 */
async function safeStoredPreference(
  doctorId: string | null | undefined,
): Promise<DoctorPreference | null> {
  if (!doctorId?.trim()) return null;
  try {
    return await getStoredPreference(doctorId.trim());
  } catch (e) {
    console.warn(
      '[agent-context] 医生偏好读取失败，降级为空:',
      e instanceof Error ? e.message : e,
    );
    return null;
  }
}

/**
 * 读取患者已沉淀学习画像（medmuse.patient_learning_profile）。
 *
 * 只读不重建：画像由 patientProfileAggregator 按学习节奏异步刷新，
 * agent 侧直接读快照，避免每轮对话都对原始就诊 / 医嘱 / 检验做 N+1 重算。
 * 失败（断库 / 表未迁移 / 无记录）一律返回 null。
 */
async function safePatientProfile(
  patientId: string | null | undefined,
): Promise<PatientProfile | null> {
  if (!patientId?.trim()) return null;
  try {
    const rows = await getDb()<PatientProfileRow[]>`
      SELECT chronic_conditions, drug_reactions, preferred_treatment,
             recent_visits_summary, risk_flags, updated_at
      FROM medmuse.patient_learning_profile
      WHERE patient_id = ${patientId.trim()}
      LIMIT 1
    `;
    const row = rows[0];
    if (!row) return null;
    return {
      patientId: patientId.trim(),
      chronicConditions: row.chronic_conditions ?? [],
      drugReactions: row.drug_reactions ?? [],
      preferredTreatment: row.preferred_treatment ?? '',
      recentVisitsSummary: row.recent_visits_summary ?? '',
      riskFlags: row.risk_flags ?? [],
      updatedAt:
        row.updated_at instanceof Date
          ? row.updated_at.toISOString()
          : String(row.updated_at),
    };
  } catch (e) {
    console.warn(
      '[agent-context] 患者画像读取失败，降级为空:',
      e instanceof Error ? e.message : e,
    );
    return null;
  }
}

/**
 * 读取科室沉淀知识（medmuse.dept_knowledge，三类合并按成功率取 TOP6）。
 *
 * 不走路由层 getDeptKnowledge——该入口带 dept_knowledge:view 权限断言，
 * 而 agent 引擎是系统内部装配、无 AuthView；此处为内部只读视图，
 * 沿用「断库降级空列表」口径。
 */
async function safeDeptKnowledge(
  deptCode: string | null | undefined,
): Promise<DeptKnowledgeEntry[]> {
  if (!deptCode?.trim()) return [];
  try {
    const rows = await getDb()<DeptKnowledgeRow[]>`
      SELECT title, content, knowledge_type
      FROM medmuse.dept_knowledge
      WHERE dept_code = ${deptCode.trim()}
      ORDER BY success_rate DESC, usage_count DESC
      LIMIT 6
    `;
    return rows.map((r) => ({
      id: '',
      deptCode: deptCode.trim(),
      knowledgeType: (r.knowledge_type as KnowledgeType) ?? 'pathway',
      title: r.title ?? '',
      content: r.content ?? '',
      source: 'system',
      usageCount: 0,
      successRate: 0,
      updatedAt: '',
    }));
  } catch (e) {
    console.warn(
      '[agent-context] 科室知识读取失败，降级为空:',
      e instanceof Error ? e.message : e,
    );
    return [];
  }
}

/**
 * 读取本医生近期反馈历史并折算为「建议类型偏好」段文本（第四路学习上下文）。
 *
 * 医疗安全 / 降级口径（依据宪法第三章）：
 *  - 只按 doctor_id 过滤读取 suggestion_type / doctor_decision 两列，绝不拉
 *    context_snapshot（可能含患者标识）、patient_id、modification_note；
 *  - 固定取最近 500 条（与 /feedback/stats 同口径），防止全表扫描；
 *  - 断库 / 表未迁移（doctor_id 列未加）/ 无记录一律降级为空串，不阻断主流程；
 *  - 折算交给 feedbackWeightAggregator 纯函数：冷启动样本不足时不输出。
 *
 * @param doctorId 医生用户 ID（可空；空则降级为空串）
 * @returns 已渲染的反馈进化段文本；无数据或失败时返回空串
 */
async function safeFeedbackSection(
  doctorId: string | null | undefined,
): Promise<string> {
  if (!doctorId?.trim()) return '';
  try {
    const rows = await getDb()<FeedbackRow[]>`
      SELECT suggestion_type, doctor_decision
      FROM medmuse.ai_feedback_log
      WHERE doctor_id = ${doctorId.trim()}::uuid
      ORDER BY created_at DESC
      LIMIT 500
    `;
    const history: Feedback[] = rows
      .filter((r) => r?.doctor_decision)
      .map((r) => ({
        suggestionType: r.suggestion_type ?? 'unknown',
        doctorDecision: r.doctor_decision as Feedback['doctorDecision'],
      }));
    return renderFeedbackWeightSection(aggregateFeedbackWeights(history));
  } catch (e) {
    // 本列为 228 迁移后新增：表未迁移 / 列不存在时整路降级，绝不影响 agent 主流程
    console.warn(
      '[agent-context] 反馈进化读取失败，降级为空:',
      e instanceof Error ? e.message : e,
    );
    return '';
  }
}

/**
 * 读取 S2 当前命中的推荐策略权重并渲染为第五路 prompt 段。
 *
 * 设计口径：
 *  - 版本 / 灰度 / 回滚状态由 strategyRolloutService 统一解析，agent 侧不重复实现；
 *  - 主体固定为 doctorId，与医生反馈个性化同维度，灰度不会在同一医生会话内抖动；
 *  - 断库 / 表未迁移 / 无版本时整路降级为空串，绝不影响主诊疗流程；
 *  - 渲染文本只含类型权重与版本号，不含主体 ID 或患者标识。
 *
 * @param doctorId 医生用户 ID（可空；空则降级为空串）
 * @returns 已渲染的策略权重段文本；无生效策略或失败时返回空串
 */
async function safeStrategySection(
  doctorId: string | null | undefined,
): Promise<string> {
  const subject = (doctorId ?? '').trim();
  if (!subject) return '';
  try {
    const resolved = await resolveDefaultStrategy(pgStrategyRolloutStore, subject);
    return renderStrategySection(resolved);
  } catch (e) {
    console.warn(
      '[agent-context] 策略权重读取失败，降级为空:',
      e instanceof Error ? e.message : e,
    );
    return '';
  }
}

/**
 * 读取医院层组织记忆（S3 晋升结果）并渲染为第六路 prompt 段。
 *
 * 设计口径：
 *  - 全院共享、与当前患者无关，按「全院」口径读取；
 *  - 内容本身已脱敏（医院层不落个人标识符），渲染时再取上限防 prompt 膨胀；
 *  - 断库 / 表未迁移 / 无晋升记录一律降级为空串，绝不影响主诊疗流程。
 *
 * @returns 已渲染的组织记忆段文本；无数据或失败时返回空串
 */
async function safeHospitalKnowledgeSection(): Promise<string> {
  try {
    const entries = await listHospitalKnowledge(pgKnowledgePromotionStore);
    return renderHospitalKnowledgeSection(entries);
  } catch (e) {
    console.warn(
      '[agent-context] 医院层组织记忆读取失败，降级为空:',
      e instanceof Error ? e.message : e,
    );
    return '';
  }
}

/* ------------------------------------------------------------------ */
/* getAgentContext：六路并发读取 + 拼装                                 */
/* ------------------------------------------------------------------ */

/**
 * getAgentContext：异步读取六路学习数据并拼装为 agent system prompt 上下文。
 *
 * 并发口径：六路读取 Promise.all 并发，任一失败降级为空（见 safe* 系列），
 *   整体绝不抛出——agent 编排层可直接 await 并拼到 system prompt。
 *
 * 脱敏（依据宪法第三章）：只读取已沉淀的脱敏快照，输出文本由
 *   buildAgentContext 保证不含患者直接标识符。
 *
 * 缓存口径：同一 doctor+patient（+deptCode）组合 30s 内直接复用上一次
 *   聚合结果（含冷启动兜底），不重复打库六路读取；学习数据 / 策略版本
 *   重算沉淀后可调用 clearAgentContextCache() 强制失效。
 *
 * @param doctorId 医生用户 ID（可空；空则医生偏好 / 反馈 / 策略路降级为空）
 * @param patientId 院内脱敏患者主键（可空；空则患者画像路降级为空）
 * @param deptCode 科室编码（可空；空则科室知识路降级为空）
 * @returns 上下文文本与是否冷启动标志
 */
export async function getAgentContext(
  doctorId: string | null | undefined,
  patientId: string | null | undefined,
  deptCode: string | null | undefined,
): Promise<AgentContextBundle> {
  const cacheKey = contextCacheKey(doctorId, patientId, deptCode);

  // 30s 内同一组合直接命中，跳过五路聚合
  const hit = agentContextCache.get(cacheKey);
  if (hit) return hit;

  const [
    pref,
    profile,
    knowledge,
    feedbackSection,
    strategySection,
    hospitalKnowledgeSection,
  ] = await Promise.all([
    safeStoredPreference(doctorId),
    safePatientProfile(patientId),
    safeDeptKnowledge(deptCode),
    safeFeedbackSection(doctorId),
    safeStrategySection(doctorId),
    safeHospitalKnowledgeSection(),
  ]);

  const contextText = buildAgentContext(
    pref,
    profile,
    knowledge,
    feedbackSection,
    strategySection,
    hospitalKnowledgeSection,
  );
  const empty =
    pref === null && profile === null && knowledge.length === 0 &&
    feedbackSection === '' && strategySection === '' && hospitalKnowledgeSection === '';
  const bundle: AgentContextBundle = { contextText, empty };

  // 写缓存失败绝不影响主流程（缓存仅为性能优化，旁路语义）
  try {
    agentContextCache.set(cacheKey, bundle);
  } catch (e) {
    console.warn('[agent-context] 学习上下文缓存写入失败（已忽略）:', e);
  }

  return bundle;
}

/* ------------------------------------------------------------------ */
/* agent 回合反馈：fire-and-forget 写 medmuse.ai_feedback_log（222）    */
/* ------------------------------------------------------------------ */

/** 自动反馈行的建议类型：独立成桶，绝不混入 diagnosis/drug/pathway 等临床类型 */
export const AUTO_FEEDBACK_SUGGESTION_TYPE = 'agent_turn';

/**
 * recordAgentTurnFeedback 入参（快照只放脱敏元信息，不放原文 / 患者标识）。
 */
export interface AgentTurnFeedbackInput {
  /** agent 角色码（medmuse_agents.role_code） */
  agentRole: string;
  /** 医生用户 ID（uuid，可空；用于归属追踪，非 uuid 降级 null） */
  doctorId?: string | null;
  /** 院内脱敏患者主键（可空） */
  patientId?: string | null;
  /** 脱敏后的上下文快照元信息（如 deptCode / contextLength / 是否冷启动） */
  contextSnapshot?: Record<string, unknown> | null;
}

/** iam.users.id 为 uuid；demo / SSO 账户非 uuid 时降级 null，避免外键插入失败 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * recordAgentTurnFeedback：agent 回答落库后，自动把本回合以 fire-and-forget
 * 方式记入 medmuse.ai_feedback_log（222），作为学习闭环的回合级样本。
 *
 * 口径（依据宪法第三章，不阻塞主流程）：
 *  - 不 await、不阻塞主诊疗链路；任何异常吞掉仅 console.warn；
 *  - suggestion_type 固定为 'agent_turn'，独立成桶——
 *    evolveWeights 只对现有权重表里的临床类型加权，自动行绝不污染
 *    diagnosis / drug / pathway 等临床建议的推荐权重；
 *  - doctor_decision 取 'modified'（三值中唯一半权、折算采纳率恰为 0.5
 *    的中性基线），modification_note 标注「auto: 非医生裁决」，
 *    避免被误读为真实的医生采纳 / 拒绝信号。
 */
export function recordAgentTurnFeedback(
  input: AgentTurnFeedbackInput,
): void {
  void (async () => {
    try {
      const snapshot = input.contextSnapshot ?? null;
      const doctorId = (input.doctorId ?? '').trim();
      await getDb()`
        INSERT INTO medmuse.ai_feedback_log
          (agent_role, suggestion_type, patient_id, context_snapshot,
           doctor_decision, modification_note, doctor_id)
        VALUES (
          ${input.agentRole || null},
          ${AUTO_FEEDBACK_SUGGESTION_TYPE},
          ${input.patientId ?? null},
          ${snapshot == null ? null : JSON.stringify(snapshot)}::jsonb,
          'modified',
          'auto:agent_turn 基线样本（非医生裁决）',
          ${UUID_RE.test(doctorId) ? doctorId : null}::uuid
        )
      `;
    } catch (e) {
      // fire-and-forget：反馈是旁路学习信号，绝不反向影响主流程
      console.warn(
        '[agent-context] agent 回合反馈落库失败（已忽略）:',
        e instanceof Error ? e.message : e,
      );
    }
  })();
}
