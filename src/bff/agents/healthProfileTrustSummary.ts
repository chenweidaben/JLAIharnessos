/**
 * 健康画像域 · 来源可信度与覆盖度汇总（纯函数，r81/S62 第 7 批 P2-A）
 *
 * 产品定位：医生 / 质控 / 值班看到一份画像时，最常问的两个问题是
 *   ①「这个维度到底有没有数据」——覆盖度；
 *   ②「这个字段是谁给的、可不可信」——来源可信度。
 * 本模块把既有的字段级 provenance（S43-C3）与快照 completeness（S24）聚合成**可机检、可上屏**的
 * 一页式汇总，回答这两个问题，且**不新增任何取值、不带任何患者标识**。
 *
 * 硬边界（与既有契约口径逐条对齐）：
 *  - 纯函数：不触网、不连库、不读环境变量、不读系统时钟（`asOf` / 版本一律显式传入）；
 *  - **不改 12 键快照、不改 9 键信封**：本汇总挂在独立只读端点上，属追加面；
 *  - **不猜、不补零**：缺失维度写 `missing` 且不进字段统计；无法归因的字段如实计入 `unattributed`；
 *  - 顺序确定：维度按 `PROFILE_DIMENSIONS` 声明序；`sources` 按 `PROVENANCE_SOURCES` 声明序；
 *  - 可信度只由**可判定规则**给出，每条结论都带稳定原因码（英文常量），便于前端与门禁断言。
 *
 * 为什么不做「跨源一致性」：当前读路径是**单源读取**（内存源 / 只读测试库 / FHIR 网关三选一），
 * 不存在"同字段来自多个源再比对"的数据面。没有合并就没有冲突，硬造一个"一致性=100%"的指标
 * 等于伪造证据；跨源一致性列为候选功能（需要多源合并 + 冲突判定表），不在本批交付。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import type { HealthProfileSnapshot, ProfileDimension } from './healthProfile.js';
import { PROFILE_DIMENSIONS } from './healthProfile.js';
import { PROFILE_DIMENSION_FIELDS } from './healthProfileContract.js';
import {
  PROVENANCE_SOURCES,
  type FieldProvenanceResult,
  type ProvenanceSource,
} from './healthProfileFieldProvenance.js';

/** 可信度档位（英文常量，禁止自由文本） */
export const TRUST_LEVELS = ['confirmed', 'partial', 'unattributed', 'degraded'] as const;
export type TrustLevel = (typeof TRUST_LEVELS)[number];

/** 稳定原因码（上屏与门禁断言都只认这些码） */
export const TRUST_REASON_CODES = {
  /** 全部维度齐全且每个代表条目的字段都能归因 */
  ALL_FIELDS_ATTRIBUTED: 'ALL_FIELDS_ATTRIBUTED',
  /** 有维度缺失（缺失码由快照 `missing` 透传，不在此另立） */
  DIMENSION_MISSING: 'DIMENSION_MISSING',
  /** 有字段无法判定来源（provenance 明确不出行，禁止猜） */
  FIELDS_UNATTRIBUTED: 'FIELDS_UNATTRIBUTED',
  /** 读取降级：证据桶读取不正常，维度级说明行优先于字段统计 */
  EVIDENCE_READ_DEGRADED: 'EVIDENCE_READ_DEGRADED',
  /** 快照不含任何可统计字段（空画像） */
  NO_FIELDS: 'NO_FIELDS',
  /** provenance 行数触顶截断 → 归因统计只是下界 */
  PROVENANCE_TRUNCATED: 'PROVENANCE_TRUNCATED',
} as const;

export type TrustReasonCode = (typeof TRUST_REASON_CODES)[keyof typeof TRUST_REASON_CODES];

