/**
 * S34-C2 FHIR 传输层可观测（三态 + 真实计数 + 零补零反证）
 *
 * 全部请求打 loopback mock（`127.0.0.1`），零真实外发。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { afterAll, beforeEach, describe, expect, it } from 'bun:test';

import { createFetchFhirTransport } from '../../src/bff/agents/healthProfileFhirTransport';
import {
  getFhirTransportReport,
  markFhirTransportAssembled,
  recordFhirTransportFailure,
  recordFhirTransportRequestStarted,
  recordFhirTransportResponse,
  resetFhirTransportMetrics,
} from '../../src/bff/agents/healthProfileFhirTransportMetrics';
import { HealthProfileSourceError } from '../../src/bff/agents/healthProfileSource';

const TOKEN = 'token-0123456789abcdef';

beforeEach(() => {
  resetFhirTransportMetrics();
});

describe('S34-C2 传输计数三态：未装配 / 无样本 / 有样本', () => {
  it('未装配 → available=false + transport-not-assembled + window=null（响应无任何计数键）', () => {
    const report = getFhirTransportReport();
    expect(report).toEqual({
      available: false,
      reason: 'transport-not-assembled',
      window: null,
      breakerOpen: false,
      breakerOpenedAt: null,
      breakerOpenCount: 0,
      breakerHalfOpenSuccess: 0,
      lastOperationOutcomeCode: null,
      evidenceBuckets: null,
    });
    expect(JSON.stringify(report)).not.toContain('requests');
  });

  it('已装配但无样本 → available=false + no-transport-samples + window=null（不补零）', () => {
    markFhirTransportAssembled();
    const report = getFhirTransportReport();
    expect(report).toEqual({
      available: false,
      reason: 'no-transport-samples',
      window: null,
      breakerOpen: false,
      breakerOpenedAt: null,
      breakerOpenCount: 0,
      breakerHalfOpenSuccess: 0,
      lastOperationOutcomeCode: null,
      evidenceBuckets: null,
    });
    expect(JSON.stringify(report)).not.toContain('requests');
  });

  it('有样本 → available=true + 真实计数窗口（0 为实测 0）', () => {
    markFhirTransportAssembled();
    recordFhirTransportRequestStarted(0, '2026-12-14T00:00:00.000Z');
    recordFhirTransportRequestStarted(1, '2026-12-14T00:00:01.000Z');
    recordFhirTransportResponse(200, 128);
    const report = getFhirTransportReport();
    expect(report.available).toBe(true);
    expect(report.reason).toBeNull();
    expect(report.window).toMatchObject({
      requests: 2,
      hops: 1,
      status429: 0,
      status5xx: 0,
      timeouts: 0,
      redirectRejected: 0,
      bodyTooLarge: 0,
      responseBytes: 128,
      lastErrorCode: null,
      lastRequestAt: '2026-12-14T00:00:01.000Z',
    });
  });

  it('reset 回到未装配态（不残留上轮计数）', () => {
    markFhirTransportAssembled();
    recordFhirTransportRequestStarted(0);
    resetFhirTransportMetrics();
    expect(getFhirTransportReport()).toEqual({
      available: false,
      reason: 'transport-not-assembled',
      window: null,
      breakerOpen: false,
      breakerOpenedAt: null,
      breakerOpenCount: 0,
      breakerHalfOpenSuccess: 0,
      lastOperationOutcomeCode: null,
      evidenceBuckets: null,
    });
  });
});

describe('S34-C2 失败分类计数（注入 fetch，零外发）', () => {
  function fakeFetch(status: number, headers: Record<string, string> = {}, body = '{}'): typeof fetch {
    return (async () =>
      new Response(body, {
        status,
        headers: { 'content-type': 'application/fhir+json', ...headers },
      })) as unknown as typeof fetch;
  }

  async function attempt(fetchImpl: typeof fetch, timeoutMs = 2000): Promise<unknown> {
    const transport = createFetchFhirTransport({ fetchImpl });
    try {
      await transport.get({
        method: 'GET',
        url: 'https://fhir.example.internal/r4/Patient/p-1/$everything',
        headers: { authorization: `Bearer ${TOKEN}` },
        timeoutMs,
        hopIndex: 0,
      });
      return null;
    } catch (error) {
      return error;
    }
  }

  it('429 → status429=1，lastErrorCode=PROFILE_READ_CONNECTION', async () => {
    markFhirTransportAssembled();
    await attempt(fakeFetch(429, { 'retry-after': '1' }));
    const report = getFhirTransportReport();
    expect(report.window).toMatchObject({ requests: 1, status429: 1, lastErrorCode: 'PROFILE_READ_CONNECTION' });
  });

  it('500 → status5xx=1；503 → status5xx=2', async () => {
    markFhirTransportAssembled();
    await attempt(fakeFetch(500));
    await attempt(fakeFetch(503));
    expect(getFhirTransportReport().window).toMatchObject({ requests: 2, status5xx: 2, status429: 0 });
  });

  it('3xx 被拒 → redirectRejected=1 且抛 PROFILE_READ_QUERY（响应体不计数）', async () => {
    markFhirTransportAssembled();
    const error = await attempt(fakeFetch(302, { location: 'https://evil.example/' }));
    expect((error as HealthProfileSourceError).code).toBe('PROFILE_READ_QUERY');
    expect(getFhirTransportReport().window).toMatchObject({
      requests: 1,
      redirectRejected: 1,
      responseBytes: 0,
      lastErrorCode: 'PROFILE_READ_QUERY',
    });
  });

  it('超时 → timeouts=1 且抛 PROFILE_READ_TIMEOUT', async () => {
    markFhirTransportAssembled();
    const slowFetch = (async (_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      })) as unknown as typeof fetch;
    const error = await attempt(slowFetch, 60);
    expect((error as HealthProfileSourceError).code).toBe('PROFILE_READ_TIMEOUT');
    expect(getFhirTransportReport().window).toMatchObject({ requests: 1, timeouts: 1, lastErrorCode: 'PROFILE_READ_TIMEOUT' });
  });

  it('响应体超上限 → bodyTooLarge=1 且抛 PROFILE_READ_LIMIT_EXCEEDED', async () => {
    markFhirTransportAssembled();
    const bigFetch = (async () =>
      new Response('x'.repeat(100), {
        status: 200,
        headers: { 'content-type': 'application/fhir+json', 'content-length': '100' },
      })) as unknown as typeof fetch;
    const transport = createFetchFhirTransport({ fetchImpl: bigFetch, maxBodyBytes: 10 });
    const error = await (async () => {
      try {
        await transport.get({
          method: 'GET',
          url: 'https://fhir.example.internal/r4/Patient/p-1/$everything',
          headers: {},
          timeoutMs: 2000,
          hopIndex: 0,
        });
        return null;
      } catch (err) {
        return err;
      }
    })();
    expect((error as HealthProfileSourceError).code).toBe('PROFILE_READ_LIMIT_EXCEEDED');
    expect(getFhirTransportReport().window).toMatchObject({
      requests: 1,
      bodyTooLarge: 1,
      responseBytes: 0,
      lastErrorCode: 'PROFILE_READ_LIMIT_EXCEEDED',
    });
  });

  it('计数不含令牌/URL：整份报告序列化后无令牌、无主机', () => {
    markFhirTransportAssembled();
    recordFhirTransportFailure('connection', 'PROFILE_READ_CONNECTION');
    const text = JSON.stringify(getFhirTransportReport());
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain('fhir.example.internal');
  });
});
