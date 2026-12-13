/**
 * S24-C3 画像快照契约信封与棘轮
 *
 * 棘轮本体：**新增字段不补契约用例即失败**。
 *  - 快照顶层键必须与 `PROFILE_SNAPSHOT_KEYS` 全等（多一个少一个都失败）；
 *  - 六维条目字段、缺失项结构、脱敏段、原因码、完整性取值必须与声明一致；
 *  - 每个顶层键 / 每个维度都必须在本契约测试或画像 E2E 里被真实断言；
 *  - 运行期 `assertSnapshotMatchesContract()` 对漂移快照必须抛错（不许静默下发）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { buildHealthProfile, PROFILE_DIMENSIONS } from '../../src/bff/agents/healthProfile';
import {
  PROFILE_COMPLETENESS_VALUES,
  PROFILE_CONTRACT_ENVELOPE_KEYS,
  PROFILE_CONTRACT_VERSION,
  PROFILE_DIMENSION_FIELDS,
  PROFILE_MISSING_CODES,
  PROFILE_MISSING_FIELDS,
  PROFILE_REDACTION_FIELDS,
  PROFILE_SNAPSHOT_KEYS,
  ProfileContractError,
  assertSnapshotMatchesContract,
  buildProfileContractEnvelope,
} from '../../src/bff/agents/healthProfileContract';
import { resolveFhirMappingMode } from '../../src/bff/agents/healthProfileEnforce';
import {
  listProfileLabels,
  listSensitiveProfileLabels,
  PROFILE_LABELS_V1,
  PROFILE_LABEL_REGISTRY_VERSION,
} from '../../src/bff/agents/healthProfileLabels';
import { HEALTH_PROFILE_PERMISSIONS, PROFILE_READ_DEFAULT_ROLES } from '../../src/bff/permissions';
import { RICH_AS_OF, RICH_BUNDLE as RICH_BUNDLE_FIXTURE } from '../fixtures/healthProfileRichBundle';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const AS_OF = '2026-12-13T06:00:00.000Z';

/** 断言证据来源：契约测试自身 + 画像 E2E */
const EVIDENCE_FILES = [
  'tests/unit/healthProfileContract.test.ts',
  'tests/integration/profile-e2e.test.ts',
];

const RICH_BUNDLE = {
  resourceType: 'Bundle',
  type: 'collection',
  entry: [
    {
      resource: {
        resourceType: 'Patient',
        id: 'p1',
        birthDate: '1980-02-29',
        gender: 'female',
        name: [{ family: '李' }],
      },
    },
    { resource: { resourceType: 'Condition', code: { coding: [{ system: 'ICD-10', code: 'E11.9' }] }, onsetDateTime: '2020-01-01', clinicalStatus: { coding: [{ code: 'active' }] } } },
    { resource: { resourceType: 'MedicationStatement', medicationCodeableConcept: { coding: [{ system: 'RxNorm', code: '860975' }] }, status: 'active', effectiveDateTime: '2021-03-02' } },
    { resource: { resourceType: 'Observation', category: [{ coding: [{ code: 'laboratory' }] }], code: { coding: [{ code: '2339-0' }] }, valueQuantity: { value: 7.1, unit: '%' }, effectiveDateTime: '2026-12-01' } },
    { resource: { resourceType: 'Observation', category: [{ coding: [{ code: 'laboratory' }] }], code: { coding: [{ code: '2339-0' }] }, valueQuantity: { value: 8.2, unit: '%' }, effectiveDateTime: '2026-12-01' } },
    { resource: { resourceType: 'Encounter', status: 'finished', period: { start: '2026-11-20' } } },
    { resource: { resourceType: 'Appointment', status: 'booked', start: '2027-01-05' } },
    { resource: { resourceType: 'RiskAssessment', prediction: [{ qualitativeRisk: { coding: [{ code: 'high' }] }, probabilityDecimal: 0.31 }] } },
  ],
};

