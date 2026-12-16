/**
 * 健康画像域 · 纯函数最小切片（S23-C1）
 *
 * 定位（重要）：本模块**尚未接入任何真实数据源**——
 *  - 纯函数、无 IO、无数据库、无时钟依赖（`asOf` 显式传入，结果可复现）；
 *  - 不连库、不落库、不写院内主库 `jlmedaios`、不写 `audit.*`；
 *  - 输入是调用方给的 FHIR R4 Bundle（未知来源，测试里全是手写夹具），输出是画像快照。
 * 顶层设计见 `reports/design/2026-12-13-health-profile-top-design.md`，两者契约必须一致。
 *
 * 口径要点：
 *  1) 六维：demographics / diagnoses / medications / labs / followups / risk；
 *  2) 缺数据不补零、不推算：每维给 `present / partial / absent` 与原因码；
 *  3) 冲突不静默取一：同维互斥（如多个 Patient 的 birthDate 不一致、同 code 同时间的检验值不同、
 *     多个 RiskAssessment 风险等级不同）→ 该维置 null / 保留原始条目并标 `conflict`，同时产出
 *     `CONFLICTING_VALUES`；
 *  4) 只输出派生值：姓名 / 身份证 / 电话 / 住址 / 照片等直接标识符一律剥离，`redaction.strippedFields`
 *     列出实际被剥离的字段名，便于前端与审计核对。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { applyFhirMappingEnforcement, collectBundleCodeDrafts } from './healthProfileEnforce.js';

export const PROFILE_VERSION = 'v1' as const;

export type ProfileDimension = 'demographics' | 'diagnoses' | 'medications' | 'labs' | 'followups' | 'risk';

export const PROFILE_DIMENSIONS: readonly ProfileDimension[] = [
  'demographics',
  'diagnoses',
  'medications',
  'labs',
  'followups',
  'risk',
];

/** 缺失原因码（与设计文档第 7 节字典一一对应；前端只按码渲染文案，不补零/不推算） */
export type ProfileMissingCode =
  | 'NO_ENTRIES'
  | 'UNSUPPORTED_RESOURCE'
  | 'CONFLICTING_VALUES'
  | 'INVALID_FIELD';

export interface ProfileMissing {
  dimension: ProfileDimension;
  code: ProfileMissingCode;
  detail: string;
}

export type DimensionCompleteness = 'present' | 'partial' | 'absent';

export interface ProfileDemographics {
  /** yyyy-MM-dd（原始精度，不补日/月） */
  birthDate: string;
  gender: 'male' | 'female' | 'other' | 'unknown';
  /** 由 birthDate 与 asOf 计算的整年年龄（只输出整年，不外推月日） */
  ageYears: number;
}

export interface ProfileDiagnosis {
  code: string;
  system: string | null;
  display: string | null;
  onsetDate: string | null;
  clinicalStatus: string | null;
}

export interface ProfileMedication {
  code: string;
  system: string | null;
  display: string | null;
  status: string | null;
  authoredOn: string | null;
}

export interface ProfileLab {
  code: string;
  display: string | null;
  value: number | null;
  unit: string | null;
  effectiveAt: string | null;
  /** 同 code + 同 effectiveAt 出现不同值时置 true（不静默取最后一个） */
  conflict: boolean;
}

export interface ProfileFollowup {
  plannedAt: string | null;
  status: string | null;
  kind: 'encounter' | 'appointment';
}

export interface ProfileRisk {
  level: 'low' | 'medium' | 'high' | null;
  score: number | null;
  /** 风险结论的依据来源（resourceType/code），空数组表示无依据 */
  basis: string[];
}