export interface DimensionTrust {
  readonly dimension: ProfileDimension;
  readonly presence: 'present' | 'missing';
  /** 契约声明的字段数（来自 `PROFILE_DIMENSION_FIELDS`，不手抄） */
  readonly declaredFields: number;
  /** 代表条目上**实际存在**的字段数（空串 / 空数组 / null 视为不存在，与 provenance 的出行口径一致） */
  readonly presentFields: number;
  /** 代表条目上能归因到具体来源的字段数（provenance 只对代表条目出行） */
  readonly attributedFields: number;
  /** 该维度出现的来源（按 `PROVENANCE_SOURCES` 声明序） */
  readonly sources: readonly ProvenanceSource[];
}

export interface TrustSummary {
  readonly version: 'v1';
  readonly asOf: string;
  readonly mappingMode: 'off' | 'enforce';
  readonly labelRegistryVersion: string;
  readonly overall: {
    readonly trustLevel: TrustLevel;
    readonly reasonCodes: readonly TrustReasonCode[];
    /** 覆盖度：按**维度**计（present / absent / total），不按条目数 */
    readonly coverage: { readonly present: number; readonly absent: number; readonly total: number };
    /** 归因统计：代表条目上**实际存在**的字段总数 / 已归因数 / 未归因数（不存在的不算"未归因"） */
    readonly fields: { readonly declared: number; readonly present: number; readonly attributed: number; readonly unattributed: number };
    /** 每个来源出现的行数（来自 provenance counts，原样带出） */
    readonly rowsBySource: Record<ProvenanceSource, number>;
    /** provenance 是否触顶截断（true 时上面的归因数只是下界） */
    readonly truncated: boolean;
  };
  readonly dimensions: readonly DimensionTrust[];
}

export interface TrustSummaryInput {
  readonly snapshot: HealthProfileSnapshot;
  readonly provenance: FieldProvenanceResult;
  readonly mappingMode: 'off' | 'enforce';
  readonly labelRegistryVersion: string;
  /** 读取证据：`readOk=false` 时整页降级（不让字段统计抢走降级语义） */
  readonly evidence: { readonly readOk: boolean; readonly reasonCode: string | null };
}

/** 取维度的代表条目（列表维度取首条；对象维度取对象本身）；缺失维度返回 null */
function representativeOf(snapshot: HealthProfileSnapshot, dimension: ProfileDimension): Record<string, unknown> | null {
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
      return snapshot.risk === null ? null : (snapshot.risk as unknown as Record<string, unknown>);
    default: {
      const never: never = dimension;
      return never;
    }
  }
}

/**
 * 字段"实际存在"判定：与 provenance 的出行口径保持同一标准（`undefined` / `null` / 空串 / 空数组都不算）。
 * 关键区别：provenance 只对**能归因**的字段出行；本汇总要额外统计"存在但归不了因"的字段，
 * 否则把契约声明却缺席的字段也算成"未归因"，会让 confirmed 永远不可达（等于伪造一个不可达档位）。
 */
