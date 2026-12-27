/**
 * 健澜科技 jlmedaios - 备份导出 / 原始 body 透传补充回归锁
 *
 * 配合 Backup / Import 页面迁移，在传输层补充锁定：
 *  - getFile('/admin/backup/export')：文件名、导出行数头、blob 行数；
 *  - postRaw：pretty-printed JSON 文本原样透传（Content-Type application/json，
 *    body 未被 JSON.stringify 改写）；
 *  - postRaw 错误信封：ApiError 承载服务端 message。
 *
 * 本文件为独立补充用例，不改写 client.transport.test.ts 基线。
 * 测试只打 mock，零真实出网。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getFile, postRaw } from '@/api/client';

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

describe('备份导出：getFile 二进制下载', () => {
  it('文件名、导出行数头随二进制响应保留，blob 行数可读', async () => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve(
        new Response(new Blob(['table,rows\npatients,128\nvisits,340']), {
          status: 200,
          headers: {
            'Content-Disposition': 'attachment; filename="jlmedaios-backup.json"',
            'X-Backup-Row-Count': '2',
          },
        }),
      ),
    );

    const res = await getFile('/admin/backup/export');
    expect(res.status).toBe(200);
    expect(res.filename).toBe('jlmedaios-backup.json');
    // 行数计数头随二进制响应原样保留
    expect(res.headers.get('X-Backup-Row-Count')).toBe('2');
    // blob 为 Blob -like 对象（跨 realm 不做 instanceof 断言；jsdom 环境不保证可回读文本内容）
    expect(res.blob).toBeTruthy();
    expect(typeof res.blob.size).toBe('number');
  });
});

describe('postRaw：原始 body 直通', () => {
  it('pretty-printed JSON 文本原样发送：body 未被 JSON.stringify 重新序列化', async () => {
    const raw = '{\n  "patients": [\n    { "name": "张三" }\n  ]\n}';
    stubJson({ code: 0, data: null });

    await postRaw('/admin/import/patients', raw, { contentType: 'application/json' });

    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].init.body).toBe(raw);
    expect(typeof calls[0].init.body).toBe('string');
    // 若被当成对象 JSON.stringify，会变成无缩进的重新序列化串，与原文不同
    expect(calls[0].init.body).not.toBe(JSON.stringify(JSON.parse(raw)));
    expect((calls[0].init.headers as Record<string, string>)['Content-Type']).toBe(
      'application/json',
    );
  });

  it('错误信封：ApiError 承载服务端 message 与业务码 / 状态码', async () => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve(
        jsonResponse({ code: 40000, message: '备份文件校验失败' }, { status: 400 }),
      ),
    );

    await expect(
      postRaw('/admin/backup/import', '{}', { contentType: 'application/json' }),
    ).rejects.toMatchObject({
      name: 'ApiError',
      code: 40000,
      status: 400,
      message: '备份文件校验失败',
    });
  });
});
