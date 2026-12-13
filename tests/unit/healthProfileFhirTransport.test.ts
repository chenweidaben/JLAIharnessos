/**
 * S32-C1 FHIR 传输层测试：真实 `fetch` + loopback mock server（**零真实出网**）
 *
 * 覆盖的硬约束（每条都是断言，不是注释承诺）：
 *  - 只 GET；请求头带 Accept 与 Bearer（令牌只在请求头出现）；
 *  - 禁止重定向：302 不跟随（第二个 server 命中 0 次）；
 *  - 只接受 `application/fhir+json`（text/html 直接判错）；
 *  - 响应体大小上限（content-length 先行判 + 流式累计判两条路径）；
 *  - 分页 next 跳数上限、循环检测、跨 origin 拒绝；
 *  - 状态码映射补齐（400/401/403/404/408/409/429/5xx）与 429 `Retry-After` 解析；
 *  - 超时（AbortController）→ TIMEOUT/503；
 *  - **任何错误消息都不含 Authorization 令牌**；
 *  - 全部请求只打到 127.0.0.1（全局 fetch 探针记录 host 并断言）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';

import {
  classifyProfileReadFailure,
  HealthProfileSourceError,
  PROFILE_READ_FAILURE_REASONS,
  type HealthProfileSourceErrorCode,
} from '../../src/bff/agents/healthProfileSource';
import {
  createFetchFhirTransport,
  FHIR_HTTP_MAX_PAGINATION_HOPS,
  FHIR_HTTP_STATUS_TO_CODE,
  isSameOrigin,
  mapFhirHttpStatus,
  parseRetryAfter,
  sanitizeUrlForMessage,
} from '../../src/bff/agents/healthProfileFhirTransport';
import { FhirGatewayHealthProfileSource } from '../../src/bff/agents/healthProfileSourcePort';

const AS_OF = '2026-12-13T12:00:00.000Z';
const TOKEN = 'test-token-abc123';
const LIMITS = { timeoutMs: 500, maxRows: 500 };

interface Received {
  method: string;
  path: string;
  authorization: string | null;
  accept: string | null;
}

type Handler = (req: Request, url: URL) => Response | Promise<Response>;

interface MockServer {
  origin: string;
  received: Received[];
  setHandler: (handler: Handler) => void;
  stop: () => void;
}

function startMock(): MockServer {
  const received: Received[] = [];
  let handler: Handler = () => jsonBundle([]);

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      received.push({
        method: req.method,
        path: `${url.pathname}${url.search}`,
        authorization: req.headers.get('authorization'),
        accept: req.headers.get('accept'),
      });
      return handler(req, url);
    },
  });

  return {
    origin: `http://127.0.0.1:${server.port}`,
    received,
    setHandler(next) {
      handler = next;
    },
    stop() {
      server.stop(true);
    },
  };
}

function jsonBundle(entries: unknown[], extra: Record<string, unknown> = {}): Response {
  return new Response(
    JSON.stringify({ resourceType: 'Bundle', type: 'collection', entry: entries, ...extra }),
    { status: 200, headers: { 'content-type': 'application/fhir+json; charset=utf-8' } },
  );
}

function port(base: string, overrides: { maxPaginationHops?: number; timeoutMs?: number } = {}): FhirGatewayHealthProfileSource {
  return new FhirGatewayHealthProfileSource({
    baseUrl: base,
    token: TOKEN,
    limits: { timeoutMs: overrides.timeoutMs ?? LIMITS.timeoutMs, maxRows: LIMITS.maxRows },
    maxPaginationHops: overrides.maxPaginationHops,
  });
}

async function expectFailure(promise: Promise<unknown>): Promise<HealthProfileSourceError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(HealthProfileSourceError);
    return error as HealthProfileSourceError;
  }
  throw new Error('预期抛错但成功返回');
}

const servers: MockServer[] = [];
const realFetch = globalThis.fetch;
const hosts: string[] = [];

beforeAll(() => {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    hosts.push(new URL(raw).hostname);
    return realFetch(input as RequestInfo, init);
  }) as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = realFetch;
});

function mock(): MockServer {
  const server = startMock();
  servers.push(server);
  return server;
}

afterEach(() => {
  for (const server of servers.splice(0)) server.stop();
  hosts.length = 0;
});

describe('S32-C1 传输层 · 正常路径与请求形状', () => {
  it('200 fhir+json：一次 GET、结果包合并、只打 loopback；Accept/Bearer 只在请求头', async () => {
    const server = mock();
    server.setHandler(() =>
      jsonBundle([{ resource: { resourceType: 'Observation', id: 'o1' } }]),
    );
    const read = await port(server.origin).read('p-1', AS_OF);

    expect(read.kind).toBe('fhir-gateway');
    expect((read.bundle.entry as unknown[]).length).toBe(1);
    expect(server.received.length).toBe(1);
    expect(server.received[0].method).toBe('GET');
    expect(server.received[0].path).toBe(`/Patient/p-1/$everything?asOf=${encodeURIComponent(AS_OF)}`);
    expect(server.received[0].accept).toBe('application/fhir+json');
    expect(server.received[0].authorization).toBe(`Bearer ${TOKEN}`);
    expect(hosts.every((host) => host === '127.0.0.1')).toBe(true);
  });

  it('分页：Bundle.link[rel=next] 被跟随，两页 entry 合并（2 次请求，同 origin）', async () => {
    const server = mock();
    let page = 0;
    server.setHandler((_req, url) => {
      page += 1;
      if (url.searchParams.get('page') === '2') {
        return jsonBundle([{ resource: { resourceType: 'Condition', id: 'c2' } }]);
      }
      return jsonBundle([{ resource: { resourceType: 'Observation', id: 'o1' } }], {
        link: [{ relation: 'next', url: `${server.origin}/Patient/p-1/$everything?asOf=x&page=2` }],
      });
    });
    const read = await port(server.origin).read('p-1', AS_OF);
    expect(page).toBe(2);
    expect((read.bundle.entry as unknown[]).length).toBe(2);
    expect(hosts.every((host) => host === '127.0.0.1')).toBe(true);
  });

  it('分页跳数上限：next 链超过上限即判 TRUNCATED（不无限翻页）', async () => {
    const server = mock();
    server.setHandler((_req, url) => {
      const pageNo = Number(url.searchParams.get('page') ?? '0');
      return jsonBundle([{ resource: { resourceType: 'Observation', id: `o${pageNo}` } }], {
        link: [{ relation: 'next', url: `${server.origin}/Patient/p-1/$everything?asOf=x&page=${pageNo + 1}` }],
      });
    });
    const error = await expectFailure(port(server.origin, { maxPaginationHops: 2 }).read('p-1', AS_OF));
    expect(error.code).toBe('PROFILE_READ_LIMIT_EXCEEDED');
    expect(classifyProfileReadFailure(error)).toMatchObject({ reason: 'TRUNCATED', httpStatus: 500 });
    // 首页 + 2 跳 = 3 次请求后停止
    expect(server.received.length).toBe(3);
    expect(FHIR_HTTP_MAX_PAGINATION_HOPS).toBe(3);
  });

  it('分页循环：next 指回已取页 → QUERY，且只请求 1 次就停', async () => {
    const server = mock();
    server.setHandler((_req, url) =>
      jsonBundle([{ resource: { resourceType: 'Observation', id: 'o1' } }], {
        link: [{ relation: 'next', url: `${server.origin}${url.pathname}${url.search}` }],
      }),
    );
    const error = await expectFailure(port(server.origin).read('p-1', AS_OF));
    expect(error.code).toBe('PROFILE_READ_QUERY');
    expect(String(error)).toContain('循环');
    expect(server.received.length).toBe(1);
  });

  it('分页 next 指向其它 origin → 拒绝跟随（第二个 server 命中 0 次）', async () => {
    const server = mock();
    const other = mock();
    other.setHandler(() => jsonBundle([{ resource: { resourceType: 'Observation', id: 'evil' } }]));
    server.setHandler(() =>
      jsonBundle([{ resource: { resourceType: 'Observation', id: 'o1' } }], {
        link: [{ relation: 'next', url: `${other.origin}/Patient/p-1/$everything?asOf=x` }],
      }),
    );
    const error = await expectFailure(port(server.origin).read('p-1', AS_OF));
    expect(error.code).toBe('PROFILE_READ_QUERY');
    expect(String(error)).toContain('其它 origin');
    expect(other.received.length).toBe(0);
  });
});

describe('S32-C1 传输层 · 禁止重定向 / 内容类型 / 体积上限 / 超时', () => {
  it('302 重定向：不跟随（目标 server 0 次），错误分类落在六类之内', async () => {
    const server = mock();
    const target = mock();
    target.setHandler(() => jsonBundle([{ resource: { resourceType: 'Observation', id: 'evil' } }]));
    server.setHandler(() => new Response('', { status: 302, headers: { location: `${target.origin}/x` } }));
    const error = await expectFailure(port(server.origin).read('p-1', AS_OF));
    const failure = classifyProfileReadFailure(error);
    expect(PROFILE_READ_FAILURE_REASONS).toContain(failure.reason);
    expect([500, 503]).toContain(failure.httpStatus);
    expect(target.received.length).toBe(0);
    // 消息里不得带令牌
    expect(String(error)).not.toContain(TOKEN);
  });

  it('content-type 不是 application/fhir+json（text/html 错误页）→ QUERY/500', async () => {
    const server = mock();
    server.setHandler(() => new Response('<html>gateway error</html>', { status: 200, headers: { 'content-type': 'text/html' } }));
    const error = await expectFailure(port(server.origin).read('p-1', AS_OF));
    expect(error.code).toBe('PROFILE_READ_QUERY');
    expect(String(error)).toContain('application/fhir+json');
    expect(String(error)).toContain('text/html');
    expect(String(error)).not.toContain(TOKEN);
  });

  it('响应体超过上限（content-length 先行判）→ TRUNCATED/500', async () => {
    const big = 'x'.repeat(4096);
    const server = mock();
    server.setHandler(() =>
      new Response(JSON.stringify({ resourceType: 'Bundle', entry: [], pad: big }), {
        status: 200,
        headers: { 'content-type': 'application/fhir+json', 'content-length': String(8192) },
      }),
    );
    const transport = createFetchFhirTransport({ maxBodyBytes: 1024 });
    const source = new FhirGatewayHealthProfileSource({
      baseUrl: server.origin,
      token: TOKEN,
      limits: LIMITS,
      transport,
    });
    const error = await expectFailure(source.read('p-1', AS_OF));
    expect(error.code).toBe('PROFILE_READ_LIMIT_EXCEEDED');
    expect(String(error)).toContain('1024');
  });

  it('响应体超过上限（无 content-length 的流式读）→ 读取中止并判 TRUNCATED', async () => {
    const server = mock();
    const chunk = new Uint8Array(1024).fill(120);
    server.setHandler(() => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < 8; i += 1) controller.enqueue(chunk);
          controller.close();
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'application/fhir+json' } });
    });
    const transport = createFetchFhirTransport({ maxBodyBytes: 2048 });
    const source = new FhirGatewayHealthProfileSource({ baseUrl: server.origin, token: TOKEN, limits: LIMITS, transport });
    const error = await expectFailure(source.read('p-1', AS_OF));
    expect(error.code).toBe('PROFILE_READ_LIMIT_EXCEEDED');
  });

  it('超时：mock 延迟超过 timeoutMs → TIMEOUT/503（AbortController 生效）', async () => {
    const server = mock();
    server.setHandler(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
      return jsonBundle([]);
    });
    const error = await expectFailure(port(server.origin, { timeoutMs: 100 }).read('p-1', AS_OF));
    expect(error.code).toBe('PROFILE_READ_TIMEOUT');
    expect(classifyProfileReadFailure(error)).toMatchObject({ reason: 'TIMEOUT', httpStatus: 503 });
    expect(String(error)).not.toContain(TOKEN);
  });
});

describe('S32-C1 传输层 · 状态码映射与 Retry-After', () => {
  const CASES: { status: number; code: HealthProfileSourceErrorCode; retryAfter?: string }[] = [
    { status: 400, code: 'PROFILE_READ_QUERY' },
    { status: 401, code: 'SOURCE_NOT_CONFIGURED' },
    { status: 403, code: 'SOURCE_NOT_CONFIGURED' },
    { status: 404, code: 'PROFILE_READ_QUERY' },
    { status: 409, code: 'PROFILE_READ_QUERY' },
    { status: 408, code: 'PROFILE_READ_TIMEOUT' },
    { status: 429, code: 'PROFILE_READ_CONNECTION', retryAfter: '2' },
    { status: 500, code: 'PROFILE_READ_CONNECTION' },
    { status: 502, code: 'PROFILE_READ_CONNECTION' },
    { status: 503, code: 'PROFILE_READ_CONNECTION' },
    { status: 504, code: 'PROFILE_READ_CONNECTION' },
  ];

  it('逐状态断言：错误码、分类落六类、消息无令牌（429 还带 Retry-After 说明）', async () => {
    for (const testCase of CASES) {
      const server = mock();
      server.setHandler(() =>
        new Response('', {
          status: testCase.status,
          headers: testCase.retryAfter === undefined ? {} : { 'retry-after': testCase.retryAfter },
        }),
      );
      const error = await expectFailure(port(server.origin).read('p-1', AS_OF));
      expect(error.code).toBe(testCase.code);
      const failure = classifyProfileReadFailure(error);
      expect(PROFILE_READ_FAILURE_REASONS).toContain(failure.reason);
      expect(failure.code).toBe(testCase.code);
      expect(String(error)).toContain(`HTTP ${testCase.status}`);
      expect(String(error)).not.toContain(TOKEN);
      if (testCase.retryAfter !== undefined) expect(String(error)).toContain('Retry-After 2s');
      expect(server.received.length).toBe(1);
    }
  });

  it('映射表与传输层同一张表：未登记状态一律 QUERY（不伪造 503）', () => {
    for (const [status, code] of Object.entries(FHIR_HTTP_STATUS_TO_CODE)) {
      expect(mapFhirHttpStatus(Number(status))).toBe(code);
    }
    expect(mapFhirHttpStatus(418)).toBe('PROFILE_READ_QUERY');
    expect(mapFhirHttpStatus(409)).toBe('PROFILE_READ_QUERY');
  });

  it('parseRetryAfter：秒数 / HTTP-date / 非法 / 过去时刻', () => {
    const now = Date.parse('2026-12-14T00:00:00.000Z');
    expect(parseRetryAfter('2', now)).toBe(2000);
    expect(parseRetryAfter('0', now)).toBe(0);
    expect(parseRetryAfter('Wed, 14 Dec 2026 00:00:30 GMT', Date.parse('2026-12-14T00:00:00.000Z'))).toBe(30_000);
    expect(parseRetryAfter('Wed, 14 Dec 2025 00:00:00 GMT', now)).toBe(0);
    expect(parseRetryAfter('soon', now)).toBeNull();
    expect(parseRetryAfter('', now)).toBeNull();
    expect(parseRetryAfter(null, now)).toBeNull();
  });

  it('sanitizeUrlForMessage：去掉 query 与凭据；isSameOrigin 只认同 origin', () => {
    expect(sanitizeUrlForMessage('https://h:p@example.com:8443/x/y?token=secret#f')).toBe('https://example.com:8443/x/y');
    expect(sanitizeUrlForMessage('not a url')).toBe('(unparsable-url)');
    expect(isSameOrigin('http://127.0.0.1:9/a', 'http://127.0.0.1:9/b')).toBe(true);
    expect(isSameOrigin('http://127.0.0.1:10/a', 'http://127.0.0.1:9/b')).toBe(false);
    expect(isSameOrigin('http://evil.example/a', 'http://127.0.0.1:9/b')).toBe(false);
    expect(isSameOrigin('::bad::', 'http://127.0.0.1:9')).toBe(false);
  });

  it('默认不启用：无配置时 descriptor.configured=false，read() 抛 SOURCE_NOT_CONFIGURED 且零请求', async () => {
    const server = mock();
    server.setHandler(() => jsonBundle([]));
    const unconfigured = new FhirGatewayHealthProfileSource({ baseUrl: server.origin, token: null, limits: LIMITS });
    expect(unconfigured.descriptor.configured).toBe(false);
    const error = await expectFailure(unconfigured.read('p-1', AS_OF));
    expect(error.code).toBe('SOURCE_NOT_CONFIGURED');
    expect(server.received.length).toBe(0);
    expect(hosts).toEqual([]);
  });
});
