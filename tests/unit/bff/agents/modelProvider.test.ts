/**
 * 健澜AI原生医院操作系统OS - 模型提供者纯内存单元测试
 *
 * 覆盖 src/bff/agents/modelProvider.ts 中不触达上游 fetch 的部分：
 * - TemplateFallbackProvider：末条 user 消息提取、60 字截断、兜底回复字段契约；
 * - OpenAICompatibleModelProvider 构造器配置回显与端点去尾斜杠；
 * - 熔断器初始快照与测试复位。
 * 重试/熔断打开/上游报文解析路径走 fetch 与模块级时间窗，不在本文件覆盖。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it } from 'bun:test';

import {
  _resetCircuitBreaker,
  type ChatMessage,
  DEFAULT_DISCLAIMER,
  getCircuitState,
  OpenAICompatibleModelProvider,
  TemplateFallbackProvider,
} from '@/bff/agents/modelProvider.js';

function userMessage(content: string): ChatMessage {
  return { role: 'user', content };
}

describe('TemplateFallbackProvider.chat - 兜底映射', () => {
  beforeEach(() => {
    _resetCircuitBreaker();
  });

  it('无 user 消息时不附加回声，标记 degraded 且 confidence=low', async () => {
    const provider = new TemplateFallbackProvider();
    const reply = await provider.chat([{ role: 'system', content: 'sys' }], []);
    expect(reply.degraded).toBe(true);
    expect(reply.confidence).toBe('low');
    expect(reply.toolCalls).toEqual([]);
    expect(reply.disclaimer).toBe(DEFAULT_DISCLAIMER);
    expect(reply.content).not.toContain('已收到');
  });

  it('单条短 user 消息原样进入回声', async () => {
    const provider = new TemplateFallbackProvider();
    const reply = await provider.chat([userMessage('我头疼三天了')], []);
    expect(reply.content).toContain('我头疼三天了');
    expect(reply.degraded).toBe(true);
  });

  it('超过 60 字的 user 消息截断并追加省略号', async () => {
    const long = '测'.repeat(61);
    const provider = new TemplateFallbackProvider();
    const reply = await provider.chat([userMessage(long)], []);
    expect(reply.content).toContain('…');
    expect(reply.content).not.toContain('测'.repeat(61));
  });

  it('多条消息时取最后一条 user 内容', async () => {
    const provider = new TemplateFallbackProvider();
    const reply = await provider.chat(
      [
        { role: 'system', content: 'sys' },
        userMessage('第一条问题'),
        { role: 'assistant', content: 'ack' },
        userMessage('第二条问题'),
      ],
      [],
    );
    expect(reply.content).toContain('第二条问题');
    expect(reply.content).not.toContain('第一条问题');
  });
});

describe('OpenAICompatibleModelProvider - 构造器配置回显', () => {
  beforeEach(() => {
    _resetCircuitBreaker();
  });

  it('端点去除尾部斜杠，超时/重试/模型名按显式配置回显', () => {
    const provider = new OpenAICompatibleModelProvider({
      baseUrl: 'http://radar/v1///',
      apiKey: 'sk-test',
      model: 'radar-test',
      timeoutMs: 5_000,
      maxRetries: 2,
      backoffBaseMs: 0,
    });
    expect(provider.getBaseUrl()).toBe('http://radar/v1');
    expect(provider.getTimeoutMs()).toBe(5_000);
    expect(provider.getMaxRetries()).toBe(2);
    expect(provider.getModelName()).toBe('radar-test');
  });
});

describe('熔断器初始快照', () => {
  beforeEach(() => {
    _resetCircuitBreaker();
  });

  it('复位后处于 closed，连续失败次数与熔断时间戳均为 0', () => {
    const snapshot = getCircuitState();
    expect(snapshot.state).toBe('closed');
    expect(snapshot.failures).toBe(0);
    expect(snapshot.openedAt).toBe(0);
  });
});
