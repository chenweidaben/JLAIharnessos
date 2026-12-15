/**
 * 健康画像域 · FHIR 传输层真 socket 端到端测试（loopback `node:http` stub，**零真实出网**）
 *
 * 口径与证明方式（每条都有断言，不是注释承诺）：
 *  - 所有 HTTP 连接都打到进程内 `node:http` stub：`server.listen(0, '127.0.0.1')` 取随机端口，
 *    再从 `server.address().port` 拼出 origin；不使用任何外部主机名 / IP；
 *  - 全局 fetch 探针记录每一次出站请求的 URL 与 host；文件级 `afterAll` 汇总断言：
 *    `externalRequests = 0`（host 不属于 127.0.0.1 / localhost / ::1 的计数为 0），
 *    且探针记录数与 stub 侧 `requestsReceived` 总数一一相等（每条出站都命中了 loopback stub）；
 *  - 不连数据库、不读取任何 DSN / 凭据环境变量；超时由 stub 真实「挂起不响应」触发，
 *    体积超限由 stub 真实回包触发（声明 content-length 先行判 + 流式累计判两条路径），
 *    不用 mock 定时器、不造假字节流；
 *  - 每个场景同时回答三件事：实际发出几个请求、命中哪个判定码、stub 收到几条及路径/查询串序列；
 *  - 本文件不改任何既有用例 / 断言 / 超时阈值，只追加新用例。
 *
 * 与既有测试的分工：`healthProfileFhirTransport.test.ts` 用 `Bun.serve` 覆盖判定层；
 * 本文件用 `node:http` 真实 socket 字节流打通 `FhirGatewayHealthProfileSource` →
 * `createFetchFhirTransport` → 全局 `fetch` → loopback stub 整条路径。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';

import {
  classifyProfileReadFailure,
  HealthProfileSourceError,
  type HealthProfileSourceErrorCode,
} from '../../src/bff/agents/healthProfileSource';
import {
  createFetchFhirTransport,
  FHIR_HTTP_MAX_BODY_BYTES,
  type FhirHttpTransport,
} from '../../src/bff/agents/healthProfileFhirTransport';
import { FhirGatewayHealthProfileSource } from '../../src/bff/agents/healthProfileSourcePort';
import {
  breakerHealthProfileSourcePort,
  isProfileReadBreakerOpenError,
  ProfileReadBreaker,
  type ProfileReadBreakerOpenError,
} from '../../src/bff/agents/healthProfileReadBreaker';

const AS_OF = '2026-12-13T12:00:00.000Z';
const TOKEN = 'loopback-probe-token-0123456789';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** 出站探针：每一次 fetch 的目标 URL 与 host（证明只打 loopback） */
const outbound: { readonly url: string; readonly host: string }[] = [];
/** 全部 stub 侧收到的请求路径（与 outbound 对账用） */
const allStubPaths: string[] = [];

interface StubRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
}

type StubHandler = (req: IncomingMessage, res: ServerResponse, url: URL) => void | Promise<void>;

interface LoopbackStub {
  readonly origin: string;
  readonly requestsReceived: readonly StubRequest[];
  setHandler(handler: StubHandler): void;
  stop(): Promise<void>;
}

function fhirBundle(
  res: ServerResponse,
  entries: unknown[],
  link?: readonly unknown[],
  extraHeaders: Readonly<Record<string, string>> = {},
): void {
  const body = JSON.stringify({
    resourceType: 'Bundle',
    type: 'collection',
    entry: entries,
    ...(link === undefined ? {} : { link }),
  });
  res.writeHead(200, { 'content-type': 'application/fhir+json; charset=utf-8', ...extraHeaders });
  res.end(body);
}

function statusResponse(
  res: ServerResponse,
  status: number,
  extraHeaders: Readonly<Record<string, string>> = {},
  body = '{}',
): void {
  res.writeHead(status, { 'content-type': 'application/fhir+json; charset=utf-8', ...extraHeaders });
  res.end(body);
}

