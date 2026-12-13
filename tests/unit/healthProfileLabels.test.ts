/**
 * S25-C3 标签版本治理单测：registry 完整性 / v0→v1 迁移 / 未知标签拒绝 / 敏感标记不改权限
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, it } from 'bun:test';

import {
  PROFILE_LABEL_REGISTRY_VERSION,
  PROFILE_LABELS_V1,
  getProfileLabel,
  labelRequiresSecondaryAuth,
  listProfileLabels,
  listSensitiveProfileLabels,
  migrateLabelsToV1,
} from '../../src/bff/agents/healthProfileLabels';
import { ALL_HEALTH_PROFILE_PERMISSION_CODES, PROFILE_READ_DEFAULT_ROLES } from '../../src/bff/permissions';

const DIMENSIONS = ['demographics', 'diagnoses', 'medications', 'labs', 'followups', 'risk'] as const;

describe('S25-C3 标签 registry（v1）', () => {
  it('registry 只读且 9 条标签键唯一、命名合规、维度合法、状态合法', () => {
    expect(PROFILE_LABEL_REGISTRY_VERSION).toBe('v1');
    const keys = PROFILE_LABELS_V1.map((label) => label.key);
    expect(keys.length).toBe(9);
    expect(new Set(keys).size).toBe(9);

    for (const label of PROFILE_LABELS_V1) {
      expect(label.key).toBe(`${label.dimension}:${label.slug}:v1`);
      expect(DIMENSIONS).toContain(label.dimension);
      expect(label.slug).toMatch(/^[a-z0-9_-]+$/);
      expect(['defined', 'reserved', 'deprecated']).toContain(label.status);
      expect(label.displayName.trim().length).toBeGreaterThan(0);
      expect(label.definition.trim().length).toBeGreaterThan(0);
      expect(label.sourceFields.every((field) => field.trim().length > 0)).toBe(true);
    }

    expect(Object.isFrozen(PROFILE_LABELS_V1)).toBe(true);
    expect(Object.isFrozen(PROFILE_LABELS_V1[0])).toBe(true);
    // 返回值就是同一只读数组，调用方无法在运行期改写口径
    expect(listProfileLabels()).toBe(PROFILE_LABELS_V1);
  }, 30000);

  it('敏感标签仅 risk:high_risk:v1，并标 requiresSecondaryAuth=true（仅元数据）', () => {
    const sensitive = listSensitiveProfileLabels();
    expect(sensitive.map((label) => label.key)).toEqual(['risk:high_risk:v1']);
    expect(sensitive[0].requiresSecondaryAuth).toBe(true);
    for (const label of PROFILE_LABELS_V1) {
      if (label.key !== 'risk:high_risk:v1') {
        expect(label.sensitive).toBe(false);
        expect(label.requiresSecondaryAuth).toBe(false);
      }
    }
    expect(labelRequiresSecondaryAuth('risk:high_risk:v1')).toBe(true);
    expect(labelRequiresSecondaryAuth('demographics:sex:v1')).toBe(false);
    expect(labelRequiresSecondaryAuth('unknown:label:v1')).toBe(false);

    // 本轮承诺：二次授权只是标记，权限码与默认授予角色零变化
    expect(ALL_HEALTH_PROFILE_PERMISSION_CODES).toEqual(['patient_profile:read']);
    expect(PROFILE_READ_DEFAULT_ROLES).toEqual([]);
  }, 30000);
});

describe('S25-C3 v0 → v1 迁移', () => {
  it('v0 标签（dimension:slug）补齐为 v1 并标 migratedFrom；v1 标签原样接受', () => {
    const result = migrateLabelsToV1(['demographics:sex', 'labs:abnormal_lab:v0', 'risk:high_risk:v1']);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('unreachable');
    expect(result.labels).toEqual([
      { key: 'demographics:sex:v1', displayName: '性别', dimension: 'demographics', migratedFrom: 'v0' },
      { key: 'labs:abnormal_lab:v1', displayName: '异常检验', dimension: 'labs', migratedFrom: 'v0' },
      { key: 'risk:high_risk:v1', displayName: '高危分层', dimension: 'risk', migratedFrom: null },
    ]);
  }, 30000);

  it('未知标签拒绝而非丢弃：整批失败并逐条带回失败明细', () => {
    // 维度合法但 slug 未登记 → UNKNOWN_LABEL（可解析、未登记）
    const result = migrateLabelsToV1(['demographics:sex', 'diagnoses:chemo_regimen']);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.code).toBe('UNKNOWN_LABEL');
    expect(result.failures.length).toBe(1);
    expect(result.failures[0].label).toBe('diagnoses:chemo_regimen');
    expect(result.failures[0].code).toBe('UNKNOWN_LABEL');
    expect(result.failures[0].detail).toContain('label-not-registered');
    // 合法项仅作为诊断展示，绝不构成「静默丢未知标签后照常返回」的成功结果
    expect(result.accepted.map((label) => label.key)).toEqual(['demographics:sex:v1']);

    // 维度段不属于六维 → MALFORMED_LABEL（两类拒绝码不混用）
    const wrongDimension = migrateLabelsToV1(['oncology:chemo_regimen']);
    expect(wrongDimension.ok).toBe(false);
    if (wrongDimension.ok) throw new Error('unreachable');
    expect(wrongDimension.code).toBe('MALFORMED_LABEL');
  }, 30000);

  it('更高版本 v2 拒绝（不得用 v1 口径解释新标签）；结构非法 → MALFORMED_LABEL', () => {
    const newer = migrateLabelsToV1(['demographics:sex:v2']);
    expect(newer.ok).toBe(false);
    if (newer.ok) throw new Error('unreachable');
    expect(newer.code).toBe('NEWER_VERSION');
    expect(newer.failures[0].detail).toContain('unsupported-label-version:v2');

    const malformed = migrateLabelsToV1(['demographics:SEX', 'diagnoses', '', 'labs:a:b:c']);
    expect(malformed.ok).toBe(false);
    if (malformed.ok) throw new Error('unreachable');
    expect(malformed.code).toBe('MALFORMED_LABEL');
    expect(malformed.failures.map((failure) => failure.label)).toEqual(['demographics:SEX', 'diagnoses', '', 'labs:a:b:c']);
  }, 30000);

  it('getProfileLabel 对未登记键返回 null（不做模糊匹配、不回落默认标签）', () => {
    expect(getProfileLabel('demographics:sex:v1')?.displayName).toBe('性别');
    expect(getProfileLabel('demographics:sex')).toBeNull();
    expect(getProfileLabel('demographics:sex:v2')).toBeNull();
  }, 30000);
});
