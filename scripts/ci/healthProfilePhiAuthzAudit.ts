/**
 * 健澜科技 jlmedaios - S45-C1 PHI 权限面单一来源审计
 *
 * 为什么需要这台机检：S44-C3 把 `patient_profile:read` 收窄成「必须显式持有（admin 不直通）」后，
 * 攻击面从「谁能拿到 admin」变成「**哪个端点忘了挂码**」。单元测试只覆盖已经挂码的那几个端点，
 * 对「新增端点漏挂」天生无感。本脚本把「PHI 码 → 端点」这一层关系做成可机器断言的数据面。
 *
 * 七项断言（任一不符 → exit 1）：
 *  1) **端点门禁唯一**：每个 PHI 端点片段内 `requirePermissionCode(c, HEALTH_PROFILE_PERMISSIONS.READ)`
 *     恰好 1 处（0 = 漏挂、2 = 重挂、其他码 = 旁路），且全文件不存在第二个权限码；
 *  2) **零内联角色判定**：路由源码不得出现 `roles.includes` / `role === 'admin'` / `isAdmin` /
 *     `user.role ===` —— 判定只经 `requirePermissionCode` → `decidePermission` 单入口；
 *  3) **表↔源码双向对齐**：`docs/security/phi-permission-endpoints.md` 的映射表与源码 PHI 端点集合
 *     必须逐字相等（源码多一个 → 漏登记；表多一行 → 死行），且每行 `门禁处数` 必须为 1；
 *  4) **码字面单一来源**：非注释代码里 `patient_profile:read` 字面只允许出现在 `authz.ts`（PHI 清单）
 *     与 `permissions.ts`（码注册）两处，路由 / JWT 签发 / 视图中硬编码一律报红；
 *  5) **清单派生**：`WILDCARD_EXEMPT_CODES` 必须**由** `PHI_EXPLICIT_ONLY_CODES` 赋值（源码级），
 *     且运行时内容逐字相等 —— 防「两份名单只改一份」；
 *  6) **角色映射不含 PHI 码**：`ROLE_PERMISSIONS` 任何角色、`PROFILE_READ_DEFAULT_ROLES` 都不得含 PHI 码
 *     （把码塞进角色映射等于换壳直通）；
 *  7) **判定运行时语义**：admin 无码 → 拒（basis=none）；admin 显式持码 → 显式放行；
 *     `report:*` 持有者 → 拒；非 PHI 码的 admin 直通仍为 `basis=admin`（收窄不得外溢成全局变更），
 *     且 PHI 收窄不得回退成 admin 恒通过。
 *
 * 反证口径（已实测）：把某端点里的 `requirePermissionCode` 那行删掉 → 本机检报出**具体端点**
 * 并 exit 1；逐字还原后 exit 0，且文件哈希与改前一致。
 *
 * 用法：`bun run scripts/ci/healthProfilePhiAuthzAudit.ts --check`（不带 `--check` 只打印不判）。
 * 退出码：0 全绿 / 1 任一断言不符。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

import { classifyAllowedBasis } from '../../src/bff/agents/authzDecisionMetrics.js';
import {
  type AuthzSubject,
  decidePermission,
  PHI_EXPLICIT_ONLY_CODES,
  WILDCARD_EXEMPT_CODES,
} from '../../src/bff/authz.js';
import {
  ALL_HEALTH_PROFILE_PERMISSION_CODES,
  HEALTH_PROFILE_PERMISSIONS,
  PROFILE_READ_DEFAULT_ROLES,
} from '../../src/bff/permissions.js';
import { ROLE_PERMISSIONS } from '../../src/bff/view/userView.js';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const ROUTE_FILE = join(REPO_ROOT, 'src', 'bff', 'routes', 'healthProfile.ts');
const AUTHZ_FILE = join(REPO_ROOT, 'src', 'bff', 'authz.ts');
const TABLE_FILE = join(REPO_ROOT, 'docs', 'security', 'phi-permission-endpoints.md');
const PROFILE_PREFIX = '/api/v1/patient-profile/';
const PHI_CODE = HEALTH_PROFILE_PERMISSIONS.READ;

interface Failure {
  check: string;
  detail: string;
}

const failures: Failure[] = [];
const warnings: string[] = [];

function fail(check: string, detail: string): void {
  failures.push({ check, detail });
}

function read(path: string): string {
  return readFileSync(path, 'utf8');
}

/** 去注释（保留行结构，便于报行号）：先剥块注释，再剥行注释 */
function stripComments(source: string): string {
  const withoutBlock = source.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
  return withoutBlock
    .split('\n')
    .map((line) => {
      const idx = line.indexOf('//');
      return idx >= 0 ? line.slice(0, idx) : line;
    })
    .join('\n');
}

