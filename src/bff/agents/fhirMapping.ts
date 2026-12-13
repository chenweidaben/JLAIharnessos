/**
 * 健康画像域 · FHIR R4 映射层（纯函数，零 IO、零库访问）
 *
 * 只做三件事，且每件都「显式失败」而不是静默丢数据：
 *  1) 编码体系归一：LOINC / SNOMED CT / RxNorm / ICD-10 + 本地目录（LOCAL）；
 *     体系不在白名单 → 返回 `UNSUPPORTED_CODE_SYSTEM`，**原始编码串原样带回**，不做本地翻译；
 *  2) 单位归一：仅做**已声明的确定性换算**（质量/体积/长度/时间/计数的十进制前缀换算，
 *     以及「分子/分母」同族换算）；未覆盖单位（如 mmol/L、IU/L）→ `UNMAPPED_UNIT`，
 *     永不猜测、不用摩尔质量等外部常量换算；
 *  3) 时间归一：相对 `asOf` 的 before / after / missing 三态；格式非法单列 `invalid`，
 *     由调用方映射到 `INVALID_FIELD` 原因码。
 *
 * 本模块不改变 `buildHealthProfile` 的既有输出，只作为其下游可复用的映射工具层。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import type { ProfileDimension } from './healthProfile.js';

/** 编码体系 URI（以 FHIR 官方 system 串为准；同时接受裸名写法便于本地目录） */
export const CODE_SYSTEM_URIS = {
  LOINC: 'http://loinc.org',
  SNOMED: 'http://snomed.info/sct',
  RXNORM: 'http://www.nlm.nih.gov/research/umls/rxnorm',
  ICD10: 'http://hl7.org/fhir/sid/icd-10',
  LOCAL: 'LOCAL',
} as const;

export type FhirCodeSystem = keyof typeof CODE_SYSTEM_URIS;

/** 各维度允许的编码体系（与设计文档 §5.1 / §5.3 对齐） */
export const DIMENSION_CODE_SYSTEMS: Record<ProfileDimension, readonly FhirCodeSystem[]> = {
  demographics: [],
  diagnoses: ['ICD10', 'SNOMED', 'LOCAL'],
  medications: ['RXNORM', 'SNOMED', 'LOCAL'],
  labs: ['LOINC', 'LOCAL'],
  followups: ['SNOMED', 'LOCAL'],
  risk: ['SNOMED', 'LOCAL'],
};

export type CodeResolutionCode =
  | 'NO_CODE'
  | 'UNSUPPORTED_CODE_SYSTEM'
  | 'CODE_SYSTEM_NOT_ALLOWED';

export type CodeResolution =
  | { ok: true; system: FhirCodeSystem; code: string; display: string | null }
  | { ok: false; code: CodeResolutionCode; detail: string; rawSystem: string | null; rawCode: string | null };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/** system 串 → 白名单枚举（URI 精确匹配，或裸名/大小写不敏感匹配） */
export function resolveCodeSystem(system: string | null): FhirCodeSystem | null {
  if (system === null) return null;
  const raw = system.trim();
  for (const [name, uri] of Object.entries(CODE_SYSTEM_URIS) as [FhirCodeSystem, string][]) {
    if (raw === uri) return name;
  }
  const upper = raw.toUpperCase().replace(/[\s_-]/g, '');
  if (upper === 'LOINC') return 'LOINC';
  if (upper === 'SNOMED' || upper === 'SNOMEDCT') return 'SNOMED';
  if (upper === 'RXNORM') return 'RXNORM';
  if (upper === 'ICD10' || upper === 'ICD10CM') return 'ICD10';
  if (upper === 'LOCAL') return 'LOCAL';
  return null;
}

/**
 * CodeableConcept → 归一编码。
 * 无 code → NO_CODE；体系缺失按 LOCAL（本地目录约定）；体系未知 → UNSUPPORTED_CODE_SYSTEM（原串带回）；
 * 体系存在但不在该维度白名单 → CODE_SYSTEM_NOT_ALLOWED（同样不丢原串）。
 */
export function normalizeCodeableConcept(
  concept: unknown,
  allowed: readonly FhirCodeSystem[],
): CodeResolution {
  if (!isRecord(concept)) {
    return { ok: false, code: 'NO_CODE', detail: 'concept-not-an-object', rawSystem: null, rawCode: null };
  }
  const codings = Array.isArray(concept.coding) ? concept.coding : [];
  let firstRawSystem: string | null = null;
  let firstRawCode: string | null = null;
  for (const item of codings) {
    if (!isRecord(item)) continue;
    const code = str(item.code);
    if (code === null) continue;
    firstRawCode ??= code;
    firstRawSystem ??= str(item.system);
    const rawSystem = str(item.system);
    const system = rawSystem === null ? 'LOCAL' : resolveCodeSystem(rawSystem);
    if (system === null) {
      return {
        ok: false,
        code: 'UNSUPPORTED_CODE_SYSTEM',
        detail: `code-system-not-in-whitelist:${rawSystem ?? ''}`,
        rawSystem,
        rawCode: code,
      };
    }
    if (!allowed.includes(system)) {
      return {
        ok: false,
        code: 'CODE_SYSTEM_NOT_ALLOWED',
        detail: `code-system-not-allowed-for-dimension:${system}`,
        rawSystem,
        rawCode: code,
      };
    }
    return { ok: true, system, code, display: str(item.display) ?? str(concept.text) };
  }
  return {
    ok: false,
    code: 'NO_CODE',
    detail: 'no-coding-with-code',
    rawSystem: firstRawSystem,
    rawCode: firstRawCode,
  };
}

// ---------------------------------------------------------------------------
// 单位归一：只做已声明的确定性换算
// ---------------------------------------------------------------------------

