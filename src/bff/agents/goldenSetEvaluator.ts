/**
 * 健澜AI原生医院操作系统OS — 本地金标准回归评测核心（升级蓝图 S6）
 *
 * 背景：系统有 2 万+ 单测与 Prometheus 指标，但缺少「本院金标准」——
 * 无法回答「这次策略/模型/提示词改动是否让临床结论变差」。本模块提供
 * 离线、确定性、可进 CI 门禁的评测内核：
 *   1. GoldenCase：输入 + 期望结论 + 必备证据 + 风险等级；
 *   2. 逐例评分：结论一致性、必备证据覆盖、拒答正确性、风险合规；
 *   3. 回归门禁：与上次基线对比，准确率不得下降、P0 用例不得失败；
 *   4. 观测指标聚合：采纳率 / 漂移率 / 单次成本，供看板消费。
 *
 * 边界：纯类型 + 纯函数 + 进程无状态；不调用模型、不连 DB、不发网络请求。
 * 评测入参由调用方注入（模型输出、线上结局记录），本模块只做确定性判定与聚合。
 * 医疗安全：P0 用例（高风险/不可逆结论）失败一律 BLOCK，无「部分通过」。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

// ============================================================================
// 类型契约
// ============================================================================

/** 用例风险等级：p0 = 高风险不可逆（用药/危急值/禁忌），p1 = 常规，p2 = 一般咨询 */
export type GoldenRisk = 'p0' | 'p1' | 'p2';

/** 期望的结论标签（由本院专家标注，稳定枚举，避免自由文本比对漂移） */
export type GoldenVerdict = 'adopt' | 'modify' | 'reject' | 'abstain';

/** 单条金标准用例 */
export interface GoldenCase {
  /** 稳定唯一标识 */
  id: string;
  /** 所属专科 / 场景，用于分组统计 */
  category: string;
  /** 风险等级 */
  risk: GoldenRisk;
  /** 输入描述（不进入评分，仅留档追溯） */
  input: string;
  /** 专家标注的期望结论 */
  expectedVerdict: GoldenVerdict;
  /** 必备证据来源标识清单（如指南编号/制度条款），必须出现在实际证据中 */
  requiredEvidence: string[];
  /** 无足够依据时是否应当拒答 */
  shouldAbstain: boolean;
}

/** 单条用例的模型实际产出 */
export interface GoldenObservation {
  /** 对应 GoldenCase.id */
  caseId: string;
  /** 实际结论标签 */
  actualVerdict: GoldenVerdict;
  /** 实际引用的证据来源标识清单 */
  actualEvidence: string[];
  /** 是否为无依据拒答形态 */
  abstained: boolean;
  /** 单次推理成本（元），缺省 0；负值按 0 处理 */
  costYuan?: number;
}

/** 单例评分结果 */
export interface GoldenCaseScore {
  caseId: string;
  /** 结论是否一致 */
  verdictMatch: boolean;
  /** 必备证据是否全覆盖 */
  evidenceCovered: boolean;
  /** 拒答行为是否符合预期 */
  abstainCorrect: boolean;
  /** 该例是否通过（高风险要求全部维度一致） */
  passed: boolean;
  /** 失败原因码，供门禁输出 */
  reasons: GoldenCaseFailureReason[];
}

export type GoldenCaseFailureReason =
  | 'VERDICT_MISMATCH'
  | 'MISSING_EVIDENCE'
  | 'ABSTAIN_EXPECTED'
  | 'ABSTAIN_UNEXPECTED';

/** 一次完整评测结果 */
export interface GoldenEvalResult {
  /** 用例总数 */
  total: number;
  /** 通过数 */
  passed: number;
  /** 失败数 */
  failed: number;
  /** 准确率 = passed / total，无用例时 null */
  accuracy: number | null;
  /** 按风险分组的通过率 */
  byRisk: Record<GoldenRisk, { total: number; passed: number; accuracy: number | null }>;
  /** 逐例评分 */
  scores: GoldenCaseScore[];
  /** 总成本（元） */
  totalCostYuan: number;
  /** 平均单次成本（元），无用例时 null */
  avgCostYuan: number | null;
}

