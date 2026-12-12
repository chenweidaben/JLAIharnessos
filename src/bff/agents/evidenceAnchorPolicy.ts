/**
 * 健澜AI原生医院操作系统OS — 证据锚定缺口策略层（升级蓝图 S9）
 *
 * 背景：S5 `anchorEvidence` 已经能产出「带编号、带版本、带逐句回链」的引用块，并在
 * 无依据时置 `markedNoEvidence`；S8 `goldenGate` 已经把 `MISSING_EVIDENCE` 这类
 * 原因码纳入可执行门禁。但生产链路中间还缺一层：**锚点缺失时该说什么、缺在哪个
 * 科室的哪一条、这条缺口属于哪一级风险**——此前只是「有块 / 无块」二值，调用方
 * 无法据此做结构化拒答，也无法把缺口回流到评测与门禁。
 *
 * 本模块补齐这一层（纯函数、无状态、不连 DB、不发网络请求）：
 *   1. 把 `AnchoredEvidenceResult` 的缺口归一为 **带原因码 / 带风险级别 / 带定位**
 *      的 `AnchorGap`，原因码与 S8 `GoldenCaseFailureReason` 同名对齐；
 *   2. 按「任 P0 → REFUSE、有 P1/P2 → CAUTION、无缺口 → PASS」给出三态决策，
 *      并生成**结构化拒答文案**（含科室 + 条款 + 补证据建议），不臆造结论；
 *   3. 对缺口集合做规范化指纹（64 位 FNV-1a，16 位 hex），供上报去重、基线比对；
 *   4. 提供 `toGateReasonCodes`，让锚定缺口可以直接喂给 S8 门禁/评测口径。
 *
 * 判定口径（默认，均可在 options 中收紧或置为 false，不允许放宽到「无证据也放行」）：
 *   - 无引用 / 守卫拒答 / 校验 BLOCK / 守卫不允许 → P0 REFUSE；
 *   - 未回链句子占比 > 阈值（默认 0.2）→ P0 REFUSE；存在未回链但未超阈值 → P1 CAUTION；
 *   - 全部引用缺条款定位 → P0 REFUSE（无法指向具体条款即不可作为临床依据）；
 *     部分引用缺科室或条款 → P1 CAUTION；
 *   - 引用缺生效日期 → P2 CAUTION（可读但版本不可追溯）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Citation } from '@/knowledge-platform/citation/citationProtocol.js';
import type { EvidenceLevel } from '@/security/ai/types.js';

import type { AnchoredEvidenceResult, SentenceCitationLink } from './evidenceCitationBridge';

// ============================================================================
// 对外类型契约
// ============================================================================

/**
 * 锚定缺口原因码。
 * `MISSING_EVIDENCE` / `VERDICT_MISMATCH` 与 S8 `GoldenCaseFailureReason` 同名，
 * 便于同一套门禁统计；其余为本层新增的锚定专用码。
 */
export type AnchorGapCode =
  | 'MISSING_EVIDENCE'
  | 'GUARD_REJECTED'
  | 'VERDICT_BLOCK'
  | 'SUPERSEDED_ONLY'
  | 'UNLINKED_SENTENCE'
  | 'MISSING_LOCATOR'
  | 'UNVERIFIED_SOURCE';

/** 缺口风险级别（P0 为临床安全红线，一律拒答） */
export type AnchorGapSeverity = 'P0' | 'P1' | 'P2';

/** 三态决策：放行 / 带警示放行 / 拒答 */
export type AnchorDecision = 'PASS' | 'CAUTION' | 'REFUSE';

/** 缺口定位：科室 + 条款路径 + 来源名（缺失为 null，不补造） */
export interface AnchorLocator {
  department: string | null;
  clausePath: string | null;
  sourceName: string | null;
}

/** 单条锚定缺口 */
export interface AnchorGap {
  code: AnchorGapCode;
  severity: AnchorGapSeverity;
  /** 人可读说明（含具体引用/句子，便于质控复核） */
  detail: string;
  /** 触发缺口的引用编号（如 "[2]"），句子级缺口可为空 */
  refId?: string;
  /** 触发缺口的正文原句（仅句子级缺口） */
  sentence?: string;
  /** 该缺口指向的科室/条款定位 */
  locator: AnchorLocator;
  /** 补证据建议（结构化拒答文案直接引用） */
  remedy: string;
}

