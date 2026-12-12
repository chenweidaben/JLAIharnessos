/**
 * S18-C2 角色策略「全仓盘点」棘轮
 *
 * 目的：把 `roles.includes(...)` / `roles.some(...)` 这类旁路判定在**静态源码层清零**，
 * 保证角色策略只有一个出处 `src/bff/authz.ts`（`decideRoleAccess` / `hasAnyRole`）。
 *
 * 白名单（只有两类，新增任何一项都必须在评审里说明理由）：
 *  1) `src/bff/authz.ts` 自身：`isAdminSubject` 的 admin 判定 + `decideRoleAccess` 的命中查找；
 *  2) `web/src/store/authStore.ts`：**仅 UI 显隐**（按钮/菜单可见性），非授权；
 *     真授权在服务端，前端结论不可作为访问依据。
 *
 * 回归不变量（r35 事故固化）：
 *  - 角色判定**不做 admin 豁免**：院内 admin 不得凭 admin 角色进入 `/superadmin/*`；
 *  - `decideRoleAccess` 的实现体内不得出现 `isAdminSubject` 调用（防止再次把权限码豁免搬过来）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

import { describe, expect, it } from 'bun:test';

import { decideRoleAccess, decidePermission } from '../../src/bff/authz';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const BYPASS_RE = /(?:\.|\b)roles\s*\.\s*(?:includes|some)\s*\(/;

function source(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), 'utf8');
}

/** 递归收集 *.ts / *.tsx（跳过快照与生成物目录） */
function walk(dirRel: string, exts: string[]): string[] {
  const out: string[] = [];
  const walkAbs = (abs: string): void => {
    for (const entry of readdirSync(abs)) {
      if (entry === 'node_modules' || entry.endsWith('.d.ts')) continue;
      const childAbs = join(abs, entry);
      const st = statSync(childAbs);
      if (st.isDirectory()) {
        walkAbs(childAbs);
        continue;
      }
      if (exts.some((ext) => entry.endsWith(ext))) out.push(relative(REPO_ROOT, childAbs).replace(/\\/g, '/'));
    }
  };
  walkAbs(join(REPO_ROOT, dirRel));
  return out;
}

describe('角色策略全仓盘点（服务端零旁路）', () => {
  it('src/** 内 roles.includes / roles.some 只允许出现在 authz.ts', () => {
    const offenders: string[] = [];
    for (const rel of walk('src', ['.ts'])) {
      if (rel === 'src/bff/authz.ts') continue;
      const text = source(rel);
      if (BYPASS_RE.test(text)) offenders.push(rel);
    }
    expect(offenders).toEqual([]);
  });

  it('authz.ts 的旁路写法有且仅有 1 处（isAdminSubject 的 admin 判定），新增即失败', () => {
    const text = source('src/bff/authz.ts');
    const hits = text.match(/(?:\.|\b)roles\s*\.\s*(?:includes|some)\s*\(/g) ?? [];
    expect(hits.length).toBe(1);
    expect(text).toContain("subject?.roles.includes('admin')");
    // 对外出口一律走可选链形态（不会被旁路正则命中），且必须真的存在
    expect(text).toContain("roles?.includes('admin')");
    expect(text).toContain("roles?.includes(code)");
    expect(text).toContain('requiredRoles.includes(role)');
  });

  it('逐域收口抽样：关键历史模块必须已委托 authz 出口（aggregator / route / security）', () => {
    const samples: Array<[string, string]> = [
      ['src/bff/aggregators/clinicalSignatureAggregator.ts', 'hasAdminRole('],
      ['src/bff/aggregators/securityRecheckAggregator.ts', 'hasAnyRole('],
      ['src/bff/aggregators/securityComplianceAggregator.ts', 'hasAnyRole('],
      ['src/bff/routes/auditEvents.ts', 'hasAdminRole('],
      ['src/bff/routes/smartTriageV2.ts', 'hasAnyRole('],
      ['src/bff/routes/nqi.ts', 'hasAnyRole('],
      ['src/orchestrator/engine/toolQuota.ts', 'hasRole('],
      ['src/security/auth/AdminPermissionService.ts', 'hasAnyRole('],
      ['src/bff/routes/admin/permissions.ts', 'hasAdminRole('],
    ];
    for (const [rel, helper] of samples) {
      const text = source(rel);
      expect(text).toContain(helper);
      expect(text).toContain('/authz.js');
      expect(BYPASS_RE.test(text)).toBe(false);
    }
  });

  it('skills 执行器与注册中心的角色过滤已委托 hasAnyRole（不再自写判定）', () => {
    for (const rel of ['src/skills/executor.ts', 'src/skills/registry.ts']) {
      const text = source(rel);
      expect(text).toContain('hasAnyRole(');
      expect(BYPASS_RE.test(text)).toBe(false);
    }
  });

  it('web 侧只允许 authStore 的 UI 显隐判定，且必须写明「非授权」', () => {
    const offenders: string[] = [];
    for (const rel of walk('web/src', ['.ts', '.tsx'])) {
      if (rel === 'web/src/store/authStore.ts') continue;
      if (BYPASS_RE.test(source(rel))) offenders.push(rel);
    }
    expect(offenders).toEqual([]);
    const store = source('web/src/store/authStore.ts');
    expect(store).toContain('仅 UI 显隐判定');
    expect(store).toContain('非授权');
  });
});

describe('回归不变量：角色判定不做 admin 豁免（r35 越权事故固化）', () => {
  it('院内 admin 对 superadmin 角色要求必须是拒绝', () => {
    const admin = { roles: ['admin'], permissions: [] };
    const decision = decideRoleAccess(admin, ['superadmin']);
    expect(decision.allowed).toBe(false);
    expect(decision.basis).toBe('none');
    // 权限码维度仍保留 admin 豁免（两套语义互不借用）
    expect(decidePermission(admin, 'anchor_review:manage').basis).toBe('admin');
  });

  it('decideRoleAccess 实现体内不得调用 isAdminSubject（防回退）', () => {
    const text = source('src/bff/authz.ts');
    const start = text.indexOf('export function decideRoleAccess');
    expect(start).toBeGreaterThan(-1);
    const end = text.indexOf('export function decidePermission', start);
    expect(end).toBeGreaterThan(start);
    const body = text.slice(start, end);
    expect(body).not.toContain('isAdminSubject');
  });

  it('认证中间件的 requireRole 只做 401/403 映射，判定委托 authz', () => {
    const text = source('src/bff/middleware/auth.ts');
    expect(text).toContain('decideRoleAccess(');
    expect(BYPASS_RE.test(text)).toBe(false);
    // 注释口径不得再写「admin 直通」（那是权限码判定才有的语义，曾误导过一次真实越权回归）
    expect(text).not.toContain('admin 直通');
  });

  it('superadmin 入口护栏在位：全部端点 requireRole(superadmin)，且 superAdmin.test.ts 覆盖 admin→403', () => {
    const route = source('src/bff/routes/superAdminHospitals.ts');
    const requires = route.match(/requireRole\(c, 'superadmin'\)/g) ?? [];
    const endpoints = route.match(/path: '\/api\/v1\/superadmin\/hospitals/g) ?? [];
    expect(endpoints.length).toBeGreaterThan(0);
    expect(requires.length).toBe(endpoints.length);
    expect(BYPASS_RE.test(route)).toBe(false);

    const guard = source('tests/unit/superAdmin.test.ts');
    expect(guard).toContain('403');
    expect(guard).toMatch(/admin/);
    expect(guard).toMatch(/superadmin/);
  });
});
