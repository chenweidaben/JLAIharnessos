/**
 * S39-C2：分页 `Link` 头支持（RFC 5988）+ 多 next 拒绝（HTTP 全栈 + loopback mock，零真实出网）
 *
 * 裁决口径（端口层 `resolveNextPageUrl`，优先级逐字固定）：
 *  1) `bundle.link[rel=next]` 优先（恰好 1 个即采用，即使 Link 头也有 next 也不合并）；
 *  2) bundle 侧 >1 个 next → 拒绝 `[PAGINATION_BUNDLE_MULTIPLE_NEXT]`；
 *  3) bundle 无 next → 回退 Link 头：恰好 1 个采用；>1 个拒绝 `[PAGINATION_MULTIPLE_NEXT]`；
 *  4) 畸形 Link 头 → 视作单页（不跟随、不修补）；
 *  5) 相对/绝对 URL 均以当前页为基绝对化，再过同源校验；跨源拒；
 *  6) 跳数上限（3）与循环检测语义不变。
 *
 * 六例：仅 Link 头 3 页跑通（绝对 + 相对各一页）/ bundle 与头并存取 bundle / 双 next 拒 / 畸形头视作单页 /
 *       跨源拒 / 绝对 URL 同源通过。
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
import { resetProfileReadMetrics } from '../../src/bff/agents/profileReadMetrics';
import {
  resetFhirTransportMetrics,
  type FhirTransportReport,
} from '../../src/bff/agents/healthProfileFhirTransportMetrics';
import { _resetDefaultProfileReadGateForTest } from '../../src/bff/agents/healthProfileReadConcurrency';
import { _resetDefaultProfileReadBreakerForTest } from '../../src/bff/agents/healthProfileReadBreaker';
import { resolveNextPageUrl } from '../../src/bff/agents/healthProfileSourcePort';
import { parseHttpLinkHeaderNext } from '../../src/bff/agents/healthProfileFhirTransport';
import { ErrorCode, fail, json } from '../../src/bff/types';

const index = buildRouteIndex(allHealthProfileRoutes);
const TOKEN_ENV = 'token-s39-link-0123456789ab';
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

const bearer = signJwt({ sub: 'doc-s39', name: '医生丁', roles: ['doctor'], permissions: ['patient_profile:read'] });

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

interface MockRequest {
  page: string | null;
}

interface MockGateway {
  origin: string;
  requests: MockRequest[];
  stop: () => void;
}

/** 化验类 Observation（带 code 才会进 labs 维度；code.text 即页内标记，用于跨页断言） */
function labEntry(marker: string): Record<string, unknown> {
  return {
    resource: {
      resourceType: 'Observation',
      id: `obs-${marker}`,
      status: 'final',
      category: [
        { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'laboratory' }] },
      ],
      code: { text: marker },
      valueQuantity: { value: 1, unit: 'mmol/L' },
      effectiveDateTime: '2026-12-10T00:00:00.000Z',
    },
  };
}

function pageBody(entryIds: string[], bundleNext: string | null = null): Record<string, unknown> {
  const body: Record<string, unknown> = {
    resourceType: 'Bundle',
    type: 'collection',
    entry: entryIds.map((id) => labEntry(id)),
  };
  if (bundleNext !== null) body.link = [{ relation: 'next', url: bundleNext }];
  return body;
}

function jsonPage(body: Record<string, unknown>, link: string | null = null): Response {
  const headers: Record<string, string> = { 'content-type': 'application/fhir+json' };
  if (link !== null) headers.link = link;
  return new Response(JSON.stringify(body), { status: 200, headers });
}

function startGateway(foreignOrigin: () => string): MockGateway {
  const requests: MockRequest[] = [];
  let origin = '';
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const page = url.searchParams.get('page');
      requests.push({ page });
      const patient = url.pathname.split('/')[2] ?? '';

      if (patient === 'p-link3') {
        const base = `${origin}/Patient/p-link3/$everything?asOf=now`;
        if (page === null) {
          return jsonPage(pageBody(['A1']), `<${base}&page=2>; rel="next"`); // 绝对 URL 同源
        }
        if (page === '2') {
          // 相对 URL（以当前页为基）→ page=3
          return jsonPage(pageBody(['A2']), `</Patient/p-link3/$everything?asOf=now&page=3>; rel="next"`);
        }
        return jsonPage(pageBody(['A3']));
      }
      if (patient === 'p-both') {
        const base = `${origin}/Patient/p-both/$everything?asOf=now`;
        if (page === null) {
          // bundle.link 指向 page=2；Link 头指向 page=9 —— 应取 bundle，page=9 永不被请求
          return jsonPage(pageBody(['B1'], `${base}&page=2`), `<${base}&page=9>; rel="next"`);
        }
        return jsonPage(pageBody([`B${page}`]));
      }
      if (patient === 'p-dupnext') {
        const base = `${origin}/Patient/p-dupnext/$everything?asOf=now`;
        return jsonPage(
          pageBody(['obs-d1']),
          `<${base}&page=2>; rel="next", <${base}&page=3>; rel="next"`,
        );
      }
      if (patient === 'p-malformed') {
        // 畸形：没有 <uri> 段 —— 视作单页
        return jsonPage(pageBody(['obs-m1']), 'next; rel=next');
      }
      if (patient === 'p-cross') {
        return jsonPage(pageBody(['obs-c1']), `<${foreignOrigin()}/Patient/p-cross/$everything?page=2>; rel="next"`);
      }
      if (patient === 'p-bundle-dup') {
        const base = `${origin}/Patient/p-bundle-dup/$everything?asOf=now`;
        const body = pageBody(['obs-bd1']);
        body.link = [
          { relation: 'next', url: `${base}&page=2` },
          { relation: 'next', url: `${base}&page=3` },
        ];
        return jsonPage(body);
      }
      return jsonPage(pageBody(['obs-ok']));
    },
  });
  origin = `http://127.0.0.1:${server.port}`;
  return {
    origin,
    requests,
    stop: () => {
      void server.stop(true);
    },
  };
}

