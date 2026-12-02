/**
 * 健澜AI原生医院操作系统OS — 查询理解（QueryUnderstanding）纯逻辑单测
 *
 * 覆盖 `src/knowledge/retrieval/QueryUnderstanding.ts`：
 *  - 术语标准化：口语/缩写别名 → 规范术语追加改写，规范术语已在原文时不重复追加；
 *  - 意图识别：诊断 / 治疗 / 用药 / 检查 / 操作 / 管理 关键词命中计分，无命中归 general；
 *  - 关键词提取：规范术语、别名、中文二元组、英文词小写化，结果去重；
 *  - 过滤器生成：意图类别提示写入空分类的过滤器，已有分类与外部字段原样透传。
 *
 * 纯类、无 I/O、无时钟与随机依赖；断言不绑定关键词在结果数组中的顺序。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { QueryUnderstanding } from '@knowledge/retrieval/QueryUnderstanding';
import type { MetadataFilter } from '@knowledge/types';
import { describe, expect, it } from 'bun:test';

describe('QueryUnderstanding 术语标准化', () => {
  const qu = new QueryUnderstanding();

  it('空白查询兜底为空结果，意图 general，关键词与过滤器为空', () => {
    const r = qu.understand('   ');

    expect(r.originalQuery).toBe('');
    expect(r.rewrittenQuery).toBe('');
    expect(r.intent).toBe('general');
    expect(r.keywords).toEqual([]);
    expect(r.filter).toEqual({});
  });

  it('别名命中追加规范术语，别名与规范术语均进入关键词', () => {
    const r = qu.understand('心梗怎么治');

    expect(r.originalQuery).toBe('心梗怎么治');
    expect(r.rewrittenQuery).toContain('心肌梗死');
    expect(r.keywords).toContain('心梗');
    expect(r.keywords).toContain('心肌梗死');
  });

  it('规范术语已在原文时不重复追加改写', () => {
    const r = qu.understand('心肌梗死的诊断');

    expect(r.rewrittenQuery).toBe('心肌梗死的诊断');
    expect(r.keywords).toContain('心肌梗死');
  });

  it('原始查询按首尾空白裁剪', () => {
    const r = qu.understand('  高血压  ');

    expect(r.originalQuery).toBe('高血压');
  });
});

describe('QueryUnderstanding 意图识别', () => {
  const qu = new QueryUnderstanding();

  it('诊断/鉴别/症状类关键词判为 diagnosis', () => {
    const r = qu.understand('这个症状是什么病，鉴别诊断要点');

    expect(r.intent).toBe('diagnosis');
  });

  it('用药/剂量/说明书类关键词判为 medication', () => {
    const r = qu.understand('阿司匹林剂量 100mg 说明书');

    expect(r.intent).toBe('medication');
  });

  it('查房/职责/制度类关键词判为 management', () => {
    const r = qu.understand('查房职责与首诊流程制度');

    expect(r.intent).toBe('management');
  });

  it('无任何意图关键词命中归为 general', () => {
    const r = qu.understand('今天天气不错');

    expect(r.intent).toBe('general');
    expect(r.filter.categories).toBeUndefined();
  });
});

describe('QueryUnderstanding 过滤器与关键词', () => {
  const qu = new QueryUnderstanding();

  it('外部过滤器已有分类时不被意图提示覆盖，其余字段原样透传', () => {
    const baseFilter: MetadataFilter = { departments: ['心内科'], categories: ['专家共识'] };
    const r = qu.understand('鉴别诊断要点', baseFilter);

    expect(r.filter.departments).toEqual(['心内科']);
    expect(r.filter.categories).toEqual(['专家共识']);
  });

  it('外部过滤器无分类时写入诊断意图的类别提示', () => {
    const r = qu.understand('鉴别诊断要点');

    expect(r.filter.categories).toEqual(['临床指南', '教材']);
  });

  it('外部过滤器无分类时写入用药意图的类别提示，外部字段保留', () => {
    const baseFilter: MetadataFilter = { sourceTypes: ['hospital_policy'] };
    const r = qu.understand('用药剂量', baseFilter);

    expect(r.filter.sourceTypes).toEqual(['hospital_policy']);
    expect(r.filter.categories).toEqual(['药品说明书', '临床指南']);
  });

  it('英文词以小写形式去重进入关键词', () => {
    const r = qu.understand('CT 影像检查');

    expect(r.intent).toBe('examination');
    expect(r.keywords).toContain('ct');
    expect(r.keywords).not.toContain('CT');
  });

  it('关键词对重复项去重', () => {
    const r = qu.understand('心梗心梗');

    expect(r.keywords.filter((k) => k === '心梗')).toHaveLength(1);
  });
});