/** 锚定缺口策略报告 */
export interface AnchorGapReport {
  decision: AnchorDecision;
  level: EvidenceLevel;
  gaps: AnchorGap[];
  /** 缺口去重后的定位清单（科室 + 条款），用于「请补充哪个科室的哪一条」 */
  locators: AnchorLocator[];
  /** 结构化拒答文案；decision=REFUSE 时必非空，其余为 null */
  refusal: string | null;
  /** 缺口集合的规范化指纹（16 位 hex），空缺口为稳定常量 */
  fingerprint: string;
  stats: { p0: number; p1: number; p2: number };
}

/** 策略选项；默认值即最严格口径，只允许收紧不允许放宽 */
export interface AnchorPolicyOptions {
  /** 调用方声明的科室上下文（引用本身无科室时作为兜底定位） */
  department?: string;
  /** 允许的未回链句占比上限，默认 0.2；> 1 视为非法并回落到默认 */
  maxUnlinkedRatio?: number;
  /** 是否要求引用具备科室/条款定位，默认 true */
  requireLocator?: boolean;
  /** 正文句总数上限，避免超长正文拖垮指纹（默认 200） */
  maxSentences?: number;
}

const DEFAULT_MAX_UNLINKED_RATIO = 0.2;
const DEFAULT_MAX_SENTENCES = 200;
const EMPTY_GAP_FINGERPRINT = '0000000000000000';

const DEPARTMENT_SUFFIX_RE = /(科|部|处|室|中心|门诊|病房|药房|检验科|影像科)$/;
const CLAUSE_RE = /(第[0-9一二三四五六七八九十百]+[条款章节]|[0-9]+(?:\.[0-9]+)+|[A-Za-z]-[0-9]+)/;

// ============================================================================
// 纯函数：定位解析
// ============================================================================

function normalizeText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * 从 `sectionPath`（形如「院感科/多重耐药菌隔离制度/第3.2条」）与来源名解析定位。
 * 只做结构化拆分，不猜测、不补造：解析不出即返回 null。
 */
export function parseLocator(
  sectionPath: string | undefined,
  sourceName?: string,
): AnchorLocator {
  const path = normalizeText(sectionPath);
  const source = normalizeText(sourceName);
  let department: string | null = null;
  let clausePath: string | null = null;

  if (path.length > 0) {
    const segments = path
      .split(/[/\\>|·]+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    for (const segment of segments) {
      if (department === null && DEPARTMENT_SUFFIX_RE.test(segment)) department = segment;
      if (clausePath === null && CLAUSE_RE.test(segment)) clausePath = segment;
    }
    // 单段路径本身即条款（如「第3.2条」）时，clause 优先于科室判定
    if (clausePath === null && CLAUSE_RE.test(path)) clausePath = path;
  }

  return {
    department,
    clausePath,
    sourceName: source.length > 0 ? source : null,
  };
}

function locatorForCitation(citation: Citation, fallbackDepartment?: string): AnchorLocator {
  const parsed = parseLocator(citation.sectionPath, citation.sourceName);
  // 科室兜底顺序：路径首段 → 来源名本身即科室（如「院感科」）→ 调用方声明 → null。
  // 只接受形如科室的名称，普通来源（「院内制度汇编」）不冒充科室。
  const sourceAsDepartment =
    parsed.sourceName !== null && DEPARTMENT_SUFFIX_RE.test(parsed.sourceName) ? parsed.sourceName : null;
  return {
    department: parsed.department ?? sourceAsDepartment ?? (normalizeText(fallbackDepartment) || null),
    clausePath: parsed.clausePath,
    sourceName: parsed.sourceName,
  };
}

function locatorKey(locator: AnchorLocator): string {
  return `${locator.department ?? ''}|${locator.clausePath ?? ''}|${locator.sourceName ?? ''}`;
}

function describeLocator(locator: AnchorLocator): string {
  const parts: string[] = [];
  if (locator.department) parts.push(`科室=${locator.department}`);
  if (locator.clausePath) parts.push(`条款=${locator.clausePath}`);
  if (locator.sourceName) parts.push(`来源=${locator.sourceName}`);
  return parts.length > 0 ? parts.join('，') : '定位缺失';
}

// ============================================================================
// 纯函数：指纹
// ============================================================================

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** 64 位 FNV-1a（BigInt），16 位 hex；与 S8 `datasetFingerprint` 同算法族 */
function fnv1a64Hex(input: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= BigInt(input.charCodeAt(i));
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, '0');
}

