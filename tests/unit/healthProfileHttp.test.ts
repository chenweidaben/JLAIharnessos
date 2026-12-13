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

describe('S28-C1 读取异常在 HTTP 层的失败语义（不崩进程、不 200 半截）', () => {
  function throwingSource(error: unknown): HealthProfileSource {
    return {
      kind: 'test-db-readonly',
      read: async () => {
        throw error;
      },
    };
  }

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
