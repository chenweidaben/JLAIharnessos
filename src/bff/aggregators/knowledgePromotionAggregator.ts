/**
 * 健澜科技 jlmedaios - S3 知识晋升契约（个人 → 科室 → 医院）
 *
 * 断链诊断（AI 原生生效度审计）：
 *   hospitalKnowledgeAggregator.promoteToHospital 是纯函数，从未被任何路由调用，
 *   医院层连表都没有——「个人经验 → 科室经验 → 全院组织记忆」停在纯函数层，
 *   看板能看、生产链路接不上、出处不可追。
 *
 * 本模块给出 S3 的可测契约（纯函数、不触库、不改入参）：
 *  - gateDeptEntry：晋升门槛（标题/正文/使用次数/成功率；教训豁免成功率门槛）
 *  - planPromotion：逐条给出 promoted / merged / skipped 决策与理由
 *  - mergeHospitalEntry：同名条目合并口径（次数累加、成功率按次数加权、教训取或）
 *  - buildHospitalBaseline：按岗位角色从医院层组织记忆装配入职基线
 *  - buildPromotionLineageTrace：个人 → 科室 → 医院链路追溯视图
 *
 * 医疗安全（依据宪法第七章）：
 *  - 医院层不落任何个人标识符：作者仅保留在科室层，链路视图只暴露角色与时间；
 *  - 失败经验（教训）豁免成功率门槛但仍要求有真实使用次数，避免噪声上行；
 *  - 晋升只影响经验沉淀与展示，不改变医嘱、不强制改派诊疗方案。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import {
  type HospitalKnowledgeEntry,
  KNOWLEDGE_ROLES,
  type KnowledgeRole,
} from './hospitalKnowledgeAggregator';

/* ------------------------------------------------------------------ */
/* 类型                                                                */
/* ------------------------------------------------------------------ */

/** 科室层知识条目（与 medmuse.dept_knowledge 行对齐） */
export interface DeptKnowledgeSource {
  id: string;
  deptCode: string;
  knowledgeType: 'pathway' | 'drug' | 'diagnosis';
  title: string;
  content: string;
  /** 来源岗位角色 */
  sourceRole: KnowledgeRole;
  /** 是否失败经验（教训） */
  isLesson: boolean;
  /** 采纳成功率 0~1 */
  successRate: number;
  /** 累计使用次数 */
  usageCount: number;
  /** 个人层来源（staff_decision_memory.id），用于个人→科室追溯 */
  originEntryId: string | null;
  /** 科室层作者（个人标识符，绝不上行医院层） */
  authorId: string | null;
  updatedAt: string;
}

/** 晋升动作 */
export type PromotionAction = 'promoted' | 'merged' | 'skipped';

/** 跳过原因 */
export type PromotionSkipReason =
  | 'empty_title'
  | 'empty_content'
  | 'insufficient_usage'
  | 'low_success_rate'
  | 'already_promoted'
  | 'invalid_role';

/** 单条晋升决策 */
export interface PromotionPlanItem {
  /** 科室层条目 id */
  sourceEntryId: string;
  /** 来源科室 */
  deptCode: string;
  /** 来源条目标题 */
  sourceTitle: string;
  /** 晋升动作 */
  action: PromotionAction;
  /** 决策理由（skipped 时为跳过原因，其余为可读说明） */
  reason: string;
  /** 是否教训 */
  isLesson: boolean;
  /** 来源角色 */
  sourceRole: KnowledgeRole;
  /** 该条目使用次数 */
  usageCount: number;
  /** 该条目成功率 */
  successRate: number;
  /** 命中的医院层标题（promoted / merged 时有值） */
  targetTitle: string | null;
  /** 个人层来源 id（链路追溯用） */
  originEntryId: string | null;
}

/** 晋升计划汇总 */
export interface PromotionPlan {
  deptCode: string;
  items: PromotionPlanItem[];
  counts: {
    total: number;
    promoted: number;
    merged: number;
    skipped: number;
  };
}

/** 晋升结果统计（服务层返回给路由） */
export interface PromotionSummary {
  deptCode: string;
  promoted: number;
  merged: number;
  skipped: number;
  /** 医院层条目总数（晋升后） */
  hospitalTotal: number;
  /** 是否命中「全部已晋升过」而未做变更 */
  noop: boolean;
}

/** 链路追溯视图的一跳 */
export interface LineageTraceItem {
  /** 来源科室 */
  deptCode: string;
  /** 科室层条目 id */
  sourceEntryId: string;
  /** 科室层标题 */
  sourceTitle: string;
  /** 医院层标题 */
  hospitalTitle: string;
  /** 晋升动作 */
  action: PromotionAction;
  /** 个人层来源 id（可能为空） */
  originEntryId: string | null;
  /** 个人层来源角色（脱敏后只留角色） */
  originRole: string | null;
  /** 操作者（脱敏后只留角色） */
  actorRole: string | null;
  /** 晋升时间 */
  promotedAt: string;
}