async function startStub(): Promise<LoopbackStub> {
  const requestsReceived: StubRequest[] = [];
  let handler: StubHandler = (_req, res) => fhirBundle(res, []);
  const sockets = new Set<Socket>();

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const headers: Record<string, string | undefined> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      headers[key.toLowerCase()] = Array.isArray(value) ? value.join(',') : value;
    }
    const record: StubRequest = { method: req.method ?? '', path: `${url.pathname}${url.search}`, headers };
    requestsReceived.push(record);
    allStubPaths.push(record.path);
    Promise.resolve(handler(req, res, url)).catch(() => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('stub handler error');
      }
    });
  });

  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  const origin = `http://127.0.0.1:${port}`;

  return {
    origin,
    requestsReceived,
    setHandler(next) {
      handler = next;
    },
    stop() {
      return new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
    },
  };
}

const stubs: LoopbackStub[] = [];

async function newStub(): Promise<LoopbackStub> {
  const stub = await startStub();
  stubs.push(stub);
  return stub;
}

function makeSource(
  origin: string,
  opts: { timeoutMs?: number; maxPaginationHops?: number; transport?: FhirHttpTransport } = {},
): FhirGatewayHealthProfileSource {
  return new FhirGatewayHealthProfileSource({
    baseUrl: origin,
    token: TOKEN,
    limits: { timeoutMs: opts.timeoutMs ?? 300, maxRows: 500 },
    maxPaginationHops: opts.maxPaginationHops,
    transport: opts.transport,
  });
}

async function expectSourceFailure(promise: Promise<unknown>): Promise<HealthProfileSourceError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(HealthProfileSourceError);
    return error as HealthProfileSourceError;
  }
  throw new Error('预期抛错但成功返回');
}

async function expectAnyFailure(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('预期抛错但成功返回');
}

function fakeClock(start = 1_000_000): { now: () => number; advance: (ms: number) => void } {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
  };
}

const realFetch = globalThis.fetch;

beforeAll(() => {
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    outbound.push({ url: raw, host: new URL(raw).hostname });
    return realFetch(input, init);
  }) as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = realFetch;
  const external = outbound.filter((entry) => !LOOPBACK_HOSTS.has(entry.host));
  // 全文件汇总：零出网 —— 每条出站都指向 loopback stub，探针数与 stub 计数对账相等。
  expect(external.length).toBe(0);
  expect(outbound.length).toBe(allStubPaths.length);
  for (const entry of outbound) expect(LOOPBACK_HOSTS.has(entry.host)).toBe(true);
  console.info(
    `[汇总] outbound=${outbound.length} externalRequests=${external.length} stubReceived=${allStubPaths.length}`,
  );
});

afterEach(async () => {
  while (stubs.length > 0) {
    const stub = stubs.pop();
    await stub?.stop();
  }
});