describe('S24-C3 契约信封', () => {
  it('信封与快照顶层键全等（顺序即契约）', () => {
    const snapshot = buildHealthProfile(RICH_BUNDLE, { asOf: AS_OF });
    expect(Object.keys(snapshot)).toEqual([...PROFILE_SNAPSHOT_KEYS]);
    expect(buildProfileContractEnvelope().snapshotKeys).toEqual([...PROFILE_SNAPSHOT_KEYS]);
    expect(PROFILE_CONTRACT_VERSION).toBe('v1');
    // 契约明确 patientRef / asOf 的取值口径（脱敏后的资源引用 + 显式时点）
    expect(snapshot.version).toBe('v1');
    expect(snapshot.patientRef).toBe('Patient/p1');
    expect(snapshot.asOf).toBe(AS_OF);
    expect(snapshot.redaction.strippedFields).toContain('name');
  });

  it('六维与字段集齐全（含 labs[].conflict 冲突标记）', () => {
    expect(buildProfileContractEnvelope().dimensions).toEqual([...PROFILE_DIMENSIONS]);
    expect(PROFILE_DIMENSION_FIELDS.demographics).toEqual(['birthDate', 'gender', 'ageYears']);
    expect(PROFILE_DIMENSION_FIELDS.diagnoses).toEqual(['code', 'system', 'display', 'onsetDate', 'clinicalStatus']);
    expect(PROFILE_DIMENSION_FIELDS.medications).toEqual(['code', 'system', 'display', 'status', 'authoredOn']);
    expect(PROFILE_DIMENSION_FIELDS.labs).toContain('conflict');
    expect(PROFILE_DIMENSION_FIELDS.followups).toEqual(['plannedAt', 'status', 'kind']);
    expect(PROFILE_DIMENSION_FIELDS.risk).toEqual(['level', 'score', 'basis']);
    expect(buildProfileContractEnvelope().missingFields).toEqual([...PROFILE_MISSING_FIELDS]);
    expect(buildProfileContractEnvelope().redactionFields).toEqual([...PROFILE_REDACTION_FIELDS]);
  });

  it('缺失原因码全集固定（NO_ENTRIES / UNSUPPORTED_RESOURCE / CONFLICTING_VALUES / INVALID_FIELD）', () => {
    expect([...PROFILE_MISSING_CODES].sort()).toEqual(
      ['CONFLICTING_VALUES', 'INVALID_FIELD', 'NO_ENTRIES', 'UNSUPPORTED_RESOURCE'],
    );
    expect(buildProfileContractEnvelope().missingCodes).toEqual([...PROFILE_MISSING_CODES]);
    // 富数据快照确实产出冲突码（同 code 同时间不同值）
    const snapshot = buildHealthProfile(RICH_BUNDLE, { asOf: AS_OF });
    expect(snapshot.labs.filter((l) => l.conflict).length).toBe(2);
    expect(snapshot.missing.some((m) => m.code === 'CONFLICTING_VALUES')).toBe(true);
  });

  it('完整性取值固定为 present / partial / absent', () => {
    expect([...PROFILE_COMPLETENESS_VALUES]).toEqual(['present', 'partial', 'absent']);
    const snapshot = buildHealthProfile(RICH_BUNDLE, { asOf: AS_OF });
    for (const dimension of PROFILE_DIMENSIONS) {
      expect(PROFILE_COMPLETENESS_VALUES).toContain(snapshot.completeness[dimension]);
    }
  });

  it('每个顶层键与每个维度都在契约用例里被真实断言（新增字段必须补用例）', () => {
    const evidence = EVIDENCE_FILES.map((rel) => {
      try {
        return readFileSync(join(REPO_ROOT, rel), 'utf8');
      } catch {
        return '';
      }
    }).join('\n');
    expect(evidence.length).toBeGreaterThan(0);
    const uncovered: string[] = [];
    for (const key of PROFILE_SNAPSHOT_KEYS) {
      const re = new RegExp(`\\b${key}\\b`);
      if (!re.test(evidence)) uncovered.push(key);
    }
    expect(uncovered).toEqual([]);
    for (const dimension of PROFILE_DIMENSIONS) {
      if (!new RegExp(`\\b${dimension}\\b`).test(evidence)) uncovered.push(dimension);
    }
    expect(uncovered).toEqual([]);
  });
});

