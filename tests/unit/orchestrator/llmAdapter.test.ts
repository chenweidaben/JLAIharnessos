/**
 * 健澜AI原生医院操作系统OS - 核心 LLM 适配器模型别名解析纯函数单元测试
 *
 * 覆盖 resolveModelAlias 的直接别名、claude-* 前缀映射、缺省兜底与大小写敏感现状。
 * 纯查表函数，无 IO/定时器/随机依赖；断言不依赖时间戳。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import { resolveModelAlias } from '@/orchestrator/adapters/llmAdapter.js';

describe('resolveModelAlias - 模型别名解析', () => {
  it('直接命中三档核心别名', () => {
    expect(resolveModelAlias('sonnet')).toBe('sonnet');
    expect(resolveModelAlias('opus')).toBe('opus');
    expect(resolveModelAlias('haiku')).toBe('haiku');
  });

  it('claude-* 前缀归一到对应核心别名', () => {
    expect(resolveModelAlias('claude-sonnet')).toBe('sonnet');
    expect(resolveModelAlias('claude-opus')).toBe('opus');
    expect(resolveModelAlias('claude-haiku')).toBe('haiku');
  });

  it('未知标识缺省兜底为 sonnet', () => {
    expect(resolveModelAlias('gpt-4o')).toBe('sonnet');
    expect(resolveModelAlias('')).toBe('sonnet');
  });

  it('现状为大小写敏感：大写未归一化，按未命中兜底', () => {
    expect(resolveModelAlias('Sonnet')).toBe('sonnet');
    expect(resolveModelAlias('CLAUDE-OPUS')).toBe('sonnet');
  });
});