/** 医院层知识（与 medmuse.hospital_knowledge 行对齐） */
export interface HospitalKnowledgeRow {
  id: string;
  title: string;
  content: string;
  knowledgeType: 'pathway' | 'drug' | 'diagnosis';
  sourceRole: KnowledgeRole;
  isLesson: boolean;
  priority: number;
  successRate: number;
  usageCount: number;
  sourceDeptCode: string | null;
  sourceEntryId: string | null;
  promotedAt: string;
}

/* ------------------------------------------------------------------ */
/* 常量                                                                */
/* ------------------------------------------------------------------ */

/** 晋升门槛：条目累计使用次数下限（从未被采用的经验不上行） */
export const PROMOTION_MIN_USAGE = 1;

/** 晋升门槛：常规知识的成功率下限（低于则不上行；教训豁免） */
export const PROMOTION_MIN_SUCCESS_RATE = 0.6;

/** 入职基线：教训条数上限 */
export const BASELINE_MAX_LESSONS = 2;

/** 入职基线：岗位经验条数上限 */
export const BASELINE_MAX_PRACTICES = 4;

/** Agent 上下文：医院层经验最多注入条数 */
export const CONTEXT_MAX_HOSPITAL_ENTRIES = 5;

/* ------------------------------------------------------------------ */
/* 角色归一                                                            */
/* ------------------------------------------------------------------ */

/**
 * 归一来源角色：iam 角色码 → 知识角色。
 * 医院层 / 科室层统一使用 doctor / nurse / pharma / admin；
 * 'pharmacist' 为 iam 侧药房岗角色码，映射为 'pharma'；
 * 未知角色一律回落 doctor（与 hospitalKnowledgeAggregator 口径一致）。
 */
export function normalizeKnowledgeRole(raw: string | null | undefined): KnowledgeRole {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === 'pharmacist' || value === 'pharma') return 'pharma';
  if (value === 'nurse') return 'nurse';
  if (value === 'admin') return 'admin';
  if (value === 'doctor') return 'doctor';
  return 'doctor';
}

/** 判断角色是否为受支持的知识角色（用于非法来源告警，不静默改写） */
export function isSupportedKnowledgeRole(raw: string | null | undefined): boolean {
  const value = (raw ?? '').trim().toLowerCase();
  return KNOWLEDGE_ROLES.includes(
    (value === 'pharmacist' ? 'pharma' : value) as KnowledgeRole,
  );
}

/* ------------------------------------------------------------------ */
/* 晋升门槛与计划（纯函数）                                             */
/* ------------------------------------------------------------------ */

/** 单条门禁结果 */
export type GateResult =
  | { ok: true }
  | { ok: false; reason: PromotionSkipReason; message: string };

/**
 * gateDeptEntry：判断一条科室知识能否晋升到医院层。
 *
 * 口径：
 *  - 标题 / 正文为空 → 跳过（无内容可沉淀）；
 *  - 累计使用次数 < PROMOTION_MIN_USAGE → 跳过（从未被采用的经验不上行）；
 *  - 常规知识成功率 < PROMOTION_MIN_SUCCESS_RATE → 跳过；
 *  - 失败经验（教训）豁免成功率门槛——它本就是低成功经验的教训，
 *    但仍要求有真实使用次数，避免把一次性笔误当组织记忆。
 */
export function gateDeptEntry(entry: DeptKnowledgeSource): GateResult {
  if (!(entry.title ?? '').trim()) {
    return { ok: false, reason: 'empty_title', message: '标题为空，不晋升' };
  }
  if (!(entry.content ?? '').trim()) {
    return { ok: false, reason: 'empty_content', message: '正文为空，不晋升' };
  }
  if (!Number.isFinite(entry.usageCount) || entry.usageCount < PROMOTION_MIN_USAGE) {
    return {
      ok: false,
      reason: 'insufficient_usage',
      message: `使用次数不足（<${PROMOTION_MIN_USAGE}），不晋升`,
    };
  }
  if (
    !entry.isLesson &&
    (!Number.isFinite(entry.successRate) || entry.successRate < PROMOTION_MIN_SUCCESS_RATE)
  ) {
    return {
      ok: false,
      reason: 'low_success_rate',
      message: `成功率低于 ${PROMOTION_MIN_SUCCESS_RATE}，不晋升`,
    };
  }
  return { ok: true };
}

/** 计划参数 */
export interface PlanPromotionOptions {
  /** 目标科室编码 */
  deptCode: string;
  /** 已晋升过的科室层条目 id（幂等：重复晋升不重复计数） */
  alreadyPromotedEntryIds?: ReadonlySet<string>;
  /** 医院层已存在的标题集合（命中即合并） */
  existingHospitalTitles?: ReadonlySet<string>;
}