describe('真 socket · 分页跟随（Bundle.link[rel=next]）', () => {
  it('单页 200 fhir+json：1 次 GET，Accept/Bearer 只在请求头，stub 路径与查询串逐字命中', async () => {
    const stub = await newStub();
    stub.setHandler((_req, res) => fhirBundle(res, [{ resource: { resourceType: 'Observation', id: 'o1' } }]));

    const read = await makeSource(stub.origin).read('p-1', AS_OF);

    expect(read.kind).toBe('fhir-gateway');
    expect((read.bundle.entry as unknown[]).length).toBe(1);
    expect(stub.requestsReceived.length).toBe(1);
    expect(stub.requestsReceived[0]?.method).toBe('GET');
    expect(stub.requestsReceived[0]?.path).toBe(`/Patient/p-1/$everything?asOf=${encodeURIComponent(AS_OF)}`);
    expect(stub.requestsReceived[0]?.headers['accept']).toBe('application/fhir+json');
    expect(stub.requestsReceived[0]?.headers['authorization']).toBe(`Bearer ${TOKEN}`);
    console.info(`[单页成功] 请求数=1 判定码=OK stub 路径=${stub.requestsReceived.map((r) => r.path).join(' | ')}`);
  });

  it('相对 URL next：逐跳跟随两页，entry 合并，请求序列 = 首页 → 相对路径第二页', async () => {
    const stub = await newStub();
    stub.setHandler((_req, res, url) => {
      if (url.searchParams.get('page') === '2') {
        fhirBundle(res, [{ resource: { resourceType: 'Condition', id: 'c2' } }]);
        return;
      }
      fhirBundle(
        res,
        [{ resource: { resourceType: 'Observation', id: 'o1' } }],
        [{ relation: 'next', url: '/Patient/p-1/$everything?asOf=x&page=2' }],
      );
    });

    const read = await makeSource(stub.origin).read('p-1', AS_OF);

    expect((read.bundle.entry as unknown[]).length).toBe(2);
    expect(stub.requestsReceived.length).toBe(2);
    expect(stub.requestsReceived.map((r) => r.path)).toEqual([
      `/Patient/p-1/$everything?asOf=${encodeURIComponent(AS_OF)}`,
      '/Patient/p-1/$everything?asOf=x&page=2',
    ]);
    console.info(`[相对 URL 分页] 请求数=2 判定码=OK stub 路径=${stub.requestsReceived.map((r) => r.path).join(' | ')}`);
  });

  it('绝对 URL next：同 origin 绝对地址被跟随，两页合并', async () => {
    const stub = await newStub();
    stub.setHandler((_req, res, url) => {
      if (url.searchParams.get('page') === '2') {
        fhirBundle(res, [{ resource: { resourceType: 'Condition', id: 'c2' } }]);
        return;
      }
      fhirBundle(
        res,
        [{ resource: { resourceType: 'Observation', id: 'o1' } }],
        [{ relation: 'next', url: `${stub.origin}/Patient/p-1/$everything?asOf=x&page=2` }],
      );
    });

    const read = await makeSource(stub.origin).read('p-1', AS_OF);

    expect((read.bundle.entry as unknown[]).length).toBe(2);
    expect(stub.requestsReceived.length).toBe(2);
    expect(stub.requestsReceived.map((r) => r.path)).toEqual([
      `/Patient/p-1/$everything?asOf=${encodeURIComponent(AS_OF)}`,
      '/Patient/p-1/$everything?asOf=x&page=2',
    ]);
    console.info(`[绝对 URL 分页] 请求数=2 判定码=OK stub 路径=${stub.requestsReceived.map((r) => r.path).join(' | ')}`);
  });

  it('跳数上限截断：超过 maxPaginationHops 即判 TRUNCATED，请求有上界（首页 + 1 跳 = 2 次）', async () => {
    const stub = await newStub();
    stub.setHandler((_req, res, url) => {
      const pageNo = Number(url.searchParams.get('page') ?? '1');
      fhirBundle(
        res,
        [{ resource: { resourceType: 'Observation', id: `o${pageNo}` } }],
        [{ relation: 'next', url: `${stub.origin}/Patient/p-1/$everything?asOf=x&page=${pageNo + 1}` }],
      );
    });

    const error = await expectSourceFailure(makeSource(stub.origin, { maxPaginationHops: 1 }).read('p-1', AS_OF));

    expect(error.code).toBe('PROFILE_READ_LIMIT_EXCEEDED');
    expect(classifyProfileReadFailure(error)).toMatchObject({ reason: 'TRUNCATED', httpStatus: 500 });
    expect(stub.requestsReceived.length).toBe(2);
    console.info(
      `[跳数上限] 请求数=${stub.requestsReceived.length} 判定码=${error.code} stub 路径=${stub.requestsReceived.map((r) => r.path).join(' | ')}`,
    );
  });

  it('循环检测 A→B→A：第二页指回逐字相同的首页即拒，请求计数有上界（2 次，不无限翻页）', async () => {
    const stub = await newStub();
    const homePath = `/Patient/p-1/$everything?asOf=${encodeURIComponent(AS_OF)}`;
    stub.setHandler((_req, res, url) => {
      if (url.searchParams.get('page') === '2') {
        // 指回与首页 visited 集合中逐字相同的 URL（完整字符串判重口径）
        fhirBundle(
          res,
          [{ resource: { resourceType: 'Condition', id: 'c2' } }],
          [{ relation: 'next', url: `${stub.origin}${homePath}` }],
        );
        return;
      }
      fhirBundle(
        res,
        [{ resource: { resourceType: 'Observation', id: 'o1' } }],
        [{ relation: 'next', url: `${stub.origin}/Patient/p-1/$everything?asOf=x&page=2` }],
      );
    });

    const error = await expectSourceFailure(makeSource(stub.origin).read('p-1', AS_OF));

    expect(error.code).toBe('PROFILE_READ_QUERY');
    expect(String(error)).toContain('循环');
    expect(stub.requestsReceived.length).toBe(2);
    console.info(
      `[循环检测 A→B→A] 请求数=${stub.requestsReceived.length} 判定码=${error.code} stub 路径=${stub.requestsReceived.map((r) => r.path).join(' | ')}`,
    );
  });
});

