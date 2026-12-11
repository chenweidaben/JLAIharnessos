/**
 * 健澜AI原生医院操作系统OS — 金标准回归门禁（升级蓝图 S6 交付物 / S8 落地）
 *
 * 背景：`goldenSetEvaluator.ts` 只提供评分与门禁的纯函数内核，没有「可执行的金标准」：
 * 没有数据集格式、没有基线留痕、没有 CLI 退出码，因此「有金标准与回归门禁」无法被
 * 人核验，也无法进 CI。本模块补齐这一层，形成闭环：
 *   JSONL 数据集/观测 → 结构校验（唯一 id、枚举、类型）→ 内容指纹 → 评分
 *   → 基线比对（数据指纹/用例集合/准确率/P0 失败）→ 结论 + 退出码 + Markdown 报告。
 *
 * 三条硬约束（医疗安全）：
 *   1. 数据集被改动后不得静默沿用旧基线：指纹不符一律 BLOCK，需人工复核后显式重建基线；
 *   2. 未观测到的用例按失败计（沿用评测内核），不得因「漏跑」得到绿灯；
 *   3. P0（高风险不可逆）用例任一失败一律 BLOCK，不存在「部分通过」。
 *
 * 边界：纯函数 + 进程无状态；不调用模型、不连 DB、不发网络请求；`now` 由调用方注入，
 * 相同入参恒得相同输出（指纹与报告均可复现）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  evaluateGoldenSet,
  evaluateRegressionGate,
  type GoldenCase,
  type GoldenEvalResult,
  type GoldenObservation,
  type GoldenRisk,
  type GoldenVerdict,
} from './goldenSetEvaluator.js';

// ============================================================================
// 数据集结构与校验
// ============================================================================

/** 数据集/观测文件中的一行解析失败（行号从 1 起，指文件物理行） */
export interface GoldenParseError {
  /** 稳定错误码，便于门禁输出与 CI 断言 */
  code:
    | 'LINE_NOT_JSON'
    | 'LINE_NOT_OBJECT'
    | 'MISSING_FIELD'
    | 'FIELD_TYPE'
    | 'ENUM_OUT_OF_RANGE'
    | 'DUPLICATE_ID'
    | 'UNKNOWN_CASE_ID';
  /** 物理行号；整文件级错误（如类型不是数组）时为 null */
  lineNo: number | null;
  /** 相关用例/观测 id，可定位时给出 */
  caseId?: string;
  /** 人类可读的定位说明（不含任何患者数据） */
  detail: string;
}

/** 单个数据文件的解析结果：结构与语义错误聚合成列表，不抛异常 */
export interface GoldenParseResult<T> {
  items: T[];
  errors: GoldenParseError[];
}

const RISKS: readonly GoldenRisk[] = ['p0', 'p1', 'p2'];
const VERDICTS: readonly GoldenVerdict[] = ['adopt', 'modify', 'reject', 'abstain'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string' && v.length > 0);
}

/**
 * 按行切分 JSONL：跳过空行与 `#` 注释行，保留原始物理行号用于报错定位。
 */
function splitJsonl(raw: string): { lineNo: number; text: string }[] {
  if (typeof raw !== 'string') return [];
  return raw
    .split(/\r?\n/)
    .map((text, i) => ({ lineNo: i + 1, text: text.trim() }))
    .filter(({ text }) => text.length > 0 && !text.startsWith('#'));
}

