/**
 * 健澜AI原生医院操作系统OS - 外部 RAG 提供者适配器单元测试
 *
 * 覆盖 ExternalRagAdapter：构造配置校验、知识库登记判定、外部检索请求组装、
 * 响应字段映射与相关度归一、阈值/权威限定/TopK 过滤、网络与业务失败降级为空片段、
 * 预留编排面 provider 不发请求。fetch 全部注入 mock，不触达真实外网、不依赖时间。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import {
  ExternalRagAdapter,
  type ExternalRagFetch,
  type ExternalRagHttpResponse,
  mapExternalChunk,
} from '@/orchestrator/adapters/externalRagAdapter.js';
import type { RagQuery } from '@/orchestrator/engine/runtime.js';

function makeQuery(overrides: Partial<RagQuery> = {}): RagQuery {
  return {
    knowledgeBases: ['kb1'],
    query: '胸痛鉴别',
    topK: 5,
    scoreThreshold: 0.5,
    strategy: 'hybrid',
    ...overrides,
  };
}

interface MockCall {
  url: string;
  init: RequestInit;
}

function makeFetch(
  responder: (call: MockCall) => { ok: boolean; status: number; body?: unknown; text?: string },
  calls: MockCall[] = [],
): ExternalRagFetch {
  return async (url: string, init: RequestInit): Promise<ExternalRagHttpResponse> => {
    calls.push({ url, init });
    const r = responder({ url, init });
    return {
      ok: r.ok,
      status: r.status,
      json: async () => r.body,
      text: async () => r.text ?? '',
    };
  };
}

function okResponse(chunks: Record<string, unknown>[], code = 0) {
  return {
    ok: true,
    status: 200,
    body: { code, data: { chunks } },
  };
}

describe('构造校验', () => {
  it('baseUrl 为空抛错', () => {
    expect(() => new ExternalRagAdapter({ provider: 'http-rag', baseUrl: '   ' })).toThrow();
  });

  it('provider 非法抛错', () => {
    // @ts-expect-error 故意传入非法 provider 验证运行期校验
    expect(() => new ExternalRagAdapter({ provider: 'unknown-rag', baseUrl: 'http://x' })).toThrow();
  });
});

describe('hasKnowledgeBase - 登记判定', () => {
  it('未配置映射表时默认放行', () => {
    const adapter = new ExternalRagAdapter({ provider: 'http-rag', baseUrl: 'http://127.0.0.1:9380' });
    expect(adapter.hasKnowledgeBase('any-kb')).toBe(true);
  });

  it('配置映射表后按表命中', () => {
    const adapter = new ExternalRagAdapter({
      provider: 'http-rag',
      baseUrl: 'http://127.0.0.1:9380',
      knowledgeBaseMap: { kb1: 'ds-100', kb2: 'ds-200' },
    });
    expect(adapter.hasKnowledgeBase('kb1')).toBe(true);
    expect(adapter.hasKnowledgeBase('kb3')).toBe(false);
  });
});

describe('retrieve - 外部请求组装与字段映射', () => {
  it('组装检索请求、注入鉴权头并映射为 RagChunk', async () => {
    const calls: MockCall[] = [];
    const adapter = new ExternalRagAdapter({
      provider: 'http-rag',
      baseUrl: 'http://127.0.0.1:9380/',
      apiKey: 'secret-key',
      knowledgeBaseMap: { kb1: 'ds-100' },
      fetchImpl: makeFetch(
        () =>
          okResponse([
            {
              id: 'c1',
              content: '胸痛鉴别流程',
              similarity: 0.96,
              document_keyword: '胸痛指南.pdf',
              document_id: 'doc-1',
              kb_id: 'ds-100',
            },
          ]),
        calls,
      ),
    });

    const chunks = await adapter.retrieve(makeQuery({ scoreThreshold: 0.5, topK: 5 }));

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('http://127.0.0.1:9380/api/v1/retrieval');
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer secret-key');
    expect(JSON.parse(calls[0].init.body as string)).toMatchObject({
      question: '胸痛鉴别',
      dataset_ids: ['ds-100'],
      page_size: 5,
      similarity_threshold: 0.5,
    });

    expect(chunks).toHaveLength(1);
    const [first] = chunks;
    expect(first.id).toBe('c1');
    expect(first.content).toBe('胸痛鉴别流程');
    expect(first.score).toBe(0.96);
    expect(first.source).toBe('胸痛指南.pdf');
    expect(first.authorityLevel).toBe('general');
    expect(first.metadata).toMatchObject({
      provider: 'http-rag',
      datasetId: 'ds-100',
      documentId: 'doc-1',
      kbId: 'ds-100',
    });
    // 元数据不得回传 API Key
    expect(JSON.stringify(first.metadata)).not.toContain('secret-key');
  });

  it('分数超过 1 收敛到 1、缺失分数记 0', () => {
    const a = mapExternalChunk({ id: 'x', content: '高', similarity: 1.5 }, 'ds', 'http-rag');
    const b = mapExternalChunk({ id: 'y', content: '缺' }, 'ds', 'http-rag');
    expect(a.score).toBe(1);
    expect(b.score).toBe(0);
  });

  it('低于阈值的片段被过滤', async () => {
    const adapter = new ExternalRagAdapter({
      provider: 'http-rag',
      baseUrl: 'http://127.0.0.1:9380',
      fetchImpl: makeFetch(() =>
        okResponse([
          { id: 'hit', content: '达标', similarity: 0.9 },
          { id: 'miss', content: '偏低', similarity: 0.2 },
        ]),
      ),
    });
    const chunks = await adapter.retrieve(makeQuery({ scoreThreshold: 0.5 }));
    expect(chunks.map((c) => c.id)).toEqual(['hit']);
  });

  it('authoritativeOnly 下外部 general 片段全部剔除', async () => {
    const adapter = new ExternalRagAdapter({
      provider: 'http-rag',
      baseUrl: 'http://127.0.0.1:9380',
      fetchImpl: makeFetch(() => okResponse([{ id: 'g', content: '外部经验', similarity: 0.95 }])),
    });
    const chunks = await adapter.retrieve(makeQuery({ scoreThreshold: 0, authoritativeOnly: true }));
    expect(chunks).toHaveLength(0);
  });

  it('达标片段按 topK 截断', async () => {
    const adapter = new ExternalRagAdapter({
      provider: 'http-rag',
      baseUrl: 'http://127.0.0.1:9380',
      fetchImpl: makeFetch(() =>
        okResponse([
          { id: 't1', content: '一', similarity: 0.9 },
          { id: 't2', content: '二', similarity: 0.9 },
          { id: 't3', content: '三', similarity: 0.9 },
        ]),
      ),
    });
    const chunks = await adapter.retrieve(makeQuery({ scoreThreshold: 0, topK: 2 }));
    expect(chunks).toHaveLength(2);
    expect(chunks.map((c) => c.id)).toEqual(['t1', 't2']);
  });
});

describe('retrieve - 失败降级为空片段', () => {
  it('网络/超时异常时返回空并记录错误，不臆造结果', async () => {
    const errors: { stage: string; message: string }[] = [];
    const adapter = new ExternalRagAdapter({
      provider: 'http-rag',
      baseUrl: 'http://127.0.0.1:9380',
      fetchImpl: async () => {
        throw new Error('connection refused');
      },
      onError: (e) => errors.push(e),
    });
    const chunks = await adapter.retrieve(makeQuery());
    expect(chunks).toHaveLength(0);
    expect(errors).toHaveLength(1);
    expect(errors[0].stage).toBe('request');
  });

  it('非 2xx 返回空并记录状态', async () => {
    const errors: { stage: string; upstreamStatus?: number }[] = [];
    const adapter = new ExternalRagAdapter({
      provider: 'http-rag',
      baseUrl: 'http://127.0.0.1:9380',
      fetchImpl: makeFetch(() => ({ ok: false, status: 401, text: 'unauthorized' })),
      onError: (e) => errors.push(e),
    });
    const chunks = await adapter.retrieve(makeQuery());
    expect(chunks).toHaveLength(0);
    expect(errors[0].upstreamStatus).toBe(401);
  });

  it('业务码非 0 返回空', async () => {
    const adapter = new ExternalRagAdapter({
      provider: 'http-rag',
      baseUrl: 'http://127.0.0.1:9380',
      fetchImpl: makeFetch(() => ({ ok: true, status: 200, body: { code: 100, message: 'bad dataset' } })),
    });
    expect(await adapter.retrieve(makeQuery())).toHaveLength(0);
  });

  it('响应体非 JSON 返回空', async () => {
    const adapter = new ExternalRagAdapter({
      provider: 'http-rag',
      baseUrl: 'http://127.0.0.1:9380',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => { throw new Error('invalid json'); },
        text: async () => '',
      }),
    });
    expect(await adapter.retrieve(makeQuery())).toHaveLength(0);
  });
});

describe('retrieve - 短路与预留 provider', () => {
  it('空查询或无知识库时不发请求', async () => {
    let called = 0;
    const adapter = new ExternalRagAdapter({
      provider: 'http-rag',
      baseUrl: 'http://127.0.0.1:9380',
      fetchImpl: async () => {
        called += 1;
        return { ok: true, status: 200, json: async () => ({ code: 0, data: { chunks: [] } }), text: async () => '' };
      },
    });
    expect(await adapter.retrieve(makeQuery({ query: '   ', knowledgeBases: [] }))).toHaveLength(0);
    expect(called).toBe(0);
  });

  it('预留编排面 provider 不发外部请求', async () => {
    let called = 0;
    const errors: { stage: string }[] = [];
    const adapter = new ExternalRagAdapter({
      provider: 'visual-flow',
      baseUrl: 'http://127.0.0.1:3000',
      fetchImpl: async () => {
        called += 1;
        return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
      },
      onError: (e) => errors.push(e),
    });
    expect(await adapter.retrieve(makeQuery())).toHaveLength(0);
    expect(called).toBe(0);
    expect(errors[0].stage).toBe('request');
  });
});
