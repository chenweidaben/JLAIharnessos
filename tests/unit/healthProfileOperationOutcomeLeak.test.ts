/**
 * S39-C1：`OperationOutcome` 证据解析 · **泄漏反证 + 三例降级反证**（HTTP 全栈 + loopback mock，零真实出网）
 *
 * 反证矩阵：
 *  1) 4xx 错误体的 `diagnostic` / `details.text` / `expression` 植入「令牌串 / 患者姓名 / patientRef」→
 *     接口响应体、`/transport`、`/source`、结构化日志、错误消息 **均不得出现**；证据码只到白名单 code；
 *  2) 4xx 但错误体不是 JSON → 不崩溃、证据码 `UNPARSEABLE`、权威映射仍是 404→QUERY；
 *  3) 4xx 但错误体超过体积判据（注入 64B 上限触发同一条 8MiB 代码路径）→ 不崩溃、传输层先拦（LIMIT_EXCEEDED），
 *     证据码保持 null（没有可解析的体就不编造结论）；
 *  4) 未知 issue code → `UNKNOWN_ISSUE_CODE`，且未知 code 原文不出现在任何出口；
 *  5) 权威性：错误体写 `not-found`，但 HTTP 404 仍映射 QUERY —— `lastErrorCode` 语义不被 body 改写。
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
import { ErrorCode, fail, json } from '../../src/bff/types';

const index = buildRouteIndex(allHealthProfileRoutes);
const TOKEN_ENV = 'token-s39-0123456789abcdef';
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

/** 泄漏标记：令牌串 / 姓名 / patientRef / 血型 */
const LEAK_MARKERS = ['TOKEN-SECRET-abc123', '张三', 'p-leak-7788', '血型B', 'future-code-xyz'] as const;

/** 构造带敌意 diagnostic 的 OperationOutcome（服务端常见「把出错请求回显」行为） */
function hostileOutcome(code: string, status = 404): Response {
  return new Response(
    JSON.stringify({
      resourceType: 'OperationOutcome',
      issue: [
        {
          severity: 'error',
          code,
          diagnostic: `TOKEN-SECRET-abc123 患者张三 patientRef=p-leak-7788 血型B`,
          details: { text: '张三 / p-leak-7788' },
          expression: ['Patient/p-leak-7788', 'abc123'],
        },
      ],
    }),
    { status, headers: { 'content-type': 'application/fhir+json' } },
  );
}

const OK_PAGE = [{ resource: { resourceType: 'Patient', id: 'p-ok' } }];

function bundlePage(entries: unknown[]): Response {
  return new Response(JSON.stringify({ resourceType: 'Bundle', type: 'collection', entry: entries }), {
    status: 200,
    headers: { 'content-type': 'application/fhir+json' },
  });
}

interface MockGateway {
  origin: string;
  stop: () => void;
}