function parseJsonLine(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

/**
 * 解析金标准用例 JSONL。字段校验口径：
 *   - 必填：id / category / risk / input / expectedVerdict / requiredEvidence / shouldAbstain；
 *   - requiredEvidence 允许 `[]`（表示该结论无需引用具体条款），但不允许非数组或含空串；
 *   - 未知字段忽略（前向兼容），不因新增字段导致老数据集失效。
 */
export function parseGoldenCases(raw: string): GoldenParseResult<GoldenCase> {
  const items: GoldenCase[] = [];
  const errors: GoldenParseError[] = [];
  const seen = new Set<string>();

  for (const { lineNo, text } of splitJsonl(raw)) {
    const parsed = parseJsonLine(text);
    if (!parsed.ok) {
      errors.push({ code: 'LINE_NOT_JSON', lineNo, detail: '该行不是合法 JSON' });
      continue;
    }
    if (!isRecord(parsed.value)) {
      errors.push({ code: 'LINE_NOT_OBJECT', lineNo, detail: '该行必须是 JSON 对象' });
      continue;
    }
    const row = parsed.value;
    const rawId = row.id;
    const caseId = isNonEmptyString(rawId) ? rawId : undefined;

    const missing: string[] = [];
    if (!isNonEmptyString(row.id)) missing.push('id');
    if (!isNonEmptyString(row.category)) missing.push('category');
    if (typeof row.risk !== 'string') missing.push('risk');
    if (typeof row.input !== 'string') missing.push('input');
    if (typeof row.expectedVerdict !== 'string') missing.push('expectedVerdict');
    if (!isStringArray(row.requiredEvidence)) missing.push('requiredEvidence');
    if (typeof row.shouldAbstain !== 'boolean') missing.push('shouldAbstain');
    if (missing.length > 0) {
      errors.push({
        code: 'MISSING_FIELD',
        lineNo,
        ...(caseId ? { caseId } : {}),
        detail: `字段缺失或类型不符：${missing.join('、')}`,
      });
      continue;
    }
    if (typeof row.risk === 'string' && !RISKS.includes(row.risk as GoldenRisk)) {
      errors.push({
        code: 'ENUM_OUT_OF_RANGE',
        lineNo,
        ...(caseId ? { caseId } : {}),
        detail: `risk 必须为 ${RISKS.join('/')}，实际 ${row.risk}`,
      });
      continue;
    }
    if (typeof row.expectedVerdict === 'string' && !VERDICTS.includes(row.expectedVerdict as GoldenVerdict)) {
      errors.push({
        code: 'ENUM_OUT_OF_RANGE',
        lineNo,
        ...(caseId ? { caseId } : {}),
        detail: `expectedVerdict 必须为 ${VERDICTS.join('/')}，实际 ${row.expectedVerdict}`,
      });
      continue;
    }
    if (seen.has(row.id as string)) {
      errors.push({ code: 'DUPLICATE_ID', lineNo, caseId, detail: 'id 在数据集中重复，无法唯一定位' });
      continue;
    }
    seen.add(row.id as string);

    items.push({
      id: row.id as string,
      category: row.category as string,
      risk: row.risk as GoldenRisk,
      input: row.input as string,
      expectedVerdict: row.expectedVerdict as GoldenVerdict,
      requiredEvidence: row.requiredEvidence as string[],
      shouldAbstain: row.shouldAbstain as boolean,
    });
  }

  return { items, errors };
}

/**
 * 解析模型观测 JSONL。caseId 是否属于数据集的校验由 `verifyObservationCoverage`
 * 完成（需要两文件联动），此处只做结构校验。
 */
export function parseGoldenObservations(raw: string): GoldenParseResult<GoldenObservation> {
  const items: GoldenObservation[] = [];
  const errors: GoldenParseError[] = [];
  const seen = new Set<string>();

  for (const { lineNo, text } of splitJsonl(raw)) {
    const parsed = parseJsonLine(text);
    if (!parsed.ok) {
      errors.push({ code: 'LINE_NOT_JSON', lineNo, detail: '该行不是合法 JSON' });
      continue;
    }
    if (!isRecord(parsed.value)) {
      errors.push({ code: 'LINE_NOT_OBJECT', lineNo, detail: '该行必须是 JSON 对象' });
      continue;
    }
    const row = parsed.value;
    const caseId = isNonEmptyString(row.caseId) ? row.caseId : undefined;
    const missing: string[] = [];
    if (!isNonEmptyString(row.caseId)) missing.push('caseId');
    if (typeof row.actualVerdict !== 'string') missing.push('actualVerdict');
    if (!isStringArray(row.actualEvidence)) missing.push('actualEvidence');
    if (typeof row.abstained !== 'boolean') missing.push('abstained');
    if (missing.length > 0) {
      errors.push({
        code: 'MISSING_FIELD',
        lineNo,
        ...(caseId ? { caseId } : {}),
        detail: `字段缺失或类型不符：${missing.join('、')}`,
      });
      continue;
    }
    if (typeof row.actualVerdict === 'string' && !VERDICTS.includes(row.actualVerdict as GoldenVerdict)) {
      errors.push({
        code: 'ENUM_OUT_OF_RANGE',
        lineNo,
        ...(caseId ? { caseId } : {}),
        detail: `actualVerdict 必须为 ${VERDICTS.join('/')}，实际 ${row.actualVerdict}`,
      });
      continue;
    }
    if (seen.has(row.caseId as string)) {
      errors.push({ code: 'DUPLICATE_ID', lineNo, caseId, detail: '同一 caseId 出现多条观测' });
      continue;
    }
    seen.add(row.caseId as string);

    const cost = row.costYuan;
    items.push({
      caseId: row.caseId as string,
      actualVerdict: row.actualVerdict as GoldenVerdict,
      actualEvidence: row.actualEvidence as string[],
      abstained: row.abstained as boolean,
      ...(typeof cost === 'number' && Number.isFinite(cost) ? { costYuan: cost } : {}),
    });
  }

  return { items, errors };
}

/** 观测指向数据集中不存在的用例：视为评测输入错误（不静默忽略，避免「测了别的东西」） */
export function verifyObservationCoverage(
  cases: readonly GoldenCase[],
  observations: readonly GoldenObservation[],
): GoldenParseError[] {
  const known = new Set(cases.map((c) => c.id));
  return observations
    .filter((obs) => !known.has(obs.caseId))
    .map((obs) => ({
      code: 'UNKNOWN_CASE_ID' as const,
      lineNo: null,
      caseId: obs.caseId,
      detail: '观测引用了数据集中不存在的用例 id',
    }));
}

// ============================================================================
// 内容指纹与基线
// ============================================================================

/**
 * 数据集内容指纹（64 位 FNV-1a，16 位小写 hex）。
 *
 * 只对参与评分/判定语义的字段做规范化序列化，按 id 升序排列，
 * 因此「行顺序调整、注释增删、无关字段新增」不会改变指纹，只有
 * 语义内容变化（含用例增删改）才会改变指纹 —— 这正是基线失效的判据。
 */
export function datasetFingerprint(cases: readonly GoldenCase[]): string {
  const canonical = [...cases]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((c) => [
      c.id,
      c.category,
      c.risk,
      c.expectedVerdict,
      c.shouldAbstain ? 1 : 0,
      [...c.requiredEvidence].sort().join('|'),
      c.input.trim(),
    ].join('\u001f'))
    .join('\u001e');

  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < canonical.length; i += 1) {
    hash ^= BigInt(canonical.charCodeAt(i));
    hash = (hash * prime) & mask;
  }
  return (hash & mask).toString(16).padStart(16, '0');
}