function fieldPresent(entry: Record<string, unknown>, field: string): boolean {
  const value = entry[field];
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return value.trim() !== '';
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

/**
 * 汇总：把 provenance 行按维度折叠，再按规则给出可信度。
 *
 * 口径说明（务必与前端文案一致）：
 *  - `declaredFields` 是**该维度声明的字段数**，`attributedFields` 是其中"确实能说出是谁给的"的个数；
 *  - missing 维度 `sources` 恒为空、不计入字段统计（不补 0、不补行）；
 *  - `trustLevel` 优先级：degraded > unattributed > partial > confirmed。
 */
export function buildTrustSummary(input: TrustSummaryInput): TrustSummary {
  const { snapshot, provenance, mappingMode, labelRegistryVersion, evidence } = input;

  const rowsByDimension = new Map<ProfileDimension, ProvenanceSource[]>();
  const attributedByDimension = new Map<ProfileDimension, Set<string>>();
  for (const row of provenance.rows) {
    if (row.dimension === null) continue;
    const seen = rowsByDimension.get(row.dimension) ?? [];
    if (!seen.includes(row.source)) seen.push(row.source);
    rowsByDimension.set(row.dimension, seen);
    if (row.field !== null) {
      const fields = attributedByDimension.get(row.dimension) ?? new Set<string>();
      fields.add(row.field);
      attributedByDimension.set(row.dimension, fields);
    }
  }

  const dimensions: DimensionTrust[] = [];
  let present = 0;
  let declared = 0;
  let presentFields = 0;
  let attributed = 0;
  for (const dimension of PROFILE_DIMENSIONS) {
    const entry = representativeOf(snapshot, dimension);
    // presence 以**构建期 completeness** 为准（absent 就是没有），且必须有代表条目才允许算 present：
    // 两条件取合取，避免"completeness 说 absent、对象却还在"时把空壳算成有数据（空画像曾因此多算一维）。
    const isPresent = snapshot.completeness[dimension] !== 'absent' && entry !== null;
    const hits = rowsByDimension.get(dimension) ?? [];
    const sources = PROVENANCE_SOURCES.filter((source) => hits.includes(source));
    const declaredFields = PROFILE_DIMENSION_FIELDS[dimension].length;
    const presentOnEntry = isPresent ? PROFILE_DIMENSION_FIELDS[dimension].filter((f) => fieldPresent(entry, f)).length : 0;
    const attributedFields = isPresent
      ? Math.min((attributedByDimension.get(dimension) ?? new Set<string>()).size, presentOnEntry)
      : 0;
    if (isPresent) {
      present += 1;
      declared += declaredFields;
      presentFields += presentOnEntry;
      attributed += attributedFields;
    }
    dimensions.push({
      dimension,
      presence: isPresent ? 'present' : 'missing',
      declaredFields,
      presentFields: presentOnEntry,
      attributedFields,
      sources,
    });
  }

  const total = PROFILE_DIMENSIONS.length;
  const absent = total - present;
  const unattributed = presentFields - attributed;

  const reasonCodes: TrustReasonCode[] = [];
  let trustLevel: TrustLevel;
  if (!evidence.readOk) {
    trustLevel = 'degraded';
    reasonCodes.push(TRUST_REASON_CODES.EVIDENCE_READ_DEGRADED);
    if (absent > 0) reasonCodes.push(TRUST_REASON_CODES.DIMENSION_MISSING);
  } else if (present === 0) {
    trustLevel = 'unattributed';
    reasonCodes.push(TRUST_REASON_CODES.NO_FIELDS);
  } else if (attributed === 0) {
    trustLevel = 'unattributed';
    reasonCodes.push(TRUST_REASON_CODES.FIELDS_UNATTRIBUTED);
    if (absent > 0) reasonCodes.push(TRUST_REASON_CODES.DIMENSION_MISSING);
  } else if (unattributed > 0 || absent > 0) {
    trustLevel = 'partial';
    if (unattributed > 0) reasonCodes.push(TRUST_REASON_CODES.FIELDS_UNATTRIBUTED);
    if (absent > 0) reasonCodes.push(TRUST_REASON_CODES.DIMENSION_MISSING);
  } else {
    trustLevel = 'confirmed';
    reasonCodes.push(TRUST_REASON_CODES.ALL_FIELDS_ATTRIBUTED);
  }
  if (provenance.truncated) reasonCodes.push(TRUST_REASON_CODES.PROVENANCE_TRUNCATED);

  return {
    version: 'v1',
    asOf: snapshot.asOf,
    mappingMode,
    labelRegistryVersion,
    overall: {
      trustLevel,
      reasonCodes,
      coverage: { present, absent, total },
      fields: { declared, present: presentFields, attributed, unattributed },
      rowsBySource: { ...provenance.counts },
      truncated: provenance.truncated,
    },
    dimensions,
  };
}

/** 汇总响应体的键集合（契约断言与前端对齐都从这里取，不手抄） */
export const TRUST_SUMMARY_KEYS = ['version', 'asOf', 'mappingMode', 'labelRegistryVersion', 'overall', 'dimensions'] as const;
export const TRUST_SUMMARY_OVERALL_KEYS = ['trustLevel', 'reasonCodes', 'coverage', 'fields', 'rowsBySource', 'truncated'] as const;