describe('真 socket · 状态码错误映射（401 / 403 / 429 / 500）', () => {
  const CASES: readonly {
    readonly status: number;
    readonly code: HealthProfileSourceErrorCode;
    readonly retryAfter?: string;
    readonly expectReason: 'CONNECTION' | 'QUERY';
  }[] = [
    { status: 401, code: 'SOURCE_NOT_CONFIGURED', expectReason: 'CONNECTION' },
    { status: 403, code: 'SOURCE_NOT_CONFIGURED', expectReason: 'CONNECTION' },
    { status: 429, code: 'PROFILE_READ_CONNECTION', retryAfter: '3', expectReason: 'CONNECTION' },
    { status: 500, code: 'PROFILE_READ_CONNECTION', expectReason: 'CONNECTION' },
  ];

  for (const testCase of CASES) {
    it(`HTTP ${testCase.status} → ${testCase.code}：stub 仅收到 1 次请求`, async () => {
      const stub = await newStub();
      stub.setHandler((_req, res) =>
        statusResponse(
          res,
          testCase.status,
          testCase.retryAfter === undefined ? {} : { 'retry-after': testCase.retryAfter },
        ),
      );

      const error = await expectSourceFailure(makeSource(stub.origin).read('p-1', AS_OF));

      expect(error.code).toBe(testCase.code);
      const failure = classifyProfileReadFailure(error);
      expect(failure.reason).toBe(testCase.expectReason);
      expect(String(error)).toContain(`HTTP ${testCase.status}`);
      expect(String(error)).not.toContain(TOKEN);
      if (testCase.retryAfter !== undefined) expect(String(error)).toContain('Retry-After 3s');
      expect(stub.requestsReceived.length).toBe(1);
      console.info(
        `[HTTP ${testCase.status}] 请求数=1 判定码=${error.code} stub 路径=${stub.requestsReceived.map((r) => r.path).join(' | ')}`,
      );
    });
  }
});