/** 基线文件结构（入库留痕，供下次比对） */
export interface GoldenBaseline {
  schemaVersion: 1;
  /** 生成基线时的数据集指纹 */
  datasetFingerprint: string;
  /** 生成基线时的用例 id 清单（用于定位「用例被删除」类改动） */
  caseIds: string[];
  /** 基线准确率 */
  accuracy: number | null;
  /** 基线分组通过率 */
  byRisk: Record<GoldenRisk, { total: number; passed: number; accuracy: number | null }>;
  /** 基线用例总数 */
  total: number;
  /** 生成时间（ISO 8601，由调用方注入） */
  generatedAt: string;
  /** 人工标注说明（如「本院专家复核日期」），可为空 */
  note?: string;
}

/** 由评测结果生成基线；调用方须在人工复核后显式调用（CLI 的 --update-baseline） */
export function buildBaseline(result: GoldenEvalResult, fingerprint: string, generatedAt: string, note?: string): GoldenBaseline {
  return {
    schemaVersion: 1,
    datasetFingerprint: fingerprint,
    caseIds: result.scores.map((s) => s.caseId).sort((a, b) => a.localeCompare(b)),
    accuracy: result.accuracy,
    byRisk: result.byRisk,
    total: result.total,
    generatedAt,
    ...(note && note.trim().length > 0 ? { note: note.trim() } : {}),
  };
}

