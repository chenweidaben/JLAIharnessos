/**
 * 权限旁路扫描：单一真相（脚本 + 单测共用）
 *
 * 为什么单独抽一个模块：
 *  - r38/S19-C1 要求「CI 前置 step 与单测棘轮同源同一份白名单」，不允许两处各写一套正则；
 *  - 因此正则、白名单、调用面基线与扫描函数全部在这里定义，两处调用方只做断言/退出码映射。
 *
 * 判定口径（不变量）：
 *  1) `roles.includes(...)` / `roles.some(...)` 这类**内联角色成员判定**只允许出现在
 *     `src/bff/authz.ts`（`isAdminSubject` 一处），以及 web 侧 `authStore.ts`（仅 UI 显隐，非授权）；
 *  2) 角色判定**不做 admin 豁免**：`decideRoleAccess` 实现体内不得出现 `isAdminSubject`；
 *  3) 认证中间件 `requireRole` 只做 401/403 映射，注释不得再出现「admin 直通」；
 *  4) helper 只允许从 `authz.ts` 导出（防止复制粘贴出一份平行实现）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/** 内联旁路正则：`.roles.` 或词首 `roles.` 后紧跟 includes / some（大小写敏感，`ROLES` 常量不命中） */
export const BYPASS_RE = /(?:\.|\b)roles\s*\.\s*(?:includes|some)\s*\(/;

/** 唯一允许出现内联旁路的服务端文件 */
export const AUTHZ_FILE = 'src/bff/authz.ts';

/** 唯一允许出现内联旁路的 web 文件（UI 显隐，非授权） */
export const WEB_UI_WHITELIST = ['web/src/store/authStore.ts'] as const;

/** authz.ts 内允许的内联旁路处数（只允许 `subject?.roles.includes('admin')` 这一处） */
export const AUTHZ_SELF_BYPASS_COUNT = 1;

/** 角色策略 helper 的导出面：只允许在 authz.ts 定义/导出 */
export const HELPER_NAMES = ['isAdminSubject', 'hasAdminRole', 'hasRole', 'hasAnyRole', 'decideRoleAccess'] as const;

/** 调用面基线（S19-C2）：任何增减都必须显式改这里并在评审里说明 */
export const HELPER_CALL_BASELINE = {
  /**
   * src/** 内 helper 调用点总数（不含 authz.ts 内的定义行）。
   * 统计面 = hasAdminRole / hasRole / hasAnyRole / decideRoleAccess / isAdminSubject 五者的调用行，
   * 与 r37 简报里的「75 处 / 40 文件」的差别是后者只数了三个 `has*` 成员判定助手；
   * 这里把 decideRoleAccess + isAdminSubject 一并纳入（共 +3 处 / +2 文件），
   * 使「谁能判定角色」的调用面完整可见。
   */
  callSites: 78,
  /** 出现 helper 调用的文件数 */
  callFiles: 42,
  /** authz.ts 内 `roles.includes/some` 的处数 */
  authzSelfBypass: AUTHZ_SELF_BYPASS_COUNT,
} as const;

/** 服务端必须保持「角色判定无 admin 豁免」的断言点 */
export const ROLE_POLICY_INVARIANTS = {
  middleware: 'src/bff/middleware/auth.ts',
  superAdminRoutes: 'src/bff/routes/superAdminHospitals.ts',
  superAdminGuardTest: 'tests/unit/superAdmin.test.ts',
} as const;

export interface BypassHit {
  file: string;
  line: number;
  text: string;
}

export interface HelperCallSite {
  file: string;
  line: number;
  helper: string;
}

export interface AuthzBypassScanResult {
  /** 白名单之外出现内联旁路的文件（去重） */
  offenders: string[];
  /** 白名单之外出现内联旁路的具体位置 */
  hits: BypassHit[];
  /** authz.ts 内内联旁路处数 */
  authzSelfBypass: number;
  /** helper 调用点清单 */
  callSites: HelperCallSite[];
  /** 调用点覆盖的文件数 */
  callFiles: number;
  /** 在 authz.ts 之外定义/导出 helper 的位置（导出面违规） */
  exportViolations: BypassHit[];
  ok: boolean;
  summary: string;
}

function walk(absDir: string, repoRoot: string, exts: string[], out: string[]): void {
  for (const entry of readdirSync(absDir)) {
    if (entry === 'node_modules' || entry.endsWith('.d.ts')) continue;
    const abs = join(absDir, entry);
    const st = statSync(abs);
    if (st.isDirectory()) {
      walk(abs, repoRoot, exts, out);
      continue;
    }
    if (exts.some((ext) => entry.endsWith(ext))) out.push(relative(repoRoot, abs).replace(/\\/g, '/'));
  }
}

/** 递归收集源码文件（相对 repoRoot 的 posix 路径） */
export function collectSources(repoRoot: string, dirRel: string, exts: string[]): string[] {
  const out: string[] = [];
  walk(join(repoRoot, dirRel), repoRoot, exts, out);
  return out;
}

function helperOf(line: string): string | null {
  for (const name of HELPER_NAMES) {
    const re = new RegExp(`\\b${name}\\(`);
    if (re.test(line)) return name;
  }
  return null;
}

/**
 * 扫描一次仓库（纯函数，不写盘、不发网络）。
 *
 * 覆盖 `src/**\/*.ts` 与 `web/src/**\/*.ts(x)`；
 * helper 调用面只统计 `src/**`（web 侧只用 authStore 的 UI 判定，不调服务端 helper）。
 */
export function scanAuthzBypass(repoRoot: string): AuthzBypassScanResult {
  const srcFiles = collectSources(repoRoot, 'src', ['.ts']);
  const webFiles = collectSources(repoRoot, 'web/src', ['.ts', '.tsx']);

  const hits: BypassHit[] = [];
  const offenders = new Set<string>();
  let authzSelfBypass = 0;
  const callSites: HelperCallSite[] = [];
  const exportViolations: BypassHit[] = [];
  const callFileSet = new Set<string>();

  for (const rel of srcFiles) {
    const lines = readFileSync(join(repoRoot, rel), 'utf8').split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (BYPASS_RE.test(line)) {
        if (rel === AUTHZ_FILE) authzSelfBypass += 1;
        else {
          offenders.add(rel);
          hits.push({ file: rel, line: i + 1, text: line.trim() });
        }
      }
      const helper = helperOf(line);
      if (helper !== null && !(rel === AUTHZ_FILE && /export function/.test(line))) {
        callSites.push({ file: rel, line: i + 1, helper });
        callFileSet.add(rel);
      }
      // 导出面：authz.ts 之外不得定义/导出 helper
      if (rel !== AUTHZ_FILE) {
        for (const name of HELPER_NAMES) {
          if (new RegExp(`(?:export\\s+)?(?:async\\s+)?function\\s+${name}\\s*\\(`).test(line)) {
            exportViolations.push({ file: rel, line: i + 1, text: line.trim() });
          }
        }
      }
    }
  }

  for (const rel of webFiles) {
    if ((WEB_UI_WHITELIST as readonly string[]).includes(rel)) continue;
    const lines = readFileSync(join(repoRoot, rel), 'utf8').split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      if (BYPASS_RE.test(lines[i])) {
        offenders.add(rel);
        hits.push({ file: rel, line: i + 1, text: lines[i].trim() });
      }
    }
  }

  const ok = offenders.size === 0
    && authzSelfBypass === AUTHZ_SELF_BYPASS_COUNT
    && exportViolations.length === 0
    && callSites.length === HELPER_CALL_BASELINE.callSites
    && callFileSet.size === HELPER_CALL_BASELINE.callFiles;

  const summary = [
    `内联旁路违规=${hits.length}（文件 ${offenders.size}）`,
    `authz 自身=${authzSelfBypass}/${AUTHZ_SELF_BYPASS_COUNT}`,
    `helper 调用点=${callSites.length}/${HELPER_CALL_BASELINE.callSites}（文件 ${callFileSet.size}/${HELPER_CALL_BASELINE.callFiles}）`,
    `导出面违规=${exportViolations.length}`,
  ].join('，');

  return {
    offenders: [...offenders].sort(),
    hits,
    authzSelfBypass,
    callSites,
    callFiles: callFileSet.size,
    exportViolations,
    ok,
    summary,
  };
}

