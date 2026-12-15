/**
 * S18-C2 / S19-C1/C2 角色策略「全仓盘点 + 调用面基线」棘轮
 *
 * 目的：把 `roles.includes(...)` / `roles.some(...)` 这类内联角色判定在**静态源码层清零**，
 * 保证角色策略只有一个出处 `src/bff/authz.ts`（`decideRoleAccess` / `hasAnyRole`）。
 *
 * **单一真相**：正则、白名单、调用面基线与扫描函数全部来自
 * `scripts/ci/authzBypassPolicy.ts`——CI 前置 step（`scripts/ci/authz-bypass-scan.ts`）与本文件
 * 调用同一个 `scanAuthzBypass()`，不允许两处各写一套。
 *
 * 白名单（只有两类，新增任何一项都必须在评审里说明理由）：
 *  1) `src/bff/authz.ts` 自身：`isAdminSubject` 的 admin 判定（恰好 1 处）；
 *  2) `web/src/store/authStore.ts`：**仅 UI 显隐**（按钮/菜单可见性），非授权；
 *     真授权在服务端，前端结论不可作为访问依据。
 *
 * 回归不变量（r35 事故固化）：
 *  - 角色判定**不做 admin 豁免**：院内 admin 不得凭 admin 角色进入 `/superadmin/*`；
 *  - `decideRoleAccess` 的实现体内不得出现 `isAdminSubject` 调用（防止再次把权限码豁免搬过来）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'bun:test';

import { decidePermission, decideRoleAccess } from '../../src/bff/authz';
import {
  AUTHZ_FILE,
  AUTHZ_SELF_BYPASS_COUNT,
  BYPASS_RE,
  checkRolePolicyInvariants,
  HELPER_CALL_BASELINE,
  HELPER_NAMES,
  JAVA_ROLE_SCAN,
  PYTHON_ROLE_SCAN,
  ROLE_POLICY_INVARIANTS,
  scanAuthzBypass,
  scanLanguageTarget,
  WEB_UI_WHITELIST,
} from '../../scripts/ci/authzBypassPolicy';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const SCAN = scanAuthzBypass(REPO_ROOT);

function source(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), 'utf8');
}

describe('角色策略全仓盘点（服务端零旁路）', () => {
  it('src/** 内 roles.includes / roles.some 只允许出现在 authz.ts（与 CI 脚本共用白名单）', () => {
    expect(SCAN.hits).toEqual([]);
    expect(SCAN.offenders).toEqual([]);
  });

  it('authz.ts 的旁路写法有且仅有 1 处（isAdminSubject 的 admin 判定），新增即失败', () => {
    const text = source(AUTHZ_FILE);
    expect(SCAN.authzSelfBypass).toBe(AUTHZ_SELF_BYPASS_COUNT);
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
    for (const hit of SCAN.hits) if (hit.file.startsWith('web/')) offenders.push(hit.file);
    expect(offenders).toEqual([]);
    expect(WEB_UI_WHITELIST).toEqual(['web/src/store/authStore.ts']);
    const store = source('web/src/store/authStore.ts');
    expect(store).toContain('仅 UI 显隐判定');
    expect(store).toContain('非授权');
  });
});

describe('helper 调用面基线（S19-C2：新增/删除都必须显式改基线）', () => {
  it('调用点数量与文件数必须等于基线（当前 79 处 / 43 文件）', () => {
    expect(SCAN.callSites.length).toBe(HELPER_CALL_BASELINE.callSites);
    expect(SCAN.callFiles).toBe(HELPER_CALL_BASELINE.callFiles);
  });

  it('调用点只允许使用 authz 导出的 helper 名（无平行实现、无私有别名）', () => {
    const allowed = new Set<string>(HELPER_NAMES);
    for (const site of SCAN.callSites) expect(allowed.has(site.helper)).toBe(true);
    expect(SCAN.exportViolations).toEqual([]);
  });

  it('helper 只允许从 authz.ts 导出（复制粘贴实现即失败）', () => {
    for (const name of HELPER_NAMES) {
      expect(source(AUTHZ_FILE)).toContain(`export function ${name}`);
    }
    // authz.ts 之外出现同名 function 定义（即平行实现）必须为零
    expect(SCAN.exportViolations).toEqual([]);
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
    const text = source(AUTHZ_FILE);
    const start = text.indexOf('export function decideRoleAccess');
    expect(start).toBeGreaterThan(-1);
    const end = text.indexOf('export function decidePermission', start);
    expect(end).toBeGreaterThan(start);
    const body = text.slice(start, end);
    expect(body).not.toContain('isAdminSubject');
    // 与 CI 脚本同源的不变量检查也必须通过
    const inv = checkRolePolicyInvariants(REPO_ROOT);
    expect(inv.ok).toBe(true);
    expect(inv.problems).toEqual([]);
  });

  it('认证中间件的 requireRole 只做 401/403 映射，判定委托 authz', () => {
    const text = source('src/bff/middleware/auth.ts');
    expect(text).toContain('decideRoleAccess(');
    expect(BYPASS_RE.test(text)).toBe(false);
    // 注释口径不得再写「admin 直通」（那是权限码判定才有的语义，曾误导过一次真实越权回归）
    expect(text).not.toContain('admin 直通');
  });

  it('superadmin 入口护栏在位：全部端点 requireRole(superadmin)，且 superAdmin.test.ts 覆盖 admin→403', () => {
    const route = source(ROLE_POLICY_INVARIANTS.superAdminRoutes);
    const requires = route.match(/requireRole\(c, 'superadmin'\)/g) ?? [];
    const endpoints = route.match(/path: '\/api\/v1\/superadmin\/hospitals/g) ?? [];
    expect(endpoints.length).toBeGreaterThan(0);
    expect(requires.length).toBe(endpoints.length);
    expect(BYPASS_RE.test(route)).toBe(false);

    const guard = source(ROLE_POLICY_INVARIANTS.superAdminGuardTest);
    expect(guard).toContain('403');
    expect(guard).toMatch(/admin/);
    expect(guard).toMatch(/superadmin/);
  });
});
describe('多语言外扩基线（S20-C1：Java / Python 与 TS 共用同一份白名单语义）', () => {
  it('Java 侧：内联角色判定 0 处，RoleGate 门禁调用 4 处 / 1 文件（SecurityConfig 唯一消费点）', () => {
    const java = SCAN.languages.find((lang) => lang.language === 'java');
    expect(java).toBeDefined();
    expect(java?.ok).toBe(true);
    expect(java?.offenders).toEqual([]);
    expect(java?.selfBypass).toBe(JAVA_ROLE_SCAN.selfCount);
    expect(java?.gateCalls.length).toBe(JAVA_ROLE_SCAN.gateBaseline.callSites);
    expect(java?.gateFiles).toBe(JAVA_ROLE_SCAN.gateBaseline.callFiles);

    const config = source('services-java/jlmedaios-monolith/src/main/java/com/jlmedaios/monolith/common/SecurityConfig.java');
    expect(config).toContain('new RoleGate(');
    expect(config).not.toMatch(/hasAnyRole\s*\(\s*"/);
  });

  it('Python 侧：内联角色判定 0 处，业务文件不得私接门禁调用（出口只有 role_policy.py）', () => {
    const py = SCAN.languages.find((lang) => lang.language === 'python');
    expect(py).toBeDefined();
    expect(py?.ok).toBe(true);
    expect(py?.offenders).toEqual([]);
    expect(py?.gateCalls).toEqual([]);
    expect(PYTHON_ROLE_SCAN.gateExitFiles).toContain('services-python/app/core/role_policy.py');

    const policy = source('services-python/app/core/role_policy.py');
    expect(policy).toContain('def decide_role_access');
    expect(policy).toContain('def decide_permission');
  });

  it('两侧都遵守同一不变量：admin 访问 superadmin 等价入口被拒绝，admin 豁免只在权限码判定', () => {
    const javaPolicy = source('services-java/jlmedaios-monolith/src/main/java/com/jlmedaios/monolith/common/RolePolicy.java');
    expect(javaPolicy).toContain('SUPERADMIN');
    expect(javaPolicy).toMatch(/decidePermission[\s\S]*basis='admin'|basis='admin'/);

    const javaTest = source('services-java/jlmedaios-monolith/src/test/java/com/jlmedaios/monolith/common/RolePolicyTest.java');
    expect(javaTest).toContain('admin 访问 superadmin 等价入口必须被拒绝');
    expect(javaTest).toContain('assertFalse');

    const pyPolicy = source('services-python/app/core/role_policy.py');
    expect(pyPolicy).toContain('SUPERADMIN');
    const pyTest = source('services-python/tests/test_role_policy.py');
    expect(pyTest).toContain('403');
    expect(pyTest).toContain('superadmin');
  });

  it('扫描函数与 CI 脚本同源：直接调用 scanLanguageTarget 复算两侧结果一致', () => {
    expect(scanLanguageTarget(REPO_ROOT, JAVA_ROLE_SCAN).ok).toBe(true);
    expect(scanLanguageTarget(REPO_ROOT, PYTHON_ROLE_SCAN).ok).toBe(true);
    expect(SCAN.languages.length).toBe(2);
  });
});