function startGateway(): MockGateway {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const patient = url.pathname.split('/')[2] ?? '';
      if (patient === 'p-leak') return hostileOutcome('invalid');
      if (patient === 'p-notfound-body') return hostileOutcome('not-found');
      if (patient === 'p-unknown') return hostileOutcome('future-code-xyz');
      if (patient === 'p-nonjson') {
        return new Response('upstream exploded 患者张三 patientRef=p-leak-7788', {
          status: 404,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        });
      }
      if (patient === 'p-oversize') {
        // 真实超过 8MiB：走传输层真实的 readBodyWithCap 上限路径（不是注入小上限的替身）
        return new Response(
          JSON.stringify({ resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'too-long', diagnostic: 'x'.repeat(9 * 1024 * 1024) }] }),
          { status: 404, headers: { 'content-type': 'application/fhir+json' } },
        );
      }
      return bundlePage(OK_PAGE);
    },
  });
  return {
    origin: `http://127.0.0.1:${server.port}`,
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

async function transport(): Promise<FhirTransportReport> {
  const res = await get('/api/v1/patient-profile/transport');
  expect(res.status).toBe(200);
  const body = (await res.json()) as Envelope<FhirTransportReport>;
  if (body.data === null) throw new Error('transport 响应缺少 data');
  return body.data;
}

async function sourceJson(): Promise<string> {
  const res = await get('/api/v1/patient-profile/source');
  expect(res.status).toBe(200);
  return JSON.stringify(await res.json());
}

/** 结构化日志捕获：记录 console 的所有调用参数（字符串化后只做「包含标记」判断） */
function captureConsole(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const originals = { log: console.log, warn: console.warn, error: console.error, debug: console.debug };
  const record = (...args: unknown[]): void => {
    lines.push(
      args
        .map((arg) => {
          if (typeof arg === 'string') return arg;
          try {
            return JSON.stringify(arg);
          } catch {
            return String(arg);
          }
        })
        .join(' '),
    );
  };
  console.log = record as typeof console.log;
  console.warn = record as typeof console.warn;
  console.error = record as typeof console.error;
  console.debug = record as typeof console.debug;
  return {
    lines,
    restore: () => {
      console.log = originals.log;
      console.warn = originals.warn;
      console.error = originals.error;
      console.debug = originals.debug;
    },
  };
}

function expectNoLeak(payload: string, where: string): void {
  for (const marker of LEAK_MARKERS) {
    expect(`${where}:${payload}`).not.toContain(marker);
  }
}

describe('S39-C1 OperationOutcome 证据解析（loopback 全栈）', () => {
  it('① 4xx 敌意 diagnostic：响应体 / transport / source / 日志 / 错误消息均不泄漏，证据码只到白名单 code', async () => {
    const mock = gateway();
    useGateway(mock.origin);
    const logs = captureConsole();
    try {
      const res = await get('/api/v1/patient-profile/p-leak');
      // 404→QUERY：路由把「查询类」映射 500（超时/连接类才 503），与 S28-C1 口径一致
      expect(res.status).toBe(500);
      const rawBody = await res.text();
      expectNoLeak(rawBody, 'response-body');
      const body = JSON.parse(rawBody) as Envelope<unknown>;
      expect(body.code).toBe(ErrorCode.INTERNAL_ERROR);
      expect(body.message).toContain('[QUERY]');

      const report = await transport();
      expect(report.lastOperationOutcomeCode).toBe('invalid');
      expectNoLeak(JSON.stringify(report), 'transport');

      const source = await sourceJson();
      expectNoLeak(source, 'source');

      expectNoLeak(logs.lines.join('\n'), 'console');
      expect(logs.lines.join('\n')).not.toContain('TOKEN-SECRET');
    } finally {
      logs.restore();
    }
  });

  it('② 错误体非 JSON：不崩溃，证据码 UNPARSEABLE，权威映射仍 404→QUERY', async () => {
    const mock = gateway();
    useGateway(mock.origin);
    const res = await get('/api/v1/patient-profile/p-nonjson');
    expect(res.status).toBe(500);
    const rawBody = await res.text();
    expectNoLeak(rawBody, 'nonjson-body');
    const body = JSON.parse(rawBody) as Envelope<unknown>;
    expect(body.message).toContain('[QUERY]');
    expect((await transport()).lastOperationOutcomeCode).toBe('UNPARSEABLE');
  });

  it('③ 错误体超体积判据：不崩溃，传输层先拦（LIMIT_EXCEEDED），证据码保持 null（不编造）', async () => {
    const mock = gateway();
    useGateway(mock.origin);
    const res = await get('/api/v1/patient-profile/p-oversize');
    // 超限属「查询/超限」类（500），与超时/连接类（503）区分；见 S28-C1 口径
    expect(res.status).toBe(500);
    const body = (await res.json()) as Envelope<unknown>;
    expect(body.message).toContain('[TRUNCATED]');
    const report = await transport();
    expect(report.lastOperationOutcomeCode).toBeNull();
  });

  it('④ 未知 issue code：证据码 UNKNOWN_ISSUE_CODE，未知 code 原文不外传', async () => {
    const mock = gateway();
    useGateway(mock.origin);
    const res = await get('/api/v1/patient-profile/p-unknown');
    expect(res.status).toBe(500);
    const rawBody = await res.text();
    expectNoLeak(rawBody, 'unknown-code');
    const report = await transport();
    expect(report.lastOperationOutcomeCode).toBe('UNKNOWN_ISSUE_CODE');
    expect(JSON.stringify(report)).not.toContain('future-code-xyz');
  });

  it('⑤ 权威性：错误体写 not-found，但 HTTP 404 仍映射 QUERY —— body 不改错误码语义', async () => {
    const mock = gateway();
    useGateway(mock.origin);
    const res = await get('/api/v1/patient-profile/p-notfound-body');
    expect(res.status).toBe(500);
    const body = (await res.json()) as Envelope<unknown>;
    expect(body.message).toContain('[QUERY]');
    const report = await transport();
    // 证据与错误码解耦：证据是 not-found，错误码仍是 QUERY（消息里已是 [QUERY]）
    expect(report.lastOperationOutcomeCode).toBe('not-found');
    expect(report.window?.lastErrorCode).not.toBe('not-found');
  });
});
