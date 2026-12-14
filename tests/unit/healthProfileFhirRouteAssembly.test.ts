/**
 * S36-C2 路由级 FHIR 装配演练（HTTP 全栈：真实装配 `HEALTH_PROFILE_SOURCE=fhir-gateway` + loopback mock 网关）
 *
 * 为什么必须到路由层：S31–S35 的网关能力都停在「端口/传输层」，路由真实可读性只在注入源下验证过。
 * 装配断链（`defaultHealthProfileSource()` 不认 fhir-gateway）会让「配置合法但页面 500」这种事故
 * 只在生产暴露。本用例按 `server.ts` 同一中间件顺序在进程内组装 dispatcher（去掉依赖 PG/Redis 的
 * 限流 / 租户 / 会话 / 审计四段，同 S26-C1 范式），把网关**真的装到路由上**：
 *
 *  1) `GET /api/v1/patient-profile/:ref` → 200，`source=fhir-gateway`、`realDataSourceConnected=false`，
 *     快照顶层 **12 键不变**、契约信封 **9 键不变**、六维齐全；
 *  2) `/source` → `kind=fhir-gateway`、`configured=true`、`servingReads=true`（已装配）、
 *     `baseOrigin` 只回 `http://127.0.0.1:<port>`（不泄漏路径/令牌）；
 *  3) `/transport` → 计数随请求真实增长，`requests` 与 `hops` 各自加、不串（单页 +1 / 0，翻页 +2 / +1）；
 *  4) 非法配置（非 loopback 基址）→ 路由 503 `SERVICE_NOT_READY` 且**零请求**；
 *  5) 全程 host 探针仅 `127.0.0.1`，零真实出网。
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
import { _setHealthProfileSourceForTest, allHealthProfileRoutes, defaultHealthProfileSource } from '../../src/bff/routes/healthProfile';
import { PROFILE_CONTRACT_ENVELOPE_KEYS, PROFILE_SNAPSHOT_KEYS } from '../../src/bff/agents/healthProfileContract';
import { resetProfileReadMetrics } from '../../src/bff/agents/profileReadMetrics';
import {
  FHIR_TRANSPORT_REPORT_KEYS,
  FHIR_TRANSPORT_WINDOW_KEYS,
  getFhirTransportReport,
  resetFhirTransportMetrics,
} from '../../src/bff/agents/healthProfileFhirTransportMetrics';
import { PROFILE_SOURCE_DESCRIPTOR_KEYS } from '../../src/bff/agents/healthProfileSourceDescriptor';
import {
  _resetDefaultProfileReadGateForTest,
  gateHealthProfileSource,
  ProfileReadConcurrencyGate,
} from '../../src/bff/agents/healthProfileReadConcurrency';
import { ErrorCode, fail, json } from '../../src/bff/types';

const index = buildRouteIndex(allHealthProfileRoutes);
const PATIENT = 'p-s36';
const TOKEN_ENV = 'token-s36-0123456789abcdef';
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

const bearer = signJwt({ sub: 'doc-s36', name: '医生乙', roles: ['doctor'], permissions: ['patient_profile:read'] });

function get(path: string): Promise<Response> {
  return dispatch(
    new Request(`http://127.0.0.1:8080${path}`, { method: 'GET', headers: { authorization: `Bearer ${bearer}` } }),
  );
}

interface Envelope<T> {
  code: number;
  message: string;
  data: T;
}

// ---------------------------------------------------------------------------
// loopback mock 网关（零真实出网）
// ---------------------------------------------------------------------------

const LOINC = 'http://loinc.org';
const ICD10 = 'http://hl7.org/fhir/sid/icd-10';
const RXNORM = 'http://www.nlm.nih.gov/research/umls/rxnorm';
const SNOMED = 'http://snomed.info/sct';

const PATIENT_RESOURCE = {
  resourceType: 'Patient',
  id: PATIENT,
  birthDate: '1979-02-03',
  gender: 'male',
  name: [{ text: '不应进快照' }],
  identifier: [{ system: 'urn:jln:pid', value: 'S36-0001' }],
};
const CONDITION_RESOURCE = {
  resourceType: 'Condition',
  id: 'cond-s36',
  code: { coding: [{ system: ICD10, code: 'I10', display: '原发性高血压' }] },
  onsetDateTime: '2019-06-01',
  clinicalStatus: { coding: [{ code: 'active' }] },
};
const OBS_GLUCOSE = {
  resourceType: 'Observation',
  id: 'obs-s36',
  category: [{ coding: [{ code: 'laboratory' }] }],
  code: { coding: [{ system: LOINC, code: '2339-0', display: '空腹血糖' }] },
  valueQuantity: { value: 6.1, unit: 'mmol/L' },
  effectiveDateTime: '2026-12-01T02:00:00.000Z',
};
const OBS_HGB = {
  resourceType: 'Observation',
  id: 'obs-hgb',
  category: [{ coding: [{ code: 'laboratory' }] }],
  code: { coding: [{ system: LOINC, code: '718-7', display: '血红蛋白' }] },
  valueQuantity: { value: 13.8, unit: 'g/dL' },
  effectiveDateTime: '2026-12-02T03:00:00.000Z',
};
const MEDICATION_RESOURCE = {
  resourceType: 'MedicationStatement',
  id: 'med-s36',
  medicationCodeableConcept: { coding: [{ system: RXNORM, code: '860975', display: '二甲双胍' }] },
  status: 'active',
  effectiveDateTime: '2026-11-15T01:00:00.000Z',
};
const ENCOUNTER_RESOURCE = {
  resourceType: 'Encounter',
  id: 'enc-s36',
  status: 'planned',
  period: { start: '2027-01-08T01:00:00.000Z' },
};
const RISK_RESOURCE = {
  resourceType: 'RiskAssessment',
  id: 'risk-s36',
  prediction: [{ qualitativeRisk: { coding: [{ system: SNOMED, code: 'high' }] }, probabilityDecimal: 0.66 }],
};

interface MockGateway {
  origin: string;
  requests: { path: string }[];
  stop: () => void;
}

function bundlePage(entries: unknown[], nextUrl: string | null): Response {
  const body: Record<string, unknown> = { resourceType: 'Bundle', type: 'collection', entry: entries };
  if (nextUrl !== null) body.link = [{ relation: 'next', url: nextUrl }];
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/fhir+json' } });
}

function startGateway(): MockGateway {
  const requests: MockGateway['requests'] = [];
  let origin = '';
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      requests.push({ path: url.pathname });
      const paged = url.pathname.includes('/p-paged/');
      if (paged && url.searchParams.get('page') === '2') {
        return bundlePage([{ resource: OBS_HGB }, { resource: MEDICATION_RESOURCE }], null);
      }
      if (paged) {
        return bundlePage(
          [{ resource: PATIENT_RESOURCE }, { resource: OBS_GLUCOSE }, { resource: CONDITION_RESOURCE }],
          `${origin}/Patient/p-paged/$everything?asOf=now&page=2`,
        );
      }
      return bundlePage(
        [
          { resource: PATIENT_RESOURCE },
          { resource: OBS_GLUCOSE },
          { resource: CONDITION_RESOURCE },
          { resource: MEDICATION_RESOURCE },
          { resource: ENCOUNTER_RESOURCE },
          { resource: RISK_RESOURCE },
        ],
        null,
      );
    },
  });
  origin = `http://127.0.0.1:${server.port}`;
  return {
    origin,
    requests,
    stop: () => server.stop(true),
  };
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

afterEach(() => {
  for (const server of servers.splice(0)) server.stop();
  hosts.length = 0;
  _setHealthProfileSourceForTest(null);
  resetFhirTransportMetrics();
  _resetDefaultProfileReadGateForTest();
  delete process.env.HEALTH_PROFILE_SOURCE;
  delete process.env.FHIR_GATEWAY_BASE_URL;
  delete process.env.FHIR_GATEWAY_TOKEN;
});

beforeEach(() => {
  resetProfileReadMetrics();
  _setHealthProfileSourceForTest(null);
});

function gateway(): MockGateway {
  const server = startGateway();
  servers.push(server);
  return server;
}

function useGateway(origin: string, token: string = TOKEN_ENV): void {
  process.env.HEALTH_PROFILE_SOURCE = 'fhir-gateway';
  process.env.FHIR_GATEWAY_BASE_URL = origin;
  process.env.FHIR_GATEWAY_TOKEN = token;
  _setHealthProfileSourceForTest(null); // 清缓存，让路由按当前 env 真实装配
}

describe('S36-C2 路由级真实装配 · 六维快照与 12/9 键不变', () => {
  it('GET /:ref → 200 六维齐全，source=fhir-gateway、realDataSourceConnected=false，12 键与 9 键逐字不变', async () => {
    const server = gateway();
    useGateway(server.origin);

    const res = await get(`/api/v1/patient-profile/${PATIENT}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Envelope<{
      source: string;
      realDataSourceConnected: boolean;
      contract: { snapshotKeys: string[]; mappingMode: string; labelRegistryVersion: string };
      read: unknown;
      snapshot: Record<string, unknown>;
    }>;

    expect(body.code).toBe(ErrorCode.SUCCESS);
    expect(body.data.source).toBe('fhir-gateway');
    expect(body.data.realDataSourceConnected).toBe(false);

    // 顶层 12 键：顺序与契约常量逐字相等
    expect(JSON.stringify(Object.keys(body.data.snapshot))).toBe(JSON.stringify([...PROFILE_SNAPSHOT_KEYS]));
    expect(PROFILE_SNAPSHOT_KEYS.length).toBe(12);
    // 契约信封 9 键（契约本身不变）
    expect(PROFILE_CONTRACT_ENVELOPE_KEYS.length).toBe(9);
    expect(JSON.stringify(body.data.contract.snapshotKeys)).toBe(JSON.stringify([...PROFILE_SNAPSHOT_KEYS]));
    expect(body.data.contract.mappingMode).toBe('off');
    // 响应信封仍是 source / realDataSourceConnected / contract / read / snapshot 五键
    expect(Object.keys(body.data)).toEqual(['source', 'realDataSourceConnected', 'contract', 'read', 'snapshot']);

    // 六维齐全（不是全 absent）
    const snapshot = body.data.snapshot;
    const completeness = snapshot.completeness as Record<string, string>;
    for (const dimension of ['demographics', 'diagnoses', 'medications', 'labs', 'followups', 'risk']) {
      expect(completeness[dimension]).toBe('present');
    }
    expect((snapshot.demographics as Record<string, unknown>).gender).toBe('male');
    expect((snapshot.diagnoses as unknown[]).length).toBe(1);
    expect((snapshot.medications as unknown[]).length).toBe(1);
    expect((snapshot.labs as unknown[]).length).toBe(1);
    expect((snapshot.followups as unknown[]).length).toBe(1);
    expect((snapshot.risk as Record<string, unknown>).level).toBe('high');
    // 脱敏：直接标识符只进 redaction
    expect(JSON.stringify(snapshot)).not.toContain('S36-0001');
    expect(JSON.stringify(snapshot)).not.toContain('不应进快照');

    // 真实装配证据：网关收到 1 次请求，且主机只有 loopback
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0].path).toBe(`/Patient/${PATIENT}/$everything`);
    expect(hosts.length).toBeGreaterThan(0);
    expect(hosts.every((host) => host === '127.0.0.1')).toBe(true);
  });

  it('/source → kind=fhir-gateway、configured=true、servingReads=true、baseOrigin 仅 127.0.0.1:port', async () => {
    const server = gateway();
    useGateway(server.origin);

    // 装配前：配置合法但尚未接读流量（servingReads=false，如实标注）
    const before = (await (await get('/api/v1/patient-profile/source')).json()) as Envelope<Record<string, unknown>>;
    expect(before.data.kind).toBe('fhir-gateway');

    // 触发一次真实读（完成装配）
    expect((await get(`/api/v1/patient-profile/${PATIENT}`)).status).toBe(200);

    const after = (await (await get('/api/v1/patient-profile/source')).json()) as Envelope<Record<string, unknown>>;
    expect(after.data).toMatchObject({
      kind: 'fhir-gateway',
      transport: 'http-fhir',
      authMode: 'bearer-token',
      configured: true,
      servingReads: true,
      tokenPresent: true,
      reasonCode: null,
    });
    const baseOrigin = String(after.data.baseOrigin);
    expect(baseOrigin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(baseOrigin).toBe(server.origin);
    // 响应键集与契约文档 §9 的清单逐字相等（12 键、顺序即契约）
    expect(JSON.stringify(Object.keys(after.data))).toBe(JSON.stringify([...PROFILE_SOURCE_DESCRIPTOR_KEYS]));
    // 不泄漏令牌与路径
    expect(JSON.stringify(after)).not.toContain(TOKEN_ENV);
    expect(JSON.stringify(after)).not.toContain('/$everything');
  });

  it('/transport → 计数随请求真实增长：单页 requests+1/hops+0，翻页 requests+2/hops+1（各记各的）', async () => {
    const server = gateway();
    useGateway(server.origin);

    // 装配前：未装配三态
    const initial = (await (await get('/api/v1/patient-profile/transport')).json()) as Envelope<{
      available: boolean;
      reason: string | null;
      window: unknown;
    }>;
    expect(initial.data).toMatchObject({ available: false, reason: 'transport-not-assembled', window: null });

    // 第 1 次：单页读 → requests=1 / hops=0
    expect((await get(`/api/v1/patient-profile/${PATIENT}`)).status).toBe(200);
    const one = (await (await get('/api/v1/patient-profile/transport')).json()) as Envelope<{
      available: boolean;
      window: Record<string, number>;
    }>;
    expect(one.data.available).toBe(true);
    expect(one.data.window.requests).toBe(1);
    expect(one.data.window.hops).toBe(0);

    // 第 2 次：两页读 → requests=3 / hops=1（requests 与 hops 各自加，不互相串）
    expect((await get('/api/v1/patient-profile/p-paged')).status).toBe(200);
    const two = (await (await get('/api/v1/patient-profile/transport')).json()) as Envelope<{
      window: Record<string, number>;
    }>;
    expect(two.data.window.requests).toBe(3);
    expect(two.data.window.hops).toBe(1);
    expect(two.data.window.status429).toBe(0);
    expect(two.data.window.status5xx).toBe(0);
    expect(two.data.window.timeouts).toBe(0);
    // 响应键集与契约文档 §10 的清单逐字相等（report 3 键 / window 10 键）
    const raw = (await (await get('/api/v1/patient-profile/transport')).json()) as Envelope<Record<string, unknown>>;
    expect(JSON.stringify(Object.keys(raw.data))).toBe(JSON.stringify([...FHIR_TRANSPORT_REPORT_KEYS]));
    expect(JSON.stringify(Object.keys(raw.data.window as Record<string, unknown>))).toBe(
      JSON.stringify([...FHIR_TRANSPORT_WINDOW_KEYS]),
    );
    expect(hosts.every((host) => host === '127.0.0.1')).toBe(true);
  });
});

describe('S36-C2 非法配置 fail-closed：路由 503 且零请求', () => {
  it('非 loopback http 基址（http://fhir.example.internal）→ 装配期抛错 → 503 SERVICE_NOT_READY，网关 0 请求', async () => {
    const server = gateway();
    process.env.HEALTH_PROFILE_SOURCE = 'fhir-gateway';
    // 注意：https 任意主机在配置层是合法的（真实网关就是 https）；要让「非法配置」在**装配期**
    // 就失败且零外发，必须用配置层明确拒绝的形态：http + 非 loopback 主机。
    process.env.FHIR_GATEWAY_BASE_URL = 'http://fhir.example.internal/r4';
    process.env.FHIR_GATEWAY_TOKEN = TOKEN_ENV;
    _setHealthProfileSourceForTest(null);

    const res = await get(`/api/v1/patient-profile/${PATIENT}`);
    expect(res.status).toBe(503);
    const body = (await res.json()) as Envelope<null>;
    expect(body.code).toBe(ErrorCode.SERVICE_UNAVAILABLE);
    expect(body.message).toContain('[CONNECTION]');
    expect(body.data).toBeNull();
    // 零请求：本进程内没有任何 loopback 请求打到 mock 网关
    expect(server.requests).toHaveLength(0);
    expect(hosts).toEqual([]);
    expect(JSON.stringify(body)).not.toContain(TOKEN_ENV);
    expect(JSON.stringify(body)).not.toContain('fhir.example.internal');

    // /source 如实报不可用（configured=false + 稳定原因码）
    const source = (await (await get('/api/v1/patient-profile/source')).json()) as Envelope<Record<string, unknown>>;
    expect(source.data).toMatchObject({
      kind: 'fhir-gateway',
      configured: false,
      servingReads: false,
      baseOrigin: null,
      reasonCode: 'base-url-scheme-not-https-or-loopback',
    });
  });

  it('令牌过短 → 同样 503 且零请求（reasonCode=token-too-short-min-16）', async () => {
    const server = gateway();
    const shortToken = 'short-token-x';
    process.env.HEALTH_PROFILE_SOURCE = 'fhir-gateway';
    process.env.FHIR_GATEWAY_BASE_URL = server.origin;
    process.env.FHIR_GATEWAY_TOKEN = shortToken;
    _setHealthProfileSourceForTest(null);

    expect((await get(`/api/v1/patient-profile/${PATIENT}`)).status).toBe(503);
    expect(server.requests).toHaveLength(0);
    const source = (await (await get('/api/v1/patient-profile/source')).json()) as Envelope<Record<string, unknown>>;
    expect(source.data.reasonCode).toBe('token-too-short-min-16');
    expect(JSON.stringify(source)).not.toContain(shortToken);
  });
});

describe('S36-C2 读路径并发闸对真实装配同样生效', () => {
  it('2 并发打到真实网关：闸上限 1，peakActive=1，BUSY 不外发到 mock 网关', async () => {
    const server = gateway();
    useGateway(server.origin);
    const gate = new ProfileReadConcurrencyGate({ maxConcurrent: 1 });
    const gated = gateHealthProfileSource(defaultHealthProfileSource(), gate);

    const settled = await Promise.allSettled([gated.read(PATIENT), gated.read('p-paged')]);
    expect(settled.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(settled.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect(gate.snapshot().peakActive).toBe(1);
    expect(gate.snapshot().rejected).toBe(1);
    // 被拒的那次没有发请求：mock 只收到被放行的一次
    expect(server.requests.length).toBe(1);
    const transport = getFhirTransportReport();
    expect(transport.window?.requests).toBe(1);
    expect(hosts.every((host) => host === '127.0.0.1')).toBe(true);
  });
});
