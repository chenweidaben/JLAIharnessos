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

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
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
   *
   * S45-C2 显式 +1 处 / +1 文件（78→79 / 42→43）：`src/bff/agents/authzDecisionMetrics.ts` 的
   * `classifyDenyCause` 调 `isAdminSubject` 把「admin 无码读 PHI」归因为 `phi-admin-bypass-blocked`。
   * 这是**对已发生判定的归因**（不改判定结果、不放行、不拒绝），但为了让「谁在判定角色」保持完整可见，
   * 仍按 S19-C2 纪律显式上调基线而不是隐式漂移。
   *
   * S49-C3 显式 +1 处 / +1 文件（79→80 / 43→44）：`src/bff/agents/profilePhiNarrowing.ts` 的
   * `hasAdminPhiRole` 调 `hasRole` 判「是否持有专责角色 admin_phi」。这是 PHI 收窄的
   * `admin-phi-role` 分支（默认 off、本轮不启用），走的是 authz.ts 的单一出口而不是内联
   * `roles.includes(...)` —— 旁路扫描本身把内联写法判红（见同轮实测），故此处按纪律显式上调基线。
   */
  callSites: 80,
  /** 出现 helper 调用的文件数 */
  callFiles: 44,
  /** authz.ts 内 `roles.includes/some` 的处数 */
  authzSelfBypass: AUTHZ_SELF_BYPASS_COUNT,
} as const;

/** 服务端必须保持「角色判定无 admin 豁免」的断言点 */
export const ROLE_POLICY_INVARIANTS = {
  middleware: 'src/bff/middleware/auth.ts',
  superAdminRoutes: 'src/bff/routes/superAdminHospitals.ts',
  superAdminGuardTest: 'tests/unit/superAdmin.test.ts',
} as const;

/**
 * 多语言外扩（S20-C1）：Java / Python 侧与 TS 共用**同一份白名单语义**——
 *  - 只允许「单一出口文件」出现内联角色判定，且处数必须等于 selfCount（不允许 0 之外的漂移）；
 *  - 业务文件出现内联判定即违规；
 *  - 角色门禁调用面有基线（只允许经出口 helper / RoleGate），出现即说明有人绕开出口。
 */
export interface LanguageScanTarget {
  language: 'java' | 'python';
  /** 扫描根（相对 repoRoot） */
  root: string;
  ext: string;
  /** 内联角色判定正则 */
  bypassRe: RegExp;
  /** 唯一允许出现内联判定的文件（相对 repoRoot）；空数组 = 一处都不允许 */
  whitelist: readonly string[];
  /** 唯一出口文件内允许的内联判定处数 */
  selfCount: number;
  /** 角色门禁 helper 名称（业务侧调用面基线用） */
  gateNames: readonly string[];
  /** 出口文件自身（不计入业务门禁调用面基线） */
  gateExitFiles: readonly string[];
  /** 业务文件（出口文件之外）的门禁调用面基线 */
  gateBaseline: { callSites: number; callFiles: number };
  /**
   * S22-C3 框架配置门禁规则：框架配置里**只允许**走单一出口的写法。
   * 命中 `inlineRe` 却没有 `allowedGate` 的行即违规（例如 Spring `SecurityConfig` 里
   * `.access(hasRole("ADMIN"))` 这种内联字符串权限表达式、或绕开 `new RoleGate(...)` 的 `.access(...)`）。
   */
  configRules?: readonly ConfigRule[];
  /**
   * S22-C3 路由依赖规则（FastAPI）：文件声明了路由且声明了角色要求
   * （`roles:` / `role:` 参数或注入角色依赖），却没有挂 `enforce_role`/依赖工厂，即违规。
   */
  routeGateRule?: RouteGateRule;
}

/** 框架配置门禁规则（单文件/多文件级别，逐行判定） */
export interface ConfigRule {
  /** 规则名（出现在违规文本里，便于定位规则） */
  name: string;
  /** 只扫这些文件（相对 repoRoot）；空数组 = 扫描 root 下全部目标文件 */
  files: readonly string[];
  /** 内联权限表达式（命中即违规，除非同一行带有 allowedGate） */
  inlineRe: RegExp;
  /** 唯一允许的门禁写法片段（同一行必须包含它） */
  allowedGate: string;
  /**
   * S24-C2：允许多种门禁写法（如 `new RoleGate(` 与 `new PermissionGate(`）。
   * 给出时以本数组为准，`allowedGate` 仅作兼容保留。
   */
  allowedGates?: readonly string[];
}

