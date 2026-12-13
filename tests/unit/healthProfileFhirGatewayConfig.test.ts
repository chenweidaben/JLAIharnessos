/**
 * S33-C2 配置启动自检（fail-closed）与日志脱敏
 *
 * 断言清单：
 *  1) baseUrl：`https://` 任意主机；`http://` 仅 loopback（127.0.0.1/localhost/::1）；禁 userinfo/查询/片段；
 *     尾斜杠归一且拼接不产生 `//`；
 *  2) token：非空且长度 ≥16（只判长度）；
 *  3) 非法配置：装配工厂抛 `SOURCE_NOT_CONFIGURED`（不装配）、实例 read() 抛同类错（零请求）；
 *  4) 启动结构化日志：令牌只以 `***` 出现，`problems` 不含明文，日志/错误 detail 无令牌子串。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, it } from 'bun:test';

import { HealthProfileSourceError } from '../../src/bff/agents/healthProfileSource';
import {
  checkFhirGatewayConfig,
  describeFhirGatewayStartup,
  FHIR_GATEWAY_CONFIG_PROBLEMS,
  FHIR_GATEWAY_TOKEN_MIN_LENGTH,
  FhirGatewayHealthProfileSource,
  logFhirGatewayStartup,
  resolveHealthProfileSourcePort,
} from '../../src/bff/agents/healthProfileSourcePort';
import type { FhirHttpRequest, FhirHttpResponse } from '../../src/bff/agents/healthProfileFhirTransport';

const TOKEN = 'token-0123456789abcdef'; // 20 字符，仅用于长度判定
const LIMITS = { timeoutMs: 1000, maxRows: 500 };

class CountingTransport {
  calls = 0;

  async get(_request: FhirHttpRequest): Promise<FhirHttpResponse> {
    this.calls += 1;
    return {
      status: 200,
      contentType: 'application/fhir+json',
      bodyText: JSON.stringify({ resourceType: 'Bundle', type: 'collection', entry: [] }),
      retryAfterMs: null,
      finalUrl: 'http://127.0.0.1:1/x',
    };
  }
}

function tryCatch(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error('预期抛错但成功返回');
}

describe('S33-C2 配置自检 · baseUrl 规则', () => {
  it('合法：https 任意主机 / loopback http（127.0.0.1・localhost・::1），尾斜杠归一且无双斜杠', () => {
    expect(checkFhirGatewayConfig('https://fhir.example.internal/r4/', TOKEN)).toMatchObject({
      ok: true,
      baseUrl: 'https://fhir.example.internal/r4',
      problems: [],
    });
    expect(checkFhirGatewayConfig('http://127.0.0.1:8080/r4///', TOKEN).baseUrl).toBe('http://127.0.0.1:8080/r4');
    expect(checkFhirGatewayConfig('http://localhost:9000', TOKEN).ok).toBe(true);
    expect(checkFhirGatewayConfig('http://[::1]:9000/r4', TOKEN).ok).toBe(true);
    // 拼接不产生双斜杠：归一后基址 + 路径（协议自身的 `//` 不算）
    const normalized = checkFhirGatewayConfig('https://fhir.example.internal/r4/', TOKEN).baseUrl;
    expect(`${normalized}/Patient/p-1/$everything`.replace(/^https:\/\//, '')).not.toContain('//');
    expect(normalized.endsWith('/')).toBe(false);
  });

  it('非法：明文 http 非 loopback / userinfo / 查询串 / 片段 / 双斜杠 / 不可解析 → 各自问题码', () => {
    const cases: { base: string; problem: (typeof FHIR_GATEWAY_CONFIG_PROBLEMS)[keyof typeof FHIR_GATEWAY_CONFIG_PROBLEMS] }[] = [
      { base: 'http://fhir.example.internal/r4', problem: FHIR_GATEWAY_CONFIG_PROBLEMS.scheme },
      { base: 'https://user:pass@fhir.example.internal/r4', problem: FHIR_GATEWAY_CONFIG_PROBLEMS.userinfo },
      { base: 'https://fhir.example.internal/r4?token=leak', problem: FHIR_GATEWAY_CONFIG_PROBLEMS.query },
      { base: 'https://fhir.example.internal/r4#frag', problem: FHIR_GATEWAY_CONFIG_PROBLEMS.fragment },
      { base: 'https://fhir.example.internal//r4', problem: FHIR_GATEWAY_CONFIG_PROBLEMS.doubleSlash },
      { base: 'not a url', problem: FHIR_GATEWAY_CONFIG_PROBLEMS.baseUnparsable },
      { base: '', problem: FHIR_GATEWAY_CONFIG_PROBLEMS.baseMissing },
    ];
    for (const testCase of cases) {
      const check = checkFhirGatewayConfig(testCase.base, TOKEN);
      expect(check.ok).toBe(false);
      expect(check.problems).toContain(testCase.problem);
      expect(check.baseUrl).toBe('');
      // 问题码不得回显凭据
      expect(check.problems.join(' ')).not.toContain('leak');
    }
  });

  it('令牌只判长度：15 字符失败、16 字符通过、空/空白失败（内容不参与判定）', () => {
    expect(FHIR_GATEWAY_TOKEN_MIN_LENGTH).toBe(16);
    const base = 'https://fhir.example.internal/r4';
    expect(checkFhirGatewayConfig(base, 'x'.repeat(15)).problems).toEqual([FHIR_GATEWAY_CONFIG_PROBLEMS.tokenTooShort]);
    expect(checkFhirGatewayConfig(base, 'x'.repeat(16)).ok).toBe(true);
    expect(checkFhirGatewayConfig(base, '').problems).toEqual([FHIR_GATEWAY_CONFIG_PROBLEMS.tokenMissing]);
    expect(checkFhirGatewayConfig(base, '   ').problems).toEqual([FHIR_GATEWAY_CONFIG_PROBLEMS.tokenMissing]);
  });
});

describe('S33-C2 非法配置 fail-closed：不装配、不请求', () => {
  it('装配工厂：非法 env 抛 SOURCE_NOT_CONFIGURED，且错误消息无令牌明文', () => {
    const secret = 'short-secret-01'; // 14 字符，故意过短
    const caught = tryCatch(() =>
      resolveHealthProfileSourcePort({
        kind: 'fhir-gateway',
        fhirBaseUrl: 'http://fhir.example.internal/r4',
        fhirToken: secret,
      }),
    );
    expect(caught).toBeInstanceOf(HealthProfileSourceError);
    expect((caught as HealthProfileSourceError).code).toBe('SOURCE_NOT_CONFIGURED');
    expect(String(caught)).toContain(FHIR_GATEWAY_CONFIG_PROBLEMS.scheme);
    expect(String(caught)).toContain(FHIR_GATEWAY_CONFIG_PROBLEMS.tokenTooShort);
    expect(String(caught)).not.toContain(secret);
  });

  it('装配工厂：完全未配置也 fail-closed（不隐式装配未配置端口）', () => {
    const caught = tryCatch(() =>
      resolveHealthProfileSourcePort({ kind: 'fhir-gateway', fhirBaseUrl: null, fhirToken: null }),
    );
    expect((caught as HealthProfileSourceError).code).toBe('SOURCE_NOT_CONFIGURED');
    expect(String(caught)).toContain(FHIR_GATEWAY_CONFIG_PROBLEMS.baseMissing);
    expect(String(caught)).toContain(FHIR_GATEWAY_CONFIG_PROBLEMS.tokenMissing);
  });

  it('装配工厂：合法配置返回已装配端口（configured=true，基址已归一）', () => {
    const port = resolveHealthProfileSourcePort({
      kind: 'fhir-gateway',
      fhirBaseUrl: 'https://fhir.example.internal/r4/',
      fhirToken: TOKEN,
      limits: LIMITS,
    });
    expect(port.descriptor).toMatchObject({ kind: 'fhir-gateway', configured: true, transport: 'http-fhir' });
    const gateway = port as FhirGatewayHealthProfileSource;
    expect(gateway.buildRequestPlan('p-1', '2026-12-13T12:00:00.000Z').url).toBe(
      'https://fhir.example.internal/r4/Patient/p-1/$everything?asOf=2026-12-13T12%3A00%3A00.000Z',
    );
  });

  it('实例层：非法配置 read() 抛 SOURCE_NOT_CONFIGURED 且零请求（注入传输计数为 0）', async () => {
    const transport = new CountingTransport();
    const cases: { baseUrl: string; token: string }[] = [
      { baseUrl: 'http://fhir.example.internal/r4', token: TOKEN },
      { baseUrl: 'https://user:pass@fhir.example.internal/r4', token: TOKEN },
      { baseUrl: 'https://fhir.example.internal/r4?x=1', token: TOKEN },
      { baseUrl: 'https://fhir.example.internal/r4', token: 'q1w2e3r4' },
    ];
    for (const testCase of cases) {
      const source = new FhirGatewayHealthProfileSource({ ...testCase, limits: LIMITS, transport });
      expect(source.descriptor.configured).toBe(false);
      let caught: unknown;
      try {
        await source.read('p-1', '2026-12-13T12:00:00.000Z');
      } catch (err) {
        caught = err;
      }
      expect((caught as HealthProfileSourceError).code).toBe('SOURCE_NOT_CONFIGURED');
      expect(String(caught)).not.toContain(testCase.token);
    }
    expect(transport.calls).toBe(0);
  });
});

describe('S33-C2 启动结构化日志：令牌只以 *** 出现', () => {
  it('describeFhirGatewayStartup：configured=true、baseUrl 归一、tokenMasked=***，序列化不含令牌', () => {
    const entry = describeFhirGatewayStartup({
      baseUrl: 'https://fhir.example.internal/r4/',
      token: TOKEN,
      limits: LIMITS,
    });
    expect(entry).toMatchObject({
      event: 'health_profile_fhir_gateway_startup',
      configured: true,
      baseUrl: 'https://fhir.example.internal/r4',
      tokenMasked: '***',
      timeoutMs: LIMITS.timeoutMs,
      maxRows: LIMITS.maxRows,
      problems: [],
    });
    expect(JSON.stringify(entry)).not.toContain(TOKEN);
    expect(JSON.stringify(entry)).not.toContain(TOKEN.slice(0, 8));
  });

  it('非法配置的启动日志：problems 可读、仍无令牌；logFhirGatewayStartup 只输出一行 JSON', () => {
    const lines: string[] = [];
    const entry = logFhirGatewayStartup(
      { baseUrl: 'http://fhir.example.internal/r4?token=leak', token: 'q1w2e3r4', limits: LIMITS },
      (line) => lines.push(line),
    );
    expect(entry.configured).toBe(false);
    expect(entry.tokenMasked).toBe('***');
    expect(entry.problems).toContain(FHIR_GATEWAY_CONFIG_PROBLEMS.scheme);
    expect(entry.problems).toContain(FHIR_GATEWAY_CONFIG_PROBLEMS.query);
    expect(entry.problems).toContain(FHIR_GATEWAY_CONFIG_PROBLEMS.tokenTooShort);
    expect(lines.length).toBe(1);
    expect(lines[0]).not.toContain('q1w2e3r4');
    expect(lines[0]).not.toContain('leak');
    expect(lines[0]).toContain('***');
  });

  it('未配置启动日志：tokenMasked=null（不假装有令牌），baseUrl=null', () => {
    const entry = describeFhirGatewayStartup({ limits: LIMITS });
    expect(entry).toMatchObject({ configured: false, baseUrl: null, tokenMasked: null });
    expect(entry.problems).toContain(FHIR_GATEWAY_CONFIG_PROBLEMS.baseMissing);
    expect(entry.problems).toContain(FHIR_GATEWAY_CONFIG_PROBLEMS.tokenMissing);
  });
});



