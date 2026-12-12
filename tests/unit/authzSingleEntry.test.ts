/**
 * S16-C2 权限判定「单一入口」单测 + 口径棘轮
 *
 * A. 决策函数 `decidePermission`（纯函数，零 DB）：
 *    admin 直通 → 显式权限码 → report:* 分组通配 → 拒绝；未登录一律拒绝；写类码绝不因分组码放行。
 * B. 口径棘轮（读源码，防止回退）：
 *    1) 路由层不得自行解析 `c.user.permissions`（判定必须走 requirePermissionCode）；
 *    2) `FROM iam.role_permissions` 只允许出现在单一读取入口 rolePermissionRepo.ts；
 *    3) `requirePermissionCode` 必须委托 decidePermission，auth 中间件里不再保留 'report:*' 字面量。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'bun:test';

import {
  type AuthzSubject,
  decidePermission,
  hasAnyRole,
  hasPermissionCode,
  isAdminSubject,
} from '../../src/bff/authz.js';

function subject(permissions: string[] = [], roles: string[] = ['doctor']): AuthzSubject {
  return { roles, permissions };
}

describe('decidePermission：admin → 显式 → 分组通配 → 拒绝', () => {
  it('未登录（null / 空主体）一律拒绝，basis=none', () => {
    expect(decidePermission(null, 'anchor_review:read')).toEqual({
      code: 'anchor_review:read',
      allowed: false,
      basis: 'none',
    });
    expect(hasPermissionCode(undefined, 'anchor_review:read')).toBe(false);
  });

  it('admin 角色直通任何权限码，basis=admin（唯一豁免路径）', () => {
    expect(decidePermission(subject([], ['admin']), 'anchor_review:manage')).toEqual({
      code: 'anchor_review:manage',
      allowed: true,
      basis: 'admin',
    });
    expect(isAdminSubject(subject([], ['admin']))).toBe(true);
    expect(isAdminSubject(null)).toBe(false);
  });

  it('显式权限码命中，basis=explicit；未命中则拒绝', () => {
    const s = subject(['anchor_review:read', 'anchor_gap:metrics']);
    expect(decidePermission(s, 'anchor_gap:metrics').basis).toBe('explicit');
    expect(decidePermission(s, 'anchor_review:manage')).toEqual({
      code: 'anchor_review:manage',
      allowed: false,
      basis: 'none',
    });
  });

  it('report:* 分组码仅对 :read 生效，绝不授予写类能力', () => {
    const s = subject(['report:clinical:read']);
    expect(decidePermission(s, 'emr:read').basis).toBe('report-group');
    expect(decidePermission(s, 'nursing-training:read').basis).toBe('report-group');
    // 写/审批类码：分组码不参与
    expect(decidePermission(s, 'anchor_review:manage').allowed).toBe(false);
    expect(decidePermission(s, 'emr:write').allowed).toBe(false);
    // 未登记的域 key 不放行
    expect(decidePermission(s, 'unknown-domain:read').allowed).toBe(false);
  });

  it('report:* 通配码放行全部 :read，但仍不放行写类', () => {
    const s = subject(['report:*']);
    expect(decidePermission(s, 'any-domain:read').basis).toBe('report-group');
    expect(decidePermission(s, 'anchor_review:manage').allowed).toBe(false);
  });

  it('hasAnyRole 只表达角色归属（不参与权限码判定）', () => {
    const s = subject([], ['doctor', 'nurse']);
    expect(hasAnyRole(s, ['nurse'])).toBe(true);
    expect(hasAnyRole(s, ['admin'])).toBe(false);
    expect(hasAnyRole(null, ['doctor'])).toBe(false);
  });
});

describe('权限口径棘轮（源码级防回退）', () => {
  it('路由层不得直接读 c.user.permissions 做判定', () => {
    const dir = join(process.cwd(), 'src', 'bff', 'routes');
    const offenders: string[] = [];
    for (const name of readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
      const text = readFileSync(join(dir, name), 'utf-8');
      if (/c\.user\.permissions\?\.includes\(|c\.user\.permissions\.includes\(/.test(text)) {
        offenders.push(name);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('requirePermissionCode 委托 decidePermission，且 auth 中间件不再自带分组表', () => {
    const auth = readFileSync(join(process.cwd(), 'src', 'bff', 'middleware', 'auth.ts'), 'utf-8');
    expect(auth).toContain('decidePermission(');
    expect(auth).toContain('import { decidePermission, decideRoleAccess }');
    expect(auth).not.toContain("'report:*'");
    expect(auth).not.toContain('REPORT_GROUP_DOMAINS');
    // 401/403 语义仍由中间件负责
    expect(auth).toContain('ErrorCode.UNAUTHORIZED');
    expect(auth).toContain('ErrorCode.FORBIDDEN');
  });

  it('iam.role_permissions 的 SELECT 只允许出现在单一读取入口', () => {
    const root = join(process.cwd(), 'src');
    const hits: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.name.endsWith('.ts')) {
          const text = readFileSync(full, 'utf-8');
          // 只约束「读取」：写路径（DELETE/INSERT）不在此棘轮，SELECT 必须走单一入口
          if (/SELECT[\s\S]{0,120}?FROM iam\.role_permissions/.test(text)) {
            hits.push(full.slice(root.length + 1).replace(/\\/g, '/'));
          }
        }
      }
    };
    walk(root);
    expect(hits).toEqual(['db/repositories/rolePermissionRepo.ts']);
  });

  it('证据锚定路由的每个端点都必须经过权限码守卫（无裸挂写端点）', () => {
    const route = readFileSync(join(process.cwd(), 'src', 'bff', 'routes', 'anchorReview.ts'), 'utf-8');
    const handles = route.match(/method: '([A-Z]+)'/g) ?? [];
    const guards = route.match(/requirePermissionCode\(c,/g) ?? [];
    expect(guards.length).toBe(handles.length);
    // 写端点必须是 MANAGE 或 METRICS，读端点 READ/METRICS——禁止出现「无权限参数」的调用
    expect(route).not.toMatch(/requirePermissionCode\(c\)/);
  });
});
