import { beforeEach, describe, expect, it } from 'bun:test';

import { createFetchFhirTransport } from '../../src/bff/agents/healthProfileFhirTransport';
import {
  getFhirTransportReport,
  markFhirTransportAssembled,
  resetFhirTransportMetrics,
} from '../../src/bff/agents/healthProfileFhirTransportMetrics';
import { getProfileEvidenceBucketReport } from '../../src/bff/agents/healthProfileEvidenceBuckets';
import type { HealthProfileSourceError } from '../../src/bff/agents/healthProfileSource';

/**
 * r80 / S61-C1 的两处**产品级修正**的单测反证（运行态证据另行在
 * `scripts/ci/profileTransportCountersE2E.ts` 的六场景 E2E 里）：
 *
 *  ① `redirect:'manual'`：Bun 原生 fetch 在 `redirect:'error'` 下对 3xx 直接 reject，
 *     请求到不了 3xx 判错分支，`redirectRejected` 计数器**从未真涨过**（r80 实测红）。
 *     改 manual 后 3xx 以响应形式回来，计数器确定性增长，且**不跟随**（mock 只收 1 次）。
 *  ② **截断守卫**：声明了 `content-length` 却只收到一部分字节时，原先会把半个包当完整响应交出去
 *     （Bun 在某些断流形态下既不 reject 也不报错）。现在判为连接类并记账。
 */

const TOKEN = 'jt-transport-r80-token-do-not-log';

function bigResponse(declared: number, actual: number): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('x'.repeat(actual)));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'application/fhir+json', 'content-length': String(declared) },
  });
}

async function attempt(fetchImpl: typeof fetch, timeoutMs = 2000): Promise<unknown> {
  const transport = createFetchFhirTransport({ fetchImpl });
  try {
    await transport.get({
      method: 'GET',
      url: 'http://127.0.0.1:9/r4/Patient/p-1/$everything',
      headers: { authorization: `Bearer ${TOKEN}` },
      timeoutMs,
      hopIndex: 0,
    });
    return null;
  } catch (error) {
    return error;
  }
}

describe('S61-C1 ① 3xx：manual 模式下计数器确定性增长，且不跟随重定向', () => {
  beforeEach(() => resetFhirTransportMetrics());

  it('302 → redirectRejected=1、lastErrorCode=PROFILE_READ_QUERY、bodyTooLarge/timeouts 不动、桶 exception', async () => {
    markFhirTransportAssembled();
    let calls = 0;
    const redirecting = (async () => {
      calls += 1;
      return new Response('', { status: 302, headers: { location: 'http://127.0.0.1:9/evil' } });
    }) as unknown as typeof fetch;
    const error = await attempt(redirecting);
    expect((error as HealthProfileSourceError).code).toBe('PROFILE_READ_QUERY');
    expect((error as HealthProfileSourceError).message).toContain('重定向');
    // 不跟随：mock 只被调用一次
    expect(calls).toBe(1);
    expect(getFhirTransportReport().window).toMatchObject({
      requests: 1,
      redirectRejected: 1,
      status429: 0,
      status5xx: 0,
      timeouts: 0,
      bodyTooLarge: 0,
      lastErrorCode: 'PROFILE_READ_QUERY',
    });
    expect(getProfileEvidenceBucketReport()?.codes).toEqual({ exception: 1 });
  });

  it('反向：200 正常响应不涨 redirectRejected（不是"凡响应都记重定向"）', async () => {
    markFhirTransportAssembled();
    const bodyText = '{"resourceType":"Bundle","type":"searchset"}';
    const ok = (async () =>
      new Response(bodyText, {
        status: 200,
        headers: { 'content-type': 'application/fhir+json', 'content-length': String(Buffer.byteLength(bodyText)) },
      })) as unknown as typeof fetch;
    const error = await attempt(ok);
    expect(error).toBeNull();
    expect(getFhirTransportReport().window).toMatchObject({ requests: 1, redirectRejected: 0, bodyTooLarge: 0, timeouts: 0 });
  });
});

describe('S61-C1 ② 截断守卫：声明长度 > 实收字节 → 连接类错误并记账', () => {
  beforeEach(() => resetFhirTransportMetrics());

  it('声明 100 / 实收 10 → PROFILE_READ_CONNECTION、timeouts 不涨、桶 transient', async () => {
    markFhirTransportAssembled();
    const truncated = (async () => bigResponse(100, 10)) as unknown as typeof fetch;
    const error = await attempt(truncated);
    expect((error as HealthProfileSourceError).code).toBe('PROFILE_READ_CONNECTION');
    expect((error as HealthProfileSourceError).message).toContain('截断');
    expect(getFhirTransportReport().window).toMatchObject({
      requests: 1,
      timeouts: 0,
      status429: 0,
      status5xx: 0,
      redirectRejected: 0,
      bodyTooLarge: 0,
      lastErrorCode: 'PROFILE_READ_CONNECTION',
    });
    expect(getProfileEvidenceBucketReport()?.codes).toEqual({ transient: 1 });
  });

  it('反向：声明与实收相等 → 不触发截断守卫（成功读取并计字节）', async () => {
    markFhirTransportAssembled();
    const exact = (async () => bigResponse(10, 10)) as unknown as typeof fetch;
    const error = await attempt(exact);
    expect(error).toBeNull();
    expect(getFhirTransportReport().window).toMatchObject({ requests: 1, responseBytes: 10, lastErrorCode: null });
    expect(getProfileEvidenceBucketReport()).toBeNull();
  });

  it('反向：带 content-encoding 时不按长度判（压缩后长度本就不等）', async () => {
    markFhirTransportAssembled();
    const compressed = (async () => {
      const res = bigResponse(100, 10);
      const headers = new Headers(res.headers);
      headers.set('content-encoding', 'gzip');
      return new Response('x'.repeat(10), { status: 200, headers });
    }) as unknown as typeof fetch;
    const error = await attempt(compressed);
    expect(error).toBeNull();
  });
});
