/**
 * S22-C3 多语言权限门禁扫描：真实反证
 *
 * 「扫描通过」只证明当前仓库干净，不能证明规则真的会拦人；因此这里在临时目录里
 * **人为植入旁路**，断言扫描必须失败（离开仓库、不碰真实源码，跑完即删）。
 *
 * 覆盖：
 *  - Java：`SecurityConfig` 里 `.access(hasRole("ADMIN"))`（内联字符串表达式）→ 违规；
 *           `.access(new RoleGate(RolePolicy.ADMIN))`（单一出口）→ 通过；
 *  - Python：声明了角色要求的 FastAPI 路由却没挂 `enforce_role`/依赖工厂 → 违规；
 *            裸 `role == "admin"` 比较 → 违规；
 *             挂 `enforce_role(...)` → 通过。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { afterAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  JAVA_ROLE_SCAN,
  PYTHON_ROLE_SCAN,
  scanAuthzBypass,
  scanLanguageTarget,
} from '../../scripts/ci/authzBypassPolicy';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const JAVA_DIR = 'services-java/jlmedaios-monolith/src/main/java/com/jlmedaios/monolith/common';
const PY_DIR = 'services-python/app/api';

const temps: string[] = [];

function tempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'authz-gate-'));
  temps.push(dir);
  return dir;
}

function write(root: string, rel: string, content: string): void {
  const abs = join(root, rel);
  mkdirSync(join(abs, '..'), { recursive: true });
  writeFileSync(abs, content, 'utf8');
}

afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

describe('S22-C3 真实仓库当前状态：新增规则不得误报', () => {
  it('全量扫描 PASS：Java 4 处 RoleGate + Python 出口不变，配置/路由规则零违规', () => {
    const result = scanAuthzBypass(REPO_ROOT);
    expect(result.ok).toBe(true);
    for (const lang of result.languages) {
      expect(lang.offenders).toEqual([]);
    }
  }, 30000);
});

describe('S22-C3 反证：植入旁路必须让扫描失败', () => {
  it('Java：SecurityConfig 内联 hasRole("ADMIN") → 违规；改用 new RoleGate(...) → 通过', () => {
    const bad = tempRepo();
    write(
      bad,
      `${JAVA_DIR}/SecurityConfig.java`,
      [
        'class SecurityConfig {',
        '  void chain() {',
        '    http.authorizeHttpRequests(a -> a',
        '      .requestMatchers("/admin/**").access(hasRole("ADMIN"))',
        '    );',
        '  }',
        '}',
      ].join('\n'),
    );
    const badResult = scanLanguageTarget(bad, JAVA_ROLE_SCAN);
    expect(badResult.ok).toBe(false);
    expect(badResult.offenders.length).toBeGreaterThan(0);
    // hasRole("…") 先被内联旁路规则命中（这才是根因），配置规则同时也会命中
    expect(badResult.offenders.some(
      (o) => o.text.includes('[spring-config-role-gate]') || o.text.includes('hasRole("ADMIN")'),
    )).toBe(true);
    expect(badResult.offenders[0].file).toBe(`${JAVA_DIR}/SecurityConfig.java`);

    // 只走配置规则的形态：绕开 RoleGate 的自定义 gate（hasRole 字面量都没有）
    const bypassGate = tempRepo();
    write(
      bypassGate,
      `${JAVA_DIR}/SecurityConfig.java`,
      [
        'class SecurityConfig {',
        '  void chain() {',
        '    http.authorizeHttpRequests(a -> a',
        '      .requestMatchers("/admin/**").access(permissionEvaluator("ADMIN"))',
        '    );',
        '  }',
        '}',
      ].join('\n'),
    );
    const bypassResult = scanLanguageTarget(bypassGate, JAVA_ROLE_SCAN);
    expect(bypassResult.ok).toBe(false);
    expect(bypassResult.offenders.some((o) => o.text.includes('[spring-config-role-gate]'))).toBe(true);

    const good = tempRepo();
    write(
      good,
      `${JAVA_DIR}/SecurityConfig.java`,
      [
        'class SecurityConfig {',
        '  void chain() {',
        '    http.authorizeHttpRequests(a -> a',
        '      .requestMatchers("/admin/**").access(new RoleGate(RolePolicy.ADMIN))',
        '    );',
        '  }',
        '}',
      ].join('\n'),
    );
    const goodResult = scanLanguageTarget(good, JAVA_ROLE_SCAN);
    expect(goodResult.offenders).toEqual([]);
  });

  it('Python：路由声明角色要求但未挂门禁 → 违规；挂 enforce_role 后通过', () => {
    const bad = tempRepo();
    write(
      bad,
      `${PY_DIR}/ops.py`,
      [
        'from fastapi import APIRouter, Query',
        'router = APIRouter()',
        '',
        '@router.get("/metrics/admin")',
        'def admin_metrics(roles: list[str] = Query(default=[])):',
        '    return {"ok": True}',
      ].join('\n'),
    );
    const badResult = scanLanguageTarget(bad, PYTHON_ROLE_SCAN);
    expect(badResult.ok).toBe(false);
    expect(badResult.offenders.some((o) => o.text.includes('route-without-role-gate'))).toBe(true);

    const good = tempRepo();
    write(
      good,
      `${PY_DIR}/ops.py`,
      [
        'from fastapi import APIRouter, Depends',
        'from app.core.role_policy import make_role_dependency',
        'router = APIRouter()',
        '',
        '@router.get("/metrics/admin")',
        'def admin_metrics(roles: list[str] = Depends(make_role_dependency(["ADMIN"]))):',
        '    return {"ok": True}',
      ].join('\n'),
    );
    const goodResult = scanLanguageTarget(good, PYTHON_ROLE_SCAN);
    expect(goodResult.offenders).toEqual([]);
  });

  it('Python：裸角色比较（任意角色名）→ 违规；`admin in roles` 也违规', () => {
    const bare = tempRepo();
    write(
      bare,
      `${PY_DIR}/guard.py`,
      [
        'def check(role: str):',
        '    if role == "doctor":',
        '        return True',
        '    return False',
      ].join('\n'),
    );
    const bareResult = scanLanguageTarget(bare, PYTHON_ROLE_SCAN);
    expect(bareResult.ok).toBe(false);
    expect(bareResult.offenders.some((o) => o.text.includes('python-bare-role-compare'))).toBe(true);

    const member = tempRepo();
    write(
      member,
      `${PY_DIR}/guard2.py`,
      ['def check(roles):', '    return "admin" in roles', ''].join('\n'),
    );
    const memberResult = scanLanguageTarget(member, PYTHON_ROLE_SCAN);
    expect(memberResult.ok).toBe(false);
    expect(memberResult.offenders.length).toBeGreaterThan(0);
  });
});
