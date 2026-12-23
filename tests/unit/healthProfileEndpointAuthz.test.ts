/**
 * 健澜科技 jlmedaios - S44-C3 画像域端点鉴权一致性与越权回归
 *
 * （S45-C2 扩到六个端点；r81/S62 第 7 批 P2-A 追加 `/provenance-summary` 后为七个；
 * 第 8 批 P2-C 追加 `/provenance-trend` 后为八个）
 *
 * 断言（结构 + 运行期）：
 *  1) **结构**：`/source`、`/transport`、`/metrics`、`/contract`、患者读路径、S45 新增的
 *     `/authz-metrics`、P2-A 新增的 `/provenance-summary`、P2-C 新增的 `/provenance-trend`
 *     各端点在路由表里都必须 `auth: true`
 *     且挂同一个权限码 `patient_profile:read`，且全都落在 `/api/v1/patient-profile/` 前缀下；
 *     路由源码不得出现任何内联角色判断。
 *  2) **运行期（完整 HTTP 栈，进程内）**：每个端点 × 四种身份 —— 无令牌 401、有角色但缺码 403、
 *     **admin 角色缺码仍 403（admin 直通不得发生）**、持码 200。
 *  3) **S45-C2 可观测闭环**：admin 无码被拒后，持码者读 `/authz-metrics` 能看到
 *     `byDenyCause.phi-admin-bypass-blocked` 计数 —— 「403 为什么 403」在值班侧可见，且报文不含主体标识。
 *
 * harness 与 `healthProfileHttp.test.ts` 同一套中间件顺序（只替换传输层，不替换判定层）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, beforeEach, describe, expect, it } from 'bun:test';

import { resetAuthzDecisionMetrics } from '../../src/bff/agents/authzDecisionMetrics';
import { MemoryHealthProfileSource } from '../../src/bff/agents/healthProfileSource';
import { resetProfileReadMetrics } from '../../src/bff/agents/profileReadMetrics';
import { attachUser, newCtx, requireAuth, requireRole, signJwt } from '../../src/bff/middleware/auth';
import { withErrorHandler } from '../../src/bff/middleware/error';
import { withIdempotency } from '../../src/bff/middleware/idempotency';
import { withSecurityHeaders } from '../../src/bff/middleware/securityHeaders';
import { HEALTH_PROFILE_PERMISSIONS } from '../../src/bff/permissions';
import { _setHealthProfileSourceForTest, allHealthProfileRoutes } from '../../src/bff/routes/healthProfile';
import { decideAccess, STAFF_ONLY_ROLES } from '../../src/bff/routing/accessPolicy';
import { buildRouteIndex, matchRoute } from '../../src/bff/routing/routeMatcher';
import { ErrorCode, fail, json } from '../../src/bff/types';
import { RICH_BUNDLE } from '../fixtures/healthProfileRichBundle';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const index = buildRouteIndex(allHealthProfileRoutes);
/** 画像域全部读端点（三独立端点 + 患者读路径 + 契约端点 + S45-C2 判定可观测端点 + P2-A 可信度汇总端点 + P2-C 趋势端点） */
const ENDPOINTS = [
  '/api/v1/patient-profile/p-authz',
  '/api/v1/patient-profile/source',
  '/api/v1/patient-profile/transport',
  '/api/v1/patient-profile/metrics',
  '/api/v1/patient-profile/contract',
  '/api/v1/patient-profile/authz-metrics',
  '/api/v1/patient-profile/provenance-summary?patientRef=p-authz',
  '/api/v1/patient-profile/provenance-trend?patientRef=p-authz&asOf=2026-12-20T00:00:00.000Z&windows=2&stepDays=30',
] as const;

const NOT_FOUND_RESPONSE = (traceId: string): Response => json(fail(ErrorCode.NOT_FOUND, '路由不存在：', traceId), 404);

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
  return signJwt({ sub: 'authz-s44', name: '值班甲', roles, permissions });
}

function get(path: string, bearer?: string): Promise<Response> {
  return dispatch(
    new Request(`http://127.0.0.1:8080${path}`, {
      method: 'GET',
      headers: bearer === undefined ? {} : { authorization: `Bearer ${bearer}` },
    }),
  );
}

beforeEach(() => {
  resetProfileReadMetrics();
  resetAuthzDecisionMetrics();
  _setHealthProfileSourceForTest(
    new MemoryHealthProfileSource(new Map([['p-authz', RICH_BUNDLE]])),
  );
});

afterAll(() => {
  _setHealthProfileSourceForTest(null);
});