/** 路由依赖规则（FastAPI 装饰器 + 角色参数） */
export interface RouteGateRule {
  /** 路由声明（`@router.get(` / `@app.post(` / `add_api_route` 等） */
  routeRe: RegExp;
  /** 角色要求声明（`roles:` / `role:` / 注入角色依赖） */
  roleRe: RegExp;
  /** 允许的角色门禁入口（`enforce_role(` / `make_role_dependency(`） */
  gateNames: readonly string[];
}

/** Java：Spring Security 的 hasRole/hasAnyRole/hasAuthority 与内联 roles.contains(...) */
export const JAVA_ROLE_SCAN: LanguageScanTarget = {
  language: 'java',
  root: 'services-java/jlmedaios-monolith/src/main/java',
  ext: '.java',
  bypassRe: /(?:hasAnyRole|hasRole|hasAuthority)\s*\(\s*"|\.contains\s*\(\s*(?:"(?:ROLE_[A-Z_]+|ADMIN|admin)"|RolePolicy\.ADMIN|RolePolicy\.SUPERADMIN)\s*\)/,
  whitelist: [],
  selfCount: 0,
  gateNames: ['new RoleGate(', 'new PermissionGate('],
  gateExitFiles: [],
  // S24-C2：4 条 RoleGate + 1 条 PermissionGate（patient_profile:read），显式改基线并在简报说明
  gateBaseline: { callSites: 5, callFiles: 1 },
  // S22-C3：SecurityConfig 只允许 `.access(new RoleGate(RolePolicy.X))`。
  // 出现内联字符串权限表达式（hasRole("…") / hasAnyRole(…) / hasAuthority(…)）或
  // 不走 RoleGate 的 `.access(...)`，扫描即失败。
  configRules: [
    {
      name: 'spring-config-role-gate',
      files: ['services-java/jlmedaios-monolith/src/main/java/com/jlmedaios/monolith/common/SecurityConfig.java'],
      inlineRe: /\.access\s*(?:\(\s*)?(?![^)]*new\s+(?:RoleGate|PermissionGate)\s*\()|\.(?:hasRole|hasAnyRole|hasAuthority)\s*\(/,
      allowedGate: 'new RoleGate(',
      allowedGates: ['new RoleGate(', 'new PermissionGate('],
    },
  ],
};

/** Python：`"admin" in roles` / `role == "admin"` / `roles.__contains__("admin")` */
export const PYTHON_ROLE_SCAN: LanguageScanTarget = {
  language: 'python',
  root: 'services-python/app',
  ext: '.py',
  bypassRe: /(?:["']admin["']\s+(?:not\s+)?in\s+roles|roles\s*\.\s*__contains__\s*\(\s*["']admin["']|role\s*(?:==|!=)\s*["']admin["'])/,
  whitelist: [],
  selfCount: 0,
  gateNames: ['enforce_role(', 'decide_role_access(', 'decide_permission('],
  gateExitFiles: ['services-python/app/core/role_policy.py'],
  gateBaseline: { callSites: 0, callFiles: 0 },
  // S22-C3：任何裸角色比较（不论与哪个角色名比）都算内联判定——必须走 role_policy 出口
  configRules: [
    {
      name: 'python-bare-role-compare',
      files: [],
      inlineRe: /\brole\s*(?:==|!=)\s*["']|\broles\s*(?:==|!=)\s*["']|\bin\s+roles\b/,
      allowedGate: '',
    },
  ],
  // S22-C3：FastAPI 路由一旦声明角色要求，就必须挂 enforce_role / 依赖工厂
  routeGateRule: {
    routeRe: /(?:^|\s)@(?:router|app)\.(?:get|post|put|patch|delete|api_route)\s*\(/m,
    roleRe: /\broles\s*[:=]|\brole\s*[:=]|Depends\s*\(\s*make_role_dependency/,
    gateNames: ['enforce_role(', 'make_role_dependency('],
  },
};

export const LANGUAGE_ROLE_SCANS: readonly LanguageScanTarget[] = [JAVA_ROLE_SCAN, PYTHON_ROLE_SCAN];

/* -------------------------------------------------------------------------
 * S24-C2：健康画像权限码门禁的「必须存在」棘轮
 *
 * 只扫描「有没有违规写法」还不够——把门禁整行删掉同样能通过旧规则。
 * 因此对 `patient_profile:read` 三侧链路声明「必须存在的门禁片段」：
 * 任何一侧删掉/改弱门禁，扫描直接失败（真实反证见 tests/unit/healthProfileGate.test.ts）。
 * ---------------------------------------------------------------------- */
export interface RequiredGate {
  /** 规则名（违规文本里出现） */
  name: string;
  /** 相对 repoRoot 的文件 */
  file: string;
  /** 必须命中的门禁片段 */
  mustMatch: RegExp;
  /** 最少命中次数（同一文件需要多处门禁时用） */
  minHits: number;
  description: string;
}

export const PROFILE_PERMISSION_GATES: readonly RequiredGate[] = [
  {
    name: 'profile-gate-ts-route',
    file: 'src/bff/routes/healthProfile.ts',
    mustMatch: /requirePermissionCode\(\s*c\s*,\s*HEALTH_PROFILE_PERMISSIONS\.READ\s*\)/g,
    minHits: 3,
    description: 'TS：画像快照 / 契约探针 / 读路径指标三条路由都必须挂 requirePermissionCode(HEALTH_PROFILE_PERMISSIONS.READ)（S29-C1 调用点由 2 增至 3，属调用点增加而非放宽）',
  },
  {
    name: 'profile-gate-java-security',
    file: 'services-java/jlmedaios-monolith/src/main/java/com/jlmedaios/monolith/common/SecurityConfig.java',
    mustMatch: /requestMatchers\(\s*"\/api\/patient-profile\/\*\*"\s*\)\s*\.access\(\s*new\s+PermissionGate\(\s*RolePolicy\.PATIENT_PROFILE_READ\s*\)\s*\)/g,
    minHits: 1,
    description: 'Java：/api/patient-profile/** 必须走 PermissionGate(RolePolicy.PATIENT_PROFILE_READ)',
  },
  {
    name: 'profile-gate-python-dep',
    file: 'services-python/app/core/role_policy.py',
    mustMatch: /PATIENT_PROFILE_READ\s*=\s*"patient_profile:read"|def make_permission_dependency\(/g,
    minHits: 2,
    description: 'Python：权限码常量 + 权限依赖工厂必须在 role_policy 单一出口内',
  },
];

/** 检查「必须存在的门禁」；返回缺失/命中不足的条目 */
export function checkRequiredGates(
  repoRoot: string,
  gates: readonly RequiredGate[] = PROFILE_PERMISSION_GATES,
): RequiredGate[] {
  const missing: RequiredGate[] = [];
  for (const gate of gates) {
    const abs = join(repoRoot, gate.file);
    if (!existsSync(abs)) {
      missing.push(gate);
      continue;
    }
    const content = readFileSync(abs, 'utf8');
    const hits = (content.match(new RegExp(gate.mustMatch.source, 'g')) ?? []).length;
    if (hits < gate.minHits) missing.push(gate);
  }
  return missing;
}

/** 各语言扫描结果 */
export interface LanguageScanResult {
  language: 'java' | 'python';
  /** 白名单之外的内联角色判定（违规） */
  offenders: BypassHit[];
  /** 出口文件内的内联判定处数（必须等于 selfCount） */
  selfBypass: number;
  /** 业务文件里的门禁调用点 */
  gateCalls: HelperCallSite[];
  gateFiles: number;
  ok: boolean;
  summary: string;
}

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
  /** Java / Python 侧扫描结果（S20-C1） */
  languages: LanguageScanResult[];
  /** S24-C2：必须存在但缺失/命中不足的门禁（空 = 三侧门禁齐全） */
  missingGates: RequiredGate[];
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
 * 多语言扫描（Java / Python）：共用 whitelist + selfCount + gate 基线语义。
 * 业务文件出现内联角色判定即违规；出口文件只允许 selfCount 处。
 */
export function scanLanguageTarget(repoRoot: string, target: LanguageScanTarget): LanguageScanResult {
  const files = collectSources(repoRoot, target.root, [target.ext]);
  const offenders: BypassHit[] = [];
  let selfBypass = 0;
  const gateCalls: HelperCallSite[] = [];
  const gateFileSet = new Set<string>();

  // S22-C3：框架配置门禁（Spring SecurityConfig / 裸角色比较）

  for (const rel of files) {
    const lines = readFileSync(join(repoRoot, rel), 'utf8').split('\n');
    const isWhitelisted = (target.whitelist as readonly string[]).includes(rel);
    const isGateExit = (target.gateExitFiles as readonly string[]).includes(rel);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (target.bypassRe.test(line)) {
        if (isWhitelisted) selfBypass += 1;
        else offenders.push({ file: rel, line: i + 1, text: line.trim() });
      }
      if (isWhitelisted || isGateExit) continue;
      for (const gate of target.gateNames) {
        if (line.includes(gate)) {
          gateCalls.push({ file: rel, line: i + 1, helper: gate.trim() });
          gateFileSet.add(rel);
          break;
        }
      }
    }
  }

  // S22-C3 规则一：配置级内联表达式（Spring SecurityConfig 等）——逐行判定
  for (const rule of target.configRules ?? []) {
    const scope = rule.files.length > 0 ? [...rule.files] : files;
    for (const rel of scope) {
      if (!existsSync(join(repoRoot, rel))) continue;
      const lines = readFileSync(join(repoRoot, rel), 'utf8').split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        if (!rule.inlineRe.test(line)) continue;
        // S24-C2：allowedGates 优先；老规则仍用单值 allowedGate
        const gateList = rule.allowedGates ?? [rule.allowedGate];
        const gateOk = gateList.some((gate) => gate !== '' && line.includes(gate));
        if (gateOk) continue;
        offenders.push({ file: rel, line: i + 1, text: `[${rule.name}] ${line.trim()}` });
      }
    }
  }

  // S22-C3 规则二：路由声明了角色要求却没挂门禁入口（FastAPI）
  const routeGate = target.routeGateRule;
  if (routeGate !== undefined) {
    for (const rel of files) {
      const content = readFileSync(join(repoRoot, rel), 'utf8');
      if (!routeGate.routeRe.test(content)) continue;
      if (!routeGate.roleRe.test(content)) continue;
      const hasGate = routeGate.gateNames.some((g) => content.includes(g));
      if (hasGate) continue;
      const lines = content.split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        if (routeGate.routeRe.test(lines[i])) {
          offenders.push({ file: rel, line: i + 1, text: `[route-without-role-gate] ${lines[i].trim()}` });
          break;
        }
      }
    }
  }

  const ok = offenders.length === 0
    && selfBypass === target.selfCount
    && gateCalls.length === target.gateBaseline.callSites
    && gateFileSet.size === target.gateBaseline.callFiles;

  const summary = `${target.language}: 内联违规=${offenders.length}（配置门禁规则 ${(target.configRules ?? []).length} 条，`
    + `路由依赖规则 ${routeGate === undefined ? 0 : 1} 条），出口自身=${selfBypass}/${target.selfCount}，`
    + `门禁调用点=${gateCalls.length}/${target.gateBaseline.callSites}（文件 ${gateFileSet.size}/${target.gateBaseline.callFiles}）`;

  return {
    language: target.language,
    offenders,
    selfBypass,
    gateCalls,
    gateFiles: gateFileSet.size,
    ok,
    summary,
  };
}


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

  const languages = LANGUAGE_ROLE_SCANS.map((target) => scanLanguageTarget(repoRoot, target));
  const missingGates = checkRequiredGates(repoRoot);

  const ok = offenders.size === 0
    && authzSelfBypass === AUTHZ_SELF_BYPASS_COUNT
    && exportViolations.length === 0
    && callSites.length === HELPER_CALL_BASELINE.callSites
    && callFileSet.size === HELPER_CALL_BASELINE.callFiles
    && languages.every((lang) => lang.ok)
    && missingGates.length === 0;

  const summary = [
    `内联旁路违规=${hits.length}（文件 ${offenders.size}）`,
    `authz 自身=${authzSelfBypass}/${AUTHZ_SELF_BYPASS_COUNT}`,
    `helper 调用点=${callSites.length}/${HELPER_CALL_BASELINE.callSites}（文件 ${callFileSet.size}/${HELPER_CALL_BASELINE.callFiles}）`,
    `导出面违规=${exportViolations.length}`,
    `画像门禁缺失=${missingGates.length}/${PROFILE_PERMISSION_GATES.length}`,
    ...languages.map((lang) => lang.summary),
  ].join('，');

  return {
    offenders: [...offenders].sort(),
    hits,
    authzSelfBypass,
    callSites,
    callFiles: callFileSet.size,
    exportViolations,
    languages,
    missingGates,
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