/** 缺口集合指纹：只取语义字段、按 severity/code/refId/sentence 排序后归一 */
export function fingerprintGaps(gaps: AnchorGap[]): string {
  if (!Array.isArray(gaps) || gaps.length === 0) return EMPTY_GAP_FINGERPRINT;
  const canonical = gaps.map((gap) => ({
    code: gap.code,
    severity: gap.severity,
    detail: gap.detail,
    refId: gap.refId ?? null,
    sentence: gap.sentence ?? null,
    department: gap.locator.department,
    clausePath: gap.locator.clausePath,
  }));
  return fnv1a64Hex(stableStringify(canonical));
}

// ============================================================================
// 纯函数：缺口归集
// ============================================================================

function sentenceCount(links: SentenceCitationLink[], max: number): {
  total: number;
  unlinked: SentenceCitationLink[];
} {
  const bounded = links.slice(0, max);
  return {
    total: bounded.length,
    unlinked: bounded.filter((link) => link.refIds.length === 0),
  };
}

function resolveMaxUnlinkedRatio(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_MAX_UNLINKED_RATIO;
  if (value < 0) return 0;
  if (value > 1) return DEFAULT_MAX_UNLINKED_RATIO;
  return value;
}

function resolveMaxSentences(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) return DEFAULT_MAX_SENTENCES;
  return value;
}

/**
 * 主入口：把 S5 锚定结果转成结构化缺口报告（纯函数）。
 *
 * 不修改入参、不产生副作用；给定相同入参恒得相同输出（含指纹）。
 */
