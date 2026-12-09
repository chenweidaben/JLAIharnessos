/**
 * 健澜科技 jlmedaios - S2 策略发布 / 灰度 / 回滚纯函数契约
 *
 * S1 已让医生反馈进入 Agent prompt，但权重仍停留在「看板可看、线上不生效」。
 * S2 把策略升级为可发布、可灰度、可一键回滚的版本化资产：
 *  - 版本：recommendation_strategy 一行 = 一个权重快照；
 *  - 灰度：同一医生 / 科室按稳定哈希落入基线或实验版本，跨请求不漂移；
 *  - 回滚：active 版本回指历史版本，灰度瞬时清空；
 *  - 审计：所有状态跃迁由服务层写 audit.audit_logs 哈希链（本模块只做纯计算）。
 *
 * 医疗安全：策略权重只影响「建议的展示优先级」，不产生医嘱、不改变医学正确性；
 * 任何渲染文本均带执业医师最终决策提示。
 *
 * 本模块全部为无副作用纯函数：不打库、不读环境、不修改入参。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import type {
  FeedbackStats,
  StrategyVersionRecord,
  StrategyWeights,
} from './strategyEvolutionAggregator';
import { evolveWeights, nextVersion } from './strategyEvolutionAggregator';

/* ------------------------------------------------------------------ */
/* 类型                                                                */
/* ------------------------------------------------------------------ */

/** 默认策略名：Agent 学习上下文读取该策略的生效权重 */
export const DEFAULT_STRATEGY_NAME = 'default-mix';

/** 灰度分桶基数（万分比，避免整数百分比在大样本下过于粗糙） */
export const BUCKET_BASE = 10_000;

/** 建议类型白名单：与 feedbackWeightAggregator 的 prompt 白名单保持一致 */
const ALLOWED_SUGGESTION_TYPES: ReadonlySet<string> = new Set([
  'diagnosis',
  'drug',
  'pathway',
  'lab_interpret',
  'treatment',
  'nursing',
  'imaging',
  'voice',
]);

/** 单条反馈计数行（DB 按 suggestion_type / doctor_decision 聚合后的形态） */
export interface FeedbackCountRow {
  suggestionType: string | null;
  doctorDecision: string | null;
  count: number;
}

/** 策略版本行（含权重，覆盖 strategyEvolutionAggregator 的精简版本类型） */
export interface StrategyVersionRow extends StrategyVersionRecord {
  targetRole: string | null;
  weights: StrategyWeights;
  createdAt: string;
}

/** 发布状态 */
export type RolloutStatus = 'stable' | 'canary' | 'rolled_back';

/** 策略灰度状态（与 medmuse.recommendation_strategy_rollout 对齐） */
export interface StrategyRolloutState {
  strategyName: string;
  /** 基线生效版本（100% 流量或灰度未命中时的兜底） */
  activeVersion: number;
  /** 灰度实验版本；null 表示未开启灰度 */
  canaryVersion: number | null;
  /** 命中灰度的万分比阈值：0..10000（对外 API 仍以 1..99 百分比输入） */
  canaryBuckets: number;
  /** 分桶盐值：变更后同一主体重新分桶，用于实验正交 */
  salt: string;
  status: RolloutStatus;
  /** 本次切换前的生效版本，供「一键回滚」回指 */
  previousActiveVersion: number | null;
  updatedAt: string;
  updatedBy: string | null;
}

/** 某个主体最终命中的策略版本 */
export interface ResolvedStrategy {
  strategyName: string;
  version: number;
  versionId: string | null;
  weights: StrategyWeights;
  /** 命中来源：基线 / 灰度 */
  source: 'stable' | 'canary';
  /** 分桶值 0..9999，便于实验观测 */
  bucket: number;
  /** 当前灰度阈值（万分比），0 表示无灰度 */
  canaryBuckets: number;
  canaryVersion: number | null;
}

/** 状态跃迁失败码：服务层映射为 HTTP 状态与错误码 */
export type RolloutErrorCode =
  | 'INVALID_WEIGHTS'
  | 'INVALID_PERCENT'
  | 'VERSION_NOT_FOUND'
  | 'ALREADY_ACTIVE'
  | 'NO_CANARY'
  | 'NO_ROLLBACK_TARGET'
  | 'NO_BASELINE'
  | 'NO_FEEDBACK'
  | 'INVALID_STRATEGY';

