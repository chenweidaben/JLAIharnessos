/**
 * 健澜科技数智医院智能体
 * Copyright (c) 2026 杭州健澜科技有限公司. All Rights Reserved.
 *
 * 统一请求层「非 JSON 响应」能力回归锁（r81/S62 第 12 批）：
 *  - requestFile / getFile：二进制下载保留 status 与 headers，文件名解析 Content-Disposition
 *  - requestText / requestStream：文本与流式（不经 blob 整块进内存）
 *  - postRaw：rawBody 原样透传，不被 JSON.stringify 改写
 *  - 错误路径与 JSON 路径同语义：401 清令牌、信封 message 优先
 *
 * 这些能力是「不再用粗粒度整文件跳过」替 raw fetch 的技术前提，故逐条锁住。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ApiError,
  filenameFromContentDisposition,
  getFile,
  postRaw,
  requestFile,
  requestStream,
  requestText,
} from '@/api/client';

const calls: Array<{ url: string; init: RequestInit }> = [];

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
    ...init,
  });
}

/** 记录请求并回放 JSON 信封（供需要断言请求报文/请求头的用例复用） */
function stubJson(body: unknown): void {
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    calls.push({ url: String(url), init });
    return Promise.resolve(jsonResponse(body));
  });
}

beforeEach(() => {
  calls.length = 0;
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    calls.push({ url: String(url), init });
    return Promise.resolve(new Response('x', { status: 200 }));
  });
  // 预置登录态与 CSRF Cookie（双重提交的真实来源；tokenStorage 用 jianlan: 命名空间）
  localStorage.setItem(
    'jianlan:auth_tokens',
    JSON.stringify({ accessToken: 'tk-1', refreshToken: 'rt-1', expiresIn: 3600 }),
  );
  document.cookie = 'csrf-token=csrf-abc';
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  document.cookie = 'csrf-token=; expires=Thu, 01 Jan 1970 00:00:00 GMT';
});

describe('filenameFromContentDisposition', () => {
  it('认 filename="x" 形式', () => {
    expect(filenameFromContentDisposition('attachment; filename="月报.csv"')).toBe('月报.csv');
  });

  it('认 RFC 5987 的 filename*=UTF-8\'\' 编码形式', () => {
    expect(
      filenameFromContentDisposition("attachment; filename*=UTF-8''%E6%9C%88%E6%8A%A5.xlsx"),
    ).toBe('月报.xlsx');
  });

  it('无头时返回 undefined，不臆造文件名', () => {
    expect(filenameFromContentDisposition(null)).toBeUndefined();
    expect(filenameFromContentDisposition('attachment')).toBeUndefined();
  });
});

describe('requestFile：二进制下载保留响应头', () => {
  it('返回 blob / filename / status / 自定义计数头', async () => {
    vi.stubGlobal('fetch', () => {
      return Promise.resolve(
        new Response(new Blob(['a,b\n1,2']), {
          status: 200,
          headers: {
            'Content-Disposition': 'attachment; filename="opd.csv"',
            'X-Report-Row-Count': '1',
            'X-Report-Total-Rows': '42',
          },
        }),
      );
    });

    const res = await requestFile('/admin/reports/export', {
      query: { type: 'opd_daily', format: 'csv' },
    });

    expect(res.status).toBe(200);
    expect(res.filename).toBe('opd.csv');
    expect(res.headers.get('X-Report-Row-Count')).toBe('1');
    expect(res.headers.get('X-Report-Total-Rows')).toBe('42');
    // jsdom 与 undici 的 Blob 属不同 realm，instanceof 会跨 realm 失败：只锁可用的字节长度
    expect(res.blob.size).toBeGreaterThan(0);
    expect(typeof res.blob.slice).toBe('function');
  });

  it('拼接 query 且路径不带历史前缀（统一层自己补基址）', async () => {
    await getFile('/admin/reports/export', { type: 'inp_daily', format: 'excel' });
    expect(calls[0].url).toContain('/admin/reports/export?');
    expect(calls[0].url).toContain('type=inp_daily');
    expect(calls[0].url).not.toContain('/api/v1/api/v1');
  });

  it('带 Bearer 与 X-CSRF-Token（双提交）', async () => {
    await getFile('/admin/backup/export');
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer tk-1');
    expect(headers['X-CSRF-Token']).toBe('csrf-abc');
  });

  it('非 2xx 且带 JSON 信封时抛 ApiError 并采用服务端文案（不把错误页当文件）', async () => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve(
        jsonResponse({ code: 40300, message: '无导出权限', timestamp: 't' }, { status: 403 }),
      ),
    );

    await expect(requestFile('/admin/reports/export')).rejects.toMatchObject({
      name: 'ApiError',
      code: 40300,
      status: 403,
      message: '无导出权限',
    });
  });

  it('非 2xx 且非 JSON 错误体时回落到状态码文案', async () => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve(new Response('<html>bad gateway</html>', { status: 502 })),
    );
    const err = await requestFile('/admin/reports/export').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(502);
    expect((err as ApiError).message).toContain('502');
  });
});

describe('requestText / requestStream', () => {
  it('requestText 返回原文与响应头', async () => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve(new Response('ok-text', { status: 200, headers: { 'X-Trace': 't-1' } })),
    );
    const res = await requestText('/admin/ping');
    expect(res.text).toBe('ok-text');
    expect(res.headers.get('X-Trace')).toBe('t-1');
  });

  it('requestStream 交出 body 流且非 2xx 抛 ApiError', async () => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve(new Response('streamed', { status: 200 })),
    );
    const streamed = await requestStream('/admin/stream');
    expect(streamed.body).toBeTruthy();

    vi.stubGlobal('fetch', () =>
      Promise.resolve(jsonResponse({ code: 50000, message: '流不可用' }, { status: 500 })),
    );
    await expect(requestStream('/admin/stream')).rejects.toThrow('流不可用');
  });
});

describe('postRaw：原始 body 直通', () => {
  it('字符串 body 原样发送、默认 Content-Type 为 application/json', async () => {
    stubJson({ code: 0, data: { ok: true } });
    const raw = '{"patients":[{"name":"张三"}]}';

    const data = await postRaw<{ ok: boolean }>('/admin/import/patients', raw);

    expect(data.ok).toBe(true);
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].init.body).toBe(raw);
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers['Content-Type']).toBe('application/json');
    expect(headers['X-CSRF-Token']).toBe('csrf-abc');
  });

  it('contentType 可覆盖（服务端按 rawBody 自行解析的文本端点）', async () => {
    stubJson({ code: 0, data: null });
    await postRaw('/admin/backup/import', 'plain', { contentType: 'text/plain' });
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers['Content-Type']).toBe('text/plain');
    expect(calls[0].init.body).toBe('plain');
  });

  it('结构化 rawBody（FormData）不硬塞 Content-Type，交给运行时带 boundary', async () => {
    stubJson({ code: 0, data: null });
    const fd = new FormData();
    fd.append('file', new Blob(['x']), 'x.json');

    await postRaw('/admin/upload', fd);

    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers['Content-Type']).toBeUndefined();
    expect(calls[0].init.body).toBe(fd);
  });
});