export function buildAnchorGapReport(
  result: AnchoredEvidenceResult,
  options: AnchorPolicyOptions = {},
): AnchorGapReport {
  const citations = Array.isArray(result.citations) ? result.citations : [];
  const links = Array.isArray(result.sentenceLinks) ? result.sentenceLinks : [];
  const superseded = Array.isArray(result.superseded) ? result.superseded : [];
  const requireLocator = options.requireLocator !== false;
  const maxRatio = resolveMaxUnlinkedRatio(options.maxUnlinkedRatio);
  const maxSentences = resolveMaxSentences(options.maxSentences);
  const level: EvidenceLevel = result.level ?? 'none';
  const gaps: AnchorGap[] = [];

  const citationLocators = citations.map((citation) => ({
    citation,
    locator: locatorForCitation(citation, options.department),
  }));
  const primaryLocator = citationLocators[0]?.locator ?? {
    department: normalizeText(options.department) || null,
    clausePath: null,
    sourceName: null,
  };

  // 1) 无引用 / 守卫拒答：先区分「只命中被取代旧版」这一可解释形态
  if (citations.length === 0) {
    const onlySuperseded = superseded.length > 0;
    gaps.push({
      code: onlySuperseded ? 'SUPERSEDED_ONLY' : 'MISSING_EVIDENCE',
      severity: 'P0',
      detail: onlySuperseded
        ? `仅命中已被新版取代的旧版依据（${superseded.map((s) => `《${s.title}》`).join('、')}），未取得现行有效条款。`
        : '候选结论没有任何可用引用条目，无法回链到现行有效制度条款。',
      locator: primaryLocator,
      remedy: onlySuperseded
        ? '请检索该制度的最新生效版本后重试；历史版本仅可用于追溯，不得作为现行依据。'
        : '请补充院内现行制度/指南原文命中（含科室与条款），或由责任科室出具书面说明后重述结论。',
    });
  }

  // 2) 守卫与校验闸门
  if (result.markedNoEvidence && citations.length > 0) {
    gaps.push({
      code: 'MISSING_EVIDENCE',
      severity: 'P0',
      detail: '存在检索命中，但候选结论未引用任何条目（正文与依据断链）。',
      locator: primaryLocator,
      remedy: '请逐句标注引用编号并确认依据条款与结论一致，再输出结论。',
    });
  }
  if (result.allowed === false) {
    gaps.push({
      code: 'GUARD_REJECTED',
      severity: 'P0',
      detail: '证据级别守卫判定不允许放行该候选结论。',
      locator: primaryLocator,
      remedy: '请按守卫提示补足证据级别所需材料，或改为资料不足的结构化说明。',
    });
  }
  if (result.verdict === 'BLOCK') {
    gaps.push({
      code: 'VERDICT_BLOCK',
      severity: 'P0',
      detail: '引用编号未闭合或必填字段缺失，引用校验结论为 BLOCK。',
      locator: primaryLocator,
      remedy: '请修正未闭合的引用编号与缺失的引用字段（标题/章节/来源/原文摘录）后重试。',
    });
  }

  // 3) 逐句回链覆盖
  const { total, unlinked } = sentenceCount(links, maxSentences);
  if (total > 0 && unlinked.length > 0) {
    const ratio = unlinked.length / total;
    const sample = unlinked.slice(0, 3);
    const detailBase = `${unlinked.length}/${total} 句未回链到任何引用编号（占比 ${(ratio * 100).toFixed(1)}%）。`;
    if (ratio > maxRatio) {
      for (const link of sample) {
        gaps.push({
          code: 'UNLINKED_SENTENCE',
          severity: 'P0',
          detail: `${detailBase}示例句：${truncate(link.sentence, 80)}`,
          sentence: truncate(link.sentence, 120),
          locator: primaryLocator,
          remedy: '请为每个可核查结论句标注 [n] 编号；无法回链的句子须改为资料不足说明或删除。',
        });
      }
    } else {
      gaps.push({
        code: 'UNLINKED_SENTENCE',
        severity: 'P1',
        detail: detailBase,
        locator: primaryLocator,
        remedy: '未回链句子建议补标注引用，或显式标注为「一般性说明（非结论）」。',
      });
    }
  }

  // 4) 定位完整性（科室 + 条款）
  if (requireLocator && citations.length > 0) {
    const missingClause = citationLocators.filter((item) => item.locator.clausePath === null);
    const missingDepartment = citationLocators.filter((item) => item.locator.department === null);
    const allMissingClause = missingClause.length === citations.length;
    if (missingClause.length > 0) {
      const severity: AnchorGapSeverity = allMissingClause ? 'P0' : 'P1';
      const targets = missingClause.slice(0, 3).map((item) => `${item.citation.refId}《${item.citation.title}》`);
      gaps.push({
        code: 'MISSING_LOCATOR',
        severity,
        detail: allMissingClause
          ? `全部引用缺少条款级定位（${targets.join('、')}），无法指向具体条款。`
          : `部分引用缺少条款级定位（${targets.join('、')}）。`,
        refId: missingClause[0]?.citation.refId,
        locator: missingClause[0]?.locator ?? primaryLocator,
        remedy: '请以「科室/制度名/条款号」形式回填 sectionPath，或由质控科核对制度条款编号后重述。',
      });
    }
    if (missingDepartment.length > 0) {
      gaps.push({
        code: 'MISSING_LOCATOR',
        severity: 'P1',
        detail: `${missingDepartment.length}/${citations.length} 条引用未解析出责任科室（${missingDepartment
          .slice(0, 3)
          .map((item) => item.citation.refId)
          .join('、')}）。`,
        refId: missingDepartment[0]?.citation.refId,
        locator: missingDepartment[0]?.locator ?? primaryLocator,
        remedy: '请在引用 sectionPath 首段标注责任科室（如「院感科/…」），或由调用方显式传入科室上下文。',
      });
    }
  }

  // 5) 版本可追溯性（仅在有引用时才有意义）
  const undated = citations.filter((citation) => normalizeText(citation.effectiveDate).length === 0);
  if (undated.length > 0) {
    gaps.push({
      code: 'UNVERIFIED_SOURCE',
      severity: 'P2',
      detail: `${undated.length}/${citations.length} 条引用缺少生效日期（${undated
        .slice(0, 3)
        .map((item) => item.refId)
        .join('、')}），版本不可追溯。`,
      refId: undated[0]?.refId,
      locator: locatorForCitation(undated[0], options.department),
      remedy: '请回填制度生效日期（YYYY-MM-DD），以便按「取最新版本」规则消解冲突。',
    });
  }

  // 排序：P0 在前，同级按原因码与引用编号稳定排序；保证指纹与展示可复现
  gaps.sort((a, b) => {
    const rank: Record<AnchorGapSeverity, number> = { P0: 0, P1: 1, P2: 2 };
    const bySeverity = rank[a.severity] - rank[b.severity];
    if (bySeverity !== 0) return bySeverity;
    const byCode = a.code.localeCompare(b.code);
    if (byCode !== 0) return byCode;
    return (a.refId ?? '').localeCompare(b.refId ?? '');
  });

  const stats = {
    p0: gaps.filter((g) => g.severity === 'P0').length,
    p1: gaps.filter((g) => g.severity === 'P1').length,
    p2: gaps.filter((g) => g.severity === 'P2').length,
  };

  const decision: AnchorDecision =
    stats.p0 > 0 ? 'REFUSE' : stats.p1 > 0 || stats.p2 > 0 ? 'CAUTION' : 'PASS';

  const locatorMap = new Map<string, AnchorLocator>();
  for (const gap of gaps) {
    const key = locatorKey(gap.locator);
    if (!locatorMap.has(key)) locatorMap.set(key, gap.locator);
  }
  for (const item of citationLocators) {
    const key = locatorKey(item.locator);
    if (!locatorMap.has(key)) locatorMap.set(key, item.locator);
  }
  const locators = [...locatorMap.values()];

  const report: AnchorGapReport = {
    decision,
    level,
    gaps,
    locators,
    refusal: null,
    fingerprint: fingerprintGaps(gaps),
    stats,
  };
  return decision === 'REFUSE' ? { ...report, refusal: renderRefusal(report) } : report;
}

