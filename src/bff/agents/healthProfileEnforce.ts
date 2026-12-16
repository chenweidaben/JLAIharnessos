/**
 * 健康画像 · FHIR 映射强制校验（S26-C2）
 *
 * 定位：`MEDMUSE_FHIR_MAPPING` 的 `enforce` 分支。**只做映射校验与原因码产出**：
 *  - 不改六维结构（快照顶层键与字段名保持不变）；
 *  - 不改归一后的展示值（单位换算结果只用于判定「可归一/不可归一」，不回写 value/unit，
 *    避免把原始临床单位丢失在展示层）；
 *  - 不碰权限、不写库、不外发。
 *
 * `off`（默认）时本模块**完全不参与**，`buildHealthProfile` 输出与 r43 逐字一致。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import {
  type HealthProfileSnapshot,
  type ProfileDimension,
  type ProfileMissing,
} from './healthProfile.js';
import {
  DIMENSION_CODE_SYSTEMS,
  normalizeCodeableConcept,
  normalizeQuantity,
  normalizeTemporal,
} from './fhirMapping.js';

export const FHIR_MAPPING_MODES = ['off', 'enforce'] as const;
export type FhirMappingMode = (typeof FHIR_MAPPING_MODES)[number];

/**
 * 环境变量 → 映射模式。
 * 只认 `enforce`（大小写不敏感）；其余任何取值（含拼写错误、空串）一律回落 `off`，
 * 即「开关默认关闭 + 未知取值 fail-safe 关闭」，不静默升级为强制校验。
 */
export function resolveFhirMappingMode(
  env: Record<string, string | undefined> = process.env,
): FhirMappingMode {
  const raw = env.MEDMUSE_FHIR_MAPPING?.trim().toLowerCase();
  return raw === 'enforce' ? 'enforce' : 'off';
}

interface MissingDraft {
  dimension: ProfileDimension;
  code: ProfileMissing['code'];
  detail: string;
}

function conceptOf(system: string | null, code: string, display: string | null): unknown {
  const coding: Record<string, unknown> = { code };
  if (system !== null) coding.system = system;
  if (display !== null) coding.display = display;
  return { coding: [coding] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 快照里 labs 条目不带 `system`（r43 契约字段集固定为 code/display/value/unit/effectiveAt/conflict），
 * 因此实验室编码体系的越权判定必须回到原始 Bundle 上做一次只读扫描：
 * 只取 category 含 `laboratory` 的 Observation，按其首个 coding 的 system 判白名单。
 */
export function collectBundleCodeDrafts(bundle: unknown): ProfileMissing[] {
  if (!isRecord(bundle) || !Array.isArray(bundle.entry)) return [];
  const drafts: ProfileMissing[] = [];
  for (const entry of bundle.entry) {
    if (!isRecord(entry) || !isRecord(entry.resource)) continue;
    const resource = entry.resource;
    if (resource.resourceType !== 'Observation') continue;
    const categories = Array.isArray(resource.category)
      ? resource.category
          .map((c) => (isRecord(c) && Array.isArray(c.coding) && isRecord(c.coding[0]) ? c.coding[0].code : null))
          .filter((c): c is string => typeof c === 'string')
      : [];
    if (!categories.includes('laboratory')) continue;
    const res = normalizeCodeableConcept(resource.code, DIMENSION_CODE_SYSTEMS.labs);
    if (!res.ok) {
      drafts.push({ dimension: 'labs', code: 'UNSUPPORTED_RESOURCE', detail: res.detail });
    }
  }
  return drafts;
}

/**
 * 对已构建快照做映射强制校验，返回**新对象**（不修改入参）。
 * 同 `dimension+code+detail` 的原因码只记一次，避免同一脏值重复刷屏。
 */
export function applyFhirMappingEnforcement(
  snapshot: HealthProfileSnapshot,
  bundleDrafts: readonly ProfileMissing[] = [],
): HealthProfileSnapshot {
  const drafts: MissingDraft[] = [...bundleDrafts];

  for (const diagnosis of snapshot.diagnoses) {
    const res = normalizeCodeableConcept(
      conceptOf(diagnosis.system, diagnosis.code, diagnosis.display),
      DIMENSION_CODE_SYSTEMS.diagnoses,
    );
    if (!res.ok) {
      drafts.push({ dimension: 'diagnoses', code: 'UNSUPPORTED_RESOURCE', detail: res.detail });
    }
  }

  for (const medication of snapshot.medications) {
    const res = normalizeCodeableConcept(
      conceptOf(medication.system, medication.code, medication.display),
      DIMENSION_CODE_SYSTEMS.medications,
    );
    if (!res.ok) {
      drafts.push({ dimension: 'medications', code: 'UNSUPPORTED_RESOURCE', detail: res.detail });
    }
  }

  for (const lab of snapshot.labs) {
    // 编码体系判定在 collectBundleCodeDrafts() 里基于原始 Bundle 完成（快照不带 system）
    if (lab.value !== null) {
      const qty = normalizeQuantity(lab.value, lab.unit);
      if (!qty.ok) {
        drafts.push({ dimension: 'labs', code: 'INVALID_FIELD', detail: qty.detail });
      }
    } else if (lab.unit !== null) {
      drafts.push({ dimension: 'labs', code: 'INVALID_FIELD', detail: 'value-not-finite-number' });
    }

    // r80/S61-C3：时区策略在 `buildHealthProfile()` 就拒绝了无时区/不可解析的时间串，
    // 快照里这些字段已是 null。这里据「该维已有的拒绝明细」还原成 `invalid` 语义，
    // 不能因为 null 就降级成 `effective-at-missing`（那是"源端没给"，与"给了但不合规"不同）。
    const temporalRejected =
      lab.effectiveAt === null &&
      snapshot.missing.some(
        (m) =>
          m.dimension === 'labs' &&
          (m.detail === 'datetime-unparsable:effectiveAt' || m.detail === 'datetime-without-timezone:effectiveAt'),
      );
    const temporal = normalizeTemporal(lab.effectiveAt, snapshot.asOf);
    if (temporalRejected || temporal.state === 'invalid') {
      drafts.push({ dimension: 'labs', code: 'INVALID_FIELD', detail: 'effective-at-invalid' });
    } else if (temporal.state === 'missing') {
      drafts.push({ dimension: 'labs', code: 'INVALID_FIELD', detail: 'effective-at-missing' });
    } else if (temporal.state === 'after') {
      // 实验室结果晚于快照时点：不回拨、不推断，明确标为时点异常
      drafts.push({ dimension: 'labs', code: 'INVALID_FIELD', detail: 'effective-at-after-as-of' });
    }
  }

  const missing = snapshot.missing.map((m) => ({ ...m }));
  const seen = new Set(missing.map((m) => `${m.dimension}|${m.code}|${m.detail}`));
  const completeness = { ...snapshot.completeness };
  for (const draft of drafts) {
    const key = `${draft.dimension}|${draft.code}|${draft.detail}`;
    if (seen.has(key)) continue;
    seen.add(key);
    missing.push({ dimension: draft.dimension, code: draft.code, detail: draft.detail });
    // 已有条目但存在未映射内容 → partial；原本就 absent 的维度不因「无条目」类原因升级
    if (completeness[draft.dimension] === 'present') completeness[draft.dimension] = 'partial';
  }

  return {
    ...snapshot,
    missing,
    completeness,
  };
}
