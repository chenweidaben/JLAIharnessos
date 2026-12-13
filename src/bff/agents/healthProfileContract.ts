/**
 * 健康画像域 · 快照契约信封与棘轮（S24-C3）
 *
 * 为什么单独成模块：
 *  - 画像快照是跨域消费对象（临床辅助 / 随访 / 风险提示），字段一旦改动必须同步契约用例；
 *  - 因此把「顶层键集合 / 六维字段集 / 冲突标记 / 脱敏字段 / 缺失原因码」收敛成一份声明，
 *    路由返回前用 `assertSnapshotMatchesContract()` 做运行期自检，
 *    并由 `tests/unit/healthProfileContract.test.ts` 做静态棘轮：
 *    **新增字段不补契约用例即失败**。
 *
 * 本轮仍未接真实数据源：契约描述的是派生视图，不涉及任何库表。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import type { HealthProfileSnapshot, ProfileDimension, ProfileMissingCode } from './healthProfile.js';
import { PROFILE_DIMENSIONS, PROFILE_VERSION } from './healthProfile.js';
import { resolveFhirMappingMode, type FhirMappingMode } from './healthProfileEnforce.js';
import { PROFILE_LABEL_REGISTRY_VERSION } from './healthProfileLabels.js';

export const PROFILE_CONTRACT_VERSION = PROFILE_VERSION;

/** 快照顶层键（顺序即契约；与 `HealthProfileSnapshot` 保持一一对应） */
export const PROFILE_SNAPSHOT_KEYS = [
  'version',
  'patientRef',
  'asOf',
  'demographics',
  'diagnoses',
  'medications',
  'labs',
  'followups',
  'risk',
  'missing',
  'completeness',
  'redaction',
] as const;

export type ProfileSnapshotKey = (typeof PROFILE_SNAPSHOT_KEYS)[number];

/** 六维字段集（含冲突标记 `labs[].conflict` 与 `risk` 三字段） */
export const PROFILE_DIMENSION_FIELDS: Readonly<Record<ProfileDimension, readonly string[]>> = {
  demographics: ['birthDate', 'gender', 'ageYears'],
  diagnoses: ['code', 'system', 'display', 'onsetDate', 'clinicalStatus'],
  medications: ['code', 'system', 'display', 'status', 'authoredOn'],
  labs: ['code', 'display', 'value', 'unit', 'effectiveAt', 'conflict'],
  followups: ['plannedAt', 'status', 'kind'],
  risk: ['level', 'score', 'basis'],
};

/** 缺失项结构字段 */
export const PROFILE_MISSING_FIELDS = ['dimension', 'code', 'detail'] as const;

/** 缺失原因码全集（字典即契约；新增码必须同步本数组与设计文档） */
export const PROFILE_MISSING_CODES: readonly ProfileMissingCode[] = [
  'NO_ENTRIES',
  'UNSUPPORTED_RESOURCE',
  'CONFLICTING_VALUES',
  'INVALID_FIELD',
];

/** 脱敏段结构 */
export const PROFILE_REDACTION_FIELDS = ['strippedFields'] as const;

/** 完整性取值 */
export const PROFILE_COMPLETENESS_VALUES = ['present', 'partial', 'absent'] as const;

/**
 * 契约信封键集合（S27-C2，顺序即契约）。
 * 追加 `mappingMode` / `labelRegistryVersion` 是**只增不改**：
 * 快照的 12 个顶层键不动，因此 r43 冻结基线仍逐字成立。
 */
export const PROFILE_CONTRACT_ENVELOPE_KEYS = [
  'contractVersion',
  'snapshotKeys',
  'dimensions',
  'dimensionFields',
  'missingFields',
  'missingCodes',
  'redactionFields',
  'mappingMode',
  'labelRegistryVersion',
] as const;

export interface ProfileContractEnvelope {
  contractVersion: string;
  snapshotKeys: readonly string[];
  dimensions: readonly ProfileDimension[];
  dimensionFields: Readonly<Record<ProfileDimension, readonly string[]>>;
  missingFields: readonly string[];
  missingCodes: readonly string[];
  redactionFields: readonly string[];
  /** 当前 FHIR 映射开关的生效模式（默认 off；enforce 需显式 `MEDMUSE_FHIR_MAPPING=enforce`） */
  mappingMode: FhirMappingMode;
  /** 标签 registry 版本（与 `PROFILE_LABEL_REGISTRY_VERSION` 同源，前端按此判定口径） */
  labelRegistryVersion: string;
}