interface RouteSlice {
  path: string;
  startLine: number;
  text: string;
}

/** 解析端点常量（`SOURCE_ENDPOINT_PATH` 之类），用于把路由定义里的标识符还原成字面路径 */
function resolveEndpointConstants(source: string): Map<string, string> {
  const map = new Map<string, string>();
  const re = /(?:export )?const ([A-Z_]+) = '(\/api\/v1\/patient-profile\/[^']*)';/g;
  for (const m of source.matchAll(re)) map.set(m[1], m[2]);
  return map;
}

/**
 * 切出每个 PHI 路由的定义片段：从 `path: ...` 起到下一个 `path:` 之前。
 * 路由定义是 `{ method, path, auth, handle }` 字面对象，门禁调用必然落在该片段内。
 */
function sliceRoutes(source: string): RouteSlice[] {
  const constants = resolveEndpointConstants(source);
  const pathMatches: Array<{ index: number; resolved: string; line: number }> = [];
  const re = /path: (?:'([^']+)'|([A-Z_]+))/g;
  for (const m of source.matchAll(re)) {
    const literal = m[1];
    const ident = m[2];
    const resolved = literal ?? (ident ? constants.get(ident) : undefined);
    if (resolved === undefined) continue;
    if (!resolved.startsWith(PROFILE_PREFIX)) continue;
    const index = m.index ?? 0;
    const line = source.slice(0, index).split('\n').length;
    pathMatches.push({ index, resolved, line });
  }
  return pathMatches.map((entry, i) => {
    const end = i + 1 < pathMatches.length ? pathMatches[i + 1].index : source.length;
    return { path: entry.resolved, startLine: entry.line, text: source.slice(entry.index, end) };
  });
}

const routeSource = read(ROUTE_FILE);
const routeCode = stripComments(routeSource);
const slices = sliceRoutes(routeSource);