const servers: MockGateway[] = [];
const realFetch = globalThis.fetch;
const hosts: string[] = [];

beforeAll(() => {
  // 只代理请求入口并记录目标主机；Bun 的 fetch 还带 `preconnect` 静态方法，原样转交真实实现
  // （不伪造 no-op，也不做 `as typeof fetch` 的断言掩盖）。
  const patchedFetch = Object.assign(
    (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      hosts.push(new URL(raw).hostname);
      return realFetch(input, init);
    },
    { preconnect: realFetch.preconnect },
  );
  globalThis.fetch = patchedFetch;
});

afterAll(() => {
  globalThis.fetch = realFetch;
});

const MANAGED_ENV = ['HEALTH_PROFILE_SOURCE', 'FHIR_GATEWAY_BASE_URL', 'FHIR_GATEWAY_TOKEN'] as const;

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

function gateway(foreignOrigin: () => string): MockGateway {
  const server = startGateway(foreignOrigin);
  servers.push(server);
  return server;
}

function useGateway(origin: string): void {
  process.env.HEALTH_PROFILE_SOURCE = 'fhir-gateway';
  process.env.FHIR_GATEWAY_BASE_URL = origin;
  process.env.FHIR_GATEWAY_TOKEN = TOKEN_ENV;
}

interface SnapshotView {
  diagnoses?: unknown[];
  labs?: unknown[];
  medications?: unknown[];
}

async function transport(): Promise<FhirTransportReport> {
  const res = await get('/api/v1/patient-profile/transport');
  expect(res.status).toBe(200);
  const body = (await res.json()) as Envelope<FhirTransportReport>;
  if (body.data === null) throw new Error('transport 响应缺少 data');
  return body.data;
}