/* ------------------------------------------------------------------ */
/* 权重与统计（纯函数）                                                 */
/* ------------------------------------------------------------------ */

/**
 * 校验并归一化权重分布。
 *
 * 口径：
 *  - 必须是非空对象，键为白名单内的建议类型（防提示注入）；
 *  - 每个权重为有限非负数，且不超过 1；
 *  - 总和 > 0，归一化为 4 位小数并补足舍入误差，保证下游排序口径稳定；
 *  - 返回 null 表示非法（服务层转 400）。
 */
export function sanitizeWeights(input: unknown): StrategyWeights | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const entries = Object.entries(input as Record<string, unknown>);
  if (entries.length === 0 || entries.length > ALLOWED_SUGGESTION_TYPES.size) return null;

  const raw: [string, number][] = [];
  for (const [type, value] of entries) {
    if (!ALLOWED_SUGGESTION_TYPES.has(type)) return null;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) return null;
    raw.push([type, value]);
  }
  const sum = raw.reduce((acc, [, w]) => acc + w, 0);
  if (!(sum > 0)) return null;

  const next: StrategyWeights = {};
  let allocated = 0;
  let largestIndex = 0;
  let largestValue = -1;
  for (let i = 0; i < raw.length; i += 1) {
    const [type, w] = raw[i];
    const v = Math.round((w / sum) * 10000) / 10000;
    next[type] = v;
    allocated += v;
    if (v > largestValue) {
      largestValue = v;
      largestIndex = i;
    }
  }
  // 4 位舍入误差由最大项吸收：既保证总和恰为 1，又不会产生负权重
  const correction = Math.round((1 - allocated) * 10000) / 10000;
  const correctionKey = raw[largestIndex][0];
  next[correctionKey] = Math.max(0, (next[correctionKey] ?? 0) + correction);
  return next;
}

/** 把反馈计数行折算成 strategyEvolutionAggregator 所需的 FeedbackStats */
export function countFeedbackRows(rows: readonly FeedbackCountRow[] | null | undefined): FeedbackStats {
  const stats: FeedbackStats = {};
  for (const row of rows ?? []) {
    const type = row.suggestionType;
    if (!type || !ALLOWED_SUGGESTION_TYPES.has(type)) continue;
    const n = Number(row.count);
    if (!Number.isFinite(n) || n <= 0) continue;
    if (!stats[type]) stats[type] = { adopted: 0, modified: 0, rejected: 0 };
    if (row.doctorDecision === 'adopted') stats[type].adopted += n;
    else if (row.doctorDecision === 'modified') stats[type].modified += n;
    else if (row.doctorDecision === 'rejected') stats[type].rejected += n;
  }
  return stats;
}

/** 周进化窗口（UTC）：[from, to)，默认 7 天 */
export function weeklyWindow(
  now: Date = new Date(),
  days = 7,
): { from: string; to: string } {
  const to = now.getTime();
  const from = to - Math.max(1, Math.floor(days)) * 24 * 60 * 60 * 1000;
  return { from: new Date(from).toISOString(), to: new Date(to).toISOString() };
}

/**
 * 计算周进化后的新版本：权重来自 active 版本 + 最近一周反馈。
 * 返回 null 表示缺少可作为基线的版本。
 */
export function planEvolveVersion(
  versions: readonly StrategyVersionRow[],
  stats: FeedbackStats,
): { version: number; weights: StrategyWeights } | null {
  const active = versions.find((v) => v.active) ?? versions.slice().sort((a, b) => b.version - a.version)[0];
  if (!active) return null;
  return {
    version: nextVersion([...versions]),
    weights: evolveWeights(active.weights, stats),
  };
}

/* ------------------------------------------------------------------ */
/* 稳定分桶与解析（纯函数）                                             */
/* ------------------------------------------------------------------ */

/**
 * FNV-1a 32 位稳定哈希 → 0..9999 的分桶值。
 * 同一 subject + salt 在任何进程 / 任何时间得到同一结果，避免灰度抖动。
 */
