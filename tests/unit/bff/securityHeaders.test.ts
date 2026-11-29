/**
 * 健澜AI原生医院操作系统OS - BFF 安全响应头中间件单测
 *
 * 覆盖 src/bff/middleware/securityHeaders.ts `withSecurityHeaders`：
 *  - 未设置的等保/OWASP 安全头补齐；已存在的同名头不覆盖；
 *  - HSTS 仅在 HTTPS=true 或 APP_ENV=prod 时附加；
 *  - 原响应状态码 / 状态文案保留。
 *
 * HTTPS / APP_ENV 在用例前后显式复位；零 IO、确定性断言。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'bun:test';

import { withSecurityHeaders } from '@/bff/middleware/securityHeaders';

const savedHttps = process.env.HTTPS;
const savedAppEnv = process.env.APP_ENV;

afterEach(() => {
  if (savedHttps === undefined) delete process.env.HTTPS;
  else process.env.HTTPS = savedHttps;
  if (savedAppEnv === undefined) delete process.env.APP_ENV;
  else process.env.APP_ENV = savedAppEnv;
});

describe('withSecurityHeaders - 固定安全头补齐', () => {
  it('空响应补齐五项固定安全头', () => {
    const res = withSecurityHeaders(new Response('{}', { status: 200 }));
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('X-Frame-Options')).toBe('DENY');
    expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(res.headers.get('X-XSS-Protection')).toBe('1; mode=block');
    expect(res.headers.get('Content-Security-Policy')).toBe(
      "default-src 'none'; frame-ancestors 'none'",
    );
  });

  it('已存在的同名安全头不被覆盖', () => {
    const original = new Response('{}', {
      status: 200,
      headers: { 'X-Frame-Options': 'SAMEORIGIN' },
    });
    const res = withSecurityHeaders(original);
    expect(res.headers.get('X-Frame-Options')).toBe('SAMEORIGIN');
  });

  it('保留原响应状态码与状态文案', () => {
    const original = new Response('{}', { status: 201, statusText: 'Created' });
    const res = withSecurityHeaders(original);
    expect(res.status).toBe(201);
    expect(res.statusText).toBe('Created');
  });
});

describe('withSecurityHeaders - HSTS 条件附加', () => {
  it('HTTP 开发环境不附加 HSTS', () => {
    delete process.env.HTTPS;
    delete process.env.APP_ENV;
    const res = withSecurityHeaders(new Response('{}', { status: 200 }));
    expect(res.headers.get('Strict-Transport-Security')).toBeNull();
  });

  it('HTTPS=true 时附加 HSTS', () => {
    process.env.HTTPS = 'true';
    delete process.env.APP_ENV;
    const res = withSecurityHeaders(new Response('{}', { status: 200 }));
    expect(res.headers.get('Strict-Transport-Security')).toBe(
      'max-age=31536000; includeSubDomains',
    );
  });

  it('APP_ENV=prod 时附加 HSTS', () => {
    delete process.env.HTTPS;
    process.env.APP_ENV = 'prod';
    const res = withSecurityHeaders(new Response('{}', { status: 200 }));
    expect(res.headers.get('Strict-Transport-Security')).toBe(
      'max-age=31536000; includeSubDomains',
    );
  });
});