/**
 * 契约信封（可下发、可断言）。
 * @param mappingMode 生效映射模式；缺省按环境变量解析（未知取值一律 off）
 */
export function buildProfileContractEnvelope(
  mappingMode: FhirMappingMode = resolveFhirMappingMode(),
): ProfileContractEnvelope {
  return {
    contractVersion: PROFILE_CONTRACT_VERSION,
    snapshotKeys: [...PROFILE_SNAPSHOT_KEYS],
    dimensions: [...PROFILE_DIMENSIONS],
    dimensionFields: PROFILE_DIMENSION_FIELDS,
    missingFields: [...PROFILE_MISSING_FIELDS],
    missingCodes: [...PROFILE_MISSING_CODES],
    redactionFields: [...PROFILE_REDACTION_FIELDS],
    mappingMode,
    labelRegistryVersion: PROFILE_LABEL_REGISTRY_VERSION,
  };
}

export class ProfileContractError extends Error {
  constructor(message: string) {
    super(`[health-profile-contract] ${message}`);
    this.name = 'ProfileContractError';
  }
}

function keysOf(value: object): string[] {
  return Object.keys(value);
}

function sameSet(actual: readonly string[], expected: readonly string[]): boolean {
  if (actual.length !== expected.length) return false;
  const set = new Set(actual);
  for (const key of expected) if (!set.has(key)) return false;
  return true;
}

/**
 * 运行期契约自检：快照的顶层键、缺失项结构、脱敏段、六维条目字段必须与声明一致。
 * 不一致即抛错（宁可 500 暴露契约漂移，也不要静默下发半截快照）。
 */
export function assertSnapshotMatchesContract(snapshot: HealthProfileSnapshot): void {
  if (!sameSet(keysOf(snapshot), [...PROFILE_SNAPSHOT_KEYS])) {
    throw new ProfileContractError(
      `顶层键不一致：实际 [${keysOf(snapshot).join(',')}]，声明 [${PROFILE_SNAPSHOT_KEYS.join(',')}]`,
    );
  }
  const actualVersion: string = snapshot.version;
  if (actualVersion !== PROFILE_CONTRACT_VERSION) {
    throw new ProfileContractError(`版本不一致：${actualVersion} ≠ ${PROFILE_CONTRACT_VERSION}`);
  }
  for (const item of snapshot.missing) {
    if (!sameSet(keysOf(item), [...PROFILE_MISSING_FIELDS])) {
      throw new ProfileContractError(`missing 项结构不一致：${keysOf(item).join(',')}`);
    }
    if (!PROFILE_MISSING_CODES.includes(item.code)) {
      throw new ProfileContractError(`未登记的原因码：${item.code}`);
    }
  }
  if (!sameSet(keysOf(snapshot.redaction), [...PROFILE_REDACTION_FIELDS])) {
    throw new ProfileContractError(`redaction 段结构不一致：${keysOf(snapshot.redaction).join(',')}`);
  }
  for (const dimension of PROFILE_DIMENSIONS) {
    const value = snapshot.completeness[dimension];
    if (!PROFILE_COMPLETENESS_VALUES.includes(value)) {
      throw new ProfileContractError(`completeness.${dimension} 取值未登记：${String(value)}`);
    }
  }
  const sampleOf: Record<ProfileDimension, Record<string, unknown> | undefined> = {
    demographics: snapshot.demographics === null ? undefined : (snapshot.demographics as unknown as Record<string, unknown>),
    diagnoses: snapshot.diagnoses[0] as unknown as Record<string, unknown> | undefined,
    medications: snapshot.medications[0] as unknown as Record<string, unknown> | undefined,
    labs: snapshot.labs[0] as unknown as Record<string, unknown> | undefined,
    followups: snapshot.followups[0] as unknown as Record<string, unknown> | undefined,
    risk: snapshot.risk as unknown as Record<string, unknown>,
  };
  for (const dimension of PROFILE_DIMENSIONS) {
    const sample = sampleOf[dimension];
    if (sample === undefined) continue;
    const declared = PROFILE_DIMENSION_FIELDS[dimension];
    for (const key of keysOf(sample)) {
      if (!declared.includes(key)) {
        throw new ProfileContractError(`${dimension} 条目出现未声明字段：${key}`);
      }
    }
  }
}
