/**
 * 健澜AI原生医院操作系统OS - 多轮对话上下文摘要规则压缩单元测试
 *
 * 覆盖 src/bff/agents/contextSummary.ts 的纯函数分支：
 *  - shouldSummarize 阈值边界（19/20 不触发、21 触发、非数组兜底）；
 *  - summarizeMessages 话题起点保留、诊断/医嘱·决定/审批结论标签抽取、去重、截断、
 *    无实体兜底说明与消息计数；
 *  - splitForSummary 未触发时全量进 recent、触发时早期走摘要 + 最近 N 条原文。
 *
 * 模块不调 LLM、不访问外部系统，断言基于确定性文本规则，不依赖时间与随机值。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import {
  DEFAULT_SUMMARY_THRESHOLD,
  RECENT_RAW_COUNT,
  shouldSummarize,
  splitForSummary,
  type SummarizableMessage,
  summarizeMessages,
} from '@/bff/agents/contextSummary.js';

function msg(role: string, content: string): SummarizableMessage {
  return { role, content };
}

function fill(count: number, role = 'user', content = '常规问答内容'): SummarizableMessage[] {
  return Array.from({ length: count }, () => msg(role, content));
}

describe('shouldSummarize - 阈值边界', () => {
  it('空数组与未达阈值不触发', () => {
    expect(shouldSummarize([])).toBe(false);
    expect(shouldSummarize(fill(DEFAULT_SUMMARY_THRESHOLD - 1))).toBe(false);
    expect(shouldSummarize(fill(DEFAULT_SUMMARY_THRESHOLD))).toBe(false);
  });

  it('条数严格大于阈值才触发', () => {
    expect(shouldSummarize(fill(DEFAULT_SUMMARY_THRESHOLD + 1))).toBe(true);
  });

  it('自定义阈值：等于阈值不触发，超过才触发', () => {
    expect(shouldSummarize(fill(5), 5)).toBe(false);
    expect(shouldSummarize(fill(6), 5)).toBe(true);
  });

  it('非数组输入返回 false', () => {
    expect(shouldSummarize(null as unknown as SummarizableMessage[])).toBe(false);
    expect(shouldSummarize(undefined as unknown as SummarizableMessage[])).toBe(false);
  });
});

describe('summarizeMessages - 规则压缩', () => {
  it('空数组返回空串', () => {
    expect(summarizeMessages([])).toBe('');
  });

  it('保留首个用户消息作为话题起点', () => {
    const summary = summarizeMessages([
      msg('user', '我最近头很晕'),
      msg('agent', '请补充测量血压'),
    ]);
    expect(summary).toContain('[话题] 我最近头很晕');
  });

  it('诊断 / 医嘱·决定 / 审批结论三类实体被打标签抽取', () => {
    const summary = summarizeMessages([
      msg('user', '主诉胸闷三天'),
      msg('agent', '诊断为冠心病，建议进一步检查'),
      msg('agent', '开立阿司匹林处方，每日一次'),
      msg('user', '该会诊申请审批通过'),
    ]);
    expect(summary).toContain('[诊断·AI]');
    expect(summary).toContain('[医嘱·决定·AI]');
    expect(summary).toContain('[审批结论·用户]');
  });

  it('重复内容只保留一条要点', () => {
    const summary = summarizeMessages([
      msg('agent', '确诊为高血压'),
      msg('agent', '确诊为高血压'),
    ]);
    expect(summary.split('确诊为高血压').length - 1).toBe(1);
  });

  it('超长要点截断到最大字符并省略号收尾', () => {
    const long = '胸闷'.repeat(60);
    const summary = summarizeMessages([msg('agent', `确诊：${long}`)]);
    expect(summary).toContain('…');
  });

  it('有话题起点但无关键实体时给出未识别提示', () => {
    const summary = summarizeMessages([msg('user', '今天天气怎么样'), msg('agent', '您好')]);
    expect(summary).toContain('未识别到明确的诊断/医嘱/审批结论');
  });

  it('既无话题起点也无关键实体时给出无有效内容兜底', () => {
    const summary = summarizeMessages([msg('agent', '您好'), msg('agent', '请问哪里不舒服')]);
    expect(summary).toContain('（无有效内容）');
  });

  it('标题携带原始消息条数', () => {
    const summary = summarizeMessages(fill(7, 'user', '确诊为糖尿病'));
    expect(summary).toContain('共 7 条消息');
  });
});

describe('splitForSummary - 早期/最近切分', () => {
  it('未触发摘要：early 为空、recent 全量、summary 为空串', () => {
    const messages = fill(DEFAULT_SUMMARY_THRESHOLD, 'user', '确诊为糖尿病');
    const split = splitForSummary(messages);
    expect(split.early).toHaveLength(0);
    expect(split.recent).toHaveLength(messages.length);
    expect(split.summary).toBe('');
  });

  it('触发摘要：最近 N 条进 recent，其余进 early，summary 基于 early', () => {
    const messages = fill(DEFAULT_SUMMARY_THRESHOLD + 1, 'user', '确诊为糖尿病');
    const split = splitForSummary(messages);
    expect(split.recent).toHaveLength(RECENT_RAW_COUNT);
    expect(split.early).toHaveLength(messages.length - RECENT_RAW_COUNT);
    expect(split.summary.length).toBeGreaterThan(0);
    expect(split.summary).toContain(`共 ${messages.length - RECENT_RAW_COUNT} 条消息`);
  });

  it('自定义 recentCount 按传入值切分', () => {
    const messages = fill(21, 'user', '确诊为糖尿病');
    const split = splitForSummary(messages, DEFAULT_SUMMARY_THRESHOLD, 5);
    expect(split.recent).toHaveLength(5);
    expect(split.early).toHaveLength(16);
  });
});