describe('S26-C3 标签 registry 契约（三处一致性：registry / 本契约测试 / 前端渲染映射）', () => {
  /**
   * 显式登记 9 条 v1 标签键。新增 / 改名必须同步本清单，
   * 否则 `tests/unit/profileLabelContract.test.ts` 的三处一致性棘轮直接失败。
   */
  const EXPECTED_LABEL_KEYS = [
    'demographics:sex:v1',
    'diagnoses:chronic_condition:v1',
    'medications:active_medication:v1',
    'labs:abnormal_lab:v1',
    'followups:upcoming:v1',
    'risk:high_risk:v1',
    'diagnoses:acute_condition:v1',
    'labs:trend_worsening:v1',
    'followups:overdue:v1',
  ];

  it('registry 键集合与本契约测试登记的清单逐字全等', () => {
    expect(PROFILE_LABEL_REGISTRY_VERSION).toBe(PROFILE_CONTRACT_VERSION);
    const keys = PROFILE_LABELS_V1.map((label) => label.key);
    expect(keys).toEqual(EXPECTED_LABEL_KEYS);
    expect(listProfileLabels().map((label) => label.key)).toEqual(EXPECTED_LABEL_KEYS);
  });

  it('registry 只读且双重冻结（运行期不可改写标签口径）', () => {
    expect(Object.isFrozen(PROFILE_LABELS_V1)).toBe(true);
    for (const label of PROFILE_LABELS_V1) expect(Object.isFrozen(label)).toBe(true);
  });

  it('敏感标签仅 risk:high_risk 一条，且只作元数据（权限码与默认角色零变化）', () => {
    expect(listSensitiveProfileLabels().map((label) => label.key)).toEqual(['risk:high_risk:v1']);
    expect(PROFILE_READ_DEFAULT_ROLES).toEqual([]);
    expect(HEALTH_PROFILE_PERMISSIONS.READ).toBe('patient_profile:read');
  });
});

describe('S24-C3 运行期自检：漂移必须抛错', () => {
  it('正常快照通过自检（含六维字段抽样）', () => {
    const snapshot = buildHealthProfile(RICH_BUNDLE, { asOf: AS_OF });
    expect(() => assertSnapshotMatchesContract(snapshot)).not.toThrow();
  });

  it('顶层多出未声明字段 → ProfileContractError', () => {
    const snapshot = buildHealthProfile(RICH_BUNDLE, { asOf: AS_OF }) as unknown as Record<string, unknown>;
    snapshot.extraField = 1;
    expect(() => assertSnapshotMatchesContract(snapshot as never)).toThrow(ProfileContractError);
  });

  it('维度条目出现未声明字段 → ProfileContractError', () => {
    const snapshot = buildHealthProfile(RICH_BUNDLE, { asOf: AS_OF });
    (snapshot.risk as unknown as Record<string, unknown>).rawProbability = 0.31;
    expect(() => assertSnapshotMatchesContract(snapshot)).toThrow(ProfileContractError);
  });

  it('未登记的原因码 → ProfileContractError', () => {
    const snapshot = buildHealthProfile(RICH_BUNDLE, { asOf: AS_OF });
    snapshot.missing[0] = { ...snapshot.missing[0], code: 'UNKNOWN_CODE' as never };
    expect(() => assertSnapshotMatchesContract(snapshot)).toThrow(ProfileContractError);
  });

  it('版本漂移 → ProfileContractError', () => {
    const snapshot = buildHealthProfile(RICH_BUNDLE, { asOf: AS_OF });
    (snapshot as unknown as Record<string, unknown>).version = 'v2';
    expect(() => assertSnapshotMatchesContract(snapshot)).toThrow(ProfileContractError);
  });
});

