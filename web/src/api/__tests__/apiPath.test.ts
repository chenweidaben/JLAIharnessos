/**
 * S62-C4：版本前缀幂等剥离的**单一实现**回归锁（纯函数层）
 *
 * 背景：同一规则曾存在两份实现（fetch 层 slice / axios 层正则），两套请求层行为可能漂移。
 * 本用例锁定 `web/src/api/apiPath.ts` 的语义契约，两层请求层的记忆化断言在各自测试文件里。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, it } from 'vitest';

import { LEGACY_VERSION_PREFIX, normalizeApiPath } from '@/api/apiPath';

describe('normalizeApiPath：历史前缀剥离', () => {
  it('只有前缀时落根', () => {
    expect(normalizeApiPath(LEGACY_VERSION_PREFIX)).toBe('/');
  });

  it('剥离完整段并保留资源路径', () => {
    expect(normalizeApiPath('/api/v1/patient-profile/report-v2')).toBe('/patient-profile/report-v2');
    expect(normalizeApiPath('/api/v1/patient-profile-v3/report')).toBe('/patient-profile-v3/report');
    expect(normalizeApiPath('/api/v1/a/b/c')).toBe('/a/b/c');
  });

  it('带 query 时只剥前缀，query 原样保留', () => {
    expect(normalizeApiPath('/api/v1/admin/muse-usage?adminId=a1')).toBe('/admin/muse-usage?adminId=a1');
  });
});

describe('normalizeApiPath：不得误伤', () => {
  it('/api/v10 是另一个版本，不剥', () => {
    expect(normalizeApiPath('/api/v10/x')).toBe('/api/v10/x');
  });

  it('/api/v1x 不是完整段，不剥', () => {
    expect(normalizeApiPath('/api/v1x/x')).toBe('/api/v1x/x');
  });

  it('/api/v2 不动', () => {
    expect(normalizeApiPath('/api/v2/x')).toBe('/api/v2/x');
  });

  it('绝对地址与协议相对地址不动', () => {
    expect(normalizeApiPath('https://fhir.example.com/Patient/1')).toBe('https://fhir.example.com/Patient/1');
    expect(normalizeApiPath('http://127.0.0.1:18080/fhir/Patient')).toBe('http://127.0.0.1:18080/fhir/Patient');
    expect(normalizeApiPath('//cdn.example.com/x')).toBe('//cdn.example.com/x');
  });

  it('新口径（只写资源路径）与空串不动', () => {
    expect(normalizeApiPath('/patient-profile/p-1')).toBe('/patient-profile/p-1');
    expect(normalizeApiPath('')).toBe('');
  });
});

describe('normalizeApiPath：幂等', () => {
  it('对任意输入重复调用结果不变（两层请求层都可能在管道中重复触发）', () => {
    const samples = [
      '/api/v1/patient-profile/report-v2',
      '/api/v1',
      '/api/v1/',
      '/patient-profile/p-1',
      '/api/v10/x',
      'https://example.com/a',
      '',
    ];
    for (const s of samples) {
      const once = normalizeApiPath(s);
      expect(normalizeApiPath(once)).toBe(once);
    }
  });
});