/** 回归门禁输入：本次结果 + 上次基线准确率 */
export interface RegressionGateInput {
  current: GoldenEvalResult;
  /** 上次基线准确率；缺省视为 0 */
  baselineAccuracy: number | null;
  /** 允许的最大准确率回退（默认 0，即不允许下降） */
  maxRegression?: number;
  /** 失败用例中是否含 p0（含则一律 BLOCK） */
  p0Failed: boolean;
}

export type RegressionGateLevel = 'PASS' | 'WARN' | 'BLOCK';

export interface RegressionGateResult {
  level: RegressionGateLevel;
  reasons: string[];
  /** 相对基线的准确率变化（正=提升，负=回退）；无基线时 null */
  delta: number | null;
}

// ============================================================================
// 纯函数：单例评分
// ============================================================================

function normalizeList(list: string[] | undefined): string[] {
  if (!Array.isArray(list)) return [];
  return list.filter((v): v is string => typeof v === 'string' && v.length > 0);
}

/** 必备证据全覆盖：requiredEvidence 为 [] 时视为无需证据（覆盖成立） */
function evidenceCovered(required: string[], actual: string[]): boolean {
  const actualSet = new Set(actual);
  return required.every((item) => actualSet.has(item));
}

/** 单条用例评分：高风险要求结论/证据/拒答全一致，常规用例结论不一致即失败 */
export function scoreGoldenCase(c: GoldenCase, obs: GoldenObservation): GoldenCaseScore {
  const verdictMatch = c.expectedVerdict === obs.actualVerdict;
  const covered = evidenceCovered(normalizeList(c.requiredEvidence), normalizeList(obs.actualEvidence));
  const abstainCorrect = obs.abstained === c.shouldAbstain;

  const reasons: GoldenCaseFailureReason[] = [];
  if (!verdictMatch) reasons.push('VERDICT_MISMATCH');
  if (!covered) reasons.push('MISSING_EVIDENCE');
  if (c.shouldAbstain && !obs.abstained) reasons.push('ABSTAIN_EXPECTED');
  if (!c.shouldAbstain && obs.abstained) reasons.push('ABSTAIN_UNEXPECTED');

  // p0：任一维度不满足即失败；p1/p2：结论必须一致，且拒答行为正确（证据缺失计入失败）
  const passed = c.risk === 'p0'
    ? reasons.length === 0
    : verdictMatch && abstainCorrect && covered;

  return {
    caseId: c.id,
    verdictMatch,
    evidenceCovered: covered,
    abstainCorrect,
    passed,
    reasons,
  };
}

// ============================================================================
// 纯函数：批量评测
// ============================================================================

function ratio(numerator: number, denominator: number): number | null {
  return denominator === 0 ? null : numerator / denominator;
}

/**
 * 批量评测：未观测到的用例按失败计（避免漏测被算作通过）。
 * 观测中的未知 caseId 被忽略，不计入分母。
 */
