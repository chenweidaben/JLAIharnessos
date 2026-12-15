/**
 * 健康画像域 · 字段级来源标注（provenance）纯函数（S43-C3）
 *
 * 定位（重要）：
 *  - provenance **只存在于纯函数与前端展示层**：不进 `/contract` 信封、不进 API 响应体、
 *    不新增任何快照键 / 信封键（12 键快照、9 键信封逐字不动）；
 *  - 纯函数：不触网、不读环境变量、不写文件、不读系统时钟；版本类输入一律显式传入；
 *  - **只说能证明的**：无法判定来源的字段直接不出行（禁止猜）；空数组 / 空字符串 / 缺失维度
 *    不补值、不写 0、不伪造行；
 *  - 输出有界：`PROVENANCE_MAX_ROWS` 硬上限，超界截断并置 `truncated=true`；顺序确定
 *    （维度按 `PROFILE_DIMENSIONS` 键序，字段按 `PROFILE_DIMENSION_FIELDS` 声明顺序）；
 *  - 输出不含 patientRef / 姓名 / 任何直接标识符，也不带字段取值本身。
 *
 * 归属口径（与真实实现逐一对应）：
 *  1) `label-registry`：字段被 registry 登记标签清单的某条标签列为 `sourceFields`
 *     （即 registry 派生 / 渲染口径所消费的快照字段；如风险分层维度的 `level`）。
 *     行内带显式传入的 `labelRegistryVersion`（原样带出，不拼版本段）。
 *  2) `fhir-mapping`：`mappingMode==='enforce'` 时，经映射层归一 / 校验的字段
 *     （CodeableConcept：code/system/display；Quantity：value/unit；temporal：
 *     onsetDate/authoredOn/effectiveAt/plannedAt，对应 `fhirMapping.ts` 的三个归一器）。
 *     命中 registry 输入字段的优先记 `label-registry`（registry 是契约侧派生口径）。
 *  3) `source-port`：既非 registry 输入、也不在映射层字段集内的直连端口透传字段。
 *  4) `evidence-bucket`：维度缺失 / 读取降级的维度级说明，只带原因码，不补值、不写 0。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import type { HealthProfileSnapshot, ProfileDimension } from './healthProfile.js';
import { PROFILE_DIMENSIONS } from './healthProfile.js';
import { PROFILE_DIMENSION_FIELDS } from './healthProfileContract.js';
import { listProfileLabels } from './healthProfileLabels.js';

/** 四类稳定来源（英文常量，禁止自由文本） */
export const PROVENANCE_SOURCES = [
  'source-port',
  'fhir-mapping',
  'label-registry',
  'evidence-bucket',
] as const;

export type ProvenanceSource = (typeof PROVENANCE_SOURCES)[number];

/** 行数量硬上限（含 evidence-bucket 行；超出按确定顺序截断） */
export const PROVENANCE_MAX_ROWS = 200;

/** 稳定原因码（英文常量；evidence-bucket 的码与快照缺失码同源透传） */
export const PROVENANCE_REASON_CODES = {
  /** 直连端口透传，未经过映射层归一 */
  PORT_PASSTHROUGH: 'SOURCE_PORT_PASSTHROUGH',
  /** enforce 模式下经 FHIR 映射层归一 / 校验 */
  MAPPING_ENFORCE: 'FHIR_MAPPING_ENFORCE',
  /** 字段为登记标签的 sourceField（registry 派生口径） */
  REGISTRY_SOURCE_FIELD: 'LABEL_REGISTRY_SOURCE_FIELD',
  /** 读取降级（readOk=false）；reasonCode 为上游证据码透传 */
  READ_DEGRADED: 'EVIDENCE_READ_DEGRADED',
} as const;

export type ProvenanceReasonCode =
  (typeof PROVENANCE_REASON_CODES)[keyof typeof PROVENANCE_REASON_CODES];

export interface ProvenanceRow {
  /** 所属维度；evidence-bucket 降级行不归属具体维度时为 null */
  readonly dimension: ProfileDimension | null;
  /** 字段名；维度级说明行为 null */
  readonly field: string | null;
  readonly source: ProvenanceSource;
  readonly reason: string;
  /** label-registry 行携带的 registry 版本；其余行为 null */
  readonly version: string | null;
}

export interface FieldProvenanceResult {
  readonly rows: readonly ProvenanceRow[];
  readonly counts: Record<ProvenanceSource, number>;
  readonly truncated: boolean;
  readonly maxRows: number;
}

export interface FieldProvenanceInput {
  readonly snapshot: HealthProfileSnapshot;
  /** 当前 FHIR 映射模式（显式传入，不读环境变量） */
  readonly mappingMode: 'off' | 'enforce';
  /** 标签 registry 版本（显式传入，不读系统时钟 / 模块常量） */
  readonly labelRegistryVersion: string;
  readonly evidence: {
    /** 证据桶读取是否正常；false 时不产出伪造字段行 */
    readonly readOk: boolean;
    /** 上游证据码 / 缺失码；可为 null */
    readonly reasonCode: string | null;
  };
}

/**
 * 映射层字段集（与 `fhirMapping.ts` 三个归一器对应）：
 *  - CodeableConcept：diagnoses / medications / labs 的 code / system / display；
 *  - Quantity：labs 的 value / unit；
 *  - Temporal：diagnoses.onsetDate、medications.authoredOn、labs.effectiveAt、followups.plannedAt。
 */