describe('S39-C2 分页 Link 头（loopback 全栈）', () => {
  it('① 仅 Link 头 3 页跑通（第 1 页绝对 URL、第 2 页相对 URL）→ requests=3 / hops=2，三页都并入', async () => {
    const mock = gateway(() => 'http://127.0.0.1:1');
    useGateway(mock.origin);
    const res = await get('/api/v1/patient-profile/p-link3');
    expect(res.status).toBe(200);
    const body = (await res.json()) as Envelope<{ snapshot: SnapshotView }>;
    expect(body.code).toBe(0);
    // 三页各一条化验：code.text 即页内标记，跨页合并后三条都在（labs 是 Observation 出口）
    const snapshot = JSON.stringify(body.data?.snapshot ?? {});
    expect(snapshot).toContain('"A1"');
    expect(snapshot).toContain('"A2"');
    expect(snapshot).toContain('"A3"');
    expect(mock.requests.map((r) => r.page)).toEqual([null, '2', '3']);

    const report = await transport();
    expect(report.window?.requests).toBe(3);
    expect(report.window?.hops).toBe(2);
    expect(report.window?.lastErrorCode).toBeNull();
  });

  it('② bundle 与 Link 头并存：取 bundle 的 next（page=2），Link 头的 page=9 永不被请求', async () => {
    const mock = gateway(() => 'http://127.0.0.1:1');
    useGateway(mock.origin);
    const res = await get('/api/v1/patient-profile/p-both');
    expect(res.status).toBe(200);
    const raw = await res.text();
    expect(raw).toContain('"B2"');
    expect(raw).not.toContain('"B9"');
    expect(mock.requests.map((r) => r.page)).toEqual([null, '2']);
  });

  it('③ Link 头出现两个 next → 拒绝（[PAGINATION_MULTIPLE_NEXT]），只请求第 1 页', async () => {
    const mock = gateway(() => 'http://127.0.0.1:1');
    useGateway(mock.origin);
    const res = await get('/api/v1/patient-profile/p-dupnext');
    expect(res.status).toBe(500);
    const body = (await res.json()) as Envelope<unknown>;
    expect(body.message).toContain('[PAGINATION_MULTIPLE_NEXT]');
    expect(mock.requests.length).toBe(1);
    // S40-C2：分页拒绝码经 loopback 全栈真实落入证据桶（不是构造入参喂进去的）
    const report = await transport();
    expect(report.evidenceBuckets?.codes).toEqual({ PAGINATION_MULTIPLE_NEXT: 1 });
    expect(report.evidenceBuckets?.keyCount).toBe(1);
  });

  it('④ 畸形 Link 头 → 视作单页（不跟随、不修补）', async () => {
    const mock = gateway(() => 'http://127.0.0.1:1');
    useGateway(mock.origin);
    const res = await get('/api/v1/patient-profile/p-malformed');
    expect(res.status).toBe(200);
    expect(mock.requests.length).toBe(1);
  });

  it('⑤ Link 头指向其它 origin → 拒绝跟随（同源校验不因头解析而放宽）', async () => {
    const foreign = gateway(() => 'http://127.0.0.1:1');
    const mock = gateway(() => foreign.origin);
    useGateway(mock.origin);
    const res = await get('/api/v1/patient-profile/p-cross');
    expect(res.status).toBe(500);
    const body = (await res.json()) as Envelope<unknown>;
    expect(body.message).toContain('其它 origin');
    expect(foreign.requests.length).toBe(0);
  });

  it('⑥ bundle 侧两个 next → 同样拒绝（[PAGINATION_BUNDLE_MULTIPLE_NEXT]）', async () => {
    const mock = gateway(() => 'http://127.0.0.1:1');
    useGateway(mock.origin);
    const res = await get('/api/v1/patient-profile/p-bundle-dup');
    expect(res.status).toBe(500);
    const body = (await res.json()) as Envelope<unknown>;
    expect(body.message).toContain('[PAGINATION_BUNDLE_MULTIPLE_NEXT]');
    expect(mock.requests.length).toBe(1);
    const report = await transport();
    expect(report.evidenceBuckets?.codes).toEqual({ PAGINATION_BUNDLE_MULTIPLE_NEXT: 1 });
  });
});

describe('S39-C2 纯函数口径（头解析 / 裁决优先级）', () => {
  it('parseHttpLinkHeaderNext：多 token rel、引号内逗号、相对绝对化、无 rel 忽略', () => {
    const parsed = parseHttpLinkHeaderNext(
      '<a?page=2>; rel="next last", </b?page=3>; rel=next; type="x,y", <c>; rel=prev',
      'http://127.0.0.1:8080/x',
    );
    expect(parsed.malformed).toBe(false);
    // 相对 URI 以当前页为基：/x 所在目录根 → /a、/b；rel 多 token、参数在 rel 之后、引号内逗号都不切坏
    expect(parsed.next).toEqual(['http://127.0.0.1:8080/a?page=2', 'http://127.0.0.1:8080/b?page=3']);

    const malformed = parseHttpLinkHeaderNext('next; rel=next', 'http://127.0.0.1:8080/x');
    expect(malformed).toEqual({ next: [], malformed: true });

    const unclosed = parseHttpLinkHeaderNext('<a>; rel="next', 'http://127.0.0.1:8080/x');
    expect(unclosed.malformed).toBe(true);

    expect(parseHttpLinkHeaderNext(null, 'http://127.0.0.1:8080/x')).toEqual({ next: [], malformed: false });
  });

  it('resolveNextPageUrl：bundle 优先、双 next 抛稳定原因码、畸形头单页、两边皆无为 null', () => {
    const base = 'http://127.0.0.1:8080/Patient/p/$everything?asOf=now';
    expect(resolveNextPageUrl(pageBody([], `${base}&page=2`), base, `<${base}&page=9>; rel="next"`)).toBe(
      `${base}&page=2`,
    );
    expect(resolveNextPageUrl(pageBody([]), base, null)).toBeNull();
    expect(resolveNextPageUrl(pageBody([]), base, 'next; rel=next')).toBeNull();
    expect(() => resolveNextPageUrl(pageBody([]), base, `<${base}&page=2>; rel="next", <${base}&page=3>; rel="next"`)).toThrow(
      /PAGINATION_MULTIPLE_NEXT/,
    );
    const twoInBundle = pageBody([]);
    twoInBundle.link = [
      { relation: 'next', url: `${base}&page=2` },
      { relation: 'next', url: `${base}&page=3` },
    ];
    expect(() => resolveNextPageUrl(twoInBundle, base, null)).toThrow(/PAGINATION_BUNDLE_MULTIPLE_NEXT/);
  });
});
