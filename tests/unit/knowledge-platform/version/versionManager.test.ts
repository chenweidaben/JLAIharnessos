/**
 * 健澜AI原生医院操作系统OS — 术语版本管理纯函数单测
 *
 * 覆盖 `src/knowledge-platform/version/VersionManager.ts` 导出的纯函数：
 *  - scoreTerms：必填字段完整性 + 重复编码检测 + 唯一性 / 完整率加权评分；
 *  - diffIncremental：基于内容指纹的增量去重，返回新增条目与跳过计数。
 *
 * 全部为内存数组样本断言，不连接数据库、不读取文件；VersionManager 类的版本历史登记
 * 为内存 Map，本轮不纳入。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import type { SourceProvenance, TermEntry } from '@/knowledge-platform/types.js';
import { diffIncremental, scoreTerms } from '@/knowledge-platform/version/VersionManager.js';

const provenance: SourceProvenance = {
  sourceId: 'probe-ver',
  sourceName: '单测术语',
  license: 'internal',
  fetchedAt: '2026-12-01T00:00:00.000Z',
};

function term(id: string, code: string, name: string, overrides: Partial<TermEntry> = {}): TermEntry {
  return {
    id,
    sourceId: 'src-probe',
    code,
    name,
    synonyms: [],
    fields: {},
    provenance,
    ...overrides,
  };
}

describe('scoreTerms 术语质量评分', () => {
  it('字段完整且编码不重复时满分，无问题明细', () => {
    const report = scoreTerms('kb-1', [term('t1', 'I10', '高血压'), term('t2', 'E11', '糖尿病')]);

    expect(report.scope).toBe('kb-1');
    expect(report.total).toBe(2);
    expect(report.uniqueCodes).toBe(2);
    expect(report.duplicateCodes).toBe(0);
    expect(report.fieldCompleteness).toBe(1);
    expect(report.issues).toEqual([]);
    expect(report.score).toBe(100);
  });

  it('重复编码计入 duplicate_code 问题并拉低唯一性评分', () => {
    const report = scoreTerms('kb-1', [term('t1', 'I10', '高血压'), term('t2', 'I10', '高血压病')]);

    expect(report.uniqueCodes).toBe(1);
    expect(report.duplicateCodes).toBe(1);
    expect(report.issues.some((i) => i.type === 'duplicate_code')).toBe(true);
    expect(report.score).toBeLessThan(100);
  });

  it('必填字段缺失计入 missing_required_field 并拉低完整率', () => {
    const report = scoreTerms('kb-1', [term('t1', 'I10', ''), term('t2', 'E11', '糖尿病')]);

    expect(report.fieldCompleteness).toBeLessThan(1);
    expect(report.issues.some((i) => i.type === 'missing_required_field')).toBe(true);
    expect(report.score).toBeLessThan(100);
  });

  it('空条目集完整率与唯一性视为满分，总条数为 0', () => {
    const report = scoreTerms('kb-1', []);
    expect(report.total).toBe(0);
    expect(report.uniqueCodes).toBe(0);
    expect(report.fieldCompleteness).toBe(1);
    expect(report.score).toBe(100);
  });
});

describe('diffIncremental 增量去重', () => {
  it('已存在指纹的条目跳过，新条目加入新增列表', () => {
    const existing = [term('t1', 'I10', '高血压')];
    const incoming = [term('t1', 'I10', '高血压'), term('t3', 'E11', '糖尿病')];

    const result = diffIncremental(existing, incoming);
    expect(result.skipped).toBe(1);
    expect(result.added).toHaveLength(1);
    expect(result.added[0].code).toBe('E11');
  });

  it('全部为新条目时跳过为 0，新增等于入站条数', () => {
    const incoming = [term('t1', 'I10', '高血压'), term('t2', 'E11', '糖尿病')];
    const result = diffIncremental([], incoming);

    expect(result.skipped).toBe(0);
    expect(result.added).toHaveLength(2);
  });
});
