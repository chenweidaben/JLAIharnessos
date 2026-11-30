/**
 * 健澜科技 jlmedaios - Cookie 只读工具测试
 *
 * 覆盖 src/utils/cookie.ts：名称/值 URL 编解码、多段前缀不误匹配、
 * 段内空格 trim、缺失兜底与 CSRF Token 读取。纯 jsdom 环境，不写敏感会话。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach } from 'vitest';

import { getCookie, getCsrfToken } from '@/utils/cookie';

function clearCookies(): void {
  document.cookie.split(';').forEach((c) => {
    const name = c.split('=')[0].trim();
    if (name) {
      document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
    }
  });
}

beforeEach(() => {
  clearCookies();
});

describe('getCookie - 读取与兜底', () => {
  it('读取已存在的普通值', () => {
    document.cookie = 'theme=light';
    expect(getCookie('theme')).toBe('light');
  });

  it('不存在的名称返回空字符串', () => {
    document.cookie = 'theme=light';
    expect(getCookie('missing')).toBe('');
  });

  it('值经 URL 编码后被解码还原', () => {
    document.cookie = 'greeting=%E4%BD%A0%E5%A5%BD';
    expect(getCookie('greeting')).toBe('你好');
  });

  it('名称含空格时按 encodeURIComponent 匹配', () => {
    document.cookie = 'user%20name=v-123';
    expect(getCookie('user name')).toBe('v-123');
  });

  it('多段 cookie 前缀不误匹配（csrf-token 不命中 csrf-token-extra）', () => {
    document.cookie = 'csrf-token=abc';
    document.cookie = 'csrf-token-extra=xyz';
    expect(getCookie('csrf-token')).toBe('abc');
    expect(getCookie('csrf-token-extra')).toBe('xyz');
  });

  it('段内前后空格被 trim', () => {
    document.cookie = '  lang = zh-CN  ';
    expect(getCookie('lang')).toBe('zh-CN');
  });
});

describe('getCsrfToken - CSRF 双重提交 Cookie', () => {
  it('读取 csrf-token 名称', () => {
    document.cookie = 'csrf-token=csrf-7f3a';
    expect(getCsrfToken()).toBe('csrf-7f3a');
  });

  it('未下发时返回空字符串', () => {
    expect(getCsrfToken()).toBe('');
  });
});