export function bucketOf(subject: string, salt: string): number {
  const input = `${salt}:${subject}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % BUCKET_BASE;
}

/** 百分比输入（1..99）转万分比阈值；非法返回 null */
export function percentToBuckets(percent: unknown): number | null {
  if (typeof percent !== 'number' || !Number.isFinite(percent)) return null;
  if (!Number.isInteger(percent) || percent < 1 || percent > 99) return null;
  return percent * 100;
}

/**
 * 由版本历史与灰度状态解析某主体最终命中的版本。
 *
 * 容错口径（fail-safe）：
 *  - 灰度版本不存在 / 状态不是 canary / 阈值为 0 → 回基线；
 *  - active 版本行缺失 → 退到标记 active 的行，再退到最高版本；
 *  - 整条策略没有任何版本 → 返回 null，调用方降级为空，不抛错。
 */
export function resolveRollout(
  state: StrategyRolloutState | null | undefined,
  versions: readonly StrategyVersionRow[] | null | undefined,
  subject: string,
): ResolvedStrategy | null {
  const list = versions ?? [];
  if (list.length === 0) return null;

  const byVersion = (v: number): StrategyVersionRow | undefined =>
    list.find((row) => row.version === v);
  const highest = list.slice().sort((a, b) => b.version - a.version)[0];
  const baseline =
    (state ? byVersion(state.activeVersion) : undefined) ??
    list.find((row) => row.active) ??
    highest;
  if (!baseline) return null;

  const bucket = bucketOf(subject, state?.salt ?? '');
  const canaryVersion = state?.status === 'canary' ? state.canaryVersion : null;
  const canaryBuckets = state && canaryVersion !== null ? state.canaryBuckets : 0;
  const canaryRow = canaryVersion !== null ? byVersion(canaryVersion) : undefined;
  const useCanary = canaryRow !== undefined && canaryBuckets > 0 && bucket < canaryBuckets;
  const chosen = useCanary && canaryRow ? canaryRow : baseline;

  return {
    strategyName: chosen.strategyName,
    version: chosen.version,
    versionId: chosen.id,
    weights: { ...chosen.weights },
    source: useCanary ? 'canary' : 'stable',
    bucket,
    canaryBuckets,
    canaryVersion,
  };
}

/** 由版本历史懒初始化灰度状态（首次发布前 resolve / 灰度仍可工作） */
export function bootstrapRollout(
  strategyName: string,
  versions: readonly StrategyVersionRow[],
  now: Date = new Date(),
): StrategyRolloutState | null {
  const baseline =
    versions.find((v) => v.active) ??
    versions.slice().sort((a, b) => b.version - a.version)[0];
  if (!baseline) return null;
  return {
    strategyName,
    activeVersion: baseline.version,
    canaryVersion: null,
    canaryBuckets: 0,
    salt: 'jl-s2-v1',
    status: 'stable',
    previousActiveVersion: null,
    updatedAt: now.toISOString(),
    updatedBy: null,
  };
}

/* ------------------------------------------------------------------ */
/* 状态跃迁（纯函数）                                                   */
/* ------------------------------------------------------------------ */

/** 跃迁结果：成功返回 next state，失败返回错误码 */
export type TransitionResult =
  | { ok: true; next: StrategyRolloutState }
  | { ok: false; error: RolloutErrorCode };

/**
 * 发布：指定版本 100% 生效，清空灰度。
 * 切换到同一版本且无灰度时视为无效操作，避免制造无意义审计噪音。
 */
export function planPublish(
  state: StrategyRolloutState,
  versions: readonly StrategyVersionRow[],
  targetVersion: number,
): TransitionResult {
  if (!versions.some((v) => v.version === targetVersion)) {
    return { ok: false, error: 'VERSION_NOT_FOUND' };
  }
  if (state.activeVersion === targetVersion && state.canaryVersion === null) {
    return { ok: false, error: 'ALREADY_ACTIVE' };
  }
  return {
    ok: true,
    next: {
      ...state,
      activeVersion: targetVersion,
      canaryVersion: null,
      canaryBuckets: 0,
      status: 'stable',
      previousActiveVersion: state.activeVersion,
    },
  };
}

/** 开启 / 调整灰度：基线版本保持不变，canaryVersion 承接实验流量 */
export function planCanary(
  state: StrategyRolloutState,
  versions: readonly StrategyVersionRow[],
  targetVersion: number,
  percent: number,
): TransitionResult {
  const buckets = percentToBuckets(percent);
  if (buckets === null) return { ok: false, error: 'INVALID_PERCENT' };
  if (!versions.some((v) => v.version === targetVersion)) {
    return { ok: false, error: 'VERSION_NOT_FOUND' };
  }
  if (targetVersion === state.activeVersion) {
    return { ok: false, error: 'ALREADY_ACTIVE' };
  }
  return {
    ok: true,
    next: {
      ...state,
      canaryVersion: targetVersion,
      canaryBuckets: buckets,
      status: 'canary',
      previousActiveVersion: state.previousActiveVersion ?? state.activeVersion,
    },
  };
}

/** 灰度转正：实验版本成为基线，灰度清空 */
export function planPromote(state: StrategyRolloutState): TransitionResult {
  if (state.status !== 'canary' || state.canaryVersion === null) {
    return { ok: false, error: 'NO_CANARY' };
  }
  return {
    ok: true,
    next: {
      ...state,
      activeVersion: state.canaryVersion,
      canaryVersion: null,
      canaryBuckets: 0,
      status: 'stable',
      previousActiveVersion: state.activeVersion,
    },
  };
}

/**
 * 一键回滚：缺省回到上次生效版本；若基线未变则只撤销灰度、保留基线。
 * 回滚立即清空灰度，保证医生侧不会再命中实验权重。
 */
export function planRollback(
  state: StrategyRolloutState,
  versions: readonly StrategyVersionRow[],
  targetVersion?: number,
): TransitionResult {
  if (
    targetVersion !== undefined &&
    !versions.some((v) => v.version === targetVersion)
  ) {
    return { ok: false, error: 'VERSION_NOT_FOUND' };
  }
  const candidates = versions.filter((v) => v.version !== state.activeVersion);
  const fallback = candidates.slice().sort((a, b) => b.version - a.version)[0]?.version;
  // previousActiveVersion === activeVersion 表示基线未变、只开了灰度：
  // 此时「回滚」的语义是撤销灰度并保留基线，而不是误退到更老的版本。
  const target =
    targetVersion ??
    state.previousActiveVersion ??
    fallback ??
    state.activeVersion;
  if (!versions.some((v) => v.version === target)) {
    return { ok: false, error: 'NO_ROLLBACK_TARGET' };
  }
  return {
    ok: true,
    next: {
      ...state,
      activeVersion: target,
      canaryVersion: null,
      canaryBuckets: 0,
      status: 'rolled_back',
      previousActiveVersion: state.activeVersion,
    },
  };
}

/* ------------------------------------------------------------------ */
/* prompt 渲染（纯函数）                                                */
/* ------------------------------------------------------------------ */

/** 最多渲染 4 个类型，避免 prompt 膨胀 */
const MAX_RENDERED_WEIGHTS = 4;

/** 中文标签：仅白名单类型进入 prompt */
const TYPE_LABEL: Readonly<Record<string, string>> = {
  diagnosis: '诊断建议',
  drug: '用药建议',
  pathway: '临床路径',
  lab_interpret: '检验解读',
  treatment: '治疗方案',
  nursing: '护理建议',
  imaging: '影像建议',
  voice: '语音记录',
};

/**
 * 把命中结果渲染为 Agent 上下文段。
 * 只输出版本号、类型权重与灰度标记，不含主体 ID / 患者信息 / 原始反馈。
 */
export function renderStrategySection(resolved: ResolvedStrategy | null | undefined): string {
  if (!resolved) return '';
  const entries = Object.entries(resolved.weights)
    .filter(([type, w]) => ALLOWED_SUGGESTION_TYPES.has(type) && Number.isFinite(w) && w > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_RENDERED_WEIGHTS);
  if (entries.length === 0) return '';

  const weightsText = entries
    .map(([type, w]) => `${TYPE_LABEL[type] ?? type} ${(w * 100).toFixed(0)}%`)
    .join('、');
  const source = resolved.source === 'canary' ? '灰度实验版本' : '基线生效版本';
  return [
    `■ 推荐策略（v${resolved.version}｜${source}，仅调整展示优先级）`,
    `- 建议类型权重：${weightsText}`,
    '- 权重仅影响建议呈现顺序，不改变医学正确性判断；最终诊疗决策由执业医师做出。',
  ].join('\n');
}
