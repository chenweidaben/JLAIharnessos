/**
 * S23-C1 健康画像纯函数切片：空数据 / 部分数据 / 冲突数据
 *
 * 这些用例只喂手写 FHIR R4 夹具（本模块**尚未接入真实数据源**），断言：
 *  - 缺数据不补零、不推算：每维 `absent` + 明确原因码；
 *  - 部分数据：有值的维度 present、被丢弃的条目降为 partial 并给原因；
 *  - 冲突数据：同维互斥时置 null / 标 conflict，绝不静默取一；
 *  - 脱敏：姓名/身份/电话/住址/照片一律不出现在输出里，只在 `redaction.strippedFields` 留痕；
 *  - 时钟显式传入（asOf），非法 asOf 早失败。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, it } from 'bun:test';

import {
  PROFILE_DIMENSIONS,
  PROFILE_VERSION,
  ageYearsOf,
  buildHealthProfile,
  missingCodesFor,
} from '../../src/bff/agents/healthProfile';

const AS_OF = '2026-12-13T05:00:00.000Z';

function bundle(entries: unknown[]): unknown {
  return { resourceType: 'Bundle', type: 'collection', entry: entries.map((resource) => ({ resource })) };
}

function patient(fields: Record<string, unknown> = {}): Record<string, unknown> {
  return { resourceType: 'Patient', id: 'p-1', birthDate: '1977-01-02', gender: 'male', ...fields };
}

describe('S23-C1 健康画像：空数据', () => {
  it('空 Bundle：六维全 absent，每维都有原因码，且不产出任何数字（年龄为 null 而不是 0）', () => {
    const snapshot = buildHealthProfile(bundle([]), { asOf: AS_OF });

    expect(snapshot.version).toBe(PROFILE_VERSION);
    expect(snapshot.asOf).toBe(AS_OF);
    expect(snapshot.patientRef).toBeNull();
    for (const dimension of PROFILE_DIMENSIONS) {
      expect(snapshot.completeness[dimension]).toBe('absent');
      expect(missingCodesFor(snapshot, dimension)).toEqual(['NO_ENTRIES']);
    }
    expect(snapshot.demographics).toBeNull();
    expect(snapshot.diagnoses).toEqual([]);
    expect(snapshot.medications).toEqual([]);
    expect(snapshot.labs).toEqual([]);
    expect(snapshot.followups).toEqual([]);
    expect(snapshot.risk).toEqual({ level: null, score: null, basis: [] });
    expect(snapshot.redaction.strippedFields).toEqual([]);
  });

  it('非 Bundle 输入：不抛「看起来正常」的空画像，六维都标 INVALID_FIELD', () => {
    const snapshot = buildHealthProfile({ resourceType: 'Patient', id: 'p-1' }, { asOf: AS_OF });
    for (const dimension of PROFILE_DIMENSIONS) {
      expect(missingCodesFor(snapshot, dimension)).toEqual(['INVALID_FIELD']);
    }
  });

  it('非法 asOf：契约错误早失败（不允许用系统时钟兜底）', () => {
    expect(() => buildHealthProfile(bundle([]), { asOf: 'not-a-timestamp' })).toThrow(TypeError);
  });
});

describe('S23-C1 健康画像：部分数据', () => {
  it('只有人口学与一条诊断：其余维 absent，诊断维 present，年龄按 asOf 算整年', () => {
    const snapshot = buildHealthProfile(
      bundle([
        patient({ name: [{ text: '张三' }], identifier: [{ value: '330102197701020011' }], telecom: [{ value: '13800000000' }] }),
        {
          resourceType: 'Condition',
          code: { coding: [{ system: 'http://hl7.org/fhir/sid/icd-10', code: 'E11.9', display: '2型糖尿病' }] },
          onsetDateTime: '2020-05-01',
          clinicalStatus: { coding: [{ code: 'active' }] },
        },
      ]),
      { asOf: AS_OF },
    );

    expect(snapshot.patientRef).toBe('Patient/p-1');
    expect(snapshot.demographics).toEqual({ birthDate: '1977-01-02', gender: 'male', ageYears: 49 });
    expect(snapshot.diagnoses).toEqual([
      { code: 'E11.9', system: 'http://hl7.org/fhir/sid/icd-10', display: '2型糖尿病', onsetDate: '2020-05-01', clinicalStatus: 'active' },
    ]);
    expect(snapshot.completeness.demographics).toBe('present');
    expect(snapshot.completeness.diagnoses).toBe('present');
    for (const dimension of ['medications', 'labs', 'followups', 'risk'] as const) {
      expect(snapshot.completeness[dimension]).toBe('absent');
      expect(missingCodesFor(snapshot, dimension)).toEqual(['NO_ENTRIES']);
    }
    // 脱敏：直接标识符被剥离且留痕
    const serialized = JSON.stringify(snapshot.demographics);
    expect(serialized).not.toContain('张三');
    expect(serialized).not.toContain('330102197701020011');
    expect(serialized).not.toContain('13800000000');
    expect(snapshot.redaction.strippedFields).toEqual(['identifier', 'name', 'telecom']);
  });

  it('Observation 不是 laboratory 类别：labs 维给 UNSUPPORTED_RESOURCE 而不是编造数值', () => {
    const snapshot = buildHealthProfile(
      bundle([
        patient(),
        {
          resourceType: 'Observation',
          category: [{ coding: [{ code: 'vital-signs' }] }],
          code: { coding: [{ code: '8867-4', display: '心率' }] },
          valueQuantity: { value: 78, unit: '/min' },
        },
      ]),
      { asOf: AS_OF },
    );
    expect(snapshot.labs).toEqual([]);
    expect(snapshot.completeness.labs).toBe('absent');
    expect(missingCodesFor(snapshot, 'labs')).toEqual(['UNSUPPORTED_RESOURCE']);
  });

  it('birthDate 缺失：demographics 置 null 并给 INVALID_FIELD，不用年龄 0 兜底', () => {
    const snapshot = buildHealthProfile(bundle([{ resourceType: 'Patient', id: 'p-2', gender: 'female' }]), { asOf: AS_OF });
    expect(snapshot.demographics).toBeNull();
    expect(missingCodesFor(snapshot, 'demographics')).toEqual(['INVALID_FIELD']);
  });
});

describe('S23-C1 健康画像：冲突数据', () => {
  it('两个 Patient 的 birthDate 不一致：demographics 置 null + CONFLICTING_VALUES（不取第一条）', () => {
    const snapshot = buildHealthProfile(
      bundle([
        patient({ id: 'p-a', birthDate: '1977-01-02' }),
        patient({ id: 'p-b', birthDate: '1980-03-04' }),
      ]),
      { asOf: AS_OF },
    );
    expect(snapshot.demographics).toBeNull();
    expect(snapshot.completeness.demographics).toBe('partial');
    expect(missingCodesFor(snapshot, 'demographics')).toEqual(['CONFLICTING_VALUES']);
    // patientRef 仍指向第一个 Patient 的 id（引用本身不是结论）
    expect(snapshot.patientRef).toBe('Patient/p-a');
  });

  it('同 code + 同 effectiveAt 的检验值不同：两条都保留并标 conflict，labs 降 partial', () => {
    const lab = (value: number) => ({
      resourceType: 'Observation',
      category: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'laboratory' }] }],
      code: { coding: [{ system: 'http://loinc.org', code: '2339-0', display: '葡萄糖' }] },
      valueQuantity: { value, unit: 'mmol/L' },
      effectiveDateTime: '2026-12-10T08:00:00Z',
    });
    const snapshot = buildHealthProfile(bundle([patient(), lab(6.1), lab(7.4)]), { asOf: AS_OF });

    expect(snapshot.labs.length).toBe(2);
    expect(snapshot.labs.every((l) => l.conflict)).toBe(true);
    expect(snapshot.labs.map((l) => l.value)).toEqual([6.1, 7.4]);
    expect(snapshot.completeness.labs).toBe('partial');
    expect(missingCodesFor(snapshot, 'labs')).toEqual(['CONFLICTING_VALUES']);
  });

  it('多个 RiskAssessment 风险等级互斥：risk.level 置 null + CONFLICTING_VALUES', () => {
    const assessment = (code: string, probability?: number) => ({
      resourceType: 'RiskAssessment',
      prediction: [{ qualitativeRisk: { coding: [{ code }] }, ...(probability === undefined ? {} : { probabilityDecimal: probability }) }],
    });
    const snapshot = buildHealthProfile(
      bundle([patient(), assessment('high', 0.8), assessment('low', 0.1)]),
      { asOf: AS_OF },
    );

    expect(snapshot.risk.level).toBeNull();
    expect(snapshot.risk.score).toBeNull();
    expect(snapshot.completeness.risk).toBe('partial');
    expect(missingCodesFor(snapshot, 'risk')).toEqual(['CONFLICTING_VALUES']);
    // 依据留痕仍保留（谁给了哪条结论）
    expect(snapshot.risk.basis).toEqual(['RiskAssessment:high', 'RiskAssessment:low']);
  });
});

describe('S23-C1 健康画像：纯函数边界', () => {
  it('同一输入 + 同一 asOf 两次调用结果完全相等（无时钟、无 IO、无随机）', () => {
    const input = bundle([patient()]);
    expect(buildHealthProfile(input, { asOf: AS_OF })).toEqual(buildHealthProfile(input, { asOf: AS_OF }));
  });

  it('ageYearsOf 只输出整年：生日前一天仍算上一岁，生日当天进位', () => {
    expect(ageYearsOf('2000-12-14', '2026-12-13T00:00:00Z')).toBe(25);
    expect(ageYearsOf('2000-12-13', '2026-12-13T00:00:00Z')).toBe(26);
    expect(ageYearsOf('2000-12-13', '1999-01-01T00:00:00Z')).toBeNull();
    expect(ageYearsOf('bad-date', AS_OF)).toBeNull();
  });
});