describe('真 socket · 熔断与冷却（连续失败后是否停止发请求）', () => {
  it('连续 2 次 500（可用性失败）→ 熔断打开；冷却期内零新请求；冷却结束半开探测恰好 1 次；探测失败重开后再拒', async () => {
    const stub = await newStub();
    stub.setHandler((_req, res) => statusResponse(res, 500));
    const clock = fakeClock();
    const breaker = new ProfileReadBreaker({ enabled: true, failureThreshold: 2, cooldownMs: 60_000 }, clock.now);
    const port = breakerHealthProfileSourcePort(makeSource(stub.origin), breaker);

    const e1 = await expectSourceFailure(port.read('p-1', AS_OF));
    expect(e1.code).toBe('PROFILE_READ_CONNECTION');
    expect(stub.requestsReceived.length).toBe(1);

    const e2 = await expectSourceFailure(port.read('p-1', AS_OF));
    expect(e2.code).toBe('PROFILE_READ_CONNECTION');
    expect(stub.requestsReceived.length).toBe(2);
    expect(breaker.snapshot().state).toBe('open');

    // 冷却期内：熔断器直接拒绝，不再向 stub 发请求（请求数保持 2）
    const e3 = await expectAnyFailure(port.read('p-1', AS_OF));
    expect(isProfileReadBreakerOpenError(e3)).toBe(true);
    expect((e3 as ProfileReadBreakerOpenError).code).toBe('PROFILE_READ_BREAKER_OPEN');
    expect(stub.requestsReceived.length).toBe(2);

    // 冷却结束：半开探测恰好 1 次；探测仍 500 → 重新打开
    clock.advance(60_001);
    const e4 = await expectSourceFailure(port.read('p-1', AS_OF));
    expect(e4.code).toBe('PROFILE_READ_CONNECTION');
    expect(stub.requestsReceived.length).toBe(3);
    expect(breaker.snapshot().state).toBe('open');

    // 重开后再次拒绝，零新请求（请求数保持 3）
    const e5 = await expectAnyFailure(port.read('p-1', AS_OF));
    expect(isProfileReadBreakerOpenError(e5)).toBe(true);
    expect(stub.requestsReceived.length).toBe(3);

    console.info(
      `[熔断冷却] stub 累计请求=${stub.requestsReceived.length} 状态序列=失败,失败,拒绝,探测,拒绝`,
    );
  });

  it('QUERY 类失败（text/html 错误页）不计入连续失败：两次后熔断器仍 closed，第三次放行打到 stub', async () => {
    const stub = await newStub();
    stub.setHandler((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html>gateway error</html>');
    });
    const breaker = new ProfileReadBreaker({ enabled: true, failureThreshold: 2, cooldownMs: 60_000 }, fakeClock().now);
    const port = breakerHealthProfileSourcePort(makeSource(stub.origin), breaker);

    const q1 = await expectSourceFailure(port.read('p-1', AS_OF));
    expect(q1.code).toBe('PROFILE_READ_QUERY');
    const q2 = await expectSourceFailure(port.read('p-1', AS_OF));
    expect(q2.code).toBe('PROFILE_READ_QUERY');
    expect(breaker.snapshot().consecutiveFailures).toBe(0);
    expect(breaker.snapshot().state).toBe('closed');

    stub.setHandler((_req, res) => fhirBundle(res, []));
    const read = await port.read('p-1', AS_OF);
    expect(read.kind).toBe('fhir-gateway');
    expect(stub.requestsReceived.length).toBe(3);
    console.info(`[QUERY 不计熔断] stub 累计请求=${stub.requestsReceived.length} 熔断状态=${breaker.snapshot().state}`);
  });
});

