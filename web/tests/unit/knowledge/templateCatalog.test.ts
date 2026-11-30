/**
 * 健澜科技 jlmedaios - EMR 本地兜底模板目录测试
 *
 * 覆盖 src/knowledge/templates/templateCatalog.ts：目录条目完整性、
 * 浅拷贝隔离（返回结果与内部常量互不污染）、字段契约一致性。
 * 纯内存确定性断言，无 IO / Hook 耦合。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';

import { getTemplateCatalog } from '@/knowledge/templates/templateCatalog';

describe('getTemplateCatalog - 本地兜底模板目录', () => {
  it('返回 6 个内置模板且 templateId 齐全', () => {
    const catalog = getTemplateCatalog();
    expect(catalog).toHaveLength(6);
    expect(catalog.map((t) => t.templateId)).toEqual([
      'GENERAL_OUTPATIENT',
      'GENERAL_INPATIENT',
      'SPECIALTY_CARDIOLOGY_INPATIENT',
      'SPECIALTY_GENERAL_SURGERY_INPATIENT',
      'AI_GENERAL_OUTPATIENT',
      'AI_SPECIALTY_INPATIENT',
    ]);
  });

  it('每次调用返回独立拷贝，两次结果互不引用', () => {
    const first = getTemplateCatalog();
    const second = getTemplateCatalog();
    expect(second).not.toBe(first);
    expect(second[0]).not.toBe(first[0]);
    expect(second[0].fields[0]).not.toBe(first[0].fields[0]);
  });

  it('修改返回结果不污染内置常量（二次读取仍为原值）', () => {
    const catalog = getTemplateCatalog();
    catalog[0].fields[0].label = '被外部篡改';
    catalog[0].level = 'ai';

    const again = getTemplateCatalog();
    expect(again[0].fields[0].label).toBe('主诉');
    expect(again[0].level).toBe('general');
  });

  it('字段数量不低于 minFields，且字段契约完整', () => {
    const catalog = getTemplateCatalog();
    for (const tpl of catalog) {
      expect(tpl.fields.length).toBeGreaterThanOrEqual(tpl.minFields);
      for (const field of tpl.fields) {
        expect(typeof field.key).toBe('string');
        expect(field.key.length).toBeGreaterThan(0);
        expect(typeof field.label).toBe('string');
        expect(field.label.length).toBeGreaterThan(0);
        expect(typeof field.required).toBe('boolean');
        expect(typeof field.visibleByDefault).toBe('boolean');
      }
    }
  });

  it('level 与 scenario 取值在既定枚举内', () => {
    const catalog = getTemplateCatalog();
    for (const tpl of catalog) {
      expect(['general', 'specialty', 'ai']).toContain(tpl.level);
      expect(['outpatient', 'inpatient']).toContain(tpl.scenario);
    }
  });
});
