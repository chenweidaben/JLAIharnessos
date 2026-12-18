/**
 * S62-C2：`buildUrl` 版本前缀幂等剥离（系统性双前缀回归锁）
 *
 * 背景：仓内 1138 个文件 / 1181 处历史写法 `get('/api/v1/xxx')`（计数见 `reports/ci/prefix-call-scan-r81.json`），
 * `buildUrl` 已拼 `API_BASE_URL`（默认 `/api/v1`），真实请求变成 `/api/v1/api/v1/xxx` 恒 404。
 * 修复落在 `normalizeApiPath`：对两种写法都收敛到唯一正确 URL。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { get, normalizeApiPath } from '@/api/client';
import { API_BASE_URL } from '@/config';

const BASE = API_BASE_URL.replace(/\/$/, '');

let capturedUrls: string[] = [];

/** RequestInfo → URL 字符串（避免对对象做默认 stringify） */
function urlOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

beforeEach(() => {
  capturedUrls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      capturedUrls.push(urlOf(input));
      return new Response(JSON.stringify({ code: 0, data: {}, timestamp: '1970-01-01T00:00:00Z' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('normalizeApiPath 纯函数', () => {
  it('剥离历史版本前缀', () => {
    expect(normalizeApiPath('/api/v1/patient-profile/x')).toBe('/patient-profile/x');
    expect(normalizeApiPath('/api/v1/admin/alerts')).toBe('/admin/alerts');
  });

  it('裸前缀收敛为根路径', () => {
    expect(normalizeApiPath('/api/v1')).toBe('/');
  });

  it('已规范路径保持原样（幂等）', () => {
    for (const p of ['/patient-profile/x', '/admin/alerts', '/']) {
      expect(normalizeApiPath(p)).toBe(p);
      expect(normalizeApiPath(normalizeApiPath(p))).toBe(p);
    }
  });

  it('只剥离完整段，不误伤相似前缀', () => {
    expect(normalizeApiPath('/api/v10/foo')).toBe('/api/v10/foo');
    expect(normalizeApiPath('/api/v1x/foo')).toBe('/api/v1x/foo');
  });

  it('不触碰 http(s) 绝对地址', () => {
    expect(normalizeApiPath('https://example.org/api/v1/x')).toBe('https://example.org/api/v1/x');
  });
});

describe('get 实际发出 URL', () => {
  it('历史写法 /api/v1/xxx 不产生双前缀', async () => {
    await get('/api/v1/admin/alerts');
    expect(capturedUrls).toEqual([`${BASE}/admin/alerts`]);
  });

  it('规范写法 /xxx 同样只有单前缀', async () => {
    await get('/admin/alerts');
    expect(capturedUrls).toEqual([`${BASE}/admin/alerts`]);
  });

  it('两种写法落到同一 URL（口径收敛）', async () => {
    await get('/api/v1/patient-profile/report-v2');
    await get('/patient-profile/report-v2');
    expect(capturedUrls[0]).toBe(capturedUrls[1]);
    expect(capturedUrls[0]).toBe(`${BASE}/patient-profile/report-v2`);
  });

  it('任何路径都不得出现重复版本段', async () => {
    await Promise.all([
      get('/api/v1/a'),
      get('/api/v1/b'),
      get('/c').catch(() => undefined),
      get('/api/v1').catch(() => undefined),
    ]);
    for (const url of capturedUrls) {
      expect(url).not.toContain('/api/v1/api/v1');
    }
  });
});