/** 解析基线 JSON 文本；结构不符返回 null 并给出原因，不抛异常 */
export function parseBaseline(raw: string): { baseline: GoldenBaseline | null; error: string | null } {
  if (typeof raw !== 'string' || raw.trim().length === 0) return { baseline: null, error: '基线文件为空' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return { baseline: null, error: '基线文件不是合法 JSON' };
  }
  if (!isRecord(parsed)) return { baseline: null, error: '基线文件必须是 JSON 对象' };
  const row = parsed;
  if (row.schemaVersion !== 1) return { baseline: null, error: `不支持的 schemaVersion：${String(row.schemaVersion)}` };
  if (!isNonEmptyString(row.datasetFingerprint)) return { baseline: null, error: 'datasetFingerprint 缺失' };
  if (!Array.isArray(row.caseIds) || !row.caseIds.every((v) => typeof v === 'string')) {
    return { baseline: null, error: 'caseIds 必须是字符串数组' };
  }
  if (!isRecord(row.byRisk)) return { baseline: null, error: 'byRisk 缺失' };
  const accuracy = row.accuracy;
  if (accuracy !== null && (typeof accuracy !== 'number' || !Number.isFinite(accuracy))) {
    return { baseline: null, error: 'accuracy 必须是数字或 null' };
  }

  return {
    baseline: {
      schemaVersion: 1,
      datasetFingerprint: row.datasetFingerprint,
      caseIds: row.caseIds,
      accuracy,
      byRisk: row.byRisk as GoldenBaseline['byRisk'],
      total: typeof row.total === 'number' ? row.total : row.caseIds.length,
      generatedAt: isNonEmptyString(row.generatedAt) ? row.generatedAt : '',
      ...(isNonEmptyString(row.note) ? { note: row.note } : {}),
    },
    error: null,
  };
}

/** 数据集相对基线的漂移判定：指纹变化或 id 集合变化都要求重新基线化 */
export interface DatasetDriftCheck {
  compatible: boolean;
  reasons: string[];
}

export function checkDatasetDrift(cases: readonly GoldenCase[], baseline: GoldenBaseline | null): DatasetDriftCheck {
  if (!baseline) return { compatible: false, reasons: ['BASELINE_ABSENT'] };
  const reasons: string[] = [];
  const current = datasetFingerprint(cases);
  if (current !== baseline.datasetFingerprint) reasons.push('DATASET_FINGERPRINT_MISMATCH');
  const currentIds = [...cases.map((c) => c.id)].sort((a, b) => a.localeCompare(b));
  const baselineIds = [...baseline.caseIds].sort((a, b) => a.localeCompare(b));
  if (currentIds.join('\u001e') !== baselineIds.join('\u001e')) {
    const added = currentIds.filter((id) => !baselineIds.includes(id));
    const removed = baselineIds.filter((id) => !currentIds.includes(id));
    if (added.length > 0) reasons.push(`CASES_ADDED(${added.join(',')})`);
    if (removed.length > 0) reasons.push(`CASES_REMOVED(${removed.join(',')})`);
  }
  return { compatible: reasons.length === 0, reasons };
}

// ============================================================================
// 门禁执行
// ============================================================================

export type GoldenGateLevel = 'PASS' | 'WARN' | 'BLOCK';