describe('真 socket · 超时与响应体体积上限', () => {
  it('超时：stub 故意挂起不响应，到 timeoutMs 阈值判 TIMEOUT/503，stub 仅收到 1 次请求', async () => {
    const stub = await newStub();
    // 故意不调用 res.end / res.write：连接保持挂起，由 AbortController 在超时阈值中止。
    stub.setHandler(() => undefined);
    const source = makeSource(stub.origin, { timeoutMs: 120 });

    const started = Date.now();
    const error = await expectSourceFailure(source.read('p-1', AS_OF));

    expect(error.code).toBe('PROFILE_READ_TIMEOUT');
    expect(classifyProfileReadFailure(error)).toMatchObject({ reason: 'TIMEOUT', httpStatus: 503 });
    expect(stub.requestsReceived.length).toBe(1);
    expect(Date.now() - started).toBeGreaterThanOrEqual(80);
    expect(String(error)).not.toContain(TOKEN);
    console.info(`[超时] 请求数=1 判定码=${error.code} 等待=${Date.now() - started}ms`);
  });

  it('体积上限（声明 content-length 先行判）：真实回包字节数超注入上限即中止，判 TRUNCATED，stub 仅 1 次请求', async () => {
    const stub = await newStub();
    // bun fetch 会按真实 body 重算 content-length：body 与声明长度必须一致，避免 socket 长度错配被中断。
    const body = 'x'.repeat(257);
    stub.setHandler((_req, res) => {
      res.writeHead(200, {
        'content-type': 'application/fhir+json; charset=utf-8',
        'content-length': String(body.length),
      });
      res.end(body);
    });
    const transport = createFetchFhirTransport({ maxBodyBytes: 256 });

    const error = await expectSourceFailure(makeSource(stub.origin, { transport }).read('p-1', AS_OF));

    expect(error.code).toBe('PROFILE_READ_LIMIT_EXCEEDED');
    expect(String(error)).toContain('256');
    expect(stub.requestsReceived.length).toBe(1);
    console.info(`[体积-声明长度] 请求数=1 判定码=${error.code} 上限=256B 回包=${body.length}B`);
  });

  it('体积上限（流式累计判，注入小上限）：无 content-length 分块回包，累计超上限即取消读取，判 TRUNCATED', async () => {
    const stub = await newStub();
    const chunk = Buffer.alloc(1024, 120);
    stub.setHandler((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/fhir+json; charset=utf-8' });
      for (let i = 0; i < 8; i += 1) res.write(chunk);
      res.end();
    });
    const transport = createFetchFhirTransport({ maxBodyBytes: 2048 });

    const error = await expectSourceFailure(makeSource(stub.origin, { transport }).read('p-1', AS_OF));

    expect(error.code).toBe('PROFILE_READ_LIMIT_EXCEEDED');
    expect(stub.requestsReceived.length).toBe(1);
    console.info(`[体积-流式累计] 请求数=1 判定码=${error.code} 流式块=8×1024B`);
  });

  it('体积上限（默认 8MiB 阈值，stub 流式真实回包超限）：累计超过 8MiB 即中止读取，判 TRUNCATED', async () => {
    expect(FHIR_HTTP_MAX_BODY_BYTES).toBe(8 * 1024 * 1024);
    const stub = await newStub();
    const chunk = Buffer.alloc(64 * 1024, 120);
    stub.setHandler((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/fhir+json; charset=utf-8' });
      // 129 × 64KiB = 8,454,912 字节 > 8,388,608（8MiB），由真实字节流累计触发判定。
      for (let i = 0; i < 129; i += 1) res.write(chunk);
      res.end();
    });

    const error = await expectSourceFailure(makeSource(stub.origin).read('p-1', AS_OF));

    expect(error.code).toBe('PROFILE_READ_LIMIT_EXCEEDED');
    expect(String(error)).toContain(String(FHIR_HTTP_MAX_BODY_BYTES));
    expect(stub.requestsReceived.length).toBe(1);
    console.info(`[体积-8MiB 流式] 请求数=1 判定码=${error.code} 回包=129×64KiB 上限=${FHIR_HTTP_MAX_BODY_BYTES}B`);
  });
});

