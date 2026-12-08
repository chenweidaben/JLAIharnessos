/**
 * 请求入口守卫单测：请求体上限、/metrics 令牌校验。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { describe, expect, it } from 'bun:test';

import {
  authorizeMetrics,
  checkBodyText,
  checkContentLength,
  DEFAULT_MAX_BODY_BYTES,
  MAX_TRACE_ID_LENGTH,
  resolveMaxBodyBytes,
  sanitizeTraceId,
} from '../../../src/bff/http/requestGuards';

describe('resolveMaxBodyBytes', () => {
  it('缺省回 16 MiB', () => {
    expect(resolveMaxBodyBytes({})).toBe(DEFAULT_MAX_BODY_BYTES);
    expect(resolveMaxBodyBytes({ MAX_BODY_BYTES: '' })).toBe(DEFAULT_MAX_BODY_BYTES);
  });

  it('合法正整数按原值生效', () => {
    expect(resolveMaxBodyBytes({ MAX_BODY_BYTES: '1024' })).toBe(1024);
    expect(resolveMaxBodyBytes({ MAX_BODY_BYTES: ' 2048 ' })).toBe(2048);
  });

  it('非法取值回默认值', () => {
    for (const bad of ['abc', '-1', '0', 'NaN', 'Infinity', '1e', ' ']) {
      expect(resolveMaxBodyBytes({ MAX_BODY_BYTES: bad })).toBe(DEFAULT_MAX_BODY_BYTES);
    }
  });

  it('过小夹取到下限、过大夹取到上限', () => {
    expect(resolveMaxBodyBytes({ MAX_BODY_BYTES: '10' })).toBe(1024);
    expect(resolveMaxBodyBytes({ MAX_BODY_BYTES: String(Number.MAX_SAFE_INTEGER) })).toBe(1024 * 1024 * 1024);
  });
});

describe('checkContentLength / checkBodyText', () => {
  it('Content-Length 缺失或非数字时不拦截（交由读取后复核）', () => {
    expect(checkContentLength(null, 100)).toBe(true);
    expect(checkContentLength('abc', 100)).toBe(true);
    expect(checkContentLength('-5', 100)).toBe(true);
  });

  it('Content-Length 超过上限即拦截，等于上限放行', () => {
    expect(checkContentLength('101', 100)).toBe(false);
    expect(checkContentLength('100', 100)).toBe(true);
    expect(checkContentLength('999999999999', 100)).toBe(false);
  });

  it('读取后按 UTF-8 字节数复核（中文字符占 3 字节）', () => {
    // 4 个汉字 = 12 字节 > 10
    expect(checkBodyText('测试数据', 10)).toBe(false);
    expect(checkBodyText('测试数据', 12)).toBe(true);
    expect(checkBodyText('abcdefghij', 10)).toBe(true);
    expect(checkBodyText('abcdefghijk', 10)).toBe(false);
  });
});

describe('authorizeMetrics', () => {
  const token = 'metrics-secret-0123456789';

  it('未配置令牌：非生产放行，生产拒绝（fail-closed）', () => {
    expect(authorizeMetrics(null, undefined, false)).toBe(true);
    expect(authorizeMetrics(null, undefined, true)).toBe(false);
    expect(authorizeMetrics('Bearer x', '', true)).toBe(false);
    expect(authorizeMetrics(null, '   ', false)).toBe(true);
  });

  it('配置令牌后仅接受完全一致的 Bearer 值', () => {
    expect(authorizeMetrics(`Bearer ${token}`, token, false)).toBe(true);
    expect(authorizeMetrics(`Bearer ${token}`, token, true)).toBe(true);
    expect(authorizeMetrics(`bearer ${token}`, token, false)).toBe(false);
    expect(authorizeMetrics(token, token, false)).toBe(false);
    expect(authorizeMetrics(`Bearer ${token}x`, token, false)).toBe(false);
    expect(authorizeMetrics(`Bearer ${token.slice(0, -1)}`, token, false)).toBe(false);
    expect(authorizeMetrics(null, token, false)).toBe(false);
    expect(authorizeMetrics('', token, false)).toBe(false);
  });

  it('令牌首尾空白在比较前被裁剪，避免部署时换行符导致永久 401', () => {
    expect(authorizeMetrics(`Bearer ${token}`, `${token}\n`, false)).toBe(true);
  });
});

describe('sanitizeTraceId', () => {
  const fallback = () => 'generated';

  it('合法 traceId 原样透传', () => {
    expect(sanitizeTraceId('trc_abc_123', fallback)).toBe('trc_abc_123');
    expect(sanitizeTraceId('  trc_abc_123  ', fallback)).toBe('trc_abc_123');
  });

  it('缺失、空白、超长或含控制字符时回退为服务端生成值', () => {
    expect(sanitizeTraceId(null, fallback)).toBe('generated');
    expect(sanitizeTraceId('', fallback)).toBe('generated');
    expect(sanitizeTraceId('   ', fallback)).toBe('generated');
    expect(sanitizeTraceId('x'.repeat(MAX_TRACE_ID_LENGTH + 1), fallback)).toBe('generated');
    expect(sanitizeTraceId('abc\r\nX-Injected: 1', fallback)).toBe('generated');
    expect(sanitizeTraceId('abc\u0000def', fallback)).toBe('generated');
    expect(sanitizeTraceId('x'.repeat(MAX_TRACE_ID_LENGTH), fallback)).toBe('x'.repeat(MAX_TRACE_ID_LENGTH));
  });
});