export interface HealthProfileSnapshot {
  version: typeof PROFILE_VERSION;
  /** 患者资源引用（仅 id/ref，不含任何直接标识符） */
  patientRef: string | null;
  asOf: string;
  demographics: ProfileDemographics | null;
  diagnoses: ProfileDiagnosis[];
  medications: ProfileMedication[];
  labs: ProfileLab[];
  followups: ProfileFollowup[];
  risk: ProfileRisk;
  missing: ProfileMissing[];
  completeness: Record<ProfileDimension, DimensionCompleteness>;
  redaction: { strippedFields: string[] };
}

export interface BuildHealthProfileOptions {
  /** ISO 时间戳；年龄与「当前」口径都按它算，禁止用系统时钟 */
  asOf: string;
  /**
   * S26-C2：FHIR 映射模式（默认 `off`）。
   * - `off`：完全沿用 r43 输出，不做任何归一校验；
   * - `enforce`：只追加「映射校验原因码」到 `missing`（并据此把对应维度降为 `partial`），
   *   不改六维结构、不回写展示值、不碰权限、不写库。
   */
  mapping?: 'off' | 'enforce';
}

/** 允许出现在 Patient 上但**不得输出**的直接标识符字段 */
const DIRECT_IDENTIFIER_FIELDS = ['name', 'identifier', 'telecom', 'address', 'photo', 'text'] as const;

/**
 * r80 / S61-C3：画像域名下的**时区策略**（显式选择，不靠「默认解释」）
 *
 * 背景：r79 的随访断言是 `2024-03-12T09:00:00Z`，而 mock 给的是不带时区的本地串
 * `2024-03-12T09:00:00` —— 若静默按 UTC 或按 +08 解释，临床上就是**随访时间差 8 小时**。
 *
 * 三条规则（写死，逐条有单测）：
 *  1) `YYYY-MM-DD`（FHIR `date`）：**保留原样**。日期没有时刻语义，不受时区影响；
 *  2) 带偏移（`+08:00` / `-05:00`）或 `Z` 的 datetime：**保留原样**（原始口径是数据的一部分，
 *     绝不改写成 UTC 再输出，否则调用方拿到的偏移信息就丢了）；
 *  3) **不带时区的 datetime**（如 `2024-03-12T09:00:00`）：**拒绝** —— 字段置 `null`，
 *     `missing` 追加 `INVALID_FIELD` + `datetime-without-timezone:<字段名>`，并把该维度降为 `partial`。
 *     理由：拒绝是唯一能保住「不静默错 8 小时」的做法；补齐一个假偏移等于编数据。
 *  4) 明显不合法的时间串（`Date.parse` 为 NaN）→ `INVALID_FIELD` + `datetime-unparsable:<字段名>`，
 *     与「缺时区」分开记，值班一眼能分。
 */
const FHIR_DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/u;
const FHIR_DATETIME_WITH_OFFSET_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/u;

export const PROFILE_DATETIME_POLICY = {
  dateOnly: 'keep-as-is',
  withOffsetOrZ: 'keep-as-is',
  withoutTimezone: 'reject',
} as const;

