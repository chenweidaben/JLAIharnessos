/**
 * S26-C1：画像 API 路由级「完整 HTTP 栈」测试（进程内，不绑端口、不连库）
 *
 * 为什么这么写：生产 `src/bff/server.ts` 在模块顶层执行 `Bun.serve` 且 `handleFetch` 未导出，
 * 直接 import 会绑 8080 端口。本测试因此按 server.ts 的**同一中间件顺序**（去掉依赖 PG/Redis 的
 * 限流 / 租户上下文 / 会话台账 / 操作审计）组装进程内 dispatcher：Request → newCtx → attachUser
 * → 路由匹配 → requireAuth/requireRole → 权限码 → handler → withSecurityHeaders。
 * 断言的语义（401/403/200、权限码、契约字段集）与生产一致；harness 只替换传输层，不替换判定层。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { afterAll, beforeEach, describe, expect, it } from 'bun:test';

import { signJwt } from '../../src/bff/middleware/auth';
import { attachUser, newCtx, requireAuth, requireRole } from '../../src/bff/middleware/auth';
import { withErrorHandler } from '../../src/bff/middleware/error';
import { withIdempotency } from '../../src/bff/middleware/idempotency';
import { withSecurityHeaders } from '../../src/bff/middleware/securityHeaders';
import { decideAccess, STAFF_ONLY_ROLES } from '../../src/bff/routing/accessPolicy';
import { buildRouteIndex, matchRoute } from '../../src/bff/routing/routeMatcher';
import {
  _setHealthProfileSourceForTest,
  allHealthProfileRoutes,
} from '../../src/bff/routes/healthProfile';
import { HealthProfileSourceError, MemoryHealthProfileSource, type HealthProfileSource } from '../../src/bff/agents/healthProfileSource';
import { resetProfileReadMetrics } from '../../src/bff/agents/profileReadMetrics';
import {
  gateHealthProfileSource,
  ProfileReadConcurrencyGate,
} from '../../src/bff/agents/healthProfileReadConcurrency';
import {
  markFhirTransportAssembled,
  recordFhirTransportRequestStarted,
  recordFhirTransportResponse,
  resetFhirTransportMetrics,
} from '../../src/bff/agents/healthProfileFhirTransportMetrics';
import { PROFILE_ACCESS_EVENT_FIELDS } from '../../src/bff/agents/profileAccessLog';
import { ErrorCode, fail, json } from '../../src/bff/types';
import { RICH_BUNDLE } from '../fixtures/healthProfileRichBundle';

const index = buildRouteIndex(allHealthProfileRoutes);
const NOT_FOUND_RESPONSE = (traceId: string): Response =>
  json(fail(ErrorCode.NOT_FOUND, '路由不存在：', traceId), 404);

/** 与 server.ts 同序的进程内 dispatcher（见文件头说明） */
async function dispatch(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const ctx = newCtx(req, {}, url.searchParams, null, '127.0.0.1');
  attachUser(ctx);
  const matched = matchRoute(index, req.method, url.pathname);
  if (matched.kind !== 'hit') return NOT_FOUND_RESPONSE(ctx.traceId);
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

function token(roles: string[], permissions: string[]): string {
  return signJwt({ sub: 'doc-s26', name: '医生甲', roles, permissions });
}

function get(path: string, bearer?: string): Promise<Response> {
  return dispatch(
    new Request(`http://127.0.0.1:8080${path}`, {
      method: 'GET',
      headers: bearer === undefined ? {} : { authorization: `Bearer ${bearer}` },
    }),
  );
}

interface Envelope<T> {
  code: number;
  message: string;
  data: T;
  traceId?: string;
}

beforeEach(() => {
  resetProfileReadMetrics();
  _setHealthProfileSourceForTest(
    new MemoryHealthProfileSource(new Map([['p-rich', RICH_BUNDLE as unknown as Record<string, unknown>]])),
  );
});

afterAll(() => {
  _setHealthProfileSourceForTest(null);
});

describe('鉴权层：完整 HTTP 栈上的 401 / 403', () => {
  it('无令牌 → 401，不泄漏快照结构', async () => {
    const res = await get('/api/v1/patient-profile/p-rich');
    expect(res.status).toBe(401);
    const body = (await res.json()) as Envelope<unknown>;
    expect(body.code).toBe(ErrorCode.UNAUTHORIZED);
  });

  it('已登录但缺 patient_profile:read → 403（权限码单一入口生效）', async () => {
    const res = await get('/api/v1/patient-profile/p-rich', token(['doctor'], []));
    expect(res.status).toBe(403);
    const body = (await res.json()) as Envelope<unknown>;
    expect(body.code).toBe(ErrorCode.FORBIDDEN);
    expect(Object.keys(body.data ?? {})).toHaveLength(0);
  });

  it('report:* 通配不再能读 PHI：即使持有 report 通配仍 403', async () => {
    const res = await get('/api/v1/patient-profile/p-rich', token(['doctor'], ['report:*']));
    expect(res.status).toBe(403);
  });

  it('持 patient_profile:read 的医生 → 200', async () => {
    const res = await get('/api/v1/patient-profile/p-rich', token(['doctor'], ['patient_profile:read']));
    expect(res.status).toBe(200);
  });
});

describe('业务层：200 载荷口径', () => {
  it('memory 源恒带 realDataSourceConnected=false，且 source 如实标注', async () => {
    const res = await get('/api/v1/patient-profile/p-rich', token(['doctor'], ['patient_profile:read']));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Envelope<{
      source: string;
      realDataSourceConnected: boolean;
      contract: { snapshotKeys: string[]; dimensionFields: Record<string, string[]> };
      snapshot: Record<string, unknown>;
    }>;
    expect(body.code).toBe(ErrorCode.SUCCESS);
    expect(body.data.source).toBe('memory');
    expect(body.data.realDataSourceConnected).toBe(false);
    expect(body.data.snapshot.patientRef).toBe('Patient/p-rich');
    // 快照与 r43 冻结输出逐字相等（off 默认路径，不允许路由层偷改口径）
    expect(JSON.stringify(body.data.snapshot)).toBe(
      JSON.stringify({
        version: 'v1',
        patientRef: 'Patient/p-rich',
        asOf: body.data.snapshot.asOf,
        demographics: { birthDate: '1977-01-02', gender: 'male', ageYears: 49 },
        diagnoses: [
          {
            code: 'E11.9',
            system: 'http://hl7.org/fhir/sid/icd-10',
            display: '2型糖尿病',
            onsetDate: '2020-05-01',
            clinicalStatus: 'active',
          },
        ],
        medications: [
          {
            code: '860975',
            system: 'http://www.nlm.nih.gov/research/umls/rxnorm',
            display: '二甲双胍',
            status: 'active',
            authoredOn: '2026-11-01T01:00:00.000Z',
          },
        ],
        labs: [
          {
            code: '2339-0',
            display: '空腹血糖',
            value: 5.4,
            unit: 'mmol/L',
            effectiveAt: '2026-12-01T02:00:00.000Z',
            conflict: true,
          },
          {
            code: '2339-0',
            display: '空腹血糖',
            value: 7.1,
            unit: 'mmol/L',
            effectiveAt: '2026-12-01T02:00:00.000Z',
            conflict: true,
          },
          {
            code: '718-7',
            display: '血红蛋白',
            value: 14.2,
            unit: 'g/dL',
            effectiveAt: '2026-11-30T03:00:00.000Z',
            conflict: false,
          },
        ],
        followups: [{ plannedAt: '2027-01-10T01:00:00.000Z', status: 'booked', kind: 'appointment' }],
        risk: { level: 'high', score: 0.82, basis: ['RiskAssessment:high'] },
        missing: [
          { dimension: 'labs', code: 'CONFLICTING_VALUES', detail: 'same-code-same-time-different-value=1' },
        ],
        completeness: {
          demographics: 'present',
          diagnoses: 'present',
          medications: 'present',
          labs: 'partial',
          followups: 'present',
          risk: 'present',
        },
        redaction: { strippedFields: ['identifier', 'name', 'telecom'] },
      }),
    );
  });

  it('/contract 与快照字段集逐字一致（快照顶层键序 = 契约 snapshotKeys）', async () => {
    const contractRes = await get('/api/v1/patient-profile/contract', token(['doctor'], ['patient_profile:read']));
    expect(contractRes.status).toBe(200);
    const contract = (await contractRes.json()) as Envelope<{
      contractVersion: string;
      snapshotKeys: string[];
      dimensionFields: Record<string, string[]>;
      mappingMode: string;
      labelRegistryVersion: string;
    }>;

    const snapshotRes = await get('/api/v1/patient-profile/p-rich', token(['doctor'], ['patient_profile:read']));
    const snapshotBody = (await snapshotRes.json()) as Envelope<{
      snapshot: Record<string, unknown>;
      contract: { mappingMode: string; labelRegistryVersion: string };
    }>;
    const snapshot = snapshotBody.data.snapshot;

    expect(JSON.stringify(contract.data.snapshotKeys)).toBe(JSON.stringify(Object.keys(snapshot)));
    // S27-C2：信封新增键在 HTTP 出口可见，且快照响应里的 contract 与探针端点口径一致
    expect(contract.data.mappingMode).toBe('off');
    expect(contract.data.labelRegistryVersion).toBe('v1');
    expect(snapshotBody.data.contract.mappingMode).toBe(contract.data.mappingMode);
    expect(snapshotBody.data.contract.labelRegistryVersion).toBe(contract.data.labelRegistryVersion);
    const demo = snapshot.demographics as Record<string, unknown>;
    expect(JSON.stringify(contract.data.dimensionFields.demographics)).toBe(JSON.stringify(Object.keys(demo)));
    const lab = (snapshot.labs as Record<string, unknown>[])[0];
    expect(JSON.stringify(contract.data.dimensionFields.labs)).toBe(JSON.stringify(Object.keys(lab)));
  });

  it('/contract 同样受权限码保护（缺码 403）', async () => {
    const res = await get('/api/v1/patient-profile/contract', token(['doctor'], []));
    expect(res.status).toBe(403);
  });

  it('未登记患者 → 200 + 全维 absent + NO_ENTRIES 原因码（不 404、不空对象）', async () => {
    const res = await get('/api/v1/patient-profile/unknown', token(['doctor'], ['patient_profile:read']));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Envelope<{
      snapshot: { completeness: Record<string, string>; missing: { dimension: string; code: string }[] };
    }>;
    expect(body.data.snapshot.completeness.demographics).toBe('absent');
    const codes = body.data.snapshot.missing.map((m) => `${m.dimension}:${m.code}`);
    expect(codes).toContain('demographics:NO_ENTRIES');
    expect(codes).toContain('labs:NO_ENTRIES');
  });

  it('非法 patientRef（含空格/斜杠以外的非法字符）→ 400', async () => {
    const res = await get('/api/v1/patient-profile/%E7%94%BB%E5%83%8F', token(['doctor'], ['patient_profile:read']));
    expect(res.status).toBe(400);
  });

  it('未知路径 → 404（不误命中画像路由）', async () => {
    const res = await get('/api/v1/patient-profile-other/x', token(['doctor'], ['patient_profile:read']));
    expect(res.status).toBe(404);
  });

  it('路由层接通 MEDMUSE_FHIR_MAPPING：默认 off 无映射原因码，enforce 才追加', async () => {
    const tok = token(['doctor'], ['patient_profile:read']);
    const off = (await (await get('/api/v1/patient-profile/p-rich', tok)).json()) as Envelope<{
      snapshot: { missing: { detail: string }[] };
    }>;
    expect(off.data.snapshot.missing.map((m) => m.detail)).not.toContain('unit-not-declared:mmol/L');

    process.env.MEDMUSE_FHIR_MAPPING = 'enforce';
    try {
      const on = (await (await get('/api/v1/patient-profile/p-rich', tok)).json()) as Envelope<{
        snapshot: { missing: { detail: string }[] };
      }>;
      expect(on.data.snapshot.missing.map((m) => m.detail)).toContain('unit-not-declared:mmol/L');
    } finally {
      delete process.env.MEDMUSE_FHIR_MAPPING;
    }
  });
});

/** 抛错源（S28-C1 起共用；S29-C1 指标用例也需要） */
function throwingSource(error: unknown): HealthProfileSource {
  return {
    kind: 'test-db-readonly',
    read: async () => {
      throw error;
    },
  };
}

describe('S28-C1 读取异常在 HTTP 层的失败语义（不崩进程、不 200 半截）', () => {

  it('读取超时 → 503 + 50300（SERVICE_NOT_READY），message 带 [TIMEOUT]', async () => {
    _setHealthProfileSourceForTest(throwingSource(new HealthProfileSourceError('PROFILE_READ_TIMEOUT', '读取超过 3000ms 未返回')));
    const res = await get('/api/v1/patient-profile/p-rich', token(['doctor'], ['patient_profile:read']));
    expect(res.status).toBe(503);
    const body = (await res.json()) as Envelope<null>;
    expect(body.code).toBe(ErrorCode.SERVICE_UNAVAILABLE);
    expect(body.message).toContain('[TIMEOUT]');
    expect(body.data).toBeNull();
  });

  it('连接中断 → 503 + 50300，且不回显连接串', async () => {
    _setHealthProfileSourceForTest(throwingSource(new Error('connect ECONNREFUSED 127.0.0.1:5433')));
    const res = await get('/api/v1/patient-profile/p-rich', token(['doctor'], ['patient_profile:read']));
    expect(res.status).toBe(503);
    const body = (await res.json()) as Envelope<null>;
    expect(body.message).toContain('[CONNECTION]');
    expect(body.message.includes('127.0.0.1')).toBe(false);
  });

  it('行数超限 → 500 + 50000，reason=TRUNCATED（绝不静默返回截断数据）', async () => {
    _setHealthProfileSourceForTest(
      throwingSource(new HealthProfileSourceError('PROFILE_READ_LIMIT_EXCEEDED', '单条查询返回 6 行，超过上限 5')),
    );
    const res = await get('/api/v1/patient-profile/p-rich', token(['doctor'], ['patient_profile:read']));
    expect(res.status).toBe(500);
    const body = (await res.json()) as Envelope<null>;
    expect(body.code).toBe(ErrorCode.INTERNAL_ERROR);
    expect(body.message).toContain('[TRUNCATED]');
    expect(body.data).toBeNull();
  });

  it('读取异常后路由仍可继续服务（同进程下一个请求 200）', async () => {
    _setHealthProfileSourceForTest(throwingSource(new HealthProfileSourceError('PROFILE_READ_QUERY', 'boom')));
    const bad = await get('/api/v1/patient-profile/p-rich', token(['doctor'], ['patient_profile:read']));
    expect(bad.status).toBe(500);

    _setHealthProfileSourceForTest(
      new MemoryHealthProfileSource(new Map([['p-rich', RICH_BUNDLE as unknown as Record<string, unknown>]])),
    );
    const ok = await get('/api/v1/patient-profile/p-rich', token(['doctor'], ['patient_profile:read']));
    expect(ok.status).toBe(200);
  });
});

/** S29-C1：读路径可观测端点（进程内完整 HTTP 栈，含鉴权与路由优先级） */
describe('S29-C1 读路径可观测端点 /api/v1/patient-profile/metrics', () => {
  interface MetricsWindow {
    windowSize: number;
    reads: number;
    successes: number;
    failures: number;
    byReason: Record<string, number>;
    successRate: number | null;
    lastReadAt: string | null;
    lastOutcome: string | null;
  }
  interface MetricsReport {
    available: boolean;
    reason: string | null;
    window: MetricsWindow | null;
  }

  it('零样本 → 200 + available=false + window=null，响应体不含假零计数', async () => {
    const res = await get('/api/v1/patient-profile/metrics', token(['doctor'], ['patient_profile:read']));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Envelope<MetricsReport>;
    expect(body.code).toBe(0);
    expect(body.data.available).toBe(false);
    expect(body.data.reason).toBe('no-reads-yet');
    expect(body.data.window).toBeNull();
    expect(JSON.stringify(body.data).includes('byReason')).toBe(false);
  });

  it('缺 patient_profile:read → 403（指标端点不绕过权限码）', async () => {
    const res = await get('/api/v1/patient-profile/metrics', token(['doctor'], []));
    expect(res.status).toBe(403);
    const body = (await res.json()) as Envelope<unknown>;
    expect(body.code).toBe(ErrorCode.FORBIDDEN);
  });

  it('无令牌 → 401', async () => {
    const res = await get('/api/v1/patient-profile/metrics');
    expect(res.status).toBe(401);
  });

  it('静态路径优先于 :patientRef：/metrics 不会被当成患者引用', async () => {
    const res = await get('/api/v1/patient-profile/metrics', token(['doctor'], ['patient_profile:read']));
    const body = (await res.json()) as Envelope<unknown>;
    // 若被 :patientRef 捕获，data 会是快照视图（含 snapshot 键）而不是指标视图
    expect(Object.keys(body.data as Record<string, unknown>)).not.toContain('snapshot');
    expect(Object.keys(body.data as Record<string, unknown>)).toContain('available');
  });

  it('成功 + 失败各一次后：reads=2 / successes=1 / failures=1 / byReason.QUERY=1', async () => {
    const okRes = await get('/api/v1/patient-profile/p-rich', token(['doctor'], ['patient_profile:read']));
    expect(okRes.status).toBe(200);

    _setHealthProfileSourceForTest(throwingSource(new HealthProfileSourceError('PROFILE_READ_QUERY', 'boom')));
    const badRes = await get('/api/v1/patient-profile/p-rich', token(['doctor'], ['patient_profile:read']));
    expect(badRes.status).toBe(500);

    const res = await get('/api/v1/patient-profile/metrics', token(['doctor'], ['patient_profile:read']));
    const body = (await res.json()) as Envelope<MetricsReport>;
    const w = body.data.window;
    if (w === null) throw new Error('window 不应为 null');
    expect(body.data.available).toBe(true);
    expect(body.data.reason).toBeNull();
    expect(w.reads).toBe(2);
    expect(w.successes).toBe(1);
    expect(w.failures).toBe(1);
    expect(w.byReason.QUERY).toBe(1);
    expect(w.byReason.TIMEOUT).toBe(0);
    expect(w.successRate).toBeCloseTo(0.5, 10);
    expect(w.lastOutcome).toBe('QUERY');
  });

  it('超时与截断分别可辨识：503 后 byReason.TIMEOUT=1，500 后 byReason.TRUNCATED=1', async () => {
    _setHealthProfileSourceForTest(throwingSource(new HealthProfileSourceError('PROFILE_READ_TIMEOUT', '读取超过 3000ms 未返回')));
    expect((await get('/api/v1/patient-profile/p-rich', token(['doctor'], ['patient_profile:read']))).status).toBe(503);

    _setHealthProfileSourceForTest(
      throwingSource(new HealthProfileSourceError('PROFILE_READ_LIMIT_EXCEEDED', '单条查询返回 6 行，超过上限 5')),
    );
    expect((await get('/api/v1/patient-profile/p-rich', token(['doctor'], ['patient_profile:read']))).status).toBe(500);

    const res = await get('/api/v1/patient-profile/metrics', token(['doctor'], ['patient_profile:read']));
    const body = (await res.json()) as Envelope<MetricsReport>;
    const w = body.data.window;
    if (w === null) throw new Error('window 不应为 null');
    expect(w.byReason.TIMEOUT).toBe(1);
    expect(w.byReason.TRUNCATED).toBe(1);
    expect(w.byReason.SOURCE_CLOSED).toBe(0);
    expect(w.failures).toBe(2);
  });

  it('400（非法引用）不计入读失败：只统计真正走到数据源的读', async () => {
    const res = await get('/api/v1/patient-profile/bad%20ref%2F', token(['doctor'], ['patient_profile:read']));
    expect(res.status).toBe(400);

    const metrics = await get('/api/v1/patient-profile/metrics', token(['doctor'], ['patient_profile:read']));
    const body = (await metrics.json()) as Envelope<MetricsReport>;
    expect(body.data.available).toBe(false);
    expect(body.data.window).toBeNull();
  });
});

/** S34-C1：数据源 descriptor 端点（完整 HTTP 栈；环境变量按用例临时注入并还原） */
describe('S34-C1 数据源 descriptor /api/v1/patient-profile/source', () => {
  interface DescriptorBody {
    kind: string;
    transport: string;
    authMode: string;
    configured: boolean;
    servingReads: boolean;
    timeoutMs: number;
    maxRows: number;
    limitsEnforced: boolean;
    writePolicy: string;
    baseOrigin: string | null;
    tokenPresent: boolean;
    reasonCode: string | null;
  }
  const ENV_KEYS = [
    'HEALTH_PROFILE_SOURCE',
    'TEST_DATABASE_URL',
    'FHIR_GATEWAY_BASE_URL',
    'FHIR_GATEWAY_TOKEN',
    'PROFILE_READ_TIMEOUT_MS',
    'PROFILE_READ_MAX_ROWS',
  ] as const;

  async function withEnv<T>(values: Partial<Record<(typeof ENV_KEYS)[number], string>>, fn: () => Promise<T>): Promise<T> {
    const saved = new Map<string, string | undefined>();
    for (const key of ENV_KEYS) {
      saved.set(key, process.env[key]);
      delete process.env[key];
    }
    for (const [key, value] of Object.entries(values)) process.env[key] = value;
    try {
      return await fn();
    } finally {
      for (const key of ENV_KEYS) {
        const previous = saved.get(key);
        if (previous === undefined) delete process.env[key];
        else process.env[key] = previous;
      }
    }
  }

  async function descriptor(values: Partial<Record<(typeof ENV_KEYS)[number], string>>): Promise<DescriptorBody> {
    return withEnv(values, async () => {
      const res = await get('/api/v1/patient-profile/source', token(['doctor'], ['patient_profile:read']));
      expect(res.status).toBe(200);
      const body = (await res.json()) as Envelope<DescriptorBody>;
      expect(body.code).toBe(ErrorCode.SUCCESS);
      return body.data;
    });
  }

  it('默认 memory：configured=true、零 IO、不落护栏；静态路径优先于 :patientRef', async () => {
    const data = await descriptor({});
    expect(data).toMatchObject({
      kind: 'memory',
      transport: 'none',
      authMode: 'none',
      configured: true,
      servingReads: true,
      limitsEnforced: false,
      baseOrigin: null,
      tokenPresent: false,
      reasonCode: null,
    });
    expect(Object.keys(data as unknown as Record<string, unknown>)).not.toContain('snapshot');
  });

  it('缺 patient_profile:read → 403；无令牌 → 401（descriptor 不绕过权限码）', async () => {
    const forbidden = await get('/api/v1/patient-profile/source', token(['doctor'], []));
    expect(forbidden.status).toBe(403);
    const anonymous = await get('/api/v1/patient-profile/source');
    expect(anonymous.status).toBe(401);
  });

  it('test-db-readonly：baseOrigin 去尽凭据/查询/片段，响应体无密码原文', async () => {
    const data = await withEnv(
      {
        HEALTH_PROFILE_SOURCE: 'test-db-readonly',
        TEST_DATABASE_URL: 'postgres://reader:secretpass@127.0.0.1:5433/jl_s10_it?sslmode=disable',
      },
      async () => {
        const res = await get('/api/v1/patient-profile/source', token(['doctor'], ['patient_profile:read']));
        const body = (await res.json()) as Envelope<DescriptorBody>;
        const text = JSON.stringify(body);
        expect(text).not.toContain('secretpass');
        expect(text).not.toContain('reader');
        expect(text).not.toContain('sslmode');
        return body.data;
      },
    );
    expect(data).toMatchObject({
      kind: 'test-db-readonly',
      transport: 'pg-readonly',
      configured: true,
      servingReads: true,
      limitsEnforced: true,
      baseOrigin: 'postgres://127.0.0.1:5433',
      reasonCode: null,
    });
  });

  it('fhir-gateway 非法配置：configured=false + 稳定原因码；响应体与错误 detail 均无令牌', async () => {
    const secret = 'token-0123456789abcdef';
    const data = await withEnv(
      {
        HEALTH_PROFILE_SOURCE: 'fhir-gateway',
        FHIR_GATEWAY_BASE_URL: 'http://fhir.example.internal/r4',
        FHIR_GATEWAY_TOKEN: secret,
      },
      async () => {
        const res = await get('/api/v1/patient-profile/source', token(['doctor'], ['patient_profile:read']));
        const body = (await res.json()) as Envelope<DescriptorBody>;
        expect(JSON.stringify(body)).not.toContain(secret);
        expect(JSON.stringify(body)).not.toContain(secret.slice(0, 8));
        return body.data;
      },
    );
    expect(data).toMatchObject({
      kind: 'fhir-gateway',
      configured: false,
      servingReads: false,
      tokenPresent: true,
      baseOrigin: null,
      reasonCode: 'base-url-scheme-not-https-or-loopback',
    });
  });

  it('fhir-gateway 合法配置：configured=true 但仍 servingReads=false（未装配），baseOrigin 只留 origin', async () => {
    const secret = 'token-0123456789abcdef';
    const data = await withEnv(
      {
        HEALTH_PROFILE_SOURCE: 'fhir-gateway',
        FHIR_GATEWAY_BASE_URL: 'https://fhir.example.internal/r4/?q=leak',
        FHIR_GATEWAY_TOKEN: secret,
      },
      async () => {
        const res = await get('/api/v1/patient-profile/source', token(['doctor'], ['patient_profile:read']));
        const body = (await res.json()) as Envelope<DescriptorBody>;
        const text = JSON.stringify(body);
        // 查询串带敏感值时，该 baseUrl 整体判非法：不装配、不回显
        expect(text).not.toContain('leak');
        expect(text).not.toContain(secret);
        return body.data;
      },
    );
    expect(data.reasonCode).toBe('base-url-has-query');
    expect(data.configured).toBe(false);

    const clean = await descriptor({
      HEALTH_PROFILE_SOURCE: 'fhir-gateway',
      FHIR_GATEWAY_BASE_URL: 'https://fhir.example.internal/r4/',
      FHIR_GATEWAY_TOKEN: secret,
    });
    expect(clean).toMatchObject({
      kind: 'fhir-gateway',
      transport: 'http-fhir',
      authMode: 'bearer-token',
      configured: true,
      servingReads: false,
      baseOrigin: 'https://fhir.example.internal',
      reasonCode: null,
    });
  });
});


/** S34-C2：传输层可观测端点（独立端点，三态语义，静态路径优先） */
describe('S34-C2 传输层可观测端点 /api/v1/patient-profile/transport', () => {
  interface TransportReport {
    available: boolean;
    reason: string | null;
    window: Record<string, unknown> | null;
  }

  it('默认（未装配）→ 200 + available=false + transport-not-assembled + window=null，无计数键', async () => {
    resetFhirTransportMetrics();
    const res = await get('/api/v1/patient-profile/transport', token(['doctor'], ['patient_profile:read']));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Envelope<TransportReport>;
    expect(body.data.available).toBe(false);
    expect(body.data.reason).toBe('transport-not-assembled');
    expect(body.data.window).toBeNull();
    expect(JSON.stringify(body.data)).not.toContain('requests');
  });

  it('缺 patient_profile:read → 403；无令牌 → 401（不绕过权限码）', async () => {
    expect((await get('/api/v1/patient-profile/transport', token(['doctor'], []))).status).toBe(403);
    expect((await get('/api/v1/patient-profile/transport')).status).toBe(401);
  });

  it('已装配 + 一条样本 → available=true，计数来自传输层真实记录', async () => {
    resetFhirTransportMetrics();
    markFhirTransportAssembled();
    recordFhirTransportRequestStarted(0, '2026-12-14T00:00:00.000Z');
    recordFhirTransportResponse(429, 64);
    const res = await get('/api/v1/patient-profile/transport', token(['doctor'], ['patient_profile:read']));
    const body = (await res.json()) as Envelope<TransportReport>;
    expect(body.data.available).toBe(true);
    expect(body.data.reason).toBeNull();
    expect(body.data.window).toMatchObject({ requests: 1, status429: 1, responseBytes: 64, lastErrorCode: 'PROFILE_READ_CONNECTION' });
  });

  it('静态路径优先于 :patientRef：/transport 不被当成患者引用', async () => {
    const res = await get('/api/v1/patient-profile/transport', token(['doctor'], ['patient_profile:read']));
    const body = (await res.json()) as Envelope<unknown>;
    expect(Object.keys(body.data as Record<string, unknown>)).not.toContain('snapshot');
    expect(Object.keys(body.data as Record<string, unknown>)).toContain('available');
  });
});

/** S36-C1：并发闸在 HTTP 层的快失败语义与槽位归还（进程内完整栈 + 注入带闸源） */
describe('S36-C1 读路径有界并发（HTTP 层：503 [BUSY] 与槽位归还）', () => {
  const tok = (): string => token(['doctor'], ['patient_profile:read']);

  it('并发达上限 → 503 + 50300 + [BUSY]；被拒请求不计入读指标，放行请求照常 200', async () => {
    resetProfileReadMetrics();
    const gate = new ProfileReadConcurrencyGate({ maxConcurrent: 1 });
    let release: () => void = () => {};
    const hang = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow: HealthProfileSource = {
      kind: 'memory',
      async read() {
        await hang;
        return {
          kind: 'memory',
          bundle: { resourceType: 'Bundle', type: 'collection', entry: [] },
          statements: [],
          realDataSourceConnected: false,
          stats: null,
        };
      },
    };
    _setHealthProfileSourceForTest(gateHealthProfileSource(slow, gate));

    const first = get('/api/v1/patient-profile/p-slow', tok());
    await new Promise((resolve) => setTimeout(resolve, 5)); // 第 1 个已过闸在途
    const second = await get('/api/v1/patient-profile/p-other', tok());
    expect(second.status).toBe(503);
    const body = (await second.json()) as Envelope<null>;
    expect(body.code).toBe(ErrorCode.SERVICE_UNAVAILABLE);
    expect(body.message).toContain('[BUSY]');
    expect(body.message).not.toContain('127.0.0.1'); // 不泄漏任何主机/配置
    expect(body.data).toBeNull();

    release();
    expect((await first).status).toBe(200);

    const metrics = await get('/api/v1/patient-profile/metrics', tok());
    const metricsBody = (await metrics.json()) as Envelope<{ window: { reads: number; byReason: Record<string, number> } | null }>;
    // 只有放行的 1 次读进指标；BUSY 不是读失败（六类原因码里也没有它）
    expect(metricsBody.data.window?.reads).toBe(1);
    expect(metricsBody.data.window?.byReason.CONNECTION).toBe(0);
    expect(metricsBody.data.window?.byReason.TIMEOUT).toBe(0);
    expect(gate.snapshot().rejected).toBe(1);
    expect(gate.snapshot().active).toBe(0);
  });

  it('连续 20 次读取超时：每次 503 [TIMEOUT]，槽位全部归还，之后同进程仍 200', async () => {
    const gate = new ProfileReadConcurrencyGate({ maxConcurrent: 2 });
    const throwing: HealthProfileSource = {
      kind: 'test-db-readonly',
      async read() {
        throw new HealthProfileSourceError('PROFILE_READ_TIMEOUT', '读取超过 3000ms 未返回');
      },
    };
    _setHealthProfileSourceForTest(gateHealthProfileSource(throwing, gate));

    for (let i = 0; i < 20; i += 1) {
      const res = await get('/api/v1/patient-profile/p-timeout', tok());
      expect(res.status).toBe(503);
      const body = (await res.json()) as Envelope<null>;
      expect(body.message).toContain('[TIMEOUT]');
      expect(gate.snapshot().active).toBe(0); // 槽位必归还
    }

    // 换健康源（同一个闸）：20 次超时没有泄漏槽位
    _setHealthProfileSourceForTest(
      gateHealthProfileSource(
        new MemoryHealthProfileSource(new Map([['p-rich', RICH_BUNDLE as unknown as Record<string, unknown>]])),
        gate,
      ),
    );
    const healthy = await get('/api/v1/patient-profile/p-rich', tok());
    expect(healthy.status).toBe(200);
    expect(gate.snapshot().active).toBe(0);
    expect(gate.snapshot().completed).toBe(21);
  });
});
/** S35-C2：两个运维只读端点的访问审计（默认 off 零输出；on 一行结构化 JSON；患者维度「不适用」） */
describe('S35-C2 /source 与 /transport 访问审计（MEDMUSE_PROFILE_ACCESS_LOG）', () => {
  const ENV_KEYS = ['MEDMUSE_PROFILE_ACCESS_LOG', 'MEDMUSE_FHIR_MAPPING', 'HEALTH_PROFILE_SOURCE', 'FHIR_GATEWAY_BASE_URL', 'FHIR_GATEWAY_TOKEN'] as const;
  const realInfo = console.info;

  /** 采集 console.info（默认 sink 只写进程日志），并保证还原 */
  function captureLines(): { lines: string[]; restore: () => void } {
    const lines: string[] = [];
    console.info = (...args: unknown[]): void => {
      lines.push(args.map((arg) => String(arg)).join(' '));
    };
    return { lines, restore: (): void => { console.info = realInfo; } };
  }

  async function withEnv<T>(values: Partial<Record<(typeof ENV_KEYS)[number], string>>, fn: () => Promise<T>): Promise<T> {
    const saved = new Map<string, string | undefined>();
    for (const key of ENV_KEYS) {
      saved.set(key, process.env[key]);
      delete process.env[key];
    }
    for (const [key, value] of Object.entries(values)) process.env[key] = value;
    try {
      return await fn();
    } finally {
      for (const key of ENV_KEYS) {
        const previous = saved.get(key);
        if (previous === undefined) delete process.env[key];
        else process.env[key] = previous;
      }
    }
  }

  it('默认 off：两个端点都不产生任何审计行（连事件都不构造）', async () => {
    const { lines, restore } = captureLines();
    try {
      await withEnv({}, async () => {
        expect((await get('/api/v1/patient-profile/source', token(['doctor'], ['patient_profile:read']))).status).toBe(200);
        expect((await get('/api/v1/patient-profile/transport', token(['doctor'], ['patient_profile:read']))).status).toBe(200);
      });
    } finally {
      restore();
    }
    expect(lines).toHaveLength(0);
  });

  it('on + 200：/source 恰写一行，患者字段为 not-applicable、source 为 endpoint:<path>、不伪造 patientRef', async () => {
    const { lines, restore } = captureLines();
    try {
      await withEnv({ MEDMUSE_PROFILE_ACCESS_LOG: 'on' }, async () => {
        expect((await get('/api/v1/patient-profile/source', token(['doctor'], ['patient_profile:read']))).status).toBe(200);
      });
    } finally {
      restore();
    }

    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual([...PROFILE_ACCESS_EVENT_FIELDS]);
    expect(parsed.event).toBe('profile_access');
    expect(parsed.patientRefHash).toBe('not-applicable');
    expect(parsed.hashAlgorithm).toBe('not-applicable');
    expect(parsed.asOf).toBe('not-applicable');
    expect(parsed.source).toBe('endpoint:/api/v1/patient-profile/source');
    expect(parsed.outcome).toBe('OK');
    expect(parsed.permissionCode).toBe('patient_profile:read');
    expect(parsed.actorId).toBe('doc-s26');
    expect(parsed.mappingMode).toBe('off');
    // 反证：事件里没有 patientRef 字段，也没有任何假哈希
    expect(Object.keys(parsed)).not.toContain('patientRef');
    expect(String(parsed.patientRefHash)).not.toMatch(/^sha256:/);
  });

  it('on + 403：/transport 记 PERMISSION_DENIED（结果码复用既有字典），路径写实到端点', async () => {
    const { lines, restore } = captureLines();
    try {
      await withEnv({ MEDMUSE_PROFILE_ACCESS_LOG: 'on' }, async () => {
        expect((await get('/api/v1/patient-profile/transport', token(['doctor'], []))).status).toBe(403);
      });
    } finally {
      restore();
    }

    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]) as Record<string, unknown>;
    expect(parsed.outcome).toBe('PERMISSION_DENIED');
    expect(parsed.source).toBe('endpoint:/api/v1/patient-profile/transport');
    expect(parsed.patientRefHash).toBe('not-applicable');
  });

  it('on 但未认证（401）：请求在鉴权中间件即被挡，审计不落（不把未进入处理链的访问记成已审计）', async () => {
    const { lines, restore } = captureLines();
    try {
      await withEnv({ MEDMUSE_PROFILE_ACCESS_LOG: 'on' }, async () => {
        expect((await get('/api/v1/patient-profile/source')).status).toBe(401);
      });
    } finally {
      restore();
    }
    expect(lines).toHaveLength(0);
  });

  it('审计行不含连接串 / 令牌 / 任何环境变量原文', async () => {
    const secret = 'token-0123456789abcdef';
    const { lines, restore } = captureLines();
    try {
      await withEnv(
        { MEDMUSE_PROFILE_ACCESS_LOG: 'on', HEALTH_PROFILE_SOURCE: 'fhir-gateway', FHIR_GATEWAY_BASE_URL: 'https://fhir.example.internal/r4', FHIR_GATEWAY_TOKEN: secret },
        async () => {
          expect((await get('/api/v1/patient-profile/source', token(['doctor'], ['patient_profile:read']))).status).toBe(200);
        },
      );
    } finally {
      restore();
    }
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain(secret);
    expect(lines[0]).not.toContain('fhir.example.internal');
    expect(lines[0]).not.toContain('Bearer');
  });
});

