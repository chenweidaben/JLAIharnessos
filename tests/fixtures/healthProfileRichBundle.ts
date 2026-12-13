/**
 * S26-C2 对照测试固定用富 Bundle（不连库、不含真实患者数据）
 *
 * 用途：冻结 r43/r44 的 `buildHealthProfile` 既有输出（off 路径），
 * 供 `MEDMUSE_FHIR_MAPPING=off` 的逐字相等对照测试使用。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

export const RICH_AS_OF = '2026-12-13T10:00:00.000Z';

export const RICH_BUNDLE = {
  resourceType: 'Bundle',
  type: 'collection',
  entry: [
    {
      resource: {
        resourceType: 'Patient',
        id: 'p-rich',
        birthDate: '1977-01-02',
        gender: 'male',
        name: [{ text: '张三' }],
        identifier: [{ system: 'urn:jln:pid', value: '330100197701020011' }],
        telecom: [{ system: 'phone', value: '13800000000' }],
      },
    },
    {
      resource: {
        resourceType: 'Condition',
        id: 'c1',
        code: {
          coding: [{ system: 'http://hl7.org/fhir/sid/icd-10', code: 'E11.9', display: '2型糖尿病' }],
        },
        onsetDateTime: '2020-05-01',
        clinicalStatus: { coding: [{ code: 'active' }] },
      },
    },
    {
      resource: {
        resourceType: 'MedicationStatement',
        id: 'm1',
        medicationCodeableConcept: {
          coding: [{ system: 'http://www.nlm.nih.gov/research/umls/rxnorm', code: '860975', display: '二甲双胍' }],
        },
        status: 'active',
        effectiveDateTime: '2026-11-01T01:00:00.000Z',
      },
    },
    {
      resource: {
        resourceType: 'Observation',
        id: 'o1',
        category: [{ coding: [{ code: 'laboratory' }] }],
        code: { coding: [{ system: 'http://loinc.org', code: '2339-0', display: '空腹血糖' }] },
        valueQuantity: { value: 5.4, unit: 'mmol/L' },
        effectiveDateTime: '2026-12-01T02:00:00.000Z',
      },
    },
    {
      resource: {
        resourceType: 'Observation',
        id: 'o2',
        category: [{ coding: [{ code: 'laboratory' }] }],
        code: { coding: [{ system: 'http://loinc.org', code: '2339-0', display: '空腹血糖' }] },
        valueQuantity: { value: 7.1, unit: 'mmol/L' },
        effectiveDateTime: '2026-12-01T02:00:00.000Z',
      },
    },
    {
      resource: {
        resourceType: 'Observation',
        id: 'o3',
        category: [{ coding: [{ code: 'laboratory' }] }],
        code: { coding: [{ system: 'http://loinc.org', code: '718-7', display: '血红蛋白' }] },
        valueQuantity: { value: 14.2, unit: 'g/dL' },
        effectiveDateTime: '2026-11-30T03:00:00.000Z',
      },
    },
    {
      resource: {
        resourceType: 'Appointment',
        id: 'a1',
        status: 'booked',
        start: '2027-01-10T01:00:00.000Z',
      },
    },
    {
      resource: {
        resourceType: 'RiskAssessment',
        id: 'r1',
        code: { coding: [{ system: 'http://snomed.info/sct', code: 'high_risk' }] },
        prediction: [
          {
            qualitativeRisk: { coding: [{ system: 'http://snomed.info/sct', code: 'high' }] },
            probabilityDecimal: 0.82,
          },
        ],
      },
    },
  ],
} as const;