/**
 * planPromotion：逐条给出晋升决策。
 *
 * 幂等口径：已出现在留痕中的科室条目（alreadyPromotedEntryIds）一律 skipped，
 *   避免重复晋升把使用次数翻倍——留痕表 append-only，是幂等判定的唯一依据。
 *
 * 纯函数：不修改入参，返回新数组。
 */
export function planPromotion(
  entries: readonly DeptKnowledgeSource[],
  options: PlanPromotionOptions,
): PromotionPlan {
  const deptCode = options.deptCode;
  const already = options.alreadyPromotedEntryIds ?? new Set<string>();
  const existingTitles = new Set(options.existingHospitalTitles ?? new Set<string>());
  const items: PromotionPlanItem[] = [];

  for (const entry of entries) {
    const base = {
      sourceEntryId: entry.id,
      deptCode: entry.deptCode || deptCode,
      sourceTitle: (entry.title ?? '').trim(),
      isLesson: entry.isLesson,
      sourceRole: entry.sourceRole,
      usageCount: entry.usageCount,
      successRate: entry.successRate,
      originEntryId: entry.originEntryId,
    };

    if (already.has(entry.id)) {
      items.push({
        ...base,
        action: 'skipped',
        reason: 'already_promoted',
        targetTitle: null,
      });
      continue;
    }

    const gate = gateDeptEntry(entry);
    if (!gate.ok) {
      items.push({
        ...base,
        action: 'skipped',
        reason: gate.reason,
        targetTitle: null,
      });
      continue;
    }

    const title = base.sourceTitle;
    if (existingTitles.has(title)) {
      existingTitles.delete(title);
      items.push({
        ...base,
        action: 'merged',
        reason: '同名条目已存在于医院层，按使用次数合并',
        targetTitle: title,
      });
      continue;
    }

    existingTitles.add(title);
    items.push({
      ...base,
      action: 'promoted',
      reason: '新建医院层条目',
      targetTitle: title,
    });
  }

  return {
    deptCode,
    items,
    counts: {
      total: items.length,
      promoted: items.filter((i) => i.action === 'promoted').length,
      merged: items.filter((i) => i.action === 'merged').length,
      skipped: items.filter((i) => i.action === 'skipped').length,
    },
  };
}

/* ------------------------------------------------------------------ */
/* 合并口径（与 SQL 侧 ON CONFLICT 加权口径一致）                        */
/* ------------------------------------------------------------------ */

/** 医院层条目合并输入 */
export interface HospitalMergeInput {
  /** 既有成功率 */
  successRate: number;
  /** 既有使用次数 */
  usageCount: number;
  /** 既有教训标记 */
  isLesson: boolean;
  /** 既有正文 */
  content: string;
  /** 新条目成功率 */
  incomingSuccessRate: number;
  /** 新条目使用次数 */
  incomingUsageCount: number;
  /** 新条目教训标记 */
  incomingIsLesson: boolean;
  /** 新条目正文 */
  incomingContent: string;
}

/** 合并结果 */
export interface HospitalMergeResult {
  successRate: number;
  usageCount: number;
  isLesson: boolean;
  content: string;
}

/**
 * mergeHospitalEntry：同名医院层条目的合并口径。
 *
 *  - 使用次数累加；
 *  - 成功率按使用次数加权平均；
 *  - 教训标记取「或」（任一侧是教训，合并后仍是教训，置顶优先不丢）；
 *  - 正文取成功率更高的一方（同等时取新条目），避免低质量正文覆盖高质量沉淀。
 */
export function mergeHospitalEntry(input: HospitalMergeInput): HospitalMergeResult {
  const usageCount = Math.max(0, input.usageCount) + Math.max(0, input.incomingUsageCount);
  const weighted =
    usageCount > 0
      ? (input.successRate * Math.max(0, input.usageCount) +
          input.incomingSuccessRate * Math.max(0, input.incomingUsageCount)) /
        usageCount
      : input.incomingSuccessRate;
  const successRate = Math.round(weighted * 10000) / 10000;
  const isLesson = input.isLesson || input.incomingIsLesson;
  const content =
    input.incomingSuccessRate > input.successRate ? input.incomingContent : input.content;
  return { successRate, usageCount, isLesson, content };
}

/* ------------------------------------------------------------------ */
/* 入职基线                                                            */
/* ------------------------------------------------------------------ */

/** 入职基线（与 hospitalKnowledgeAggregator.HospitalBaseline 同形） */
export interface HospitalBaselineView {
  role: KnowledgeRole;
  deptCode: string;
  tier: 'hospital';
  entries: HospitalKnowledgeEntry[];
  generatedAt: string;
}