interface FhirEntry {
  resource?: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** 取 CodeableConcept 的首个可用编码（system + code） */
function firstCoding(concept: unknown): { code: string; system: string | null; display: string | null } | null {
  if (!isRecord(concept)) return null;
  const codings = Array.isArray(concept.coding) ? concept.coding : [];
  for (const item of codings) {
    if (!isRecord(item)) continue;
    const code = str(item.code);
    if (code === null) continue;
    return { code, system: str(item.system), display: str(item.display) ?? str(concept.text) };
  }
  const text = str(concept.text);
  return text === null ? null : { code: text, system: null, display: text };
}

function entriesOf(bundle: Record<string, unknown>): FhirEntry[] {
  const raw = bundle.entry;
  if (!Array.isArray(raw)) return [];
  return raw.filter((e): e is FhirEntry => isRecord(e));
}

function resourceTypeOf(resource: Record<string, unknown>): string | null {
  return str(resource.resourceType);
}

/** 计算整年年龄；birthDate 非法返回 null（由调用方产出 INVALID_FIELD） */
export function ageYearsOf(birthDate: string, asOf: string): number | null {
  const birth = Date.parse(birthDate);
  const now = Date.parse(asOf);
  if (!Number.isFinite(birth) || !Number.isFinite(now) || now < birth) return null;
  const from = new Date(birth);
  const to = new Date(now);
  let years = to.getUTCFullYear() - from.getUTCFullYear();
  const monthDelta = to.getUTCMonth() - from.getUTCMonth();
  if (monthDelta < 0 || (monthDelta === 0 && to.getUTCDate() < from.getUTCDate())) years -= 1;
  return years >= 0 ? years : null;
}

/**
 * FHIR R4 Bundle → 健康画像快照（纯函数）。
 *
 * @throws TypeError 当 `asOf` 不是合法时间戳（契约错误必须早暴露，不能产出「看起来正常」的空画像）
 */
export function buildHealthProfile(bundle: unknown, options: BuildHealthProfileOptions): HealthProfileSnapshot {
  if (!Number.isFinite(Date.parse(options.asOf))) {
    throw new TypeError('buildHealthProfile: options.asOf 必须是合法 ISO 时间戳');
  }

  const missing: ProfileMissing[] = [];
  const completeness: Record<ProfileDimension, DimensionCompleteness> = {
    demographics: 'absent',
    diagnoses: 'absent',
    medications: 'absent',
    labs: 'absent',
    followups: 'absent',
    risk: 'absent',
  };

  /**
   * r80 / S61-C3：日期时间字段的唯一读入口（策略见 `PROFILE_DATETIME_POLICY`）。
   * 不带时区的 datetime 一律**拒绝**（置 null + `INVALID_FIELD`），随后把该维度降 partial。
   */
  const dateRejectedDimensions = new Set<ProfileDimension>();
  const readDateField = (value: unknown, dimension: ProfileDimension, field: string): string | null => {
    const raw = str(value);
    if (raw === null) return null;
    const reject = (detail: string): null => {
      dateRejectedDimensions.add(dimension);
      missing.push({ dimension, code: 'INVALID_FIELD', detail });
      return null;
    };
    if (FHIR_DATE_ONLY_RE.test(raw) || FHIR_DATETIME_WITH_OFFSET_RE.test(raw)) {
      return Number.isFinite(Date.parse(raw)) ? raw : reject(`datetime-unparsable:${field}`);
    }
    if (/T\d{2}:\d{2}/u.test(raw)) return reject(`datetime-without-timezone:${field}`);
    return reject(`datetime-unparsable:${field}`);
  };

  const bundleLike: Record<string, unknown> = isRecord(bundle) ? bundle : {};
  const bundleValid = resourceTypeOf(bundleLike) === 'Bundle';
  if (!bundleValid) {
    for (const dimension of PROFILE_DIMENSIONS) {
      missing.push({ dimension, code: 'INVALID_FIELD', detail: 'bundle-not-a-fhir-bundle' });
    }
  }

  const entries = entriesOf(bundleLike);

  // ---- demographics：Patient 的 birthDate / gender（多源互斥即冲突，不取其一） ----
  let demographics: ProfileDemographics | null = null;
  const strippedIdentifiers: string[] = [];
  {
    const patients = entries.map((e) => e.resource).filter((r): r is Record<string, unknown> => isRecord(r))
      .filter((r) => resourceTypeOf(r) === 'Patient');
    const strippedFields = new Set<string>();
    for (const patient of patients) {
      for (const field of DIRECT_IDENTIFIER_FIELDS) {
        if (patient[field] !== undefined) strippedFields.add(field);
      }
    }
    const birthDates = patients.map((p) => str(p.birthDate)).filter((v): v is string => v !== null);
    const genders = patients.map((p) => str(p.gender)).filter((v): v is string => v !== null);
    const distinctBirthDates = new Set(birthDates);
    const distinctGenders = new Set(genders);

    if (patients.length === 0) {
      if (bundleValid) missing.push({ dimension: 'demographics', code: 'NO_ENTRIES', detail: 'no-patient-resource' });
    } else if (distinctBirthDates.size > 1 || distinctGenders.size > 1) {
      missing.push({
        dimension: 'demographics',
        code: 'CONFLICTING_VALUES',
        detail: `patient-count=${patients.length}，birthDate 取值 ${distinctBirthDates.size} 种、gender 取值 ${distinctGenders.size} 种`,
      });
      completeness.demographics = 'partial';
    } else if (birthDates.length === 0) {
      missing.push({ dimension: 'demographics', code: 'INVALID_FIELD', detail: 'birthDate-missing-or-empty' });
    } else {
      const birthDate = birthDates[0];
      const ageYears = ageYearsOf(birthDate, options.asOf);
      if (ageYears === null) {
        missing.push({ dimension: 'demographics', code: 'INVALID_FIELD', detail: `birthDate-unparsable:${birthDate}` });
      } else {
        const genderRaw = genders[0] ?? 'unknown';
        const gender = genderRaw === 'male' || genderRaw === 'female' || genderRaw === 'other'
          ? genderRaw
          : 'unknown';
        demographics = { birthDate, gender, ageYears };
        completeness.demographics = 'present';
      }
    }
    for (const field of strippedFields) strippedIdentifiers.push(field);
    strippedIdentifiers.sort();
  }

  // ---- diagnoses：Condition ----
  const diagnoses: ProfileDiagnosis[] = [];
  {
    let unsupported = 0;
    for (const entry of entries) {
      const resource = entry.resource;
      if (!isRecord(resource) || resourceTypeOf(resource) !== 'Condition') continue;
      const coding = firstCoding(resource.code);
      if (coding === null) {
        unsupported += 1;
        continue;
      }
      diagnoses.push({
        code: coding.code,
        system: coding.system,
        display: coding.display,
        onsetDate: readDateField(resource.onsetDateTime, 'diagnoses', 'onsetDate') ?? readDateField(resource.recordedDate, 'diagnoses', 'onsetDate'),
        clinicalStatus: (() => {
          const status = resource.clinicalStatus;
          if (!isRecord(status)) return null;
          return firstCoding(status)?.code ?? null;
        })(),
      });
    }
    if (diagnoses.length === 0) {
      if (bundleValid) {
        missing.push(
          unsupported > 0
            ? { dimension: 'diagnoses', code: 'UNSUPPORTED_RESOURCE', detail: `condition-without-code=${unsupported}` }
            : { dimension: 'diagnoses', code: 'NO_ENTRIES', detail: 'no-condition-resource' },
        );
      }
    } else {
      completeness.diagnoses = unsupported > 0 ? 'partial' : 'present';
    }
  }

  // ---- medications：MedicationStatement 优先，MedicationRequest 兜底 ----
  const medications: ProfileMedication[] = [];
  {
    let unsupported = 0;
    for (const entry of entries) {
      const resource = entry.resource;
      if (!isRecord(resource)) continue;
      const type = resourceTypeOf(resource);
      if (type !== 'MedicationStatement' && type !== 'MedicationRequest') continue;
      const concept = resource.medicationCodeableConcept;
      const coding = firstCoding(concept);
      if (coding === null) {
        unsupported += 1;
        continue;
      }
      medications.push({
        code: coding.code,
        system: coding.system,
        display: coding.display,
        status: str(resource.status),
        authoredOn: readDateField(resource.effectiveDateTime, 'medications', 'authoredOn') ?? readDateField(resource.authoredOn, 'medications', 'authoredOn'),
      });
    }
    if (medications.length === 0) {
      if (bundleValid) {
        missing.push(
          unsupported > 0
            ? { dimension: 'medications', code: 'UNSUPPORTED_RESOURCE', detail: `medication-without-code=${unsupported}` }
            : { dimension: 'medications', code: 'NO_ENTRIES', detail: 'no-medication-resource' },
        );
      }
    } else {
      completeness.medications = unsupported > 0 ? 'partial' : 'present';
    }
  }

  // ---- labs：仅 category 含 laboratory 的 Observation ----
  const labs: ProfileLab[] = [];
  {
    let unsupported = 0;
    let conflicts = 0;
    const seen = new Map<string, number | null>();
    for (const entry of entries) {
      const resource = entry.resource;
      if (!isRecord(resource) || resourceTypeOf(resource) !== 'Observation') continue;
      const categories = Array.isArray(resource.category)
        ? resource.category.map((c) => (isRecord(c) ? firstCoding(c)?.code ?? '' : '')).filter((c) => c !== '')
        : [];
      if (!categories.includes('laboratory')) {
        unsupported += 1;
        continue;
      }
      const coding = firstCoding(resource.code);
      if (coding === null) {
        unsupported += 1;
        continue;
      }
      const valueQuantity = isRecord(resource.valueQuantity) ? resource.valueQuantity : null;
      const value = valueQuantity === null ? null : num(valueQuantity.value);
      const unit = valueQuantity === null ? null : str(valueQuantity.unit) ?? str(valueQuantity.code);
      const effectiveAt = readDateField(resource.effectiveDateTime, 'labs', 'effectiveAt') ?? readDateField(resource.issued, 'labs', 'effectiveAt');
      const conflictKey = `${coding.code}|${effectiveAt ?? ''}`;
      let conflict = false;
      if (seen.has(conflictKey) && seen.get(conflictKey) !== value) {
        conflict = true;
        conflicts += 1;
        for (const lab of labs) {
          if (lab.code === coding.code && lab.effectiveAt === effectiveAt) lab.conflict = true;
        }
      } else {
        seen.set(conflictKey, value);
      }
      labs.push({ code: coding.code, display: coding.display, value, unit, effectiveAt, conflict });
    }
    if (labs.length === 0) {
      if (bundleValid) {
        missing.push(
          unsupported > 0
            ? { dimension: 'labs', code: 'UNSUPPORTED_RESOURCE', detail: `observation-not-laboratory-or-no-code=${unsupported}` }
            : { dimension: 'labs', code: 'NO_ENTRIES', detail: 'no-laboratory-observation' },
        );
      }
    } else if (conflicts > 0) {
      missing.push({
        dimension: 'labs',
        code: 'CONFLICTING_VALUES',
        detail: `same-code-same-time-different-value=${conflicts}`,
      });
      completeness.labs = 'partial';
    } else {
      completeness.labs = unsupported > 0 ? 'partial' : 'present';
    }
  }

  // ---- followups：Encounter + Appointment ----
  const followups: ProfileFollowup[] = [];
  {
    for (const entry of entries) {
      const resource = entry.resource;
      if (!isRecord(resource)) continue;
      const type = resourceTypeOf(resource);
      if (type === 'Encounter') {
        const period = isRecord(resource.period) ? resource.period : null;
        followups.push({
          plannedAt: period === null ? null : readDateField(period.start, 'followups', 'plannedAt') ?? readDateField(period.end, 'followups', 'plannedAt'),
          status: str(resource.status),
          kind: 'encounter',
        });
        continue;
      }
      if (type === 'Appointment') {
        const requested = Array.isArray(resource.requestedPeriod) && isRecord(resource.requestedPeriod[0])
          ? resource.requestedPeriod[0]
          : null;
        followups.push({
          plannedAt: readDateField(resource.start, 'followups', 'plannedAt') ?? (requested === null ? null : readDateField(requested.start, 'followups', 'plannedAt')),
          status: str(resource.status),
          kind: 'appointment',
        });
      }
    }
    if (followups.length === 0) {
      if (bundleValid) missing.push({ dimension: 'followups', code: 'NO_ENTRIES', detail: 'no-encounter-or-appointment' });
    } else {
      completeness.followups = 'present';
    }
  }

  // ---- risk：RiskAssessment 的定性/定量结论（多源互斥即冲突） ----
  const risk: ProfileRisk = { level: null, score: null, basis: [] };
  {
    const levels: string[] = [];
    const scores: number[] = [];
    for (const entry of entries) {
      const resource = entry.resource;
      if (!isRecord(resource) || resourceTypeOf(resource) !== 'RiskAssessment') continue;
      const prediction = Array.isArray(resource.prediction) && isRecord(resource.prediction[0])
        ? resource.prediction[0]
        : null;
      if (prediction === null) continue;
      const qualitative = isRecord(prediction.qualitativeRisk) ? firstCoding(prediction.qualitativeRisk) : null;
      if (qualitative !== null && qualitative.code !== null) {
        levels.push(qualitative.code.toLowerCase());
        risk.basis.push(`RiskAssessment:${qualitative.code}`);
      }
      const probability = num(prediction.probabilityDecimal);
      if (probability !== null) scores.push(probability);
    }
    const distinctLevels = new Set(levels);
    const distinctScores = new Set(scores);
    if (distinctLevels.size > 1 || distinctScores.size > 1) {
      missing.push({
        dimension: 'risk',
        code: 'CONFLICTING_VALUES',
        detail: `risk-level 取值 ${distinctLevels.size} 种、probability 取值 ${distinctScores.size} 种`,
      });
      completeness.risk = 'partial';
    } else if (distinctLevels.size === 1) {
      const raw = [...distinctLevels][0];
      const normalized = raw === 'high' ? 'high' : raw === 'moderate' || raw === 'medium' ? 'medium' : raw === 'low' ? 'low' : null;
      if (normalized === null) {
        missing.push({ dimension: 'risk', code: 'UNSUPPORTED_RESOURCE', detail: `risk-level-not-mapped:${raw}` });
        completeness.risk = 'partial';
      } else {
        risk.level = normalized;
        risk.score = scores.length === 1 ? scores[0] : null;
        completeness.risk = 'present';
      }
    } else if (distinctScores.size === 1) {
      risk.score = scores[0];
      completeness.risk = 'partial';
      missing.push({ dimension: 'risk', code: 'UNSUPPORTED_RESOURCE', detail: 'risk-has-probability-without-level' });
    } else {
      if (bundleValid) missing.push({ dimension: 'risk', code: 'NO_ENTRIES', detail: 'no-risk-assessment' });
    }
  }

  // r80 / S61-C3：有时区拒绝的维度一律降为 partial（present 只是"有值"，partial 表示"有值但有被拒的字段"）
  for (const dimension of dateRejectedDimensions) {
    if (completeness[dimension] === 'present') completeness[dimension] = 'partial';
  }

  const patientRef = (() => {
    for (const entry of entries) {
      const resource = entry.resource;
      if (!isRecord(resource) || resourceTypeOf(resource) !== 'Patient') continue;
      const id = str(resource.id);
      if (id !== null) return `Patient/${id}`;
    }
    return null;
  })();

  const built: HealthProfileSnapshot = {
    version: PROFILE_VERSION,
    patientRef,
    asOf: options.asOf,
    demographics,
    diagnoses,
    medications,
    labs,
    followups,
    risk,
    missing,
    completeness,
    redaction: { strippedFields: strippedIdentifiers },
  };
  if (options.mapping === 'enforce') {
    return applyFhirMappingEnforcement(built, collectBundleCodeDrafts(bundle));
  }
  return built;
}

/** 便捷查询：某维缺失原因码集合（前端按码渲染，不补零） */
export function missingCodesFor(snapshot: HealthProfileSnapshot, dimension: ProfileDimension): ProfileMissingCode[] {
  return snapshot.missing.filter((m) => m.dimension === dimension).map((m) => m.code);
}
