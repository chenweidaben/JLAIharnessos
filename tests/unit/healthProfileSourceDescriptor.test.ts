/**
 * S34-C1 数据源 descriptor（纯函数口径 + 脱敏反证）
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, it } from 'bun:test';

import {
  describeProfileSource,
  originOf,
  type DescribeProfileSourceOptions,
} from '../../src/bff/agents/healthProfileSourceDescriptor';
import { FHIR_GATEWAY_CONFIG_PROBLEMS } from '../../src/bff/agents/healthProfileSourcePort';

const BASE: DescribeProfileSourceOptions = {
  source: null,
  testDatabaseUrl: null,
  envFileText: null,
  fhirBaseUrl: null,
  fhirToken: null,
  env: {},
};

const DB_URL = 'postgres://reader:secretpass@127.0.0.1:5433/jl_s10_it?sslmode=disable#frag';
const TOKEN = 'token-0123456789abcdef';

describe('originOf：只保留 protocol//host:port', () => {
  it('去掉 userinfo / path / query / fragment', () => {
    expect(originOf(DB_URL)).toBe('postgres://127.0.0.1:5433');
    expect(originOf('https://fhir.example.internal/r4?x=1#h')).toBe('https://fhir.example.internal');
    expect(originOf('not a url')).toBeNull();
    expect(originOf('')).toBeNull();
    expect(originOf(null)).toBeNull();
  });
});

describe('describeProfileSource · memory（默认口径）', () => {
  it('默认 memory：configured=true、零 IO、不落护栏、无 baseOrigin', () => {
    const d = describeProfileSource(BASE);
    expect(d).toMatchObject({
      kind: 'memory',
      transport: 'none',
      authMode: 'none',
      configured: true,
      servingReads: true,
      limitsEnforced: false,
      writePolicy: 'read-only',
      baseOrigin: null,
      tokenPresent: false,
      reasonCode: null,
    });
    expect(d.timeoutMs).toBe(3000);
    expect(d.maxRows).toBe(500);
  });

  it('空串等同 memory；护栏取环境值但不放大上限（越界回落默认）', () => {
    expect(describeProfileSource({ ...BASE, source: '  ' }).kind).toBe('memory');
    const d = describeProfileSource({
      ...BASE,
      env: { PROFILE_READ_TIMEOUT_MS: '60000', PROFILE_READ_MAX_ROWS: '50' },
    });
    expect(d.timeoutMs).toBe(3000);
    expect(d.maxRows).toBe(50);
  });
});

describe('describeProfileSource · test-db-readonly', () => {
  it('合法：configured=true、baseOrigin 无凭据/查询/片段、护栏生效', () => {
    const d = describeProfileSource({ ...BASE, source: 'test-db-readonly', testDatabaseUrl: DB_URL });
    expect(d).toMatchObject({
      kind: 'test-db-readonly',
      transport: 'pg-readonly',
      configured: true,
      servingReads: true,
      limitsEnforced: true,
      baseOrigin: 'postgres://127.0.0.1:5433',
      reasonCode: null,
    });
    expect(JSON.stringify(d)).not.toContain('secretpass');
    expect(JSON.stringify(d)).not.toContain('reader');
    expect(JSON.stringify(d)).not.toContain('sslmode');
  });

  it('非法（指向 jlmedaios）→ configured=false + 稳定原因码，不回显连接串', () => {
    const d = describeProfileSource({
      ...BASE,
      source: 'test-db-readonly',
      testDatabaseUrl: 'postgres://postgres:secret@127.0.0.1:5433/jlmedaios',
    });
    expect(d.configured).toBe(false);
    expect(d.servingReads).toBe(false);
    expect(d.baseOrigin).toBeNull();
    expect(d.reasonCode).toBe('FORBIDDEN_DATABASE');
    expect(JSON.stringify(d)).not.toContain('secret');
    expect(JSON.stringify(d)).not.toContain('jlmedaios');
  });

  it('缺失连接串 → TEST_DATABASE_URL_MISSING', () => {
    const d = describeProfileSource({ ...BASE, source: 'test-db-readonly' });
    expect(d.reasonCode).toBe('TEST_DATABASE_URL_MISSING');
  });
});

describe('describeProfileSource · fhir-gateway（未装配，只报配置态）', () => {
  it('合法 https 配置：configured=true、servingReads=false、baseOrigin 只留 origin', () => {
    const d = describeProfileSource({
      ...BASE,
      source: 'fhir-gateway',
      fhirBaseUrl: 'https://user:pass@fhir.example.internal/r4/?q=1#f',
      fhirToken: TOKEN,
    });
    // userinfo 配置本身非法 → 应判未配置，且不泄漏
    expect(d.configured).toBe(false);
    expect(d.reasonCode).toBe(FHIR_GATEWAY_CONFIG_PROBLEMS.userinfo);
    expect(d.baseOrigin).toBeNull();
    expect(JSON.stringify(d)).not.toContain(TOKEN);

    const clean = describeProfileSource({
      ...BASE,
      source: 'fhir-gateway',
      fhirBaseUrl: 'https://fhir.example.internal/r4/',
      fhirToken: TOKEN,
    });
    expect(clean).toMatchObject({
      kind: 'fhir-gateway',
      transport: 'http-fhir',
      authMode: 'bearer-token',
      configured: true,
      servingReads: false,
      tokenPresent: true,
      baseOrigin: 'https://fhir.example.internal',
      reasonCode: null,
    });
    expect(JSON.stringify(clean)).not.toContain(TOKEN);
  });

  it('明文 http 非 loopback → 稳定原因码；loopback http 允许', () => {
    const bad = describeProfileSource({
      ...BASE,
      source: 'fhir-gateway',
      fhirBaseUrl: 'http://fhir.example.internal/r4',
      fhirToken: TOKEN,
    });
    expect(bad.configured).toBe(false);
    expect(bad.reasonCode).toBe(FHIR_GATEWAY_CONFIG_PROBLEMS.scheme);

    const loopback = describeProfileSource({
      ...BASE,
      source: 'fhir-gateway',
      fhirBaseUrl: 'http://127.0.0.1:8080/r4',
      fhirToken: TOKEN,
    });
    expect(loopback.configured).toBe(true);
    expect(loopback.baseOrigin).toBe('http://127.0.0.1:8080');
  });

  it('令牌过短 → tokenTooShort，且 tokenPresent=true 只报布尔', () => {
    const d = describeProfileSource({
      ...BASE,
      source: 'fhir-gateway',
      fhirBaseUrl: 'https://fhir.example.internal/r4',
      fhirToken: 'q1w2e3r4',
    });
    expect(d.configured).toBe(false);
    expect(d.reasonCode).toBe(FHIR_GATEWAY_CONFIG_PROBLEMS.tokenTooShort);
    expect(d.tokenPresent).toBe(true);
    expect(JSON.stringify(d)).not.toContain('q1w2e3r4');
  });

  it('未配置任何字段 → 两个原因码取首个（baseMissing），tokenPresent=false', () => {
    const d = describeProfileSource({ ...BASE, source: 'fhir-gateway' });
    expect(d.reasonCode).toBe(FHIR_GATEWAY_CONFIG_PROBLEMS.baseMissing);
    expect(d.tokenPresent).toBe(false);
  });
});

describe('describeProfileSource · 未知取值', () => {
  it('未知 source → kind=unknown + INVALID_CONNECTION_STRING，不猜测、不回落 memory', () => {
    const d = describeProfileSource({ ...BASE, source: 'fhir' });
    expect(d).toMatchObject({
      kind: 'unknown',
      configured: false,
      servingReads: false,
      baseOrigin: null,
      reasonCode: 'INVALID_CONNECTION_STRING',
    });
  });
});