describe('S44-C3 端点鉴权同源性（结构断言）', () => {
  const ROUTE_SOURCE = (): string => readFileSync(join(REPO_ROOT, 'src', 'bff', 'routes', 'healthProfile.ts'), 'utf8');

  it('六个端点全部 auth:true，且都落在画像域同一前缀下（含 :patientRef 动态段）', () => {
    expect(allHealthProfileRoutes).toHaveLength(ENDPOINTS.length);
    // 路由定义用动态段写法（:patientRef），与运行期实际请求的具体路径不同，这里按定义路径逐条核对
    const ROUTE_PATHS = [
      '/api/v1/patient-profile/:patientRef',
      '/api/v1/patient-profile/provenance-summary',
      '/api/v1/patient-profile/provenance-trend',
      '/api/v1/patient-profile/source',
      '/api/v1/patient-profile/transport',
      '/api/v1/patient-profile/metrics',
      '/api/v1/patient-profile/contract',
      '/api/v1/patient-profile/authz-metrics',
    ] as const;
    expect(ROUTE_PATHS).toHaveLength(ENDPOINTS.length);
    for (const routePath of ROUTE_PATHS) {
      const def = allHealthProfileRoutes.find((r) => r.path === routePath);
      expect(def).toBeDefined();
      expect(def?.auth).toBe(true);
    }
    // 患者读路径是动态段：单独校验它存在且 auth:true（静态路径优先注册，避免被 :patientRef 吞掉）
    const patientRoute = allHealthProfileRoutes.find((r) => r.path === '/api/v1/patient-profile/:patientRef');
    expect(patientRoute?.auth).toBe(true);
  });

  it('/api/v1 前缀口径一致：画像域全部路由都在 /api/v1/patient-profile/ 下（无裸路径、无旁挂）', () => {
    for (const route of allHealthProfileRoutes) {
      expect(route.path.startsWith('/api/v1/patient-profile/')).toBe(true);
    }
    // 路由定义本身不携带权限码字段（权限只挂在 handler 的守卫调用上），因此「同一码面」由下面的源码断言证明：
    // 每个 handler 都必须调用同一入口 + 同一码，且不得出现第二个码。
    const source = ROUTE_SOURCE();
    const sameGate = (source.match(/requirePermissionCode\(c, HEALTH_PROFILE_PERMISSIONS\.READ\)/g) ?? []).length;
    expect(sameGate).toBe(ENDPOINTS.length);    const otherCodes = (source.match(/requirePermissionCode\(c, (?!HEALTH_PROFILE_PERMISSIONS\.READ\))/g) ?? []).length;
    expect(otherCodes).toBe(0);
  });

  it('路由源码无内联角色判断：判定只经 requirePermissionCode（不得出现 roles.includes / === "admin" / isAdmin）', () => {
    const source = ROUTE_SOURCE();

    const forbidden = [
      /roles\.includes/,
      /roles\s*===\s*['"]admin['"]/,
      /isAdmin/,
      /user\.role\s*===/,
      /role\s*===\s*['"]admin['"]/,
    ];
    for (const pattern of forbidden) {
      expect(pattern.test(source)).toBe(false);
    }
    // 正例：每个端点的处理函数都调用同一入口
    const gateCount = (source.match(/requirePermissionCode\(c, HEALTH_PROFILE_PERMISSIONS\.READ\)/g) ?? []).length;
    expect(gateCount).toBe(ENDPOINTS.length);
  });
});

describe('S44-C3 越权回归（完整 HTTP 栈）', () => {
  for (const endpoint of ENDPOINTS) {
    it(`${endpoint} 无令牌 → 401`, async () => {
      const res = await get(endpoint);
      expect(res.status).toBe(401);
      const body = (await res.json()) as { code: number };
      expect(body.code).toBe(ErrorCode.UNAUTHORIZED);
    });

    it(`${endpoint} 有医生角色但缺 patient_profile:read → 403（真实越权拦截）`, async () => {
      const res = await get(endpoint, token(['doctor'], []));
      expect(res.status).toBe(403);
      const body = (await res.json()) as { code: number; data: unknown };
      expect(body.code).toBe(ErrorCode.FORBIDDEN);
      expect(Object.keys((body.data ?? {}) as Record<string, unknown>)).toHaveLength(0);
    });

    it(`${endpoint} admin 角色但缺码 → 仍 403（admin 直通不得发生）`, async () => {
      const res = await get(endpoint, token(['admin'], []));
      expect(res.status).toBe(403);
      const body = (await res.json()) as { code: number };
      expect(body.code).toBe(ErrorCode.FORBIDDEN);
    });

    it(`${endpoint} 持 patient_profile:read → 200`, async () => {
      const res = await get(endpoint, token(['doctor'], [HEALTH_PROFILE_PERMISSIONS.READ]));
      expect(res.status).toBe(200);
    });
  }

  it('通配与相邻权限码不得越权读到画像（report:* / patient_profile:write 均 403）', async () => {
    for (const granted of [['report:*'], ['patient_profile:write'], ['patient_profile:read:*']]) {
      const res = await get('/api/v1/patient-profile/source', token(['doctor'], granted));
      expect(res.status).toBe(403);
    }
  });
});

describe('S45-C2 判定可观测闭环（403 为什么 403 在值班侧可见）', () => {
  it('admin 无码被拒后，持码者读 /authz-metrics 能看到 phi-admin-bypass-blocked 计数', async () => {
    const denied = await get('/api/v1/patient-profile/p-authz', token(['admin'], []));
    expect(denied.status).toBe(403);

    const view = await get('/api/v1/patient-profile/authz-metrics', token(['doctor'], [HEALTH_PROFILE_PERMISSIONS.READ]));
    expect(view.status).toBe(200);
    const body = (await view.json()) as {
      data: { available: boolean; window: { byDenyCause: Record<string, number>; byBasis: Record<string, number> } | null };
    };
    expect(body.data.available).toBe(true);
    expect(body.data.window).not.toBeNull();
    expect(body.data.window?.byDenyCause['phi-admin-bypass-blocked']).toBeGreaterThanOrEqual(1);
    // 该拒绝记在 none 档：admin 档计数不得因「有个 admin 来过」而无条件 +1
    expect(body.data.window?.byDenyCause['no-code']).toBe(0);
  });

  it('401 在 requireAuth 短路、不进本窗（如实口径：本窗只统计走到权限码判定的请求）', async () => {
    const unauthenticated = await get('/api/v1/patient-profile/source');
    expect(unauthenticated.status).toBe(401);
    const granted = await get('/api/v1/patient-profile/source', token(['doctor'], [HEALTH_PROFILE_PERMISSIONS.READ]));
    expect(granted.status).toBe(200);

    const view = await get('/api/v1/patient-profile/authz-metrics', token(['doctor'], [HEALTH_PROFILE_PERMISSIONS.READ]));
    const body = (await view.json()) as {
      data: {
        window: { byDenyCause: Record<string, number>; byBasis: Record<string, number>; decisions: number; denied: number } | null;
      };
    };
    // 401 由 `requireAuth` 在进 handler 之前短路，权限码守卫根本没机会执行：
    // 本窗「只统计走到权限码判定的请求」，因此 200（explicit）与本次读观测端点的 200 各计一次 = 2，
    // 而 `unauthenticated` 档保持 0 —— 这是**如实口径**，不是漏记（不编造「401 也进了权限面」的假象）。
    expect(body.data.window?.byDenyCause.unauthenticated).toBe(0);
    expect(body.data.window?.byBasis.explicit).toBe(2);
    expect(body.data.window?.decisions).toBe(2);
    expect(body.data.window?.denied).toBe(0);
  });

  it('观测端点报文不含任何主体 / 患者标识（复用同一 PHI 码，但只下发计数）', async () => {
    await get('/api/v1/patient-profile/p-authz', token(['doctor'], [HEALTH_PROFILE_PERMISSIONS.READ]));
    const view = await get('/api/v1/patient-profile/authz-metrics', token(['doctor'], [HEALTH_PROFILE_PERMISSIONS.READ]));
    const raw = await view.text();
    for (const forbidden of ['authz-s44', '值班甲', 'p-authz', 'userId', '"roles"', 'Bearer']) {
      expect(raw.includes(forbidden)).toBe(false);
    }
  });

  it('未登录读观测端点 → 401（不能靠「看计数」绕过权限面）', async () => {
    const res = await get('/api/v1/patient-profile/authz-metrics');
    expect(res.status).toBe(401);
  });

  it('观测端点是静态路径，未被 :patientRef 动态段吞掉（带码读到的是计数报文而非患者画像）', async () => {
    const res = await get('/api/v1/patient-profile/authz-metrics', token(['doctor'], [HEALTH_PROFILE_PERMISSIONS.READ]));
    const body = (await res.json()) as { data: Record<string, unknown> };
    expect(Object.keys(body.data)).toEqual(['available', 'reason', 'window']);
  });
});