/** 入职基线装配参数 */
export interface BuildBaselineOptions {
  role: string | null | undefined;
  deptCode: string | null | undefined;
  maxLessons?: number;
  maxPractices?: number;
  now?: Date;
}

/**
 * buildHospitalBaseline：从医院层组织记忆装配新员工入职基线。
 *
 * 口径：
 *  - 教训（isLesson）跨岗位共享：任何岗位入职都要先避坑，单独成桶置顶；
 *  - 岗位经验按 sourceRole 匹配当前岗位，无匹配时回落全院通用条目；
 *  - 排序：教训置顶 → 成功率降序 → 使用次数降序 → 标题字典序，结果确定可单测；
 *  - 不输出任何个人标识符（医院层本身已脱敏，这里只做选取与裁剪）。
 */
export function buildHospitalBaseline(
  entries: readonly HospitalKnowledgeRow[],
  options: BuildBaselineOptions,
): HospitalBaselineView {
  const role = normalizeKnowledgeRole(options.role);
  const deptCode = (options.deptCode ?? '').trim();
  const maxLessons = options.maxLessons ?? BASELINE_MAX_LESSONS;
  const maxPractices = options.maxPractices ?? BASELINE_MAX_PRACTICES;

  const usable = (entries ?? []).filter(
    (e) => e && (e.title ?? '').trim() && (e.content ?? '').trim(),
  );
  const rank = (a: HospitalKnowledgeRow, b: HospitalKnowledgeRow): number => {
    if (a.isLesson !== b.isLesson) return a.isLesson ? -1 : 1;
    if (b.successRate !== a.successRate) return b.successRate - a.successRate;
    if (b.usageCount !== a.usageCount) return b.usageCount - a.usageCount;
    return a.title.localeCompare(b.title);
  };

  const lessons = usable.filter((e) => e.isLesson).sort(rank).slice(0, maxLessons);
  const roleMatched = usable.filter((e) => !e.isLesson && e.sourceRole === role).sort(rank);
  const practices = (roleMatched.length > 0
    ? roleMatched
    : usable.filter((e) => !e.isLesson).sort(rank)
  ).slice(0, maxPractices);

  const toEntry = (row: HospitalKnowledgeRow): HospitalKnowledgeEntry => ({
    id: row.id,
    deptCode: row.sourceDeptCode ?? '',
    tier: 'hospital',
    title: row.title,
    content: row.content,
    sourceRole: row.sourceRole,
    isLesson: row.isLesson,
    priority: row.isLesson ? 1 : 2,
    successRate: row.successRate,
    usageCount: row.usageCount,
    updatedAt: row.promotedAt,
  });

  return {
    role,
    deptCode,
    tier: 'hospital',
    entries: [...lessons, ...practices].map(toEntry),
    generatedAt: (options.now ?? new Date()).toISOString(),
  };
}

/* ------------------------------------------------------------------ */
/* 链路追溯与 prompt 渲染                                               */
/* ------------------------------------------------------------------ */

/**
 * buildPromotionLineageTrace：把留痕行投影成「个人 → 科室 → 医院」链路视图。
 *
 * 脱敏口径：只暴露来源角色与时间，不回显操作者姓名与个人标识符。
 */
export function buildPromotionLineageTrace(
  rows: readonly LineageTraceItem[],
  limit = 50,
): LineageTraceItem[] {
  const max = Number.isFinite(limit) ? Math.min(Math.max(Math.floor(limit), 1), 200) : 50;
  return [...(rows ?? [])].slice(0, max);
}

/**
 * renderHospitalKnowledgeSection：把医院层组织记忆渲染为 Agent 上下文段。
 *
 * 只渲染「教训 / 岗位经验 + 标题」两级标签与正文摘要，不含作者 / 科室 / 时间，
 * 避免把组织记忆渲染成可指认到具体个人的记录。
 */
export function renderHospitalKnowledgeSection(
  entries: readonly HospitalKnowledgeRow[] | null | undefined,
): string {
  const list = (entries ?? [])
    .filter((e) => e && (e.title ?? '').trim() && (e.content ?? '').trim())
    .sort((a, b) => {
      if (a.isLesson !== b.isLesson) return a.isLesson ? -1 : 1;
      if (b.successRate !== a.successRate) return b.successRate - a.successRate;
      return b.usageCount - a.usageCount;
    })
    .slice(0, CONTEXT_MAX_HOSPITAL_ENTRIES);
  if (list.length === 0) return '';

  const lines = list.map((e) => {
    const tag = e.isLesson ? '教训' : '经验';
    const content = e.content.trim().slice(0, 60);
    return `- [${tag}] ${e.title.trim()}：${content}`;
  });
  return [
    '■ 全院组织记忆（跨科室共享，已脱敏）',
    ...lines,
    '- 仅为院内经验参考，不改变医学正确性判断；最终诊疗决策由执业医师做出。',
  ].join('\n');
}
