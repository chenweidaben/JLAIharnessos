/**
 * 健澜AI原生医院操作系统OS - RAG 适配器纯判定与结果映射单元测试
 *
 * 覆盖 RetrievalEngineRagAdapter：知识库登记放行/校验、检索结果字段映射、
 * 相关度 0-1 归一（clamp01）、权威级别映射、分数阈值过滤、权威限定过滤与 TopK 截断。
 * 引擎以内存 mock 注入（仅提供 retrieve），不接真实向量库/重排序；断言确定性、不依赖时间。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import type { RetrievalEngine } from '@/knowledge/retrieval/RetrievalEngine.js';
import { RetrievalEngineRagAdapter } from '@/orchestrator/adapters/ragAdapter.js';
import type { RagQuery } from '@/orchestrator/engine/runtime.js';

/** mock 检索结果（宽松子集，字段均可缺省；外层经 unknown 收窄到引擎类型） */
interface RetrievalResultLike {
  chunkId: string;
  content: string;
  relevanceScore?: number;
  similarityScore?: number;
  publisher?: string;
  docTitle?: string;
  knowledgeId?: string;
  authorityScore?: number;
}

function makeQuery(overrides: Partial<RagQuery> = {}): RagQuery {
  return {
    knowledgeBases: ['kb1'],
    query: '胸痛',
    topK: 5,
    scoreThreshold: 0.5,
    strategy: 'hybrid',
    ...overrides,
  };
}

function makeEngine(results: RetrievalResultLike[], optsSink?: Record<string, unknown>) {
  const engine = {
    async retrieve(_query: string, opts: Record<string, unknown> = {}) {
      if (optsSink) Object.assign(optsSink, opts);
      return { results };
    },
  };
  return engine as unknown as RetrievalEngine;
}

describe('hasKnowledgeBase - 登记集合校验', () => {
  it('未显式登记时默认放行任意知识库名', () => {
    const adapter = new RetrievalEngineRagAdapter(makeEngine([]));
    expect(adapter.hasKnowledgeBase('any-kb')).toBe(true);
  });

  it('显式登记后按集合命中判定', () => {
    const adapter = new RetrievalEngineRagAdapter(makeEngine([]), new Set(['kb1', 'kb2']));
    expect(adapter.hasKnowledgeBase('kb1')).toBe(true);
    expect(adapter.hasKnowledgeBase('kb3')).toBe(false);
  });
});

describe('retrieve - 字段映射与相关度归一', () => {
  it('映射 chunk 字段、分数 clamp 到 0-1、权威星级映射级别', async () => {
    const results: RetrievalResultLike[] = [
      {
        chunkId: 'c1',
        content: '胸痛胸闷鉴别',
        relevanceScore: 1.5,
        publisher: '中华医学会',
        docTitle: '胸痛诊疗指南',
        knowledgeId: 'k1',
        authorityScore: 5,
      },
      {
        chunkId: 'c2',
        content: '普通感冒',
        similarityScore: 0.3,
        publisher: '院内经验',
        docTitle: '随诊笔记',
        knowledgeId: 'k2',
        authorityScore: 2,
      },
    ];
    const adapter = new RetrievalEngineRagAdapter(makeEngine(results));
    const chunks = await adapter.retrieve(makeQuery({ scoreThreshold: 0.5 }));

    // c2 分数 0.3 低于阈值被过滤，仅保留 c1
    expect(chunks).toHaveLength(1);
    const [first] = chunks;
    expect(first.id).toBe('c1');
    expect(first.content).toBe('胸痛胸闷鉴别');
    expect(first.score).toBe(1);
    expect(first.source).toBe('中华医学会');
    expect(first.title).toBe('胸痛诊疗指南');
    expect(first.authorityLevel).toBe('guideline');
    expect(first.metadata?.knowledgeId).toBe('k1');
  });

  it('星级 4→standard、3→textbook；缺星级时按发布机构正则兜底', async () => {
    const results: RetrievalResultLike[] = [
      { chunkId: 's4', content: '标准', relevanceScore: 0.8, authorityScore: 4 },
      { chunkId: 's3', content: '教材', relevanceScore: 0.8, authorityScore: 3 },
      { chunkId: 'g1', content: '药典', relevanceScore: 0.8, publisher: '中华药典' },
      { chunkId: 'g2', content: '国际', relevanceScore: 0.8, publisher: 'WHO' },
      { chunkId: 'g3', content: '杂谈', relevanceScore: 0.8, publisher: '院内随笔' },
    ];
    const adapter = new RetrievalEngineRagAdapter(makeEngine(results));
    const chunks = await adapter.retrieve(makeQuery({ scoreThreshold: 0 }));
    const byId = Object.fromEntries(chunks.map((c) => [c.id, c.authorityLevel]));
    expect(byId.s4).toBe('standard');
    expect(byId.s3).toBe('textbook');
    expect(byId.g1).toBe('guideline');
    expect(byId.g2).toBe('guideline');
    expect(byId.g3).toBe('general');
  });
});

describe('retrieve - 权威限定过滤与 TopK 截断', () => {
  it('authoritativeOnly 剔除 general 级别片段', async () => {
    const results: RetrievalResultLike[] = [
      { chunkId: 'a', content: '指南', relevanceScore: 0.9, authorityScore: 5 },
      { chunkId: 'b', content: '经验', relevanceScore: 0.9, authorityScore: 1 },
    ];
    const adapter = new RetrievalEngineRagAdapter(makeEngine(results));
    const chunks = await adapter.retrieve(
      makeQuery({ scoreThreshold: 0, authoritativeOnly: true }),
    );
    expect(chunks.map((c) => c.id)).toEqual(['a']);
  });

  it('达标片段按 topK 截断', async () => {
    const results: RetrievalResultLike[] = [
      { chunkId: 't1', content: '一', relevanceScore: 0.9 },
      { chunkId: 't2', content: '二', relevanceScore: 0.9 },
      { chunkId: 't3', content: '三', relevanceScore: 0.9 },
    ];
    const adapter = new RetrievalEngineRagAdapter(makeEngine(results));
    const chunks = await adapter.retrieve(makeQuery({ scoreThreshold: 0, topK: 2 }));
    expect(chunks).toHaveLength(2);
    expect(chunks.map((c) => c.id)).toEqual(['t1', 't2']);
  });
});

describe('retrieve - 相关度归一边界 clamp01', () => {
  it('双分数缺省记 0、负分与 NaN 收敛到 0', async () => {
    const results: RetrievalResultLike[] = [
      { chunkId: 'z0', content: '缺分', relevanceScore: undefined, similarityScore: undefined },
      { chunkId: 'z1', content: '负分', relevanceScore: -0.2 },
      { chunkId: 'z2', content: 'NaN', relevanceScore: NaN },
    ];
    const adapter = new RetrievalEngineRagAdapter(makeEngine(results));
    const chunks = await adapter.retrieve(makeQuery({ scoreThreshold: -1 }));
    expect(chunks.map((c) => c.score)).toEqual([0, 0, 0]);
  });
});