describe('真 socket · Bundle 形状与内容类型异常', () => {
  it('缺 resourceType：不是 FHIR Bundle → QUERY，stub 仅 1 次请求', async () => {
    const stub = await newStub();
    stub.setHandler((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/fhir+json; charset=utf-8' });
      res.end(JSON.stringify({ entry: [] }));
    });

    const error = await expectSourceFailure(makeSource(stub.origin).read('p-1', AS_OF));

    expect(error.code).toBe('PROFILE_READ_QUERY');
    expect(String(error)).toContain('不是 FHIR Bundle');
    expect(stub.requestsReceived.length).toBe(1);
    console.info(`[缺 resourceType] 请求数=1 判定码=${error.code}`);
  });

  it('entry 非数组：实现口径收敛为空条目单页（不抛错），stub 仅 1 次请求', async () => {
    const stub = await newStub();
    stub.setHandler((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/fhir+json; charset=utf-8' });
      res.end(JSON.stringify({ resourceType: 'Bundle', type: 'collection', entry: 'not-an-array' }));
    });

    const read = await makeSource(stub.origin).read('p-1', AS_OF);

    expect((read.bundle.entry as unknown[]).length).toBe(0);
    expect(stub.requestsReceived.length).toBe(1);
    console.info(`[entry 非数组] 请求数=1 判定码=OK(空条目) 实际口径=asEntryList 收敛为空数组`);
  });

  it('next URL 无法解析：URL 构造抛错的脏 next 被当作无分页信号，单页结束，stub 仅 1 次请求', async () => {
    const stub = await newStub();
    stub.setHandler((_req, res) =>
      fhirBundle(res, [], [{ relation: 'next', url: 'http://%zz/' }]),
    );

    const read = await makeSource(stub.origin).read('p-1', AS_OF);

    expect((read.bundle.entry as unknown[]).length).toBe(0);
    expect(stub.requestsReceived.length).toBe(1);
    console.info(`[next 无法解析] 请求数=1 判定码=OK(单页) 脏 next 未跟随`);
  });

  it('bundle 侧多个 next：拒绝跟随（PAGINATION_BUNDLE_MULTIPLE_NEXT），stub 仅 1 次请求', async () => {
    const stub = await newStub();
    stub.setHandler((_req, res) =>
      fhirBundle(
        res,
        [],
        [
          { relation: 'next', url: '/Patient/p-1/$everything?page=2' },
          { relation: 'next', url: '/Patient/p-1/$everything?page=3' },
        ],
      ),
    );

    const error = await expectSourceFailure(makeSource(stub.origin).read('p-1', AS_OF));

    expect(error.code).toBe('PROFILE_READ_QUERY');
    expect(String(error)).toContain('PAGINATION_BUNDLE_MULTIPLE_NEXT');
    expect(stub.requestsReceived.length).toBe(1);
    console.info(`[多个 next] 请求数=1 判定码=${error.code}`);
  });

  it('content-type 为 text/html：非 fhir+json 直接判 QUERY，stub 仅 1 次请求', async () => {
    const stub = await newStub();
    stub.setHandler((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html>gateway error</html>');
    });

    const error = await expectSourceFailure(makeSource(stub.origin).read('p-1', AS_OF));

    expect(error.code).toBe('PROFILE_READ_QUERY');
    expect(String(error)).toContain('application/fhir+json');
    expect(String(error)).toContain('text/html');
    expect(stub.requestsReceived.length).toBe(1);
    console.info(`[text/html] 请求数=1 判定码=${error.code}`);
  });

  it('响应体不是合法 JSON：判 QUERY，stub 仅 1 次请求', async () => {
    const stub = await newStub();
    stub.setHandler((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/fhir+json; charset=utf-8' });
      res.end('not-json{');
    });

    const error = await expectSourceFailure(makeSource(stub.origin).read('p-1', AS_OF));

    expect(error.code).toBe('PROFILE_READ_QUERY');
    expect(String(error)).toContain('不是合法 JSON');
    expect(stub.requestsReceived.length).toBe(1);
    console.info(`[非法 JSON] 请求数=1 判定码=${error.code}`);
  });

  it('HTTP Link 头 next（bundle 无 link 时回退）：跟随两页，请求序列逐跳命中', async () => {
    const stub = await newStub();
    stub.setHandler((_req, res, url) => {
      if (url.searchParams.get('page') === '2') {
        fhirBundle(res, [{ resource: { resourceType: 'Condition', id: 'c2' } }]);
        return;
      }
      fhirBundle(
        res,
        [{ resource: { resourceType: 'Observation', id: 'o1' } }],
        undefined,
        { link: '</Patient/p-1/$everything?asOf=x&page=2>; rel="next"' },
      );
    });

    const read = await makeSource(stub.origin).read('p-1', AS_OF);

    expect((read.bundle.entry as unknown[]).length).toBe(2);
    expect(stub.requestsReceived.length).toBe(2);
    expect(stub.requestsReceived.map((r) => r.path)).toEqual([
      `/Patient/p-1/$everything?asOf=${encodeURIComponent(AS_OF)}`,
      '/Patient/p-1/$everything?asOf=x&page=2',
    ]);
    console.info(`[Link 头分页] 请求数=2 判定码=OK stub 路径=${stub.requestsReceived.map((r) => r.path).join(' | ')}`);
  });
});