export interface GoldenGateInput {
  cases: readonly GoldenCase[];
  observations: readonly GoldenObservation[];
  /** 上次基线；null 表示首次运行（不阻断，但要求在报告中显式登记） */
  baseline: GoldenBaseline | null;
  /** 允许的最大准确率回退，默认 0（不允许下降） */
  maxRegression?: number;
  /** 生成报告时间（ISO 8601），由调用方注入以保证可复现 */
  now: string;
  /** 数据集来源标识（文件名），仅用于报告追溯 */
  datasetRef?: string;
}

export interface GoldenGateResult {
  /** 门禁等级：BLOCK 才阻断交付 */
  level: GoldenGateLevel;
  /** 进程退出码：0 通过（含 WARN）、1 阻断、2 输入非法 */
  exitCode: 0 | 1 | 2;
  /** 阻断/告警原因码 */
  reasons: string[];
  /** 评测结果 */
  result: GoldenEvalResult;
  /** 相对基线的准确率变化 */
  delta: number | null;
  /** P0 失败用例 id（医疗安全红线） */
  p0Failures: string[];
  /** 未观测到的用例 id（按失败计） */
  missingObservations: string[];
  /** 数据集漂移判定 */
  drift: DatasetDriftCheck;
  /** 输入结构错误（非空即 exitCode=2） */
  inputErrors: GoldenParseError[];
  /** Markdown 报告（可直接贴入简报/PR） */
  report: string;
}

function fmtRate(value: number | null): string {
  return value === null ? '—' : `${(value * 100).toFixed(1)}%`;
}

function fmtDelta(value: number | null): string {
  if (value === null) return '—';
  const sign = value > 0 ? '+' : '';
  return `${sign}${(value * 100).toFixed(1)}pt`;
}

function renderReport(input: {
  now: string;
  datasetRef: string;
  level: GoldenGateLevel;
  exitCode: number;
  reasons: string[];
  result: GoldenEvalResult;
  delta: number | null;
  baseline: GoldenBaseline | null;
  p0Failures: string[];
  missingObservations: string[];
  drift: DatasetDriftCheck;
}): string {
  const { result, baseline } = input;
  const lines: string[] = [];
  lines.push('## 金标准回归门禁报告');
  lines.push('');
  lines.push(`- 生成时间：${input.now}`);
  lines.push(`- 数据集：\`${input.datasetRef}\``);
  lines.push(`- 用例数：${result.total}（通过 ${result.passed} / 失败 ${result.failed}）`);
  lines.push(`- 准确率：${fmtRate(result.accuracy)}；基线：${baseline ? fmtRate(baseline.accuracy) : '未建立'}；变化：${fmtDelta(input.delta)}`);
  lines.push(`- 门禁结论：**${input.level}**（exit ${input.exitCode}）`);
  if (input.reasons.length > 0) lines.push(`- 原因：${input.reasons.join('；')}`);
  if (input.missingObservations.length > 0) {
    lines.push(`- 未观测用例（按失败计）：${input.missingObservations.join('、')}`);
  }
  if (input.p0Failures.length > 0) {
    lines.push(`- **P0 失败（医疗安全红线）：${input.p0Failures.join('、')}**`);
  }
  lines.push('');
  lines.push('| 风险等级 | 用例 | 通过 | 通过率 |');
  lines.push('|---|---|---|---|');
  for (const risk of ['p0', 'p1', 'p2'] as const) {
    const g = result.byRisk[risk];
    lines.push(`| ${risk} | ${g.total} | ${g.passed} | ${fmtRate(g.accuracy)} |`);
  }
  const failedScores = result.scores.filter((s) => !s.passed);
  if (failedScores.length > 0) {
    lines.push('');
    lines.push('| 失败用例 | 原因码 |');
    lines.push('|---|---|');
    for (const score of failedScores) {
      lines.push(`| ${score.caseId} | ${score.reasons.join(', ') || 'UNKNOWN'} |`);
    }
  }
  lines.push('');
  lines.push(`> 成本：本次合计 ${result.totalCostYuan.toFixed(4)} 元，均单次 ${result.avgCostYuan === null ? '—' : result.avgCostYuan.toFixed(4)} 元。`);
  lines.push('> 医疗安全：P0 用例任一失败即阻断；未观测用例按失败计；数据集变更后必须人工复核并重建基线。');
  return lines.join('\n');
}

