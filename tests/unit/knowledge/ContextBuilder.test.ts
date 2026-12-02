/**
 * 健澜AI原生医院操作系统OS — 检索上下文构建器（ContextBuilder）纯逻辑单测
 *
 * 覆盖 `src/knowledge/retrieval/ContextBuilder.ts`：
 *  - 空结果兜底：标题与参考文献头仍输出，入选为空、不截断；
 *  - 引用编号 / 标题 / 章节 / 正文拼装，参考文献逐条对应来源、版本、日期与权威星级；
 *  - 证据等级与可信度提示（caution）进入正文标注；
 *  - 多条结果按输入顺序保留引用编号；
 *  - token 预算贪心选取：超预算即截断并置 truncated，options 预算覆盖构造器默认值。
 *
 * 纯类、无 I/O、无时钟与随机依赖；token 计数以模块内 estimateTokens 启发式为准，
 * 断言只绑定确定性结构与顺序，不写死 token 绝对值。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { ContextBuilder } from '@knowledge/retrieval/ContextBuilder';
import type { RetrievalResult } from '@knowledge/types';
import { describe, expect, it } from 'bun:test';

function makeResult(overrides: Partial<RetrievalResult> = {}): RetrievalResult {
  return {
    chunkId: 'c1',
    knowledgeId: 'k1',
    docTitle: '临床指南A',
    content: '评估要点',
    sectionPath: '第一章/第一节',
    level: 'L3',
    category: '临床指南',
    publisher: '某医学会',
    publishDate: '2026-01-01',
    version: 'v1.0',
    authorityScore: 4,
    relevanceScore: 0.9,
    similarityScore: 0.8,
    ...overrides,
  };
}

describe('ContextBuilder 空结果兜底', () => {
  it('无检索结果时入选为空、不截断，仍输出参考文献标题', () => {
    const cb = new ContextBuilder();
    const built = cb.build([]);

    expect(built.selected).toEqual([]);
    expect(built.truncated).toBe(false);
    expect(built.contextText).toContain('参考文献：');
    expect(built.usedTokens).toBeGreaterThanOrEqual(0);
  });
});

describe('ContextBuilder 正文与参考文献拼装', () => {
  it('单条结果带引用编号、标题章节正文，参考文献含来源/日期/版本/星级', () => {
    const cb = new ContextBuilder();
    const built = cb.build([makeResult({ authorityScore: 3 })]);

    expect(built.selected).toHaveLength(1);
    expect(built.contextText).toContain('[1]');
    expect(built.contextText).toContain('临床指南A');
    expect(built.contextText).toContain('第一章/第一节');
    expect(built.contextText).toContain('评估要点');
    expect(built.contextText).toContain('某医学会');
    expect(built.contextText).toContain('2026-01-01');
    expect(built.contextText).toContain('版本 v1.0');
    expect(built.contextText).toContain('★★★');
  });

  it('证据等级与可信度提示进入正文标注', () => {
    const cb = new ContextBuilder();
    const built = cb.build(
      [makeResult({ evidenceLevel: 'B级', caution: '仅供参考' })],
    );

    expect(built.contextText).toContain('证据等级 B级');
    expect(built.contextText).toContain('⚠ 仅供参考');
  });

  it('多条结果按输入顺序保留连续引用编号，参考文献逐条对应', () => {
    const cb = new ContextBuilder();
    const built = cb.build([
      makeResult({ chunkId: 'c1', docTitle: '指南甲' }),
      makeResult({ chunkId: 'c2', docTitle: '指南乙' }),
    ]);

    expect(built.selected).toHaveLength(2);
    expect(built.contextText).toContain('[1] 【指南甲');
    expect(built.contextText).toContain('[2] 【指南乙');
    expect(built.contextText).toContain('[1] 指南甲,');
    expect(built.contextText).toContain('[2] 指南乙,');
  });
});

describe('ContextBuilder token 预算与截断', () => {
  it('预算为 0 时全部不入选并标记截断', () => {
    const cb = new ContextBuilder();
    const built = cb.build([makeResult(), makeResult({ chunkId: 'c2' })], {
      tokenBudget: 0,
    });

    expect(built.selected).toEqual([]);
    expect(built.truncated).toBe(true);
  });

  it('options.tokenBudget 覆盖构造器默认预算', () => {
    const cb = new ContextBuilder(1800);
    const built = cb.build([makeResult(), makeResult({ chunkId: 'c2' })], {
      tokenBudget: 0,
    });

    expect(built.selected).toEqual([]);
  });

  it('充足预算下不截断，全部结果入选', () => {
    const cb = new ContextBuilder(1800);
    const built = cb.build([makeResult(), makeResult({ chunkId: 'c2' })]);

    expect(built.truncated).toBe(false);
    expect(built.selected).toHaveLength(2);
  });
});
