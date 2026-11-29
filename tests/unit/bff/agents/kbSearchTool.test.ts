/**
 * 健澜AI原生医院操作系统OS - 院内知识库关键词检索与引用块单元测试
 *
 * 覆盖 src/bff/agents/kbSearchTool.ts 的纯函数分支：
 *  - searchKnowledge：空查询/无命中兜底、命中字段映射、标题加权、同分按更新时间近者优先、
 *    最多 5 条、数据集注入；
 *  - buildCitationBlock：无命中空串、非空编号引用块拼装。
 *
 * 模块只读内置演示条目，不连数据库、不调用向量模型；断言基于确定性评分规则。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import {
  buildCitationBlock,
  DEMO_KNOWLEDGE_BASE,
  type KnowledgeEntry,
  searchKnowledge,
} from '@/bff/agents/kbSearchTool.js';

function entry(
  title: string,
  snippet: string,
  updatedAt: string,
  tags: string[] = [],
): KnowledgeEntry {
  return { title, snippet, source: '测试来源', updatedAt, tags, demo: true };
}

describe('searchKnowledge - 关键词检索', () => {
  it('空查询与纯标点返回空数组', () => {
    expect(searchKnowledge('')).toEqual([]);
    expect(searchKnowledge('   ')).toEqual([]);
    expect(searchKnowledge('，。；')).toEqual([]);
  });

  it('无命中词返回空数组', () => {
    expect(searchKnowledge('宇宙飞船空间站推进器')).toEqual([]);
  });

  it('命中条目映射标题/摘要/来源/更新时间与 demo 标记', () => {
    const hits = searchKnowledge('抗菌药物分级管理');
    expect(hits.length).toBeGreaterThan(0);
    const top = hits[0];
    expect(top.title).toBe('抗菌药物分级管理办法');
    expect(top.source).toBe('医务处·院内制度');
    expect(top.updatedAt).toBe('2025-06-01');
    expect(top.demo).toBe(true);
    expect(top.snippet.length).toBeGreaterThan(0);
  });

  it('标题命中权重高于正文命中', () => {
    const dataset = [
      entry('正文相关条目', '关键词出现在正文描述里', '2025-01-01'),
      entry('关键词标题条目', '正文与标题无关', '2025-01-01'),
    ];
    const hits = searchKnowledge('关键词', dataset);
    expect(hits[0]?.title).toBe('关键词标题条目');
  });

  it('同分时更新时间近者优先', () => {
    const dataset = [
      entry('较早条目', '关键词', '2024-01-01'),
      entry('较新条目', '关键词', '2025-06-01'),
    ];
    const hits = searchKnowledge('关键词', dataset);
    expect(hits[0]?.title).toBe('较新条目');
  });

  it('结果最多返回 5 条', () => {
    const dataset = Array.from({ length: 8 }, (_, i) =>
      entry(`通用条目 ${i + 1}`, '关键词', `2025-01-0${(i % 9) + 1}`),
    );
    const hits = searchKnowledge('关键词', dataset);
    expect(hits).toHaveLength(5);
  });

  it('默认使用内置演示知识库，条目均标记 demo', () => {
    const hits = searchKnowledge('三级医师查房');
    expect(hits.length).toBeGreaterThan(0);
    expect(DEMO_KNOWLEDGE_BASE.length).toBeGreaterThan(0);
    for (const hit of hits) {
      expect(hit.demo).toBe(true);
    }
  });
});

describe('buildCitationBlock - 引用块拼装', () => {
  it('无命中返回空字符串', () => {
    expect(buildCitationBlock([])).toBe('');
  });

  it('非空命中按顺序编号并包裹书名号与来源', () => {
    const hits = searchKnowledge('会诊管理');
    const block = buildCitationBlock(hits);
    expect(block.startsWith('参考依据：')).toBe(true);
    const lines = block.split('\n').slice(1);
    expect(lines).toHaveLength(hits.length);
    lines.forEach((line, i) => {
      expect(line).toContain(`${i + 1}.《`);
      expect(line).toContain('》（');
    });
  });
});
