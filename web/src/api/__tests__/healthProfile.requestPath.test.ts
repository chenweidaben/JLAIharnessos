/**
 * S62-C1：画像读路径 URL 前缀回归锁（P0 根因防复发）
 *
 * 真因：本模块曾有 6 处 path 自带 `/api/v1`，而 `client.buildUrl` 会再拼
 * `API_BASE_URL`（默认 `/api/v1`），浏览器实际请求变成 `/api/v1/api/v1/...` 恒 404，
 * 并被 `profileFailureFromError` 误归为 `NO_ENTRIES`（页面长期显示「该患者暂无条目」）。
 *
 * 口径：版本前缀唯一来源是 `config.API_BASE_URL`；本模块所有 path 只写资源路径。
 * 本用例在 fetch 层取证，直接断言浏览器会发出的 URL，而不是断言源码字符串。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  getPatientProfile,
  getProfileContract,
  getProfileFhirTransport,
  getProfileReadMetrics,
  getProfileSourceDescriptor,
} from '@/api/healthProfile';
import { API_BASE_URL } from '@/config';

/** 版本前缀的唯一来源；测试环境可能被 VITE_API_BASE_URL 覆盖成绝对地址，故不写死字面量 */
const API_BASE = API_BASE_URL.replace(/\/$/, '');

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
      // 任意响应即可：本用例只验 URL 构造，不看业务语义
      return new Response('{}', { status: 500, headers: { 'Content-Type': 'application/json' } });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function captureUrl(call: () => Promise<unknown>): Promise<string> {
  await call().catch(() => undefined);
  expect(capturedUrls).toHaveLength(1);
  return capturedUrls[0];
}

describe('画像读端点 URL 前缀（单一来源）', () => {
  it('getPatientProfile 只拼一层 /api/v1', async () => {
    const url = await captureUrl(() => getPatientProfile('p-1'));
    expect(url).toBe(`${API_BASE}/patient-profile/p-1`);
  });

  it('getPatientProfile 带 lookbackDays 时 query 正常追加', async () => {
    const url = await captureUrl(() => getPatientProfile('p-1', undefined, { lookbackDays: 30 }));
    expect(url).toBe(`${API_BASE}/patient-profile/p-1?lookbackDays=30`);
  });

  it('getProfileContract 只拼一层 /api/v1', async () => {
    const url = await captureUrl(() => getProfileContract());
    expect(url).toBe(`${API_BASE}/patient-profile/contract`);
  });

  it('getProfileReadMetrics 只拼一层 /api/v1', async () => {
    const url = await captureUrl(() => getProfileReadMetrics());
    expect(url).toBe(`${API_BASE}/patient-profile/metrics`);
  });

  it('getProfileSourceDescriptor 只拼一层 /api/v1', async () => {
    const url = await captureUrl(() => getProfileSourceDescriptor());
    expect(url).toBe(`${API_BASE}/patient-profile/source`);
  });

  it('getProfileFhirTransport 只拼一层 /api/v1', async () => {
    const url = await captureUrl(() => getProfileFhirTransport());
    expect(url).toBe(`${API_BASE}/patient-profile/transport`);
  });

  it('任何读端点都不得出现 /api/v1/api/v1 双前缀', async () => {
    const calls = [
      () => getPatientProfile('p-2'),
      () => getProfileContract(),
      () => getProfileReadMetrics(),
      () => getProfileSourceDescriptor(),
      () => getProfileFhirTransport(),
    ];
    for (const call of calls) {
      await call().catch(() => undefined);
    }
    expect(capturedUrls).toHaveLength(calls.length);
    for (const url of capturedUrls) {
      expect(url).not.toContain(`${API_BASE}${API_BASE}`);
      expect(url.startsWith(`${API_BASE}/patient-profile/`)).toBe(true);
    }
  });
});
