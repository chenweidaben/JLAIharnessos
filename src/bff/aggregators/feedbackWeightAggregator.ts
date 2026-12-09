/**
 * 健澜科技 jlmedaios - 反馈权重上下文聚合器（依据宪法第三章 · 反馈闭环驱动进化）
 *
 * 背景（生产化审计 P1 断链）：
 *   medmuse.ai_feedback_log 已经真实记录医生对 AI 建议的采纳 / 修改 / 拒绝，
 *   aiFeedbackAggregator.computeWeight / strategyEvolutionAggregator.evolveWeights
 *   也已能把反馈折算为推荐权重；但这两条链路此前只被「统计看板」消费，
 *   从未进入 Agent 的 system prompt——医生反馈无法影响下一次回答。
 *
 * 本模块补上这段缺失的闭环：把反馈历史聚合成一段可直接注入 system prompt 的
 * 「建议类型偏好」上下文，让 MedMuse 在生成时知道本医生历史上更信任哪类建议。
 *
 * 医疗安全口径（依据宪法第三章 + 第七章）：
 *  - 只输出「建议类型 + 权重方向」，不输出患者标识、诊断内容、原始反馈文本；
 *  - 冷启动（样本不足）时整段为空，绝不臆造偏好；
 *  - 明确标注「仅供参考，最终诊疗决策由执业医师做出」，不改变 AI 的医学结论；
 *  - 纯函数：不打库、不读环境、不修改入参，可单测、可回放。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import {
  aggregateByType,
  type Feedback,
  type TypeAggregate,
} from './aiFeedbackAggregator';

/** 权重方向：供模型理解该如何调整该类建议的呈现优先级 */
export type WeightDisposition = 'promote' | 'demote';

/** 单个建议类型的反馈权重摘要 */
export interface FeedbackTypeWeight {
  /** 建议类型，如 diagnosis / drug / pathway */
  suggestionType: string;
  /** 当前推荐权重（0.1 ~ 2.0，中性 1.0） */
  weight: number;
  /** 采纳次数 */
  adopted: number;
  /** 修改后采纳次数 */
  modified: number;
  /** 拒绝次数 */
  rejected: number;
  /** 权重方向：高于中性为 promote，低于中性为 demote */
  disposition: WeightDisposition;
}

/** 冷启动阈值：某类型反馈样本少于该值时不产出偏好，避免单次操作扰动模型 */
export const MIN_FEEDBACK_SAMPLES = 3;

/** 权重展示上限：只把最显著的若干类型注入 prompt，防止上下文膨胀 */
export const MAX_WEIGHT_TYPES = 6;

/** 建议类型的中文标签（未知类型回退为原值，全部截断防 prompt 注入） */
const SUGGESTION_TYPE_LABEL: Readonly<Record<string, string>> = {
  diagnosis: '诊断建议',
  drug: '用药建议',
  pathway: '临床路径',
  lab_interpret: '检验解读',
  treatment: '治疗方案',
  nursing: '护理建议',
  imaging: '影像建议',
  voice: '语音记录',
};

/** 建议类型白名单：只允许这些类型进入 prompt，其它类型一律忽略（防提示注入） */
const ALLOWED_TYPES: ReadonlySet<string> = new Set(Object.keys(SUGGESTION_TYPE_LABEL));

/**
 * 把一条反馈统计折算为权重摘要。
 *
 * @param type 建议类型
 * @param agg  该类型的聚合统计
 * @returns 权重摘要
 */
function toWeight(type: string, agg: TypeAggregate): FeedbackTypeWeight {
  return {
    suggestionType: type,
    weight: agg.weight,
    adopted: agg.adopted,
    modified: agg.modified,
    rejected: agg.rejected,
    disposition: agg.weight > 1 ? 'promote' : agg.weight < 1 ? 'demote' : 'promote',
  };
}

/**
 * aggregateFeedbackWeights：由反馈历史聚合出各建议类型的权重摘要。
 *
 * 口径：
 *  1. 复用 aiFeedbackAggregator.aggregateByType 的权重算法（采纳 +0.2 / 修改 +0.1 /
 *     拒绝 −0.3，截断 [0.1, 2.0]），保证与看板 / 策略进化同口径；
 *  2. 只保留白名单内的建议类型（未知类型不进入 prompt）；
 *  3. 样本数 < MIN_FEEDBACK_SAMPLES 的类型剔除（冷启动保护）；
 *  4. 权重恰好为中性 1.0 的类型剔除（无偏好不输出）；
 *  5. 按「偏离中性的程度」降序排列，取前 MAX_WEIGHT_TYPES 条——最显著偏好优先。
 *
 * @param history 反馈历史（医生对建议的采纳 / 修改 / 拒绝）
 * @returns 权重摘要列表；无有效偏好时返回空数组
 */
export function aggregateFeedbackWeights(
  history: readonly Feedback[] | null | undefined,
): FeedbackTypeWeight[] {
  if (!history || history.length === 0) return [];

  const byType = aggregateByType(history as Feedback[]);
  const weights: FeedbackTypeWeight[] = [];

  for (const [type, agg] of Object.entries(byType)) {
    if (!ALLOWED_TYPES.has(type)) continue;
    const samples = agg.adopted + agg.modified + agg.rejected;
    if (samples < MIN_FEEDBACK_SAMPLES) continue;
    if (agg.weight === 1) continue;
    weights.push(toWeight(type, agg));
  }

  return weights
    .sort((a, b) => {
      const devA = Math.abs(a.weight - 1);
      const devB = Math.abs(b.weight - 1);
      if (devA !== devB) return devB - devA;
      return a.suggestionType.localeCompare(b.suggestionType);
    })
    .slice(0, MAX_WEIGHT_TYPES);
}

/**
 * renderFeedbackWeightSection：把权重摘要渲染为 system prompt 段。
 *
 * 只渲染方向标签（更受信任 / 较少采纳）与次数，不渲染原始反馈文本、
 * 患者信息或具体诊断内容；结尾固定安全提示。
 *
 * @param weights 权重摘要列表
 * @returns 段文本；无有效偏好时返回空串
 */
export function renderFeedbackWeightSection(
  weights: readonly FeedbackTypeWeight[] | null | undefined,
): string {
  const list = (weights ?? []).filter((w) => w && ALLOWED_TYPES.has(w.suggestionType));
  if (list.length === 0) return '';

  const lines = list.slice(0, MAX_WEIGHT_TYPES).map((w) => {
    const label = SUGGESTION_TYPE_LABEL[w.suggestionType] ?? w.suggestionType;
    const direction = w.disposition === 'promote' ? '更受信任' : '较少采纳';
    return `- ${label}：历史${direction}（采纳${w.adopted} / 修改${w.modified} / 拒绝${w.rejected}，权重${w.weight.toFixed(2)}）`;
  });

  return [
    '■ 反馈进化（本医生历史建议偏好，仅供参考）',
    ...lines,
    '- 以上仅为展示优先级参考，不改变医学正确性判断；最终诊疗决策由执业医师做出。',
  ].join('\n');
}