function truncate(text: string, max: number): string {
  const value = normalizeText(text);
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

/**
 * 结构化拒答文案（纯函数）：明确「不给结论」、逐条列缺口与定位、给出补证据路径，
 * 并声明不得据此处方/执行医嘱。文案不含任何临床结论，避免被当作依据二次引用。
 */
export function renderRefusal(report: AnchorGapReport): string {
  const blocking = report.gaps.filter((gap) => gap.severity === 'P0');
  const lines: string[] = ['【证据不足，系统拒绝给出结论】'];
  lines.push('依据链未闭合，本系统不提供无证据支撑的医疗结论，以下为缺口与定位：');
  blocking.forEach((gap, index) => {
    lines.push(
      `${index + 1}. [${gap.code}] ${gap.detail} —— ${describeLocator(gap.locator)}`,
    );
  });
  const p1p2 = report.gaps.filter((gap) => gap.severity !== 'P0');
  if (p1p2.length > 0) {
    lines.push('需一并改善（不阻塞放行但影响可追溯性）：');
    p1p2.forEach((gap) => {
      lines.push(`- [${gap.code}/${gap.severity}] ${gap.detail}`);
    });
  }
  lines.push(`补证据建议：${blocking[0]?.remedy ?? '请补齐现行制度条款与逐句引用后重试。'}`);
  lines.push('处置要求：请由责任科室（主治及以上）复核并补充书面依据后重述结论；本段文字不得作为处方、医嘱或质控判定依据。');
  return lines.join('\n');
}

/**
 * 缺口 → S8 门禁原因码（供 `goldenGate` / 评测统计直接消费）。
 * 仅映射语义等价的码，避免把锚定专用缺口硬塞进评测口径造成误报：
 *   MISSING_EVIDENCE / SUPERSEDED_ONLY / UNLINKED_SENTENCE → MISSING_EVIDENCE
 *   VERDICT_BLOCK / GUARD_REJECTED                      → VERDICT_MISMATCH
 *   定位缺失与版本缺失属可追溯性问题，不进入失败原因码（由 stats 单独统计）。
 */
export function toGateReasonCodes(
  report: AnchorGapReport,
): ('MISSING_EVIDENCE' | 'VERDICT_MISMATCH')[] {
  const codes = new Set<'MISSING_EVIDENCE' | 'VERDICT_MISMATCH'>();
  for (const gap of report.gaps) {
    if (gap.severity !== 'P0') continue;
    if (gap.code === 'VERDICT_BLOCK' || gap.code === 'GUARD_REJECTED') codes.add('VERDICT_MISMATCH');
    else if (
      gap.code === 'MISSING_EVIDENCE' ||
      gap.code === 'SUPERSEDED_ONLY' ||
      gap.code === 'UNLINKED_SENTENCE'
    ) {
      codes.add('MISSING_EVIDENCE');
    }
  }
  return [...codes].sort();
}