const MAPPING_FIELDS: Readonly<Record<ProfileDimension, ReadonlySet<string>>> = (() => {
  const byDimension: Record<ProfileDimension, ReadonlySet<string>> = {
    demographics: new Set<string>(),
    diagnoses: new Set(['code', 'system', 'display', 'onsetDate']),
    medications: new Set(['code', 'system', 'display', 'authoredOn']),
    labs: new Set(['code', 'display', 'value', 'unit', 'effectiveAt']),
    followups: new Set(['plannedAt']),
    risk: new Set<string>(),
  };
  return byDimension;
})();

/** registry 登记标签消费的快照字段（同源聚合，不硬编码清单） */
function registrySourceFields(): Readonly<Record<ProfileDimension, ReadonlySet<string>>> {
  const byDimension: Record<ProfileDimension, Set<string>> = {
    demographics: new Set(),
    diagnoses: new Set(),
    medications: new Set(),
    labs: new Set(),
    followups: new Set(),
    risk: new Set(),
  };
  for (const label of listProfileLabels()) {
    for (const field of label.sourceFields) {
      byDimension[label.dimension].add(field);
    }
  }
  return byDimension;
}

/** 取维度的代表条目（列表维度取首条；人口学 / 风险为对象）；缺失维度返回 null */
function entryOf(
  snapshot: HealthProfileSnapshot,
  dimension: ProfileDimension,
): Record<string, unknown> | null {
  switch (dimension) {
    case 'demographics':
      return snapshot.demographics === null ? null : (snapshot.demographics as unknown as Record<string, unknown>);
    case 'diagnoses':
      return snapshot.diagnoses[0] === undefined ? null : (snapshot.diagnoses[0] as unknown as Record<string, unknown>);
    case 'medications':
      return snapshot.medications[0] === undefined ? null : (snapshot.medications[0] as unknown as Record<string, unknown>);
    case 'labs':
      return snapshot.labs[0] === undefined ? null : (snapshot.labs[0] as unknown as Record<string, unknown>);
    case 'followups':
      return snapshot.followups[0] === undefined ? null : (snapshot.followups[0] as unknown as Record<string, unknown>);
    case 'risk':
      return snapshot.risk as unknown as Record<string, unknown>;
  }
}

/** 字段是否「真实有值」：空串 / null / 缺失数组 / 0 数值之外的空值一律不算有值；布尔仅 true 算有值 */
function fieldIsPresent(entry: Record<string, unknown>, field: string): boolean {
  const value = entry[field];
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.trim() !== '';
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'boolean') return value;
  return false;
}

/** 归属判定；判不出来源返回 null（不出行，禁止猜） */
function attribute(
  dimension: ProfileDimension,
  field: string,
  input: FieldProvenanceInput,
  registry: Readonly<Record<ProfileDimension, ReadonlySet<string>>>,
): ProvenanceSource | null {
  if (registry[dimension].has(field)) return 'label-registry';
  if (input.mappingMode === 'enforce' && MAPPING_FIELDS[dimension].has(field)) return 'fhir-mapping';
  return 'source-port';
}

function emptyCounts(): Record<ProvenanceSource, number> {
  return { 'source-port': 0, 'fhir-mapping': 0, 'label-registry': 0, 'evidence-bucket': 0 };
}

/**
 * 构建字段级来源标注（纯函数）。
 *
 * @param input 快照 + 显式映射模式 / registry 版本 / 证据读取状态
 * @returns 有界、顺序确定、无 PHI 的来源标注结果
 */
export function buildFieldProvenance(input: FieldProvenanceInput): FieldProvenanceResult {
  const registry = registrySourceFields();
  const rows: ProvenanceRow[] = [];
  const counts = emptyCounts();
  let truncated = false;

  const push = (row: ProvenanceRow): void => {
    if (rows.length >= PROVENANCE_MAX_ROWS) {
      truncated = true;
      return;
    }
    rows.push(row);
    counts[row.source] += 1;
  };

  // 1) 字段行：维度 / 字段顺序固定；读取降级时不产出任何伪造字段行
  if (input.evidence.readOk) {
    for (const dimension of PROFILE_DIMENSIONS) {
      const entry = entryOf(input.snapshot, dimension);
      if (entry === null) continue;
      for (const field of PROFILE_DIMENSION_FIELDS[dimension]) {
        if (!fieldIsPresent(entry, field)) continue;
        const source = attribute(dimension, field, input, registry);
        if (source === null) continue;
        const reason =
          source === 'label-registry'
            ? PROVENANCE_REASON_CODES.REGISTRY_SOURCE_FIELD
            : source === 'fhir-mapping'
              ? PROVENANCE_REASON_CODES.MAPPING_ENFORCE
              : PROVENANCE_REASON_CODES.PORT_PASSTHROUGH;
        push({
          dimension,
          field,
          source,
          reason,
          version: source === 'label-registry' ? input.labelRegistryVersion : null,
        });
      }
    }
  }

  // 2) evidence-bucket：维度缺失说明（快照 missing 项，码同源透传）；读取降级另带一条降级说明
  for (const missing of input.snapshot.missing) {
    push({
      dimension: missing.dimension,
      field: null,
      source: 'evidence-bucket',
      reason: missing.code,
      version: null,
    });
  }
  if (!input.evidence.readOk) {
    push({
      dimension: null,
      field: null,
      source: 'evidence-bucket',
      reason: input.evidence.reasonCode ?? PROVENANCE_REASON_CODES.READ_DEGRADED,
      version: null,
    });
  }

  return {
    rows,
    counts,
    truncated,
    maxRows: PROVENANCE_MAX_ROWS,
  };
}
