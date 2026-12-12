/**
 * 角色策略单一入口棘轮（S17-C2）
 *
 * 背景：S16-C2 已把「权限码」判定收口到 `authz.decidePermission`；
 * 本轮把「角色策略」也收口到 `authz.decideRoleAccess`，
 * 避免 middleware 与路由里出现第二套 `roles.includes(...)` 旁路判定——
 * 旁路判定的典型事故是「同一角色在一个入口被豁免、在另一个入口被拒」，或角色改名后某处漏改。
 *
 * 【安全不变量】角色判定不做 admin 豁免：院内 admin 不得进入 `/superadmin/*` 平台超管面
 * （该路由只认 superadmin 角色）；admin 豁免只属于权限码判定 `decidePermission`。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'bun:test';

import {
  decidePermission,
  decideRoleAccess,
  hasAnyRole,
  isAdminSubject,
} from '../../src/bff/authz';

const REPO_ROOT = join(import.meta.dir, '..', '..');

function source(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), 'utf8');
}

describe('decideRoleAccess 决策矩阵', () => {
  it('未登录（null / undefined）一律拒绝，basis=none', () => {
    for (const subject of [null, undefined]) {
      const decision = decideRoleAccess(subject, ['nurse']);
      expect(decision.allowed).toBe(false);
      expect(decision.basis).toBe('none');
      expect(decision.matchedRole).toBeNull();
    }
  });

  it('院内 admin 不因 admin 角色越过角色集合要求（superadmin 面严格隔离）', () => {
    const decision = decideRoleAccess({ roles: ['admin'] }, ['nurse', 'doctor']);
    expect(decision.allowed).toBe(false);
    expect(decision.basis).toBe('none');
    expect(decision.matchedRole).toBeNull();
    // 对照组：同一主体在权限码判定里仍有 admin 豁免，说明两套语义各自独立
    expect(decidePermission({ roles: ['admin'], permissions: [] }, 'anchor_review:manage').basis).toBe('admin');
  });

  it('命中任一角色即放行，basis=role 且回带命中角色', () => {
    const decision = decideRoleAccess({ roles: ['doctor', 'attending'] }, ['nurse', 'doctor']);
    expect(decision.allowed).toBe(true);
    expect(decision.basis).toBe('role');
    expect(decision.matchedRole).toBe('doctor');
  });

  it('角色不匹配即拒绝，basis=none', () => {
    const decision = decideRoleAccess({ roles: ['patient'] }, ['nurse', 'doctor']);
    expect(decision.allowed).toBe(false);
    expect(decision.basis).toBe('none');
    expect(decision.matchedRole).toBeNull();
  });

  it('要求角色集合为空 = 不限制角色（登录即放行，basis=role）', () => {
    const decision = decideRoleAccess({ roles: [] }, []);
    expect(decision.allowed).toBe(true);
    expect(decision.basis).toBe('role');
    expect(decision.matchedRole).toBeNull();
  });

  it('hasAnyRole 与 decideRoleAccess.allowed 完全等价（不允许两套实现漂移）', () => {
    const cases: Array<{ roles: string[]; required: string[] }> = [
      { roles: ['admin'], required: ['nurse'] },
      { roles: ['nurse'], required: ['nurse'] },
      { roles: ['patient'], required: ['nurse'] },
      { roles: [], required: [] },
    ];
    for (const c of cases) {
      const subject = { roles: c.roles };
      expect(hasAnyRole(subject, c.required)).toBe(decideRoleAccess(subject, c.required).allowed);
    }
    expect(hasAnyRole(null, ['nurse'])).toBe(false);
  });

  it('角色策略与权限码判定各自独立：admin 只在权限码维度豁免', () => {
    const admin = { roles: ['admin'], permissions: [] };
    expect(isAdminSubject(admin)).toBe(true);
    expect(decideRoleAccess(admin, ['nurse']).allowed).toBe(false);
    expect(decideRoleAccess(admin, ['superadmin']).allowed).toBe(false);
    expect(decideRoleAccess(admin, []).allowed).toBe(true);
    expect(decidePermission(admin, 'anchor_review:manage').basis).toBe('admin');
  });
});

describe('源码棘轮：不允许旁路判定（anchor 域 + 认证中间件）', () => {
  it('middleware/auth.ts 必须委托 decideRoleAccess，且不再自写 roles.some/includes', () => {
    const text = source('src/bff/middleware/auth.ts');
    expect(text).toContain('decideRoleAccess(');
    expect(text).toContain('decidePermission(');
    // 不允许再出现本地角色集合判定（admin 豁免/角色命中都必须在 authz 内）
    expect(text).not.toMatch(/c\.user\.roles\.some\(/);
    expect(text).not.toMatch(/roles\.includes\(r\)/);
  });

  it('anchor 复核路由只许经 requirePermissionCode / actorOf，不得自读 roles/permissions', () => {
    const text = source('src/bff/routes/anchorReview.ts');
    expect(text).toContain('requirePermissionCode(');
    expect(text).not.toMatch(/roles\.includes\(/);
    expect(text).not.toMatch(/permissions\?\.includes\(/);
    expect(text).not.toMatch(/c\.user\.permissions/);
  });

  it('authz.ts 是角色策略与权限码判定的唯一出处（两者均从此导出）', () => {
    const text = source('src/bff/authz.ts');
    expect(text).toContain('export function decideRoleAccess');
    expect(text).toContain('export function decidePermission');
    expect(text).toContain('export function isAdminSubject');
  });
});
