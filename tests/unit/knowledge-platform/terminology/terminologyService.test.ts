/**
 * 健澜AI原生医院操作系统OS — 术语标准化单测
 *
 * 覆盖 `src/knowledge-platform/terminology/TerminologyService.ts`：
 *  - `diceSimilarity` 纯函数：基于二元字组的 Dice 系数，归一空白与大小写；
 *  - `TerminologyService` 类：内存条目装载、精确/同义词/包含三级标准化、跨体系映射
 *    （crossMap 优先、同名回退）、分类子节点与编码查询。条目以内存样本注入，不连库、不读文件。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import { diceSimilarity, TerminologyService } from '@/knowledge-platform/terminology/TerminologyService.js';
import type { SourceProvenance, TermEntry } from '@/knowledge-platform/types.js';

const provenance: SourceProvenance = {
  sourceId: 'probe-term',
  sourceName: '单测术语',
  license: 'internal',
  fetchedAt: '2026-12-01T00:00:00.000Z',
};

function term(id: string, sourceId: string, code: string, name: string, overrides: Partial<TermEntry> = {}): TermEntry {
  return { id, sourceId, code, name, synonyms: [], fields: {}, provenance, ...overrides };
}

function loadProbe(): TerminologyService {
  const svc = new TerminologyService();
  svc.load([
    term('t1', 'icd10-cn', 'I10', '高血压', { synonyms: ['原发性高血压'] }),
    term('t2', 'icd10-cn', 'E11', '2型糖尿病', { synonyms: ['糖尿病'] }),
    term('t3', 'loinc', '2093-3', '葡萄糖', { fields: { crossMap: { rxnorm: '1234' } } }),
    term('t4', 'rxnorm', '1234', '二甲双胍'),
    term('t5', 'icd10-cn', 'I10.01', '高血压危象', { parentCode: 'I10' }),
    term('t6', 'rxnorm', '555', '阿司匹林'),
    term('t7', 'atc', 'N02BA01', '阿司匹林'),
  ]);
  return svc;
}

describe('diceSimilarity 二元字组 Dice 系数', () => {
  it('相同字符串相似度为 1', () => {
    expect(diceSimilarity('高血压', '高血压')).toBe(1);
  });

  it('任一侧为空字符串返回 0', () => {
    expect(diceSimilarity('', '高血压')).toBe(0);
    expect(diceSimilarity('高血压', '')).toBe(0);
  });

  it('无共同二元字组的无关字符串相似度为 0', () => {
    expect(diceSimilarity('阿司匹林', '肺炎链球菌')).toBe(0);
  });

  it('部分重叠字符串相似度落在 0 到 1 之间', () => {
    const sim = diceSimilarity('高血压', '高血压头痛');
    expect(sim).toBeGreaterThan(0);
    expect(sim).toBeLessThan(1);
  });

  it('忽略大小写与空白差异', () => {
    expect(diceSimilarity('Hypertension', 'hypertension')).toBe(1);
  });
});

describe('TerminologyService 术语标准化与映射', () => {
  it('load 后 size 等于装载条目数', () => {
    expect(loadProbe().size).toBe(7);
  });

  it('规范名精确命中：matched、confidence 1，候选含该条目', () => {
    const res = loadProbe().standardize('高血压');
    expect(res.matched).toBe(true);
    expect(res.code).toBe('I10');
    expect(res.canonicalName).toBe('高血压');
    expect(res.confidence).toBe(1);
    expect(res.candidates).toHaveLength(1);
  });

  it('同义词命中规范条目', () => {
    const res = loadProbe().standardize('原发性高血压');
    expect(res.matched).toBe(true);
    expect(res.code).toBe('I10');
  });

  it('sourceFilter 限定来源时，其他来源条目不参与命中', () => {
    const res = loadProbe().standardize('高血压', 'loinc');
    expect(res.matched).toBe(false);
    expect(res.confidence).toBe(0);
    expect(res.candidates).toEqual([]);
  });

  it('无任何候选时 matched 为 false、置信度 0、候选为空', () => {
    const res = loadProbe().standardize('zzz无此术语');
    expect(res.matched).toBe(false);
    expect(res.confidence).toBe(0);
    expect(res.candidates).toEqual([]);
  });

  it('mapCode 优先经 crossMap 定位目标体系编码', () => {
    const hit = loadProbe().mapCode('2093-3', 'loinc', 'rxnorm');
    expect(hit).toEqual({ code: '1234', name: '二甲双胍' });
  });

  it('mapCode 无 crossMap 时按同名跨库回退命中', () => {
    const hit = loadProbe().mapCode('555', 'rxnorm', 'atc');
    expect(hit).toEqual({ code: 'N02BA01', name: '阿司匹林' });
  });

  it('mapCode 源条目或目标体系均无匹配时返回 undefined', () => {
    expect(loadProbe().mapCode('999', 'loinc', 'rxnorm')).toBeUndefined();
  });

  it('children 按来源与父级编码过滤子节点', () => {
    const kids = loadProbe().children('icd10-cn', 'I10');
    expect(kids.map((e) => e.code)).toEqual(['I10.01']);
  });

  it('lookup 按编码命中条目，可选来源过滤', () => {
    expect(loadProbe().lookup('E11')?.code).toBe('E11');
    expect(loadProbe().lookup('E11', 'loinc')).toBeUndefined();
  });
});
