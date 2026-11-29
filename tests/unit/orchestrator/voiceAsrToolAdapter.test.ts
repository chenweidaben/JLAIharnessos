/**
 * 健澜AI原生医院操作系统OS - 语音 ASR 工具适配器与组合调用器单元测试
 *
 * 覆盖 src/orchestrator/adapters/voiceAsrToolAdapter.ts 不触达外部 ASR 系统的确定性分支：
 *  - CompositeToolInvoker：按注册顺序首命中路由、has/isReadOnly/riskLevel 委托与未注册兜底；
 *  - VoiceAsrToolInvoker：工具名判定、只读/风险等级、非本工具与缺 audioRef 的参数校验兜底，
 *    以及注入内存 mock AsrService 后的成功字段映射与转写异常容错。
 *
 * 适配器以内存桩注入，不发起真实转写、不访问语音供应商标配；断言不依赖时间与随机值。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import type { ToolResult } from '@/medical-tools/types.js';
import {
  CompositeToolInvoker,
  TRANSCRIBE_VOICE_TOOL,
  VoiceAsrToolInvoker,
} from '@/orchestrator/adapters/voiceAsrToolAdapter.js';
import type { IToolInvoker, ToolInvokeInput } from '@/orchestrator/engine/runtime.js';
import type { AsrService, VoiceToTextOutput } from '@/voice/index.js';

type StubRisk = 'low' | 'medium' | 'high' | undefined;

function makeStub(
  tool: string,
  opts: { label?: string; readOnly?: boolean; risk?: StubRisk } = {},
): IToolInvoker {
  return {
    has: (name: string) => name === tool,
    invoke: async () => ({ success: true, data: { via: opts.label ?? tool } }),
    isReadOnly: () => opts.readOnly ?? true,
    riskLevel: () => opts.risk,
  };
}

function invokeInput(toolName: string, input: Record<string, unknown>): ToolInvokeInput {
  return { toolName, input };
}

describe('CompositeToolInvoker - 组合路由', () => {
  it('空调用器列表：has 全 false，invoke 未注册兜底 TOOL_NOT_FOUND', async () => {
    const composite = new CompositeToolInvoker([]);
    expect(composite.has('any')).toBe(false);
    const res = await composite.invoke(invokeInput('any', {}));
    expect(res.success).toBe(false);
    expect(res.error?.code).toBe('TOOL_NOT_FOUND');
    expect(composite.isReadOnly('any')).toBe(false);
    expect(composite.riskLevel('any')).toBeUndefined();
  });

  it('按注册顺序把工具路由到对应调用器', async () => {
    const composite = new CompositeToolInvoker([
      makeStub('tool-a', { label: 'a' }),
      makeStub('tool-b', { label: 'b' }),
    ]);
    expect(composite.has('tool-a')).toBe(true);
    expect(composite.has('tool-b')).toBe(true);
    expect(composite.has('tool-c')).toBe(false);

    const a = await composite.invoke(invokeInput('tool-a', {}));
    const b = await composite.invoke(invokeInput('tool-b', {}));
    expect((a.data as { via: string } | undefined)?.via).toBe('a');
    expect((b.data as { via: string } | undefined)?.via).toBe('b');
  });

  it('同名工具重复注册时命中第一个调用器', async () => {
    const composite = new CompositeToolInvoker([
      makeStub('shared', { label: 'first' }),
      makeStub('shared', { label: 'second' }),
    ]);
    const res = await composite.invoke(invokeInput('shared', {}));
    expect((res.data as { via: string } | undefined)?.via).toBe('first');
  });

  it('isReadOnly / riskLevel 委托命中调用器，未命中走兜底', () => {
    const composite = new CompositeToolInvoker([
      makeStub('ro', { readOnly: true, risk: 'low' }),
      makeStub('rw', { readOnly: false, risk: 'medium' }),
    ]);
    expect(composite.isReadOnly('ro')).toBe(true);
    expect(composite.isReadOnly('rw')).toBe(false);
    expect(composite.riskLevel('ro')).toBe('low');
    expect(composite.riskLevel('rw')).toBe('medium');
    expect(composite.isReadOnly('missing')).toBe(false);
    expect(composite.riskLevel('missing')).toBeUndefined();
  });

  it('调用器列表中的空值被过滤', async () => {
    const composite = new CompositeToolInvoker([null, undefined, makeStub('x')] as IToolInvoker[]);
    expect(composite.has('x')).toBe(true);
    const res = await composite.invoke(invokeInput('x', {}));
    expect(res.success).toBe(true);
  });
});

function makeAsrService(output: VoiceToTextOutput | (() => VoiceToTextOutput), fail?: Error): AsrService {
  const transcribe = async (): Promise<VoiceToTextOutput> => {
    if (fail) throw fail;
    return typeof output === 'function' ? output() : output;
  };
  return { transcribe } as unknown as AsrService;
}

const sampleOutput: VoiceToTextOutput = {
  transcription: {
    transcriptId: 'tr-001',
    fullText: '患者诉头痛三天',
    segments: [{ speakerId: 'doctor', startMs: 0, endMs: 1200, text: '头痛三天', confidence: 0.97 }],
    language: 'zh-CN',
    durationMs: 1200,
    warnings: [],
    provider: 'mock',
  },
  postProcessed: {
    text: '患者主诉头痛三天',
    corrections: [{ from: '头痛三天', to: '主诉头痛三天', reason: '口语补全' }],
    medicationMentions: [],
    removedFillerCount: 1,
    warnings: ['低置信片段请核对'],
  },
};

describe('VoiceAsrToolInvoker - 判定与参数校验', () => {
  const invoker = new VoiceAsrToolInvoker(makeAsrService(sampleOutput));

  it('仅识别 transcribe_voice 工具，恒只读、低风险', () => {
    expect(invoker.has(TRANSCRIBE_VOICE_TOOL)).toBe(true);
    expect(invoker.has('other_tool')).toBe(false);
    expect(invoker.isReadOnly()).toBe(true);
    expect(invoker.riskLevel()).toBe('low');
  });

  it('非本工具返回 TOOL_NOT_FOUND，不触达 ASR 服务', async () => {
    const res = await invoker.invoke(invokeInput('other_tool', { audioRef: 'ref' }));
    expect(res.success).toBe(false);
    expect(res.error?.code).toBe('TOOL_NOT_FOUND');
  });

  it('缺 audioRef 返回 INVALID_INPUT，不触达 ASR 服务', async () => {
    const res = await invoker.invoke(invokeInput(TRANSCRIBE_VOICE_TOOL, {}));
    expect(res.success).toBe(false);
    expect(res.error?.code).toBe('INVALID_INPUT');
  });
});

describe('VoiceAsrToolInvoker - 成功映射与异常容错', () => {
  it('转写成功后把 transcription 与 postProcessed 字段映射为工具结果', async () => {
    const invoker = new VoiceAsrToolInvoker(makeAsrService(sampleOutput));
    const res = await invoker.invoke(
      invokeInput(TRANSCRIBE_VOICE_TOOL, { audioRef: 'ref-1', audioFormat: 'wav' }),
    );
    expect(res.success).toBe(true);
    const data = res.data as Record<string, unknown> | undefined;
    expect(data?.transcriptId).toBe('tr-001');
    expect(data?.rawText).toBe('患者诉头痛三天');
    expect(data?.text).toBe('患者主诉头痛三天');
    expect(data?.durationMs).toBe(1200);
    expect(Array.isArray(data?.segments)).toBe(true);
    expect(Array.isArray(data?.corrections)).toBe(true);
    expect(Array.isArray(data?.medicationMentions)).toBe(true);
    expect(Array.isArray(data?.warnings)).toBe(true);
  });

  it('ASR 服务抛错时收敛为 ASR_FAILED，不向上抛出', async () => {
    const invoker = new VoiceAsrToolInvoker(makeAsrService(sampleOutput, new Error('boom')));
    const res: ToolResult<unknown> = await invoker.invoke(
      invokeInput(TRANSCRIBE_VOICE_TOOL, { audioRef: 'ref-2' }),
    );
    expect(res.success).toBe(false);
    expect(res.error?.code).toBe('ASR_FAILED');
    expect(res.error?.message).toContain('语音转写失败');
  });
});
