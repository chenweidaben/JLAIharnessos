/**
 * 健澜科技 jlmedaios - S44-C3 画像域端点鉴权一致性与越权回归
 *
 * 断言两件事（结构 + 运行期）：
 *  1) **结构**：`/source`、`/transport`、`/metrics`、`/contract`、患者读路径五个端点
 *     在路由表里都必须 `auth: true` 且挂同一个权限码 `patient_profile:read`，且全都落在 `/api/v1/patient-profile/` 前缀下；
 *     路由源码不得出现任何内联角色判断（判定只经 `requirePermissionCode` → `decidePermission`）。
 *  2) **运行期（完整 HTTP 栈，进程内）**：五个端点 × 四种身份 —— 无令牌 401、有角色但缺码 403、
 *     **admin 角色缺码仍 403（admin 直通不得发生）**、持码 200。
 *
 * harness 与 `healthProfileHttp.test.ts` 同一套中间件顺序（只替换传输层，不替换判定层）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { afterAll, beforeEach, describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { attachUser, newCtx, requireAuth, requireRole, signJwt } from '../../src/bff/middleware/auth';
import { withErrorHandler } from '../../src/bff/middleware/error';
import { withIdempotency } from '../../src/bff/middleware/idempotency';
import { withSecurityHeaders } from '../../src/bff/middleware/securityHeaders';
import { decideAccess, STAFF_ONLY_ROLES } from '../../src/bff/routing/accessPolicy';
import { buildRouteIndex, matchRoute } from '../../src/bff/routing/routeMatcher';
import { _setHealthProfileSourceForTest, allHealthProfileRoutes } from '../../src/bff/routes/healthProfile';
import { MemoryHealthProfileSource } from '../../src/bff/agents/healthProfileSource';
import { resetProfileReadMetrics } from '../../src/bff/agents/profileReadMetrics';
import { HEALTH_PROFILE_PERMISSIONS } from '../../src/bff/permissions';
import { ErrorCode, fail, json } from '../../src/bff/types';
import { RICH_BUNDLE } from '../fixtures/healthProfileRichBundle';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const index = buildRouteIndex(allHealthProfileRoutes);
/** 画像域全部读端点（C3 要求核对的三独立端点 + 患者读路径 + 契约端点） */
const ENDPOINTS = [
  '/api/v1/patient-profile/p-authz',
  '/api/v1/patient-profile/source',
  '/api/v1/patient-profile/transport',
  '/api/v1/patient-profile/metrics',
  '/api/v1/patient-profile/contract',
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
  _setHealthProfileSourceForTest(
    new MemoryHealthProfileSource(new Map([['p-authz', RICH_BUNDLE as unknown as Record<string, unknown>]])),
  );
});

afterAll(() => {
  _setHealthProfileSourceForTest(null);
});

describe('S44-C3 端点鉴权同源性（结构断言）', () => {
  const ROUTE_SOURCE = (): string => readFileSync(join(REPO_ROOT, 'src', 'bff', 'routes', 'healthProfile.ts'), 'utf8');

  it('五个端点全部 auth:true，且都落在画像域同一前缀下（含 :patientRef 动态段）', () => {
    expect(allHealthProfileRoutes).toHaveLength(ENDPOINTS.length);
    // 路由定义用动态段写法（:patientRef），与运行期实际请求的具体路径不同，这里按定义路径逐条核对
    const ROUTE_PATHS = [
      '/api/v1/patient-profile/:patientRef',
      '/api/v1/patient-profile/source',
      '/api/v1/patient-profile/transport',
      '/api/v1/patient-profile/metrics',
      '/api/v1/patient-profile/contract',
    ] as const;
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
    expect(sameGate).toBe(ENDPOINTS.length);
    const otherCodes = (source.match(/requirePermissionCode\(c, (?!HEALTH_PROFILE_PERMISSIONS\.READ\))/g) ?? []).length;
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
    expect(gateCount).toBeGreaterThanOrEqual(5);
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