type UnitFamily = 'mass' | 'volume' | 'length' | 'time' | 'count';

interface AtomicUnit {
  family: UnitFamily;
  factor: number;
}

/** 原子单位 → (族, 到族基准单位的十进制倍率)。基准：g / L / m / s / count */
const ATOMIC_UNITS: Record<string, AtomicUnit> = {
  kg: { family: 'mass', factor: 1e3 },
  g: { family: 'mass', factor: 1 },
  mg: { family: 'mass', factor: 1e-3 },
  ug: { family: 'mass', factor: 1e-6 },
  'μg': { family: 'mass', factor: 1e-6 },
  ng: { family: 'mass', factor: 1e-9 },
  L: { family: 'volume', factor: 1 },
  dL: { family: 'volume', factor: 1e-1 },
  mL: { family: 'volume', factor: 1e-3 },
  uL: { family: 'volume', factor: 1e-6 },
  m: { family: 'length', factor: 1 },
  cm: { family: 'length', factor: 1e-2 },
  mm: { family: 'length', factor: 1e-3 },
  h: { family: 'time', factor: 3600 },
  min: { family: 'time', factor: 60 },
  s: { family: 'time', factor: 1 },
  '{count}': { family: 'count', factor: 1 },
  count: { family: 'count', factor: 1 },
};

const FAMILY_BASE: Record<UnitFamily, string> = {
  mass: 'g',
  volume: 'L',
  length: 'm',
  time: 's',
  count: '{count}',
};

export type UnitResolutionCode = 'INVALID_VALUE' | 'UNIT_MISSING' | 'UNMAPPED_UNIT';

export type UnitResolution =
  | { ok: true; value: number; unit: string; sourceUnit: string; converted: boolean }
  | { ok: false; code: UnitResolutionCode; detail: string; rawUnit: string | null; value: number | null };

/** 去掉浮点噪声（保留 12 位有效数字，保证 5 mg/dL → 0.05 这类换算可精确断言） */
function tidy(value: number): number {
  return Number(value.toPrecision(12));
}

/**
 * 单值 + 单位 → 基准单位归一值。
 * - 原子单位（kg/g/mg/…、L/dL/mL/…、m/cm/mm、h/min/s）：乘十进制倍率；
 * - 复合单位 `分子/分母`：分子分母都必须已声明，换算为 `基准分子/基准分母`；
 * - 其余（mmol/L、IU/L、mmHg、%、10^9/L 等）→ `UNMAPPED_UNIT`，不猜。
 */
export function normalizeQuantity(value: unknown, unit: unknown): UnitResolution {
  const rawUnit = str(unit);
  const rawValue = typeof value === 'number' && Number.isFinite(value) ? value : null;
  if (rawValue === null) {
    return { ok: false, code: 'INVALID_VALUE', detail: 'value-not-finite-number', rawUnit, value: null };
  }
  if (rawUnit === null) {
    return { ok: false, code: 'UNIT_MISSING', detail: 'unit-missing', rawUnit: null, value: rawValue };
  }
  const atomic = ATOMIC_UNITS[rawUnit];
  if (atomic !== undefined) {
    return {
      ok: true,
      value: tidy(rawValue * atomic.factor),
      unit: FAMILY_BASE[atomic.family],
      sourceUnit: rawUnit,
      converted: atomic.factor !== 1,
    };
  }
  const parts = rawUnit.split('/');
  if (parts.length === 2) {
    const numerator = ATOMIC_UNITS[parts[0]];
    const denominator = ATOMIC_UNITS[parts[1]];
    if (numerator !== undefined && denominator !== undefined) {
      const factor = numerator.factor / denominator.factor;
      return {
        ok: true,
        value: tidy(rawValue * factor),
        unit: `${FAMILY_BASE[numerator.family]}/${FAMILY_BASE[denominator.family]}`,
        sourceUnit: rawUnit,
        converted: true,
      };
    }
  }
  return { ok: false, code: 'UNMAPPED_UNIT', detail: `unit-not-declared:${rawUnit}`, rawUnit, value: rawValue };
}

// ---------------------------------------------------------------------------
// 时间归一：before / after / missing（非法格式单列 invalid）
// ---------------------------------------------------------------------------

export type TemporalState = 'before' | 'after' | 'missing' | 'invalid';

export interface NormalizedTemporal {
  state: TemporalState;
  /** 归一后的 UTC ISO 串；missing / invalid 时为 null */
  iso: string | null;
  /** 原始输入（便于审计核对，不含患者标识） */
  raw: string | null;
}

/**
 * 时间字段归一：与 `asOf` 比较的语义为 **instant 比较**（不是字符串比较），
 * 因此 `+08:00` / `-05:00` / `Z` 不同写法但同一瞬间一律判为 before（含相等）。
 * `asOf` 非法直接抛 TypeError（契约错误早暴露）。
 */
export function normalizeTemporal(value: unknown, asOf: string): NormalizedTemporal {
  const asOfMs = Date.parse(asOf);
  if (!Number.isFinite(asOfMs)) {
    throw new TypeError('normalizeTemporal: asOf 必须是合法 ISO 时间戳');
  }
  const raw = str(value);
  if (raw === null) return { state: 'missing', iso: null, raw: null };
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return { state: 'invalid', iso: null, raw };
  return {
    state: ms <= asOfMs ? 'before' : 'after',
    iso: new Date(ms).toISOString(),
    raw,
  };
}

/** 原因码映射：时间归一结果 → 画像缺失原因码（缺失不产码、非法产 INVALID_FIELD） */
export function temporalReasonCode(result: NormalizedTemporal): 'INVALID_FIELD' | null {
  return result.state === 'invalid' ? 'INVALID_FIELD' : null;
}