/**
 * 角色判定不变量检查（文本级，不执行代码）：
 *  - decideRoleAccess 实现体内不得出现 isAdminSubject；
 *  - middleware/auth.ts 不得写回「admin 直通」；
 *  - superAdmin 入口必须每个端点 requireRole(superadmin)。
 */
export function checkRolePolicyInvariants(repoRoot: string): { ok: boolean; problems: string[] } {
  const problems: string[] = [];
  const authz = readFileSync(join(repoRoot, AUTHZ_FILE), 'utf8');
  const start = authz.indexOf('export function decideRoleAccess');
  const end = authz.indexOf('export function decidePermission', start);
  if (start < 0 || end <= start) problems.push('authz.ts 未找到 decideRoleAccess / decidePermission 分界');
  else if (authz.slice(start, end).includes('isAdminSubject')) problems.push('decideRoleAccess 实现体内出现 isAdminSubject（admin 豁免泄漏到角色判定）');

  const middleware = readFileSync(join(repoRoot, ROLE_POLICY_INVARIANTS.middleware), 'utf8');
  if (!middleware.includes('decideRoleAccess(')) problems.push('middleware/auth.ts 未委托 decideRoleAccess');
  if (middleware.includes('admin 直通')) problems.push('middleware/auth.ts 注释回退为「admin 直通」口径');

  const routes = readFileSync(join(repoRoot, ROLE_POLICY_INVARIANTS.superAdminRoutes), 'utf8');
  const endpoints = routes.match(/path: '\/api\/v1\/superadmin\/hospitals/g) ?? [];
  const guards = routes.match(/requireRole\(c, 'superadmin'\)/g) ?? [];
  if (endpoints.length === 0 || guards.length !== endpoints.length) {
    problems.push(`superadmin 入口守卫数量不匹配：端点 ${endpoints.length} / requireRole ${guards.length}`);
  }
  if (BYPASS_RE.test(routes)) problems.push('superAdminHospitals 出现内联角色判定旁路');

  return { ok: problems.length === 0, problems };
}
