/**
 * S25-C2 FHIR 映射层单测：编码体系 / 单位归一 / 时间归一
 *
 * 四大必测类：未知体系、未映射单位、缺失 effectiveAt、时区边界；
 * 附加：维度白名单、无 code、非法数值、确定性换算可精确断言。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, it } from 'bun:test';

import {
  CODE_SYSTEM_URIS,
  DIMENSION_CODE_SYSTEMS,
  normalizeCodeableConcept,
  normalizeQuantity,
  normalizeTemporal,
  resolveCodeSystem,
  temporalReasonCode,
} from '../../src/bff/agents/fhirMapping';

const AS_OF = '2026-12-13T15:30:00Z';

describe('S25-C2 编码体系白名单', () => {
  it('四种标准体系 + 本地目录均可解析；未知体系返回原因码且原串带回（不静默丢弃）', () => {
    expect(resolveCodeSystem(CODE_SYSTEM_URIS.LOINC)).toBe('LOINC');
    expect(resolveCodeSystem(CODE_SYSTEM_URIS.SNOMED)).toBe('SNOMED');
    expect(resolveCodeSystem(CODE_SYSTEM_URIS.RXNORM)).toBe('RXNORM');
    expect(resolveCodeSystem(CODE_SYSTEM_URIS.ICD10)).toBe('ICD10');
    expect(resolveCodeSystem('LOCAL')).toBe('LOCAL');
    expect(resolveCodeSystem('SNOMED CT')).toBe('SNOMED');

    const unknown = normalizeCodeableConcept(
      { coding: [{ system: 'http://example.org/custom-codes', code: 'X-9001', display: '自定义编码' }] },
      DIMENSION_CODE_SYSTEMS.labs,
    );
    expect(unknown.ok).toBe(false);
    if (unknown.ok) throw new Error('unreachable');
    expect(unknown.code).toBe('UNSUPPORTED_CODE_SYSTEM');
    expect(unknown.rawCode).toBe('X-9001');
    expect(unknown.rawSystem).toBe('http://example.org/custom-codes');
    expect(unknown.detail).toContain('code-system-not-in-whitelist');
  }, 30000);

  it('体系在白名单但不在该维度允许集合 → CODE_SYSTEM_NOT_ALLOWED；无 code → NO_CODE', () => {
    const wrongDim = normalizeCodeableConcept(
      { coding: [{ system: CODE_SYSTEM_URIS.ICD10, code: 'E11.9' }] },
      DIMENSION_CODE_SYSTEMS.labs,
    );
    expect(wrongDim.ok).toBe(false);
    if (wrongDim.ok) throw new Error('unreachable');
    expect(wrongDim.code).toBe('CODE_SYSTEM_NOT_ALLOWED');
    expect(wrongDim.rawCode).toBe('E11.9');

    const noCode = normalizeCodeableConcept({ coding: [{ system: CODE_SYSTEM_URIS.LOINC, display: '仅展示名' }] }, DIMENSION_CODE_SYSTEMS.labs);
    expect(noCode.ok).toBe(false);
    if (noCode.ok) throw new Error('unreachable');
    expect(noCode.code).toBe('NO_CODE');

    const loinc = normalizeCodeableConcept(
      { coding: [{ system: CODE_SYSTEM_URIS.LOINC, code: '2339-0', display: 'Glucose' }] },
      DIMENSION_CODE_SYSTEMS.labs,
    );
    expect(loinc).toEqual({ ok: true, system: 'LOINC', code: '2339-0', display: 'Glucose' });
  }, 30000);
});

describe('S25-C2 单位归一（仅确定性换算）', () => {
  it('已声明换算精确可验证：5 mg/dL → 0.05 g/L；175 cm → 1.75 m；2 kg → 2000 g', () => {
    const glucose = normalizeQuantity(5, 'mg/dL');
    expect(glucose.ok).toBe(true);
    if (!glucose.ok) throw new Error('unreachable');
    expect(glucose.value).toBe(0.05);
    expect(glucose.unit).toBe('g/L');
    expect(glucose.sourceUnit).toBe('mg/dL');
    expect(glucose.converted).toBe(true);

    const height = normalizeQuantity(175, 'cm');
    if (!height.ok) throw new Error('unreachable');
    expect(height.value).toBe(1.75);
    expect(height.unit).toBe('m');

    const weight = normalizeQuantity(2, 'kg');
    if (!weight.ok) throw new Error('unreachable');
    expect(weight.value).toBe(2000);
    expect(weight.unit).toBe('g');

    const plain = normalizeQuantity(3.2, 'g');
    if (!plain.ok) throw new Error('unreachable');
    expect(plain.value).toBe(3.2);
    expect(plain.converted).toBe(false);
  }, 30000);

  it('未映射单位 → UNMAPPED_UNIT（不猜、不借摩尔质量换算、原串带回）', () => {
    for (const unit of ['mmol/L', 'IU/L', 'mmHg', '10^9/L', '%']) {
      const res = normalizeQuantity(4.2, unit);
      expect(res.ok).toBe(false);
      if (res.ok) throw new Error('unreachable');
      expect(res.code).toBe('UNMAPPED_UNIT');
      expect(res.rawUnit).toBe(unit);
      expect(res.value).toBe(4.2);
    }

    const missing = normalizeQuantity(4.2, null);
    expect(missing.ok).toBe(false);
    if (missing.ok) throw new Error('unreachable');
    expect(missing.code).toBe('UNIT_MISSING');

    const notFinite = normalizeQuantity(Number.NaN, 'mg');
    expect(notFinite.ok).toBe(false);
    if (notFinite.ok) throw new Error('unreachable');
    expect(notFinite.code).toBe('INVALID_VALUE');
  }, 30000);
});

describe('S25-C2 时间归一', () => {
  it('缺失 effectiveAt → missing（不产出原因码，由缺失集标记 NO_ENTRIES）', () => {
    for (const missing of [null, undefined, '', '   ']) {
      const res = normalizeTemporal(missing, AS_OF);
      expect(res.state).toBe('missing');
      expect(res.iso).toBeNull();
      expect(temporalReasonCode(res)).toBeNull();
    }
  }, 30000);

  it('时区边界：同一 instant 的不同偏移写法判 before；晚一秒判 after；+08:00 跨日边界不误判', () => {
    const sameInstant = normalizeTemporal('2026-12-13T23:30:00+08:00', AS_OF);
    expect(sameInstant.state).toBe('before');
    expect(sameInstant.iso).toBe('2026-12-13T15:30:00.000Z');

    const sameInstantNegative = normalizeTemporal('2026-12-13T10:30:00-05:00', AS_OF);
    expect(sameInstantNegative.state).toBe('before');
    expect(sameInstantNegative.iso).toBe('2026-12-13T15:30:00.000Z');

    const oneSecondLater = normalizeTemporal('2026-12-13T15:30:01Z', AS_OF);
    expect(oneSecondLater.state).toBe('after');

    // 本机时区 +08:00 的「次日 00:30」= UTC 前一日 16:30，已过 asOf
    const nextDayCst = normalizeTemporal('2026-12-14T00:30:00+08:00', AS_OF);
    expect(nextDayCst.state).toBe('after');
    expect(nextDayCst.iso).toBe('2026-12-13T16:30:00.000Z');

    // 纯日期按 UTC 00:00 解释，早于同日 15:30Z
    const dateOnly = normalizeTemporal('2026-12-13', AS_OF);
    expect(dateOnly.state).toBe('before');
    expect(dateOnly.iso).toBe('2026-12-13T00:00:00.000Z');
  }, 30000);

  it('非法时间串 → invalid，映射到 INVALID_FIELD 原因码；asOf 非法直接抛错', () => {
    const bad = normalizeTemporal('2026-13-45T99:99:99Z', AS_OF);
    expect(bad.state).toBe('invalid');
    expect(bad.iso).toBeNull();
    expect(bad.raw).toBe('2026-13-45T99:99:99Z');
    expect(temporalReasonCode(bad)).toBe('INVALID_FIELD');

    expect(() => normalizeTemporal('2026-12-13T15:30:00Z', 'not-a-time')).toThrow(TypeError);
  }, 30000);
});