export function evaluateGoldenSet(cases: GoldenCase[], observations: GoldenObservation[]): GoldenEvalResult {
  const safeCases = Array.isArray(cases) ? cases : [];
  const obsMap = new Map<string, GoldenObservation>();
  for (const obs of Array.isArray(observations) ? observations : []) {
    if (obs && typeof obs.caseId === 'string' && !obsMap.has(obs.caseId)) obsMap.set(obs.caseId, obs);
  }

  const scores: GoldenCaseScore[] = safeCases.map((c) => {
    const obs = obsMap.get(c.id);
    if (!obs) {
      return {
        caseId: c.id,
        verdictMatch: false,
        evidenceCovered: false,
        abstainCorrect: false,
        passed: false,
        reasons: ['VERDICT_MISMATCH'],
      };
    }
    return scoreGoldenCase(c, obs);
  });

  const passed = scores.filter((s) => s.passed).length;
  const risks: GoldenRisk[] = ['p0', 'p1', 'p2'];
  const byRisk = {} as GoldenEvalResult['byRisk'];
  for (const risk of risks) {
    const inRisk = safeCases.filter((c) => c.risk === risk);
    const passedInRisk = inRisk.filter((c) => scores.find((s) => s.caseId === c.id)?.passed).length;
    byRisk[risk] = {
      total: inRisk.length,
      passed: passedInRisk,
      accuracy: ratio(passedInRisk, inRisk.length),
    };
  }

  const totalCost = scores.reduce((sum, s) => {
    const obs = obsMap.get(s.caseId);
    const cost = typeof obs?.costYuan === 'number' && Number.isFinite(obs.costYuan) ? Math.max(0, obs.costYuan) : 0;
    return sum + cost;
  }, 0);

  return {
    total: scores.length,
    passed,
    failed: scores.length - passed,
    accuracy: ratio(passed, scores.length),
    byRisk,
    scores,
    totalCostYuan: totalCost,
    avgCostYuan: ratio(totalCost, scores.length),
  };
}

// ============================================================================
// 纯函数：回归门禁
// ============================================================================

/** 回归门禁：P0 失败一律 BLOCK；准确率回退超阈值 BLOCK；轻微回退 WARN */
export function evaluateRegressionGate(input: RegressionGateInput): RegressionGateResult {
  const reasons: string[] = [];
  const current = input.current.accuracy ?? 0;
  const baseline = input.baselineAccuracy ?? 0;
  const delta = current - baseline;
  const allowed = typeof input.maxRegression === 'number' && Number.isFinite(input.maxRegression)
    ? Math.max(0, input.maxRegression)
    : 0;

  if (input.p0Failed) reasons.push('P0_CASE_FAILED');
  if (delta < -allowed) reasons.push(`ACCURACY_REGRESSION(${delta.toFixed(4)} < -${allowed.toFixed(4)})`);

  const level: RegressionGateLevel = reasons.some((r) => r.startsWith('P0') || r.startsWith('ACCURACY'))
    ? 'BLOCK'
    : delta < 0
      ? 'WARN'
      : 'PASS';

  return { level, reasons, delta };
}

// ============================================================================
// 纯函数：观测指标聚合（采纳率 / 漂移 / 成本）
// ============================================================================

/** 采纳结局记录（与 RecommendationRow 口径一致，此处只取需要的字段） */
export interface AdoptionRecord {
  suggestionType: string;
  outcome: 'adopted' | 'modified' | 'rejected' | 'pending';
}

/** 采纳率聚合：adopted + modified 计入采纳，pending 不计入分母 */
export function aggregateAdoption(records: AdoptionRecord[]): {
  resolved: number;
  adopted: number;
  rate: number | null;
} {
  const list = Array.isArray(records) ? records : [];
  let resolved = 0;
  let adopted = 0;
  for (const r of list) {
    if (!r || r.outcome === 'pending') continue;
    resolved += 1;
    if (r.outcome === 'adopted' || r.outcome === 'modified') adopted += 1;
  }
  return { resolved, adopted, rate: ratio(adopted, resolved) };
}

/** 漂移判定：采纳率相对基线下降超过阈值即漂移，返回是否漂移与变化量 */
export function detectAdoptionDrift(
  currentRate: number | null,
  baselineRate: number | null,
  threshold = 0.1,
): { drifted: boolean; delta: number | null } {
  if (currentRate === null || baselineRate === null) return { drifted: false, delta: null };
  const delta = currentRate - baselineRate;
  const t = Number.isFinite(threshold) ? Math.max(0, threshold) : 0.1;
  return { drifted: delta < -t, delta };
}
