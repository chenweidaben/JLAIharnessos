/**
 * 健澜AI原生医院操作系统OS — 混合检索纯内存索引单测
 *
 * 覆盖 `src/knowledge-platform/retrieval/hybrid.ts` 中不依赖外部 IO 的两个内存索引：
 *  - KeywordIndex：BM25-lite 关键词索引，add 建倒排、search 按 IDF/TF 评分降序、topK 截断、无命中返回空；
 *  - VectorIndex：注入式 Encoder 内存余弦索引，add 入库、search 按余弦降序、过滤非正相关、topK 截断。
 *
 * 仅用内存样本与本地 HashingEncoder，不连接数据库、不发起网络请求；HybridRetriever 三路融合
 * 编排耦合图谱与术语库夹具，分数断言脆弱，列入后续专项，本轮不覆盖。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import { KeywordIndex, VectorIndex } from '@/knowledge-platform/retrieval/hybrid.js';
import type { KnowledgeChunk, SourceProvenance } from '@/knowledge-platform/types.js';
import { HashingEncoder } from '@/knowledge-platform/util.js';

const provenance: SourceProvenance = {
  sourceId: 'probe-kb',
  sourceName: '单测知识片段',
  license: 'internal',
  fetchedAt: '2026-12-01T00:00:00.000Z',
};

function makeChunk(id: string, content: string, overrides: Partial<KnowledgeChunk> = {}): KnowledgeChunk {
  return {
    id,
    documentId: `doc-${id}`,
    knowledgeBaseId: 'kb-test',
    content,
    chunkIndex: 0,
    tokens: 0,
    entities: [],
    metadata: {},
    provenance,
    tenantId: 'public',
    ...overrides,
  };
}

describe('KeywordIndex BM25-lite 关键词索引', () => {
  it('空索引 size 为 0，检索返回空数组', () => {
    const idx = new KeywordIndex();
    expect(idx.size).toBe(0);
    expect(idx.search('高血压', 5)).toEqual([]);
  });

  it('add 后 size 递增，相关查询返回命中并按得分降序', () => {
    const idx = new KeywordIndex();
    idx.add(makeChunk('c1', '高血压诊断与降压治疗目标，血压控制指南'));
    idx.add(makeChunk('c2', '糖尿病血糖监测与胰岛素方案'));
    idx.add(makeChunk('c3', '高血压并发症筛查与随访管理'));
    expect(idx.size).toBe(3);

    const hits = idx.search('高血压', 5);
    expect(hits.length).toBeGreaterThan(0);
    const scores = hits.map((h) => h.score);
    for (let i = 1; i < scores.length; i++) {
      expect(scores[i - 1]).toBeGreaterThanOrEqual(scores[i]);
    }
  });

  it('含查询词的文档排在无关文档之前', () => {
    const idx = new KeywordIndex();
    idx.add(makeChunk('c1', '高血压诊断与降压治疗目标，血压控制指南'));
    idx.add(makeChunk('c2', '糖尿病血糖监测与胰岛素方案'));
    idx.add(makeChunk('c3', '高血压并发症筛查与随访管理'));

    const hits = idx.search('高血压', 5);
    expect(hits[0].chunk.id).toBe('c1');
    expect(hits[hits.length - 1].chunk.id).toBe('c2');
  });

  it('topK 截断返回不超过请求条数', () => {
    const idx = new KeywordIndex();
    idx.add(makeChunk('c1', '高血压诊断与降压治疗目标'));
    idx.add(makeChunk('c2', '高血压随访与并发症管理'));
    idx.add(makeChunk('c3', '高血压用药与剂量调整'));

    const top1 = idx.search('高血压', 1);
    expect(top1).toHaveLength(1);
    expect(['c1', 'c2', 'c3']).toContain(top1[0].chunk.id);
  });

  it('查询词未在任何文档出现时返回空数组', () => {
    const idx = new KeywordIndex();
    idx.add(makeChunk('c1', '高血压诊断与降压治疗目标'));
    expect(idx.search('疟疾', 5)).toEqual([]);
  });
});

describe('VectorIndex 内存余弦索引', () => {
  it('空索引 size 为 0，检索返回空数组', () => {
    const idx = new VectorIndex(new HashingEncoder(64));
    expect(idx.size).toBe(0);
    expect(idx.search('高血压', 5)).toEqual([]);
  });

  it('add 后 size 递增，相似文本余弦高于无关文本并降序', () => {
    const idx = new VectorIndex(new HashingEncoder(64));
    idx.add(makeChunk('v1', '高血压诊断与降压治疗目标，血压控制指南'));
    idx.add(makeChunk('v2', '糖尿病血糖监测与胰岛素方案'));
    idx.add(makeChunk('v3', '高血压并发症筛查与随访管理'));
    expect(idx.size).toBe(3);

    const hits = idx.search('高血压', 5);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].chunk.id).toBe('v1');
    expect(hits[hits.length - 1].chunk.id).toBe('v2');
    const scores = hits.map((h) => h.score);
    for (let i = 1; i < scores.length; i++) {
      expect(scores[i - 1]).toBeGreaterThanOrEqual(scores[i]);
    }
  });

  it('仅返回正相关命中，topK 截断生效', () => {
    const idx = new VectorIndex(new HashingEncoder(64));
    idx.add(makeChunk('v1', '高血压诊断与降压治疗目标'));
    idx.add(makeChunk('v2', '高血压随访与并发症管理'));
    idx.add(makeChunk('v3', '高血压用药与剂量调整'));

    const top1 = idx.search('高血压', 1);
    expect(top1).toHaveLength(1);
    expect(top1[0].score).toBeGreaterThan(0);
  });

  it('索引召回结果确定，重复检索排序稳定', () => {
    const idx = new VectorIndex(new HashingEncoder(64));
    idx.add(makeChunk('v1', '高血压诊断与降压治疗目标'));
    idx.add(makeChunk('v2', '糖尿病血糖监测与胰岛素方案'));

    const first = idx.search('高血压', 5).map((h) => h.chunk.id);
    const second = idx.search('高血压', 5).map((h) => h.chunk.id);
    expect(second).toEqual(first);
  });
});