/** 断言 1：端点门禁唯一 */
function checkGateUniqueness(): void {
  const namedGate = /requirePermissionCode\(\s*c\s*,\s*HEALTH_PROFILE_PERMISSIONS\.READ\s*\)/g;
  const anyGate = /requirePermissionCode\(/g;
  if (slices.length === 0) {
    fail('端点门禁唯一', '路由源码里没切出任何 PHI 端点片段（解析规则失效，先修脚本）');
    return;
  }
  for (const slice of slices) {
    const namedRaw = slice.text.match(namedGate)?.length ?? 0;
    const anyRaw = slice.text.match(anyGate)?.length ?? 0;
    if (namedRaw !== 1) {
      fail(
        '端点门禁唯一',
        `${slice.path}（第 ${slice.startLine} 行起）：该权限码门禁 ${namedRaw} 处，要求恰好 1 处` +
          (namedRaw === 0 ? '（漏挂）' : '（重挂/重复校验）'),
      );
    }
    if (anyRaw !== namedRaw) {
      fail(
        '端点门禁唯一',
        `${slice.path}（第 ${slice.startLine} 行起）：出现 ${anyRaw - namedRaw} 处其他权限码的 requirePermissionCode（旁路风险）`,
      );
    }
  }
  // 全文件级：不存在任何别的权限码门禁（PHI 端点一律同码）
  const fileNamed = routeCode.match(namedGate)?.length ?? 0;
  const fileAny = routeCode.match(anyGate)?.length ?? 0;
  if (fileNamed !== slices.length || fileAny !== fileNamed) {
    fail(
      '端点门禁唯一',
      `全文件门禁计数：同码 ${fileNamed} 处 / 总 ${fileAny} 处，端点 ${slices.length} 个（三者必须相等）`,
    );
  }
}

/** 断言 2：零内联角色判定 */
function checkNoInlineRoleLogic(): void {
  const forbidden: Array<[string, RegExp]> = [
    ['roles.includes', /roles\s*\.\s*includes/],
    ['roles === "admin"', /roles\s*===\s*['"]admin['"]/],
    ['isAdmin', /\bisAdmin\b/],
    ['user.role ===', /user\s*\.\s*role\s*===/],
    ['role === "admin"', /role\s*===\s*['"]admin['"]/],
    ['decidePermission 直调', /\bdecidePermission\s*\(/],
    ['读 permissions 判定', /\.permissions\s*\.\s*(includes|some|indexOf)/],
  ];
  const code = stripComments(routeSource);
  for (const [name, pattern] of forbidden) {
    if (pattern.test(code)) fail('零内联角色判定', `路由源码出现内联判定「${name}」（判定只允许经 requirePermissionCode 单入口）`);
  }
}

/** 断言 3：表 ↔ 源码双向对齐 */
interface TableRow {
  endpoint: string;
  code: string;
  gateCount: number;
  line: number;
}

function parseTable(): TableRow[] {
  const text = read(TABLE_FILE);
  const rows: TableRow[] = [];
  text.split('\n').forEach((line, i) => {
    const m = /^\|\s*`([^`]+)`\s*\|\s*`([^`]+)`\s*\|\s*(\d+)\s*\|$/.exec(line.trim());
    if (!m) return;
    rows.push({ endpoint: m[1], code: m[2], gateCount: Number(m[3]), line: i + 1 });
  });
  return rows;
}

function checkTableParity(): void {
  const rows = parseTable();
  if (rows.length === 0) {
    fail('表↔源码对齐', `映射表 ${relative(REPO_ROOT, TABLE_FILE)} 解析出 0 行（表结构被改坏或文件缺失）`);
    return;
  }
  const tableEndpoints = new Set(rows.map((r) => r.endpoint));
  const sourceEndpoints = new Set(slices.map((s) => s.path));

  for (const row of rows) {
    if (!sourceEndpoints.has(row.endpoint)) {
      fail('表↔源码对齐', `表第 ${row.line} 行端点 ${row.endpoint} 在路由源码里不存在（死行）`);
    }
    if (row.code !== PHI_CODE) {
      fail('表↔源码对齐', `表第 ${row.line} 行权限码 ${row.code} ≠ 当前唯一 PHI 码 ${PHI_CODE}`);
    }
    if (row.gateCount !== 1) {
      fail('表↔源码对齐', `表第 ${row.line} 行门禁处数写 ${row.gateCount}，口径要求 1（不得用表格豁免门禁）`);
    }
    if (!(PHI_EXPLICIT_ONLY_CODES as readonly string[]).includes(row.code)) {
      fail('表↔源码对齐', `表第 ${row.line} 行权限码 ${row.code} 未登记在 PHI_EXPLICIT_ONLY_CODES`);
    }
  }
  for (const endpoint of sourceEndpoints) {
    if (!tableEndpoints.has(endpoint)) {
      fail('表↔源码对齐', `源码端点 ${endpoint} 未在映射表登记（新增端点漏登记 = 漏审计）`);
    }
  }
  if (tableEndpoints.size !== sourceEndpoints.size) {
    fail('表↔源码对齐', `表 ${tableEndpoints.size} 行 vs 源码 ${sourceEndpoints.size} 个端点：集合大小不等`);
  }
}

/** 断言 4：码字面单一来源（非注释代码） */
function walkTs(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      if (name === 'node_modules' || name === 'dist' || name === '.git') continue;
      walkTs(full, out);
    } else if (name.endsWith('.ts') || name.endsWith('.tsx') || name.endsWith('.mts')) {
      out.push(full);
    }
  }
  return out;
}

/** 前端字面基线（S45-C1 冻结）：前端要用同一个码做「菜单/页面显隐」，属正当用途，但数量必须封顶 */
const WEB_LITERAL_BASELINE = { files: 4, hits: 11 } as const;

function checkCodeLiteralSingleSource(): void {
  const allowed = new Map<string, number>([
    [AUTHZ_FILE, 1],
    [join(REPO_ROOT, 'src', 'bff', 'permissions.ts'), 1],
  ]);
  // 后端（src/）：该码只允许在 authz.ts（PHI 清单）与 permissions.ts（码注册）各出现一次
  for (const file of walkTs(join(REPO_ROOT, 'src'))) {
    const code = stripComments(readFileSync(file, 'utf8'));
    const hits = code.split(`'${PHI_CODE}'`).length - 1 + (code.split(`"${PHI_CODE}"`).length - 1);
    if (hits === 0) continue;
    const expected = allowed.get(file) ?? 0;
    if (hits !== expected) {
      fail(
        '码字面单一来源',
        `${relative(REPO_ROOT, file)}：非注释代码出现 PHI 码字面 ${hits} 处，期望 ${expected} 处` +
          (expected === 0 ? '（后端只允许 authz.ts / permissions.ts 各 1 处；路由与 JWT 签发处不得硬编码）' : ''),
      );
    }
  }
  // 前端（web/src）：允许用于显隐判定，但文件数与出现次数必须封顶（新增硬编码即报红，须显式更新基线并说明）
  let webFiles = 0;
  let webHits = 0;
  for (const file of walkTs(join(REPO_ROOT, 'web', 'src'))) {
    const code = stripComments(readFileSync(file, 'utf8'));
    const hits = code.split(`'${PHI_CODE}'`).length - 1 + (code.split(`"${PHI_CODE}"`).length - 1);
    if (hits === 0) continue;
    webFiles += 1;
    webHits += hits;
  }
  if (webFiles > WEB_LITERAL_BASELINE.files || webHits > WEB_LITERAL_BASELINE.hits) {
    fail(
      '码字面单一来源',
      `前端出现 PHI 码字面 ${webHits} 处 / ${webFiles} 个文件，超出冻结基线 ${WEB_LITERAL_BASELINE.hits} 处 / ${WEB_LITERAL_BASELINE.files} 个文件（新增硬编码须显式改基线并写明理由）`,
    );
  }
}

/** 断言 5：清单派生（源码级 + 运行时） */
function checkListDerivation(): void {
  const code = stripComments(read(AUTHZ_FILE));
  if (!code.includes('export const WILDCARD_EXEMPT_CODES: readonly string[] = PHI_EXPLICIT_ONLY_CODES;')) {
    fail('清单派生', 'WILDCARD_EXEMPT_CODES 未被赋值为 PHI_EXPLICIT_ONLY_CODES（出现第二份可独立改动的名单）');
  }
  const phiDecl = code.match(/export const PHI_EXPLICIT_ONLY_CODES: readonly string\[\] = \[[^\]]*\];/g) ?? [];
  if (phiDecl.length !== 1) {
    fail('清单派生', `PHI_EXPLICIT_ONLY_CODES 声明 ${phiDecl.length} 处，要求恰好 1 处（单一声明点）`);
  }
  if (JSON.stringify(WILDCARD_EXEMPT_CODES) !== JSON.stringify(PHI_EXPLICIT_ONLY_CODES)) {
    fail('清单派生', `运行时内容不一致：豁免 ${JSON.stringify(WILDCARD_EXEMPT_CODES)} vs PHI ${JSON.stringify(PHI_EXPLICIT_ONLY_CODES)}`);
  }
  if (!(PHI_EXPLICIT_ONLY_CODES as readonly string[]).includes(PHI_CODE)) {
    fail('清单派生', `当前唯一 PHI 码 ${PHI_CODE} 未登记在 PHI_EXPLICIT_ONLY_CODES`);
  }
}

/** 断言 6：角色映射不含 PHI 码 */
function checkRoleMaps(): void {
  for (const [role, codes] of Object.entries(ROLE_PERMISSIONS)) {
    for (const code of PHI_EXPLICIT_ONLY_CODES) {
      if (codes.includes(code)) {
        fail('角色映射不含 PHI 码', `ROLE_PERMISSIONS['${role}'] 含 PHI 码 ${code}（等价换壳直通：任何该角色令牌都能读全量画像）`);
      }
    }
  }
  for (const code of PHI_EXPLICIT_ONLY_CODES) {
    if ((PROFILE_READ_DEFAULT_ROLES as readonly string[]).includes(code)) {
      fail('角色映射不含 PHI 码', `PROFILE_READ_DEFAULT_ROLES 含 PHI 码 ${code}（默认自动授予 = 收窄失效）`);
    }
  }
  for (const code of ALL_HEALTH_PROFILE_PERMISSION_CODES) {
    if (!(PHI_EXPLICIT_ONLY_CODES as readonly string[]).includes(code)) {
      fail('角色映射不含 PHI 码', `健康画像域登记的码 ${code} 未进 PHI 清单（新增画像码默认变回 admin 可读）`);
    }
  }
}

/** 断言 7：判定运行时语义 */
function checkDecisionSemantics(): void {
  const cases: Array<{ name: string; subject: AuthzSubject; code: string; allowed: boolean; basis: string }> = [
    { name: 'admin 无码读 PHI', subject: { roles: ['admin'], permissions: [] }, code: PHI_CODE, allowed: false, basis: 'none' },
    { name: 'admin 显式持码读 PHI', subject: { roles: ['admin'], permissions: [PHI_CODE] }, code: PHI_CODE, allowed: true, basis: 'explicit' },
    { name: 'admin 持 report:* 读 PHI', subject: { roles: ['admin'], permissions: ['report:*'] }, code: PHI_CODE, allowed: false, basis: 'none' },
    { name: '医生持 report:* 读 PHI', subject: { roles: ['doctor'], permissions: ['report:*'] }, code: PHI_CODE, allowed: false, basis: 'none' },
    { name: '医生显式持码读 PHI', subject: { roles: ['doctor'], permissions: [PHI_CODE] }, code: PHI_CODE, allowed: true, basis: 'explicit' },
    { name: 'admin 无码读非 PHI 码（直通不得外溢被收）', subject: { roles: ['admin'], permissions: [] }, code: 'anchor_review:read', allowed: true, basis: 'admin' },
    { name: '医生无码读非 PHI 码', subject: { roles: ['doctor'], permissions: [] }, code: 'anchor_review:read', allowed: false, basis: 'none' },
    { name: '未登录读 PHI', subject: { roles: [], permissions: [] }, code: PHI_CODE, allowed: false, basis: 'none' },
  ];
  for (const c of cases) {
    const decision = decidePermission(c.subject, c.code);
    if (decision.allowed !== c.allowed || decision.basis !== c.basis) {
      fail(
        '判定运行时语义',
        `${c.name}：得到 allowed=${decision.allowed} basis=${decision.basis}，期望 allowed=${c.allowed} basis=${c.basis}`,
      );
    }
  }
  if (decidePermission(null, PHI_CODE).allowed) {
    fail('判定运行时语义', '未登录主体读 PHI 被判为允许');
  }
  // PHI 收窄不得回退成 admin 恒通过：枚举全部 admin 变体，只要没有显式码就必须拒
  const adminVariants: AuthzSubject[] = [
    { roles: ['admin'], permissions: [] },
    { roles: ['admin'], permissions: ['anchor_review:read'] },
    { roles: ['admin'], permissions: ['patient_profile:write'] },
    { roles: ['admin'], permissions: ['report:*'] },
    { roles: ['admin', 'doctor'], permissions: ['report:profile'] },
  ];
  for (const subject of adminVariants) {
    if (decidePermission(subject, PHI_CODE).allowed) {
      fail('判定运行时语义', `admin 变体 ${JSON.stringify(subject.permissions)} 在无 PHI 码时仍被放行（收窄回退）`);
    }
  }
}

/** 观测侧：`*` 主体仍能读 PHI —— 属已知残余风险，记 WARN 不判红（处置待用户拍板） */
function noteWildcardResidualRisk(): void {
  const subject: AuthzSubject = { roles: ['admin'], permissions: ['*'] };
  const decision = decidePermission(subject, PHI_CODE);
  if (decision.allowed) {
    const basis = classifyAllowedBasis(subject, decision);
    if (basis !== 'wildcard') {
      fail('观测归类', `permissions:['*'] 主体的放行被归为 ${basis}，期望 wildcard（否则值班侧无法辨识「通配全授」）`);
    }
    warnings.push(
      `残余风险（待拍板）：permissions:['*'] 主体仍可读 PHI（basis=explicit，观测侧归 wildcard）。` +
        `演示登录路由对 admin 签发 ['*']，故收窄只对「无 * 的 admin 令牌」生效；处置见设计文档安全章节三方案。`,
    );
  }
}

checkGateUniqueness();
checkNoInlineRoleLogic();
checkTableParity();
checkCodeLiteralSingleSource();
checkListDerivation();
checkRoleMaps();
checkDecisionSemantics();
noteWildcardResidualRisk();

console.log(`PHI 端点（源码切片 ${slices.length} 个，映射表 ${parseTable().length} 行）：`);
for (const slice of slices) console.log(`  - ${slice.path}（第 ${slice.startLine} 行起）`);

for (const warning of warnings) console.log(`\n[WARN] ${warning}`);

if (failures.length > 0) {
  console.error(`\n[FAIL] PHI 权限面审计：${failures.length} 项不符`);
  for (const f of failures) console.error(` - [${f.check}] ${f.detail}`);
  process.exit(1);
}

console.log(
  `\n[PASS] PHI 权限面审计：${slices.length} 个端点各恰好 1 处同码门禁 + 0 处旁路码；` +
    `零内联角色判定；表↔源码双向对齐；码字面仅 authz.ts/permissions.ts 各 1 处；` +
    `WILDCARD_EXEMPT_CODES 派生自 PHI_EXPLICIT_ONLY_CODES；角色映射不含 PHI 码；` +
    `判定语义 ${8 + 5} 组全绿（admin 无码必拒、非 PHI admin 直通不变）。`,
);
if (!process.argv.includes('--check')) {
  console.log('（未带 --check，仅打印不判；退出码按上面结果）');
}
process.exit(0);
