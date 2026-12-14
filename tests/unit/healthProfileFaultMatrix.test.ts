/**
 * S37-C1 故障注入组合矩阵 + S37-C2 熔断 HTTP 语义（HTTP 全栈 + loopback mock，零真实出网）
 *
 * C1 把 S32–S36 的单点测试升级为**组合不变量验证**：并发闸 × 分页 × 超时 × 429/5xx 交叉。
 * 每条用例都同时断言三条不变量仍然成立：
 *   ① 槽位必归还（闸快照 active=0，之后还能读）；② 队列定长（rejected 只增、不排队）；
 *   ③ 计数不串（requests/hops 各记各的，busy 不污染 byReason，熔断不污染 requests）。
 *
 * 矩阵：
 *  1) 分页第 2 页超时 → 结局 TIMEOUT（非 TRUNCATED）、requests=2/hops=1、槽位归还、已收页不泄漏；
 *  2) 闸满 + 上游 429 → 被拒是 BUSY（零请求），随后 429 记 CONNECTION，两类不混；
 *  3) 分页循环 + 超时停止 → next 立即停止、跳数不越 3、循环判错不无限翻；
 *  4) 5xx 连 3 次后回滚 memory → 传输计数不清零，`servingReads` 如实 true→false。
 *
 * S37-C2 熔断：
 *  5) 默认 off 行为不变；开启后 3 次 5xx 打开、冷却期零请求、`/transport` breakerOpen 可见；
 *  6) 冷却结束半开恰好 1 次（并发第二个请求拒绝）、探测成功闭合。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';

import { attachUser, newCtx, requireAuth, requireRole, signJwt } from '../../src/bff/middleware/auth';
import { withErrorHandler } from '../../src/bff/middleware/error';
import { withIdempotency } from '../../src/bff/middleware/idempotency';
import { withSecurityHeaders } from '../../src/bff/middleware/securityHeaders';
import { decideAccess, STAFF_ONLY_ROLES } from '../../src/bff/routing/accessPolicy';
import { buildRouteIndex, matchRoute } from '../../src/bff/routing/routeMatcher';
import { _setHealthProfileSourceForTest, allHealthProfileRoutes } from '../../src/bff/routes/healthProfile';
import { resetProfileReadMetrics, type ProfileReadMetricsReport } from '../../src/bff/agents/profileReadMetrics';
import {
  getFhirTransportReport,
  resetFhirTransportMetrics,
  type FhirTransportReport,
} from '../../src/bff/agents/healthProfileFhirTransportMetrics';
import {
  _resetDefaultProfileReadGateForTest,
  getDefaultProfileReadGate,
  PROFILE_READ_CONCURRENCY_HARD_MAX,
} from '../../src/bff/agents/healthProfileReadConcurrency';
import { _resetDefaultProfileReadBreakerForTest } from '../../src/bff/agents/healthProfileReadBreaker';
import { ErrorCode, fail, json } from '../../src/bff/types';

const index = buildRouteIndex(allHealthProfileRoutes);
const TOKEN_ENV = 'token-s37-0123456789abcdef';
const NOT_FOUND = (traceId: string): Response => json(fail(ErrorCode.NOT_FOUND, '路由不存在：', traceId), 404);

async function dispatch(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const ctx = newCtx(req, {}, url.searchParams, null, '127.0.0.1');
  attachUser(ctx);
  const matched = matchRoute(index, req.method, url.pathname);
  if (matched.kind !== 'hit') return NOT_FOUND(ctx.traceId);
  const { def, params } = matched;
  ctx.params = params;
  const access = decideAccess(def, url.pathname);
  if (access.requiresAuth) {
    const denied = requireAuth(ctx);
    if (denied) return denied;
    if (access.requiresStaffRole) {
      const roleDenied = requireRole(ctx, ...STAFF_ONLY_ROLES);
      if (roleDenied) return roleDenied;
    }
  }
  const wrapped = withErrorHandler((c) => withIdempotency(c, () => def.handle(c)));
  return withSecurityHeaders(await wrapped(ctx));
}

const bearer = signJwt({ sub: 'doc-s37', name: '医生丙', roles: ['doctor'], permissions: ['patient_profile:read'] });

function get(path: string): Promise<Response> {
  return dispatch(
    new Request(`http://127.0.0.1:8080${path}`, { method: 'GET', headers: { authorization: `Bearer ${bearer}` } }),
  );
}

interface Envelope<T> {
  code: number;
  message: string;
  data: T | null;
}

// ---------------------------------------------------------------------------
// loopback mock 网关（按患者引用注入故障；零真实出网）
// ---------------------------------------------------------------------------

interface MockRequest {
  path: string;
  page: string | null;
}

interface MockGateway {
  origin: string;
  requests: MockRequest[];
  stop: () => void;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function bundlePage(entries: unknown[], nextUrl: string | null): Response {
  const body: Record<string, unknown> = { resourceType: 'Bundle', type: 'collection', entry: entries };
  if (nextUrl !== null) body.link = [{ relation: 'next', url: nextUrl }];
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/fhir+json' } });
}

const OK_PAGE = [{ resource: { resourceType: 'Patient', id: 'p-ok' } }];

function startGateway(): MockGateway {
  const requests: MockRequest[] = [];
  let origin = '';
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const page = url.searchParams.get('page');
      requests.push({ path: url.pathname, page });
      const patient = url.pathname.split('/')[2] ?? '';

      if (patient === 'p-page-timeout') {
        if (page === '2') {
          await sleep(400); // 超 PROFILE_READ_TIMEOUT_MS=200，触发 AbortController
          return bundlePage([{ resource: { resourceType: 'Observation', id: 'obs-2' } }], null);
        }
        return bundlePage([{ resource: { resourceType: 'Observation', id: 'obs-1' } }], `${origin}/Patient/p-page-timeout/$everything?asOf=now&page=2`);
      }
      if (patient === 'p-loop') {
        if (page === '2') {
          // next 指回首页（同一 URL 再次出现）→ 端口判「分页循环」
          return bundlePage([{ resource: { resourceType: 'Observation', id: 'obs-loop-2' } }], `${origin}/Patient/p-loop/$everything?asOf=now`);
        }
        return bundlePage([{ resource: { resourceType: 'Observation', id: 'obs-loop-1' } }], `${origin}/Patient/p-loop/$everything?asOf=now&page=2`);
      }
      if (patient === 'p-chain') {
        const nextPage = page === null ? 2 : Number(page) + 1;
        return bundlePage([], `${origin}/Patient/p-chain/$everything?asOf=now&page=${nextPage}`);
      }
      if (patient === 'p-slow-429') {
        await sleep(300);
        return new Response('', { status: 429, headers: { 'retry-after': '1' } });
      }
      if (patient === 'p-5xx') {
        return new Response('upstream unavailable', { status: 503 });
      }
      if (patient === 'p-slow-ok') {
        await sleep(120);
        return bundlePage(OK_PAGE, null);
      }
      return bundlePage(OK_PAGE, null);
    },
  });
  origin = `http://127.0.0.1:${server.port}`;
  return { origin, requests, stop: () => server.stop(true) };
}

const servers: MockGateway[] = [];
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

const MANAGED_ENV = [
  'HEALTH_PROFILE_SOURCE',
  'FHIR_GATEWAY_BASE_URL',
  'FHIR_GATEWAY_TOKEN',
  'PROFILE_READ_TIMEOUT_MS',
  'PROFILE_READ_MAX_CONCURRENCY',
  'PROFILE_READ_BREAKER',
  'PROFILE_READ_BREAKER_FAILURES',
  'PROFILE_READ_BREAKER_COOLDOWN_MS',
] as const;

function resetEnv(): void {
  for (const key of MANAGED_ENV) delete process.env[key];
}

afterEach(() => {
  for (const server of servers.splice(0)) server.stop();
  hosts.length = 0;
  _setHealthProfileSourceForTest(null);
  _resetDefaultProfileReadGateForTest();
  _resetDefaultProfileReadBreakerForTest();
  resetFhirTransportMetrics();
  resetProfileReadMetrics();
  resetEnv();
});

beforeEach(() => {
  _setHealthProfileSourceForTest(null);
  _resetDefaultProfileReadGateForTest();
  _resetDefaultProfileReadBreakerForTest();
  resetFhirTransportMetrics();
  resetProfileReadMetrics();
});

function gateway(): MockGateway {
  const server = startGateway();
  servers.push(server);
  return server;
}

function useGateway(origin: string): void {
  process.env.HEALTH_PROFILE_SOURCE = 'fhir-gateway';
  process.env.FHIR_GATEWAY_BASE_URL = origin;
  process.env.FHIR_GATEWAY_TOKEN = TOKEN_ENV;
}

async function readBody<T>(res: Response): Promise<Envelope<T>> {
  return (await res.json()) as Envelope<T>;
}

async function transport(): Promise<FhirTransportReport> {
  const res = await get('/api/v1/patient-profile/transport');
  expect(res.status).toBe(200);
  return (await readBody<FhirTransportReport>(res)).data as FhirTransportReport;
}

async function metrics(): Promise<ProfileReadMetricsReport> {
  const res = await get('/api/v1/patient-profile/metrics');
  expect(res.status).toBe(200);
  return (await readBody<ProfileReadMetricsReport>(res)).data as ProfileReadMetricsReport;
}

async function source(): Promise<Record<string, unknown>> {
  const res = await get('/api/v1/patient-profile/source');
  expect(res.status).toBe(200);
  return (await readBody<Record<string, unknown>>(res)).data as Record<string, unknown>;
}

function expectGateInvariants(snapshot: ReturnType<ReturnType<typeof getDefaultProfileReadGate>['snapshot']>): void {
  expect(snapshot.active).toBe(0);
  expect(snapshot.queued).toBe(0);
  expect(snapshot.peakActive).toBeLessThanOrEqual(snapshot.maxConcurrent);
  expect(snapshot.peakActive).toBeLessThanOrEqual(PROFILE_READ_CONCURRENCY_HARD_MAX);
  expect(snapshot.queueCapacity).toBe(0); // 定长队列：容量 0，超限即拒
}

describe('S37-C1 故障注入组合矩阵', () => {
  it('① 分页第 2 页超时：TIMEOUT（非 TRUNCATED）、requests=2/hops=1、槽位归还、不泄漏已收页', async () => {
    const mock = gateway();
    useGateway(mock.origin);
    process.env.PROFILE_READ_TIMEOUT_MS = '200';

    const res = await get('/api/v1/patient-profile/p-page-timeout');
    expect(res.status).toBe(503);
    const body = await readBody<unknown>(res);
    expect(body.code).toBe(ErrorCode.SERVICE_UNAVAILABLE);
    expect(body.message).toContain('[TIMEOUT]');
    expect(body.message).not.toContain('[TRUNCATED]');
    expect(body.data).toBeNull();

    // 三条不变量
    const gate = getDefaultProfileReadGate().snapshot();
    expectGateInvariants(gate);
    expect(gate.completed).toBe(1);

    const window = (await transport()).window;
    if (window === null) throw new Error('有样本时 window 不应为 null');
    expect(window.requests).toBe(2);
    expect(window.hops).toBe(1);
    expect(window.timeouts).toBe(1);
    expect(window.status429).toBe(0);
    expect(window.status5xx).toBe(0);

    const report = await metrics();
    const w = report.window;
    if (w === null) throw new Error('有样本时 /metrics window 不应为 null');
    expect(w.byReason.TIMEOUT).toBe(1);
    expect(w.byReason.TRUNCATED).toBe(0);
    expect(w.reads).toBe(1);

    // 已收首页不泄漏：随后同闸再读成功（槽位归还 + 源可用）
    mock.stop();
    servers.splice(servers.indexOf(mock), 1);
    const healthy = gateway();
    useGateway(healthy.origin);
    _setHealthProfileSourceForTest(null);
    const okRes = await get('/api/v1/patient-profile/p-ok');
    expect(okRes.status).toBe(200);
    expect(getDefaultProfileReadGate().snapshot().active).toBe(0);
    expect(hosts.every((host) => host === '127.0.0.1')).toBe(true);
  });

  it('② 闸满 + 上游 429：被拒是 BUSY（零请求），429 记 CONNECTION，两类不混', async () => {
    const mock = gateway();
    useGateway(mock.origin);
    process.env.PROFILE_READ_MAX_CONCURRENCY = '1';

    const first = get('/api/v1/patient-profile/p-slow-429');
    await sleep(30);
    const busy = await get('/api/v1/patient-profile/p-ok');
    expect(busy.status).toBe(503);
    const busyBody = await readBody<unknown>(busy);
    expect(busyBody.message).toContain('[BUSY]');
    expect(busyBody.message).not.toContain('[CONNECTION]');
    expect(busyBody.message).not.toContain('429');
    expect(busyBody.data).toBeNull();

    const firstRes = await first;
    expect(firstRes.status).toBe(503);
    const firstBody = await readBody<unknown>(firstRes);
    expect(firstBody.message).toContain('[CONNECTION]');
    expect(firstBody.message).not.toContain('[BUSY]');

    // mock 只收到「真正放行」的那 1 次请求（busy 零请求）
    expect(mock.requests.map((r) => r.path)).toEqual(['/Patient/p-slow-429/$everything']);

    const gate = getDefaultProfileReadGate().snapshot();
    expectGateInvariants(gate);
    expect(gate.maxConcurrent).toBe(1);
    expect(gate.rejected).toBe(1);
    expect(gate.completed).toBe(1);

    const window = (await transport()).window;
    if (window === null) throw new Error('有样本时 window 不应为 null');
    expect(window.requests).toBe(1);
    expect(window.hops).toBe(0);
    expect(window.status429).toBe(1);

    const report = await metrics();
    const w = report.window;
    if (w === null) throw new Error('有样本时 /metrics window 不应为 null');
    expect(w.byReason.CONNECTION).toBe(1);
    expect(w.byReason.TIMEOUT).toBe(0);
    expect(w.byReason.TRUNCATED).toBe(0);
    expect(w.reads).toBe(1); // busy 不计次
  });

  it('③ 分页循环 + 超时停止：循环立即判错、跳数不越 3、超时后不再跟 next', async () => {
    const mock = gateway();
    useGateway(mock.origin);
    process.env.PROFILE_READ_TIMEOUT_MS = '200';

    // 循环：第 2 页 next 指回首页 → QUERY（500），不是无限翻页
    const loopRes = await get('/api/v1/patient-profile/p-loop');
    expect(loopRes.status).toBe(500);
    const loopBody = await readBody<unknown>(loopRes);
    expect(loopBody.message).toContain('循环');
    const loopWindow = (await transport()).window;
    if (loopWindow === null) throw new Error('有样本时 window 不应为 null');
    // 循环：第 2 页 next 指回首页 → 首页再取一次后被判重（第 3 个 next 指向已访问页）→ QUERY（500）
    // 关键不变量是「重复 URL 立即判错 + 跳数封顶」，而不是请求数恰好 2
    expect(loopWindow.requests).toBe(3);
    expect(loopWindow.hops).toBe(2);
    expect(loopWindow.hops).toBeLessThanOrEqual(3);

    // 跳数上限：链式 next 到第 5 页 → LIMIT_EXCEEDED，实际只发 4 个请求（hops=3）
    resetFhirTransportMetrics();
    _setHealthProfileSourceForTest(null);
    const chainRes = await get('/api/v1/patient-profile/p-chain');
    expect(chainRes.status).toBe(500);
    const chainBody = await readBody<unknown>(chainRes);
    expect(chainBody.message).toContain('跳上限');
    const chainWindow = (await transport()).window;
    if (chainWindow === null) throw new Error('有样本时 window 不应为 null');
    expect(chainWindow.requests).toBe(4);
    expect(chainWindow.hops).toBe(3);
    expect(chainWindow.hops).toBeLessThanOrEqual(3);

    // 超时停止：第 2 页超时后不再请求第 3 页
    resetFhirTransportMetrics();
    _setHealthProfileSourceForTest(null);
    const timeoutRes = await get('/api/v1/patient-profile/p-page-timeout');
    expect(timeoutRes.status).toBe(503);
    const pageRequests = mock.requests.filter((r) => r.path.startsWith('/Patient/p-page-timeout/'));
    expect(pageRequests.map((r) => r.page)).toEqual([null, '2']);

    const gate = getDefaultProfileReadGate().snapshot();
    expectGateInvariants(gate);
    expect(gate.completed).toBe(3);
  });

  it('④ 5xx 连 3 次后回滚 memory：计数不清零、servingReads 如实 true→false', async () => {
    const mock = gateway();
    useGateway(mock.origin);

    for (let i = 0; i < 3; i += 1) {
      const res = await get('/api/v1/patient-profile/p-5xx');
      expect(res.status).toBe(503);
      const body = await readBody<unknown>(res);
      expect(body.message).toContain('[CONNECTION]');
    }

    const beforeSwitch = await transport();
    const beforeWindow = beforeSwitch.window;
    if (beforeWindow === null) throw new Error('有样本时 window 不应为 null');
    expect(beforeWindow.requests).toBe(3);
    expect(beforeWindow.status5xx).toBe(3);

    const sourceBefore = await source();
    expect(sourceBefore.kind).toBe('fhir-gateway');
    expect(sourceBefore.configured).toBe(true);
    expect(sourceBefore.servingReads).toBe(true);

    // 回滚：HEALTH_PROFILE_SOURCE=memory + 清路由缓存（生产等价于改开关后重启 BFF）
    process.env.HEALTH_PROFILE_SOURCE = 'memory';
    _setHealthProfileSourceForTest(null);

    const sourceAfter = await source();
    expect(sourceAfter.kind).toBe('memory');
    expect(sourceAfter.configured).toBe(true);
    expect(sourceAfter.servingReads).toBe(true);

    // 传输计数不清零（回滚不清历史样本，三态语义不变）
    const afterSwitch = await transport();
    const afterWindow = afterSwitch.window;
    if (afterWindow === null) throw new Error('回滚后窗口不应被清零');
    expect(afterWindow.requests).toBe(3);
    expect(afterWindow.status5xx).toBe(3);
    expect(afterSwitch.available).toBe(true);

    // memory 读成功，闸不变量仍成立
    const okRes = await get('/api/v1/patient-profile/p-ok');
    expect(okRes.status).toBe(200);
    expectGateInvariants(getDefaultProfileReadGate().snapshot());
  });
});

describe('S37-C2 熔断 HTTP 语义（默认 off；开启后冷却期零请求、半开 1 次）', () => {
  it('默认 off：3 次 5xx 后不打开，第 4 次仍真实请求网关并记 CONNECTION', async () => {
    const mock = gateway();
    useGateway(mock.origin);

    for (let i = 0; i < 4; i += 1) {
      const res = await get('/api/v1/patient-profile/p-5xx');
      expect(res.status).toBe(503);
    }
    expect(mock.requests.filter((r) => r.path.startsWith('/Patient/p-5xx/')).length).toBe(4);
    const report = await transport();
    expect(report.breakerOpen).toBe(false);
    expect(report.breakerOpenedAt).toBeNull();
    // S38-C2：off 时两个累计计数恒为 0（连打 4 次 5xx 也不累计）
    expect(report.breakerOpenCount).toBe(0);
    expect(report.breakerHalfOpenSuccess).toBe(0);
    const window = report.window;
    if (window === null) throw new Error('有样本时 window 不应为 null');
    expect(window.requests).toBe(4);
    expect(window.status5xx).toBe(4);
  });

  it('开启后：3 次 5xx 打开，冷却期第 4 次零请求 503 [BREAKER_OPEN]，/transport 如实暴露', async () => {
    const mock = gateway();
    useGateway(mock.origin);
    process.env.PROFILE_READ_BREAKER = 'on';

    for (let i = 0; i < 3; i += 1) {
      const res = await get('/api/v1/patient-profile/p-5xx');
      expect(res.status).toBe(503);
      const body = await readBody<unknown>(res);
      expect(body.message).toContain('[CONNECTION]');
    }
    const opened = await transport();
    expect(opened.breakerOpen).toBe(true);
    expect(typeof opened.breakerOpenedAt).toBe('string');
    // S38-C2：打开一次 → breakerOpenCount=1，半开成功尚未发生
    expect(opened.breakerOpenCount).toBe(1);
    expect(opened.breakerHalfOpenSuccess).toBe(0);
    expect((opened.window as { requests: number }).requests).toBe(3);

    const blocked = await get('/api/v1/patient-profile/p-ok');
    expect(blocked.status).toBe(503);
    const blockedBody = await readBody<unknown>(blocked);
    expect(blockedBody.message).toContain('[BREAKER_OPEN]');
    expect(blockedBody.code).toBe(ErrorCode.SERVICE_UNAVAILABLE);
    expect(blockedBody.data).toBeNull();
    expect(blockedBody.message).not.toContain('127.0.0.1');
    expect(blockedBody.message).not.toContain(TOKEN_ENV);

    // 冷却期零请求：mock 仍只收到最初 3 次
    expect(mock.requests.filter((r) => r.path.startsWith('/Patient/p-5xx/')).length).toBe(3);
    const afterBlocked = await transport();
    expect((afterBlocked.window as { requests: number }).requests).toBe(3);

    // 熔断拒绝不计入读指标
    const report = await metrics();
    const w = report.window;
    if (w === null) throw new Error('有样本时 /metrics window 不应为 null');
    expect(w.byReason.CONNECTION).toBe(3);
    expect(w.reads).toBe(3);

    // 闸不变量仍成立（熔断在外层，根本不进闸）
    expectGateInvariants(getDefaultProfileReadGate().snapshot());
  });

  it('冷却结束半开恰好 1 次：并发两读只放行 1 个探测，成功即闭合', async () => {
    const mock = gateway();
    useGateway(mock.origin);
    process.env.PROFILE_READ_BREAKER = 'on';
    process.env.PROFILE_READ_BREAKER_COOLDOWN_MS = '50';

    for (let i = 0; i < 3; i += 1) await get('/api/v1/patient-profile/p-5xx');
    expect((await transport()).breakerOpen).toBe(true);

    await sleep(60); // 越过冷却

    const [probe, rejected] = await Promise.all([
      get('/api/v1/patient-profile/p-slow-ok'),
      get('/api/v1/patient-profile/p-slow-ok'),
    ]);
    const statuses = [probe.status, rejected.status].sort();
    expect(statuses).toEqual([200, 503]);
    const rejectedBody = await readBody<unknown>(statuses[0] === 200 ? rejected : probe);
    expect(rejectedBody.message).toContain('[BREAKER_OPEN]');

    const slowRequests = mock.requests.filter((r) => r.path.startsWith('/Patient/p-slow-ok/'));
    expect(slowRequests.length).toBe(1); // 半开只发 1 次

    const closed = await transport();
    expect(closed.breakerOpen).toBe(false);
    expect(closed.breakerOpenedAt).toBeNull();
    // S38-C2：半开探测成功闭合 → 半开成功 +1，打开次数仍为 1（不重复计）
    expect(closed.breakerOpenCount).toBe(1);
    expect(closed.breakerHalfOpenSuccess).toBe(1);
    const window = closed.window;
    if (window === null) throw new Error('有样本时 window 不应为 null');
    expect(window.requests).toBe(4); // 3 次 5xx + 1 次半开探测
    expect(window.hops).toBe(0);
    expect(hosts.every((host) => host === '127.0.0.1')).toBe(true);
  });
});
