/**
 * 路由访问策略单测 + 注册表策略断言（fail-closed：临床前缀下不允许匿名路由）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { describe, expect, it } from 'bun:test';

import { allRoutes } from '../../../src/bff/routeRegistry';
import { decideAccess, isStaffOnlyPath, STAFF_ONLY_PREFIXES, STAFF_ONLY_ROLES } from '../../../src/bff/routing/accessPolicy';

describe('decideAccess', () => {
  it('auth:true 路由要求登录；普通公开路由不要求', () => {
    expect(decideAccess({ auth: true }, '/api/v1/anything')).toEqual({ requiresAuth: true, requiresStaffRole: false });
    expect(decideAccess({ auth: false }, '/api/v1/anything')).toEqual({ requiresAuth: false, requiresStaffRole: false });
    expect(decideAccess({}, '/api/v1/anything')).toEqual({ requiresAuth: false, requiresStaffRole: false });
  });

  it('医护白名单前缀下的路由无论 auth 标志如何都要求登录与医护角色', () => {
    for (const auth of [true, false, undefined]) {
      expect(decideAccess({ auth }, '/api/v1/emr/versions')).toEqual({ requiresAuth: true, requiresStaffRole: true });
      expect(decideAccess({ auth }, '/api/v1/pharmacy/narcotics')).toEqual({ requiresAuth: true, requiresStaffRole: true });
    }
  });

  it('患者自助类路径不在白名单内', () => {
    expect(isStaffOnlyPath('/api/v1/patient/appointments')).toBe(false);
    expect(isStaffOnlyPath('/api/v1/internet/consultations')).toBe(false);
    expect(decideAccess({ auth: false }, '/api/v1/patient/appointments').requiresAuth).toBe(false);
  });

  it('前缀以路径段边界匹配，避免 /api/v1/qc 与 /api/v1/qcxxx 之外的误伤', () => {
    // 白名单条目均以 "/" 结尾或为完整段
    for (const p of STAFF_ONLY_PREFIXES) expect(p.endsWith('/')).toBe(true);
    expect(isStaffOnlyPath('/api/v1/qcxxx/a')).toBe(false);
    expect(isStaffOnlyPath('/api/v1/qc/a')).toBe(true);
  });
});

describe('路由注册表 × 访问策略', () => {
  it('注册表中落在医护白名单前缀下的路由，全部会被分发表要求登录', () => {
    const anonymousUnderStaffPrefix = allRoutes.filter(
      (def) => isStaffOnlyPath(def.path) && !decideAccess(def, def.path).requiresAuth,
    );
    expect(anonymousUnderStaffPrefix).toEqual([]);
  });

  it('医护角色白名单非空且包含 admin', () => {
    expect(STAFF_ONLY_ROLES.length).toBeGreaterThan(5);
    expect(STAFF_ONLY_ROLES).toContain('admin');
  });

  it('注册表中不存在 auth 为非布尔真值的异常取值（仅 true / false / 缺省）', () => {
    const odd = allRoutes.filter((def) => def.auth !== undefined && def.auth !== true && def.auth !== false);
    expect(odd).toEqual([]);
  });
});