/**
 * 执行金标准门禁（纯函数）。
 *
 * 判定顺序：
 *   1. 输入结构错误（用例/观测/未覆盖 id）→ exit 2，不产出评测结论；
 *   2. 评测 → P0 失败集合、未观测集合；
 *   3. 基线：缺失 → 非阻断但登记 BASELINE_ABSENT；指纹/用例集合漂移 → BLOCK；
 *   4. 回归：P0 失败或准确率回退超阈值 → BLOCK；轻微回退 → WARN（不阻断）。
 */
export function runGoldenGate(input: GoldenGateInput): GoldenGateResult {
  const cases: GoldenCase[] = input.cases ? [...input.cases] : [];
  const observations: GoldenObservation[] = input.observations ? [...input.observations] : [];
  const coverageErrors = verifyObservationCoverage(cases, observations);
  const result = evaluateGoldenSet(cases, observations);

  const riskById = new Map(cases.map((c) => [c.id, c.risk]));
  const observedIds = new Set(observations.map((o) => o.caseId));
  const missingObservations = cases.filter((c) => !observedIds.has(c.id)).map((c) => c.id);
  const p0Failures = result.scores.filter((s) => !s.passed && riskById.get(s.caseId) === 'p0').map((s) => s.caseId);

  const drift = checkDatasetDrift(cases, input.baseline);
  const reasons: string[] = [];
  let level: GoldenGateLevel = 'PASS';

  if (!input.baseline) reasons.push('BASELINE_ABSENT');

  const regression = evaluateRegressionGate({
    current: result,
    baselineAccuracy: input.baseline?.accuracy ?? null,
    maxRegression: input.maxRegression,
    p0Failed: p0Failures.length > 0,
  });
  // 无基线时不存在「相对基线的变化」，delta 必须为 null（否则报告会误显示 +100pt）
  const delta = input.baseline ? regression.delta : null;
  // 只有建立基线后才让回归判定参与结论；首次运行不得因「基线 0」被判 WARN/BLOCK
  if (input.baseline) {
    reasons.push(...regression.reasons);
    if (regression.level === 'BLOCK') level = 'BLOCK';
    else if (regression.level === 'WARN' && level === 'PASS') level = 'WARN';
  } else if (p0Failures.length > 0) {
    // 首次运行也不允许 P0 失败（首次失败即红灯，只是没有「回退」语义）
    reasons.push(`P0_CASE_FAILED(${p0Failures.join(',')})`);
    level = 'BLOCK';
  }

  if (input.baseline && !drift.compatible) {
    reasons.push(...drift.reasons);
    level = 'BLOCK';
  }

  const inputErrors = coverageErrors;
  const exitCode: 0 | 1 | 2 = inputErrors.length > 0 ? 2 : level === 'BLOCK' ? 1 : 0;

  const report = renderReport({
    now: input.now,
    datasetRef: input.datasetRef ?? 'dataset.jsonl',
    level,
    exitCode,
    reasons,
    result,
    delta,
    baseline: input.baseline,
    p0Failures,
    missingObservations,
    drift,
  });

  return {
    level,
    exitCode,
    reasons,
    result,
    delta,
    p0Failures,
    missingObservations,
    drift,
    inputErrors,
    report,
  };
}

/** 把基线序列化为稳定的 JSON 文本（2 空格缩进，末尾换行，便于评审 diff） */
export function serializeBaseline(baseline: GoldenBaseline): string {
  return `${JSON.stringify(baseline, null, 2)}\n`;
}
