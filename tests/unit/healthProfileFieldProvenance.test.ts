/**
 * 健澜科技 jlmedaios - S43-C3 字段级来源标注纯函数单测
 *
 * 只测纯函数本身（不连网、不连库、不读环境变量、不读时钟）：
 * 归属口径、空值不出行、有界截断、顺序确定、纯函数性、无 PHI、12 键快照不变。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, it } from 'bun:test';

import type { HealthProfileSnapshot, ProfileDimension } from '../../src/bff/agents/healthProfile';
import { PROFILE_DIMENSIONS } from '../../src/bff/agents/healthProfile';
import {
  PROFILE_CONTRACT_ENVELOPE_KEYS,
  PROFILE_DIMENSION_FIELDS,
  PROFILE_SNAPSHOT_KEYS,
} from '../../src/bff/agents/healthProfileContract';
import {
  buildFieldProvenance,
  PROVENANCE_MAX_ROWS,
  PROVENANCE_SOURCES,
  type FieldProvenanceInput,
} from '../../src/bff/agents/healthProfileFieldProvenance';

const REGISTRY_VERSION = 'v1-test';

function makeSnapshot(over: Partial<HealthProfileSnapshot> = {}): HealthProfileSnapshot {
  return {
    version: 'v1',
    patientRef: 'Patient/p-secret-42',
    asOf: '2026-12-13T07:00:00.000Z',
    demographics: { birthDate: '1980-02-29', gender: 'male', ageYears: 46 },
    diagnoses: [
      { code: 'E11.9', system: 'ICD10', display: '2型糖尿病', onsetDate: '2020-05-01', clinicalStatus: 'active' },
    ],
    medications: [
      { code: '860975', system: 'RXNORM', display: '二甲双胍', status: 'active', authoredOn: '2026-11-01' },
    ],
    labs: [
      { code: '2339-0', display: '空腹血糖', value: 5.4, unit: 'mmol/L', effectiveAt: '2026-12-01T02:00:00.000Z', conflict: false },
    ],
    followups: [
      { plannedAt: '2027-01-10T01:00:00.000Z', status: 'booked', kind: 'appointment' },
    ],
    risk: { level: 'high', score: 0.82, basis: ['RiskAssessment:high'] },
    missing: [],
    completeness: {
      demographics: 'present',
      diagnoses: 'present',
      medications: 'present',
      labs: 'present',
      followups: 'present',
      risk: 'present',
    },
    redaction: { strippedFields: ['identifier', 'name'] },
    ...over,
  };
}

function baseInput(over: Partial<FieldProvenanceInput> = {}): FieldProvenanceInput {
  return {
    snapshot: makeSnapshot(),
    mappingMode: 'off',
    labelRegistryVersion: REGISTRY_VERSION,
    evidence: { readOk: true, reasonCode: null },
    ...over,
  };
}

describe('S43-C3 字段级来源标注（纯函数）', () => {
  it('off 模式：registry 输入字段标 label-registry，其余真实字段标 source-port，不出现 fhir-mapping', () => {
    const result = buildFieldProvenance(baseInput());
    const byKey = new Map(result.rows.map((row) => [`${row.dimension}:${row.field}`, row]));

    // registry 登记标签消费的字段（与 PROFILE_LABELS_V1 sourceFields 同源）
    expect(byKey.get('demographics:gender')?.source).toBe('label-registry');
    expect(byKey.get('diagnoses:code')?.source).toBe('label-registry');
    expect(byKey.get('diagnoses:clinicalStatus')?.source).toBe('label-registry');
    expect(byKey.get('medications:code')?.source).toBe('label-registry');
    expect(byKey.get('medications:status')?.source).toBe('label-registry');
    expect(byKey.get('labs:code')?.source).toBe('label-registry');
    expect(byKey.get('labs:value')?.source).toBe('label-registry');
    expect(byKey.get('labs:unit')?.source).toBe('label-registry');
    expect(byKey.get('followups:plannedAt')?.source).toBe('label-registry');
    expect(byKey.get('followups:status')?.source).toBe('label-registry');
    expect(byKey.get('risk:level')?.source).toBe('label-registry');

    // 非 registry 字段：off 模式不走映射层，记 source-port
    expect(byKey.get('demographics:birthDate')?.source).toBe('source-port');
    expect(byKey.get('demographics:ageYears')?.source).toBe('source-port');
    expect(byKey.get('medications:authoredOn')?.source).toBe('source-port');
    expect(byKey.get('risk:score')?.source).toBe('source-port');
    expect(byKey.get('risk:basis')?.source).toBe('source-port');

    expect(result.rows.some((row) => row.source === 'fhir-mapping')).toBe(false);
    expect(result.counts['fhir-mapping']).toBe(0);
  });

  it('enforce 模式：非 registry 的映射层字段标 fhir-mapping，reason 为映射模式常量', () => {
    const result = buildFieldProvenance(baseInput({ mappingMode: 'enforce' }));
    const byKey = new Map(result.rows.map((row) => [`${row.dimension}:${row.field}`, row]));

    // temporal 归一字段（medications.authoredOn）非 registry 输入 → fhir-mapping
    const authoredOn = byKey.get('medications:authoredOn');
    expect(authoredOn?.source).toBe('fhir-mapping');
    expect(authoredOn?.reason).toBe('FHIR_MAPPING_ENFORCE');
    // CodeableConcept 非 registry 字段（diagnoses.system / diagnoses.display）→ fhir-mapping
    expect(byKey.get('diagnoses:system')?.source).toBe('fhir-mapping');
    expect(byKey.get('diagnoses:display')?.source).toBe('fhir-mapping');
    // registry 字段仍优先 label-registry，不被映射层覆盖
    expect(byKey.get('risk:level')?.source).toBe('label-registry');
    expect(result.counts['fhir-mapping']).toBeGreaterThan(0);
  });

  it('label-registry 行原样带出传入的 registry 版本，不拼版本段', () => {
    const result = buildFieldProvenance(baseInput());
    const level = result.rows.find((row) => row.dimension === 'risk' && row.field === 'level');
    expect(level?.source).toBe('label-registry');
    expect(level?.version).toBe(REGISTRY_VERSION);
    const portRow = result.rows.find((row) => row.source === 'source-port');
    expect(portRow?.version).toBeNull();
  });

  it('readOk=false：不产出任何伪造字段行，只出 evidence-bucket 降级说明并带 reasonCode', () => {
    const result = buildFieldProvenance(
      baseInput({ evidence: { readOk: false, reasonCode: 'OBSERVATION_NOT_FOUND' } }),
    );
    expect(result.rows.some((row) => row.source !== 'evidence-bucket')).toBe(false);
    expect(result.counts['source-port']).toBe(0);
    expect(result.counts['fhir-mapping']).toBe(0);
    expect(result.counts['label-registry']).toBe(0);
    const degraded = result.rows.find((row) => row.dimension === null);
    expect(degraded?.reason).toBe('OBSERVATION_NOT_FOUND');
    expect(degraded?.field).toBeNull();
  });

  it('reasonCode 缺失时降级原因回落稳定常量，不猜码', () => {
    const result = buildFieldProvenance(baseInput({ evidence: { readOk: false, reasonCode: null } }));
    const degraded = result.rows.find((row) => row.dimension === null);
    expect(degraded?.reason).toBe('EVIDENCE_READ_DEGRADED');
  });

  it('空值字段不出行：空串 / null / 空数组 / conflict=false 均不产生条目', () => {
    const snapshot = makeSnapshot({
      diagnoses: [{ code: 'LOCAL-1', system: null, display: null, onsetDate: null, clinicalStatus: null }],
      labs: [
        { code: '2339-0', display: null, value: null, unit: null, effectiveAt: null, conflict: false },
      ],
      risk: { level: null, score: null, basis: [] },
    });
    const result = buildFieldProvenance(baseInput({ snapshot }));
    const keys = result.rows.map((row) => `${row.dimension}:${row.field}`);

    expect(keys).not.toContain('diagnoses:system');
    expect(keys).not.toContain('diagnoses:display');
    expect(keys).not.toContain('diagnoses:onsetDate');
    expect(keys).not.toContain('diagnoses:clinicalStatus');
    expect(keys).not.toContain('labs:display');
    expect(keys).not.toContain('labs:value');
    expect(keys).not.toContain('labs:unit');
    expect(keys).not.toContain('labs:effectiveAt');
    expect(keys).not.toContain('labs:conflict');
    expect(keys).not.toContain('risk:level');
    expect(keys).not.toContain('risk:score');
    expect(keys).not.toContain('risk:basis');
    // 仅有值的 code 字段出行
    expect(keys).toContain('diagnoses:code');
    expect(keys).toContain('labs:code');
  });

  it('缺失维度不补值、不写 0：demographics=null 时该维无字段行', () => {
    const result = buildFieldProvenance(baseInput({ snapshot: makeSnapshot({ demographics: null }) }));
    expect(result.rows.some((row) => row.dimension === 'demographics')).toBe(false);
  });

  it('超界截断：超过 PROVENANCE_MAX_ROWS 时按确定顺序截断，truncated=true，计数只计已出行', () => {
    const missing = Array.from({ length: PROVENANCE_MAX_ROWS + 1 }, (_, i) => ({
      dimension: PROFILE_DIMENSIONS[i % PROFILE_DIMENSIONS.length],
      code: 'NO_ENTRIES' as const,
      detail: `stub-${i}`,
    }));
    const emptySnapshot = makeSnapshot({
      demographics: null,
      diagnoses: [],
      medications: [],
      labs: [],
      followups: [],
      risk: { level: null, score: null, basis: [] },
      missing,
    });
    const result = buildFieldProvenance(baseInput({ snapshot: emptySnapshot }));
    expect(result.rows).toHaveLength(PROVENANCE_MAX_ROWS);
    expect(result.truncated).toBe(true);
    expect(result.maxRows).toBe(PROVENANCE_MAX_ROWS);
    expect(result.counts['evidence-bucket']).toBe(PROVENANCE_MAX_ROWS);
  });

  it('顺序确定：维度按 PROFILE_DIMENSIONS 键序，字段按 PROFILE_DIMENSION_FIELDS 声明顺序', () => {
    const result = buildFieldProvenance(baseInput());
    const fieldRows = result.rows.filter((row) => row.field !== null);
    const dimensionOrder = PROFILE_DIMENSIONS.map((d) => d);
    let cursor = -1;
    for (const row of fieldRows) {
      const dimIdx = dimensionOrder.indexOf(row.dimension as ProfileDimension);
      expect(dimIdx).toBeGreaterThanOrEqual(cursor);
      cursor = dimIdx;
      const fieldIdx = PROFILE_DIMENSION_FIELDS[row.dimension as ProfileDimension].indexOf(row.field as string);
      expect(fieldIdx).toBeGreaterThanOrEqual(0);
    }
    // 同维内字段顺序与声明顺序一致
    const demographics = fieldRows.filter((row) => row.dimension === 'demographics').map((row) => row.field);
    expect(demographics).toEqual(PROFILE_DIMENSION_FIELDS.demographics.filter((f) => demographics.includes(f)));
  });

  it('纯函数性：同输入两次调用逐字相等；调用不改写入参快照', () => {
    const input = baseInput();
    const first = JSON.stringify(buildFieldProvenance(input));
    const second = JSON.stringify(buildFieldProvenance(input));
    expect(first).toBe(second);

    const snapshotKeysBefore = Object.keys(input.snapshot).join(',');
    buildFieldProvenance(input);
    expect(Object.keys(input.snapshot).join(',')).toBe(snapshotKeysBefore);
  });

  it('无 PHI：输出不含 patientRef、姓名等直接标识符，也不带字段取值', () => {
    const snapshot = makeSnapshot({
      redaction: { strippedFields: ['name', 'identifier', '张三丰', '13800138000'] },
    });
    const result = buildFieldProvenance(baseInput({ snapshot }));
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('p-secret-42');
    expect(serialized).not.toContain('Patient/');
    expect(serialized).not.toContain('张三丰');
    expect(serialized).not.toContain('13800138000');
    // 行内只允许维度 / 字段 / 来源 / 原因 / 版本五类键
    for (const row of result.rows) {
      expect(Object.keys(row).sort()).toEqual(['dimension', 'field', 'reason', 'source', 'version'].sort());
    }
  });

  it('12 键快照与 9 键信封逐字未变；来源枚举无越界值', () => {
    expect([...PROFILE_SNAPSHOT_KEYS]).toHaveLength(12);
    expect([...PROFILE_CONTRACT_ENVELOPE_KEYS]).toHaveLength(9);
    expect([...PROFILE_SNAPSHOT_KEYS]).toEqual([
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
    ]);
    expect([...PROFILE_CONTRACT_ENVELOPE_KEYS]).toEqual([
      'contractVersion',
      'snapshotKeys',
      'dimensions',
      'dimensionFields',
      'missingFields',
      'missingCodes',
      'redactionFields',
      'mappingMode',
      'labelRegistryVersion',
    ]);
    const result = buildFieldProvenance(baseInput());
    for (const row of result.rows) {
      expect(PROVENANCE_SOURCES).toContain(row.source);
    }
  });

  it('evidence-bucket 缺失行原因码与快照 missing 项同源透传，不补值', () => {
    const snapshot = makeSnapshot({
      missing: [
        { dimension: 'labs', code: 'NO_ENTRIES', detail: 'no-laboratory-observation' },
        { dimension: 'risk', code: 'CONFLICTING_VALUES', detail: 'multiple-risk-levels' },
      ],
    });
    const result = buildFieldProvenance(baseInput({ snapshot }));
    const evidence = result.rows.filter((row) => row.source === 'evidence-bucket');
    expect(evidence.map((row) => row.reason)).toEqual(['NO_ENTRIES', 'CONFLICTING_VALUES']);
    // 明细 detail 不下发到 provenance（避免带出推断性文本）
    expect(JSON.stringify(result)).not.toContain('no-laboratory-observation');
    expect(JSON.stringify(result)).not.toContain('multiple-risk-levels');
  });
});
