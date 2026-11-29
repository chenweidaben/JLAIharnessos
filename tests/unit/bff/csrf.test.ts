/**
 * 健澜AI原生医院操作系统OS - BFF CSRF 双重提交 Cookie 校验单测
 *
 * 覆盖 src/bff/middleware/csrf.ts 的确定性判定分支：
 *  - 安全方法（GET/HEAD/OPTIONS）不校验；
 *  - 演示模式跳过 CSRF 校验（Bearer 鉴权天然免疫）；
 *  - 无 Cookie 不校验；
 *  - Cookie 与 X-CSRF-Token 头一致放行，缺失/不一致返回 403；
 *  - issueCsrfToken 输出 32 位十六进制。
 *
 * DEMO_MODE 在用例前后显式复位；零 IO、确定性断言。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'bun:test';

import { issueCsrfToken, verifyCsrf } from '@/bff/middleware/csrf';
import type { Ctx } from '@/bff/types';

function makeCtx(req: Request): Ctx {
  return {
    req,
    params: {},
    query: new URLSearchParams(),
    rawBody: null,
    body: async () => ({}),
    clientIp: null,
    user: null,
    traceId: 'trc_csrf_test',
  } as unknown as Ctx;
}

function req(method: string, headers: Record<string, string> = {}): Request {
  return new Request('http://localhost:8080/api/v1/x', { method, headers });
}

const savedDemoMode = process.env.DEMO_MODE;

afterEach(() => {
  if (savedDemoMode === undefined) delete process.env.DEMO_MODE;
  else process.env.DEMO_MODE = savedDemoMode;
});

describe('verifyCsrf - 安全方法与演示跳过', () => {
  it('GET/HEAD/OPTIONS 不校验，直接放行', () => {
    expect(verifyCsrf(makeCtx(req('GET')))).toBeNull();
    expect(verifyCsrf(makeCtx(req('HEAD')))).toBeNull();
    expect(verifyCsrf(makeCtx(req('OPTIONS')))).toBeNull();
  });

  it('演示模式下写请求跳过 CSRF 校验', () => {
    process.env.DEMO_MODE = '1';
    const ctx = makeCtx(req('POST', { Cookie: 'csrf-token=abc' }));
    expect(verifyCsrf(ctx)).toBeNull();
  });

  it('非演示且无 Cookie：Bearer 鉴权天然免疫，放行', () => {
    delete process.env.DEMO_MODE;
    const ctx = makeCtx(req('POST', { 'x-csrf-token': 'abc' }));
    expect(verifyCsrf(ctx)).toBeNull();
  });
});

describe('verifyCsrf - 双重提交一致性校验', () => {
  it('Cookie 与头一致放行', () => {
    delete process.env.DEMO_MODE;
    const ctx = makeCtx(
      req('POST', { Cookie: 'csrf-token=abc123', 'x-csrf-token': 'abc123' }),
    );
    expect(verifyCsrf(ctx)).toBeNull();
  });

  it('Cookie 与头不一致返回 403', () => {
    delete process.env.DEMO_MODE;
    const ctx = makeCtx(
      req('POST', { Cookie: 'csrf-token=abc', 'x-csrf-token': 'different' }),
    );
    const denied = verifyCsrf(ctx);
    expect(denied).not.toBeNull();
    expect(denied?.status).toBe(403);
  });

  it('有 Cookie 但缺少 CSRF 头返回 403', () => {
    delete process.env.DEMO_MODE;
    const ctx = makeCtx(req('POST', { Cookie: 'csrf-token=abc' }));
    const denied = verifyCsrf(ctx);
    expect(denied).not.toBeNull();
    expect(denied?.status).toBe(403);
  });

  it('有 CSRF 头但 Cookie 中无令牌返回 403', () => {
    delete process.env.DEMO_MODE;
    const ctx = makeCtx(req('POST', { Cookie: 'other=1', 'x-csrf-token': 'abc' }));
    const denied = verifyCsrf(ctx);
    expect(denied).not.toBeNull();
    expect(denied?.status).toBe(403);
  });
});

describe('issueCsrfToken - 令牌格式', () => {
  it('输出 32 位十六进制，两次不同', () => {
    const a = issueCsrfToken();
    const b = issueCsrfToken();
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(b).toMatch(/^[0-9a-f]{32}$/);
    expect(a).not.toBe(b);
  });
});
