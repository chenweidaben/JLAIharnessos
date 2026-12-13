/**
 * S24-C2 画像权限门禁「必须存在」棘轮的反证
 *
 * 为什么需要：
 *  - 只扫描「有没有违规写法」拦不住「把门禁整行删掉」；
 *  - 因此 `PROFILE_PERMISSION_GATES` 三侧各声明必须存在的门禁片段，缺失即失败；
 *  - 本文件在临时目录里逐侧删掉门禁，断言检查器**必须报缺失**（离开仓库、跑完即删）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { afterAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  PROFILE_PERMISSION_GATES,
  checkRequiredGates,
  scanAuthzBypass,
} from '../../scripts/ci/authzBypassPolicy';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const temps: string[] = [];

function tempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'profile-gate-'));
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

const TS_ROUTE = 'src/bff/routes/healthProfile.ts';
const JAVA_SEC = 'services-java/jlmedaios-monolith/src/main/java/com/jlmedaios/monolith/common/SecurityConfig.java';
const PY_POLICY = 'services-python/app/core/role_policy.py';

describe('S24-C2 真实仓库：三侧门禁齐全', () => {
  it('checkRequiredGates 无缺失，且全量扫描 PASS', () => {
    expect(checkRequiredGates(REPO_ROOT)).toEqual([]);
    const result = scanAuthzBypass(REPO_ROOT);
    expect(result.missingGates).toEqual([]);
    expect(result.ok).toBe(true);
  }, 30000);

  it('门禁声明正好覆盖三侧（防止只留一侧就算过关）', () => {
    const names = PROFILE_PERMISSION_GATES.map((g) => g.name);
    expect(names).toEqual(['profile-gate-ts-route', 'profile-gate-java-security', 'profile-gate-python-dep']);
  });
});

describe('S24-C2 反证：删掉任一侧门禁都必须被发现', () => {
  it('TS：只留一条 requirePermissionCode（删掉契约探针的门禁）→ 缺失', () => {
    const root = tempRepo();
    write(root, TS_ROUTE, 'handle: () => requirePermissionCode(c, HEALTH_PROFILE_PERMISSIONS.READ),\n');
    const missing = checkRequiredGates(root);
    expect(missing.some((g) => g.name === 'profile-gate-ts-route')).toBe(true);
  });

  it('Java：SecurityConfig 删掉 PermissionGate 行（改成 authenticated）→ 缺失', () => {
    const root = tempRepo();
    write(
      root,
      JAVA_SEC,
      '.requestMatchers("/api/patient-profile/**").authenticated()\n',
    );
    const missing = checkRequiredGates(root);
    expect(missing.some((g) => g.name === 'profile-gate-java-security')).toBe(true);
  });

  it('Java：换成内联 hasAuthority("patient_profile:read") → 配置规则违规（不是靠常量绕过）', () => {
    const root = tempRepo();
    write(
      root,
      JAVA_SEC,
      'class SecurityConfig { void chain() { http.authorizeHttpRequests(a -> a\n'
      + '  .requestMatchers("/api/patient-profile/**").access(hasAuthority("patient_profile:read"))\n'
      + '); } }\n',
    );
    const missing = checkRequiredGates(root);
    expect(missing.some((g) => g.name === 'profile-gate-java-security')).toBe(true);
  });

  it('Python：role_policy 丢掉权限码常量 → 缺失', () => {
    const root = tempRepo();
    write(root, PY_POLICY, 'def make_permission_dependency(required_code):\n    pass\n');
    const missing = checkRequiredGates(root);
    expect(missing.some((g) => g.name === 'profile-gate-python-dep')).toBe(true);
  });

  it('三侧文件全不存在（空仓库）→ 三条门禁全缺失', () => {
    const root = tempRepo();
    expect(checkRequiredGates(root).length).toBe(PROFILE_PERMISSION_GATES.length);
  });
});
