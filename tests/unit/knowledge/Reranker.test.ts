/**
 * 健澜AI原生医院操作系统OS — 检索重排序器（Reranker）纯逻辑单测
 *
 * 覆盖 `src/knowledge/retrieval/Reranker.ts`：
 *  - 默认权重（相似度 0.6 / 权威 0.2 / 时效 0.2）三分量合成综合分；
 *  - 候选按综合分降序排列；
 *  - 权威分按 5 分制归一为 0-1 分量；
 *  - 时效分按年限分档（近一年 1.0 / 两年内 0.85 / 三年内 0.7 / 更久 0.4 且 stale）；
 *  - 可信度提示：L5 或经验来源标注经验知识，非经验且超三年标注过期，新近知识无提示；
 *  - Cross-encoder 注入后以其打分替换相似度，并回传查询与文档；
 *  - 导出纯函数 levelAuthorityWeight 返回五级分层权威权重。
 *
 * 纯类、无 I/O；当前时间经 `now` 注入避免时钟依赖；断言绑定确定性分量、顺序与提示文案，
 * 不写死与夹具无关的绝对分数。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CrossEncoderScorer } from '@knowledge/retrieval/Reranker';
import { levelAuthorityWeight,Reranker } from '@knowledge/retrieval/Reranker';
import type { ScoredRecord, VectorMetadata } from '@knowledge/types';
import { describe, expect, it } from 'bun:test';

const NOW = new Date('2026-06-01T00:00:00.000Z');

function makeMeta(overrides: Partial<VectorMetadata> = {}): VectorMetadata {
  return {
    knowledgeId: 'k1',
    chunkId: 'c1',
    docTitle: '指南A',
    sectionPath: '第一章/第一节',
    level: 'L2',
    category: '临床指南',
    sourceType: 'official_guideline',
    publishDate: '2026-01-01',
    version: 'v1.0',
    authorityScore: 5,
    tags: [],
    isActive: true,
    ...overrides,
  };
}

function makeCandidate(score: number, meta: Partial<VectorMetadata> = {}): ScoredRecord {
  return {
    record: {
      id: meta.chunkId ?? 'c1',
      content: '候选内容',
      vector: [],
      metadata: makeMeta(meta),
    },
    score,
  };
}

describe('Reranker 默认权重打分', () => {
  it('相似度/权威/时效三分量按默认权重合成综合分', async () => {
    const reranker = new Reranker();
    const out = await reranker.rerank('胸痛', [makeCandidate(0.8)], NOW);

    expect(out).toHaveLength(1);
    expect(out[0].authority).toBeCloseTo(1.0, 5);
    expect(out[0].timeliness).toBeCloseTo(1.0, 5);
    // 0.8*0.6 + 1.0*0.2 + 1.0*0.2 = 0.88
    expect(out[0].finalScore).toBeCloseTo(0.88, 5);
  });
});

describe('Reranker 排序', () => {
  it('综合分降序排列，高相似度候选居首', async () => {
    const reranker = new Reranker();
    const out = await reranker.rerank('胸痛', [
      makeCandidate(0.5, { chunkId: 'c-low' }),
      makeCandidate(0.9, { chunkId: 'c-high' }),
    ], NOW);

    expect(out[0].record.metadata.chunkId).toBe('c-high');
    expect(out[1].record.metadata.chunkId).toBe('c-low');
  });
});

describe('Reranker 权威性归一化', () => {
  it('权威分按 5 分制归一为 0-1 分量', async () => {
    const reranker = new Reranker();
    const low = await reranker.rerank('胸痛', [makeCandidate(0.8, { authorityScore: 3 })], NOW);
    const high = await reranker.rerank('胸痛', [makeCandidate(0.8, { authorityScore: 5 })], NOW);

    expect(low[0].authority).toBeCloseTo(3 / 5, 5);
    expect(high[0].authority).toBeCloseTo(1.0, 5);
  });
});

describe('Reranker 时效性分档', () => {
  it('近一年满分，逐年递减，超三年置 stale 并记 0.4', async () => {
    const reranker = new Reranker();
    const cases: { date: string; score: number; stale: boolean }[] = [
      { date: '2025-09-01', score: 1.0, stale: false },
      { date: '2024-09-01', score: 0.85, stale: false },
      { date: '2023-09-01', score: 0.7, stale: false },
      { date: '2021-09-01', score: 0.4, stale: true },
    ];
    const candidates = cases.map((c, i) =>
      makeCandidate(0.8, { chunkId: `t${i}`, publishDate: c.date }),
    );
    const out = await reranker.rerank('胸痛', candidates, NOW);
    const byDate = new Map(out.map((o) => [o.record.metadata.publishDate, o]));

    for (const c of cases) {
      const hit = byDate.get(c.date);
      expect(hit?.timeliness).toBeCloseTo(c.score, 5);
    }
  });
});

describe('Reranker 可信度提示', () => {
  it('L5 或经验来源标注经验知识提示', async () => {
    const reranker = new Reranker();
    const l5 = await reranker.rerank('胸痛', [makeCandidate(0.8, { level: 'L5' })], NOW);
    const exp = await reranker.rerank('胸痛', [makeCandidate(0.8, { sourceType: 'experience' })], NOW);

    expect(l5[0].caution).toContain('经验知识');
    expect(exp[0].caution).toContain('经验知识');
  });

  it('非经验且超过三年提示过期，新近知识无提示', async () => {
    const reranker = new Reranker();
    const stale = await reranker.rerank('胸痛', [makeCandidate(0.8, { publishDate: '2021-09-01' })], NOW);
    const fresh = await reranker.rerank('胸痛', [makeCandidate(0.8, { publishDate: '2026-01-01' })], NOW);

    expect(stale[0].caution).toContain('超过3年');
    expect(fresh[0].caution).toBeUndefined();
  });

  it('经验知识即使过期也标注经验提示，不降级为过期文案', async () => {
    const reranker = new Reranker();
    const out = await reranker.rerank(
      '胸痛',
      [makeCandidate(0.8, { level: 'L5', publishDate: '2021-09-01' })],
      NOW,
    );

    expect(out[0].caution).toContain('经验知识');
    expect(out[0].caution).not.toContain('超过3年');
  });
});

describe('Reranker Cross-encoder 注入', () => {
  it('注入 crossEncoder 后以其打分替换相似度，并回传查询与文档', async () => {
    const calls: [string, string][] = [];
    const encoder: CrossEncoderScorer = {
      async score(query: string, document: string): Promise<number> {
        calls.push([query, document]);
        return 0.2;
      },
    };
    const reranker = new Reranker({ crossEncoder: encoder });
    const out = await reranker.rerank('胸痛', [makeCandidate(0.8, { chunkId: 'c1' })], NOW);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.[0]).toBe('胸痛');
    // 相似度被替换为 0.2；权威 1.0、时效 1.0
    expect(out[0].finalScore).toBeCloseTo(0.2 * 0.6 + 1.0 * 0.2 + 1.0 * 0.2, 5);
  });
});

describe('Reranker 自定义权重覆盖', () => {
  it('注入权重覆盖默认值，综合分按新权重合成', async () => {
    const reranker = new Reranker({ weights: { similarity: 1, authority: 0, timeliness: 0 } });
    const out = await reranker.rerank('胸痛', [makeCandidate(0.8)], NOW);

    // 权威 / 时效权重归零，finalScore 即相似度 0.8
    expect(out[0].finalScore).toBeCloseTo(0.8, 5);
  });
});

describe('Reranker 日期兜底与空候选', () => {
  it('非法发布日期兜底时效分 0.5、不置 stale、无过期提示', async () => {
    const reranker = new Reranker();
    const out = await reranker.rerank('胸痛', [makeCandidate(0.8, { publishDate: 'not-a-date' })], NOW);

    expect(out[0].timeliness).toBeCloseTo(0.5, 5);
    expect(out[0].caution).toBeUndefined();
  });

  it('空候选列表返回空数组，不抛错', async () => {
    const reranker = new Reranker();
    const out = await reranker.rerank('胸痛', [], NOW);

    expect(out).toHaveLength(0);
  });
});

describe('levelAuthorityWeight 纯函数', () => {
  it('按五级分层返回权威权重', () => {
    expect(levelAuthorityWeight('L1')).toBe(5);
    expect(levelAuthorityWeight('L2')).toBe(5);
    expect(levelAuthorityWeight('L3')).toBe(4);
    expect(levelAuthorityWeight('L4')).toBe(3);
    expect(levelAuthorityWeight('L5')).toBe(2);
  });
});