describe('S27-C2 契约信封追加 mappingMode / labelRegistryVersion（只增不改）', () => {
  const BASELINE_TEXT = readFileSync(join(REPO_ROOT, 'tests', 'fixtures', 'health-profile-r43-baseline.json'), 'utf-8');
  const BASELINE = JSON.parse(BASELINE_TEXT) as ReturnType<typeof buildHealthProfile>;

  it('信封键集合与 PROFILE_CONTRACT_ENVELOPE_KEYS 全等（顺序即契约，新增键必须补用例）', () => {
    const envelope = buildProfileContractEnvelope();
    expect(Object.keys(envelope)).toEqual([...PROFILE_CONTRACT_ENVELOPE_KEYS]);
    // 只增不改：r43/r44/r45 已下发的键一个都不能少
    for (const legacy of [
      'contractVersion',
      'snapshotKeys',
      'dimensions',
      'dimensionFields',
      'missingFields',
      'missingCodes',
      'redactionFields',
    ]) {
      expect(PROFILE_CONTRACT_ENVELOPE_KEYS as readonly string[]).toContain(legacy);
    }
  });

  it('mappingMode 缺省 off、未知取值 off、显式 enforce 原样透传', () => {
    expect(buildProfileContractEnvelope('off').mappingMode).toBe('off');
    expect(buildProfileContractEnvelope('enforce').mappingMode).toBe('enforce');
    // 缺省走环境解析：未设置 → off（默认关闭，不因新增字段而偷偷切档）
    const saved = process.env.MEDMUSE_FHIR_MAPPING;
    try {
      delete process.env.MEDMUSE_FHIR_MAPPING;
      expect(buildProfileContractEnvelope().mappingMode).toBe('off');
      process.env.MEDMUSE_FHIR_MAPPING = 'ENFORCE';
      expect(buildProfileContractEnvelope().mappingMode).toBe('enforce');
      process.env.MEDMUSE_FHIR_MAPPING = 'typo';
      expect(buildProfileContractEnvelope().mappingMode).toBe('off');
    } finally {
      if (saved === undefined) delete process.env.MEDMUSE_FHIR_MAPPING;
      else process.env.MEDMUSE_FHIR_MAPPING = saved;
    }
    // 与开关解析函数同源（真值表不复制第二份）
    expect(resolveFhirMappingMode({})).toBe('off');
    expect(resolveFhirMappingMode({ MEDMUSE_FHIR_MAPPING: 'enforce' })).toBe('enforce');
  });

  it('labelRegistryVersion 与标签 registry 同源，且等于契约版本', () => {
    expect(buildProfileContractEnvelope().labelRegistryVersion).toBe(PROFILE_LABEL_REGISTRY_VERSION);
    expect(PROFILE_LABEL_REGISTRY_VERSION).toBe(PROFILE_CONTRACT_VERSION);
  });

  it('off 路径快照与 r43 冻结基线逐字相等，旧 12 键一个不少', () => {
    const snapshot = buildHealthProfile(RICH_BUNDLE_FIXTURE, { asOf: RICH_AS_OF, mapping: 'off' });
    expect(JSON.stringify(snapshot)).toBe(JSON.stringify(BASELINE));
    expect(Object.keys(snapshot)).toEqual([...PROFILE_SNAPSHOT_KEYS]);
    expect(PROFILE_SNAPSHOT_KEYS).toHaveLength(12);
    for (const key of PROFILE_SNAPSHOT_KEYS) {
      expect(Object.keys(BASELINE)).toContain(key);
    }
  });

  it('信封新键不进快照（快照顶层键集合零变化，不因信封扩键而漂移）', () => {
    const envelope = buildProfileContractEnvelope('enforce');
    const snapshotKeys = new Set(PROFILE_SNAPSHOT_KEYS as readonly string[]);
    for (const key of ['mappingMode', 'labelRegistryVersion']) {
      expect(Object.keys(envelope)).toContain(key);
      expect(snapshotKeys.has(key)).toBe(false);
    }
    const snapshot = buildHealthProfile(RICH_BUNDLE_FIXTURE, { asOf: RICH_AS_OF });
    expect(() => assertSnapshotMatchesContract(snapshot)).not.toThrow();
  });
});
