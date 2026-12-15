/**
 * 健澜AI原生医院操作系统OS - 权限判定「单一入口」
 *
 * 为什么单独抽出来（S16-C2）：
 *  - 此前权限判定散落在 `middleware/auth.ts` 内部（admin 恒通过 + 显式码 + report 分组通配），
 *    各路由又各自读 `c.user.roles / c.user.permissions`，口径无法统一，也无法单测；
 *  - 现在所有「权限码」判定只经 `decidePermission()`：路由层一律调 `requirePermissionCode`
 *    （内部即本函数），**禁止**在路由里直接 `c.user.permissions.includes(...)`；
 *  - 判定结论带 `basis`（admin / explicit / report-group / none），便于排障与门禁断言，
 *    也避免「admin 恒绕过」这类隐式规则只存在于注释里。
 *
 * 权威来源（口径）：
 *  - 运行期唯一权威是**登录态签发的 JWT claims**（`roles` + `permissions` 快照），
 *    不在每请求读库；`iam.role_permissions` 只在登录/管理面被读取（单一读取入口见
 *    `src/db/repositories/rolePermissionRepo.ts`），避免请求路径上出现未缓存的 RBAC 查询；
 *  - 角色差异（如 patient 只能看自己）属于「角色策略」，不在本文件判定，由各域聚合器负责。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
/**
 * v5.0试点扩展（P1权限码收敛）：报表分组码 → 业务域首段集合。
 *
 * 背景：V13 沉淀了 1500+ 个 xxx:read 明细报表码（如 emr:read、nursing-training:read、
 * drg-budget:read、medical-qc:read…）。逐角色逐码授权已不可维护，故收敛为 4 个分组码。
 *
 * 匹配规则（仅作用于 :read 请求，绝不授予 write/审批类能力）：
 *  1. 取请求码去掉 ":read" 后的资源名（如 "nursing-training"）；
 *  2. 取资源名 "-" 分隔的首段作为业务域 key（如 "nursing"）；
 *  3. 用户持有任一 report:* 分组码，且该分组码的集合包含此 key → 视为命中。
 * 另外用户持有 "report:*" 通配码时放行全部 :read。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
const REPORT_GROUP_DOMAINS: Record<string, ReadonlySet<string>> = {
  // 临床报表：病历/医嘱/手术/护理/医技/急诊重症/专科
  'report:clinical:read': new Set([
    'emr', 'emg', 'medical', 'front', 'archive', 'coding', 'icd', 'death', 'birth',
    'order', 'prescription', 'medication', 'drug', 'cds',
    'nursing', 'nurse', 'ward', 'bed', 'mobile', 'handover', 'shift', 'sbar',
    'operating', 'operation', 'ot', 'surgery', 'surgical', 'anesthesia',
    'perioperative', 'intraop', 'preop', 'postop', 'pacu', 'postpartum', 'postoperative',
    'emergency', 'er', 'triage', 'icu', 'critical', 'resuscitation',
    'observation', 'rescue', 'green', 'acute',
    'outpatient', 'inpatient', 'patient', 'discharge', 'follow',
    'appointment', 'referral', 'transfer', 'clinic', 'opd',
    'lab', 'imaging', 'pathology', 'endoscopy', 'radiology', 'ultrasound',
    'specimen', 'pharmacy', 'blood', 'transfusion', 'vte', 'antibiotic',
    'chronic', 'stroke', 'oncology', 'chemo', 'pain', 'palliative',
    'dialysis', 'rehab', 'rehabilitation', 'geriatric', 'cga',
    'nutrition', 'tcm', 'maternal', 'maternity', 'newborn', 'neonatal',
    'pediatric', 'child', 'psych', 'family', 'community',
    'ai', 'medmuse', 'mdt', 'consult', 'consultation', 'informed', 'consent',
    'research', 'teaching', 'academic', 'resident', 'doctor', 'mentor',
    'pressure', 'fall', 'restraint', 'tube', 'infusion', 'iv', 'oxygen',
    'isolation', 'ssi', 'wound', 'dressing', 'nurse', 'workbench',
    'dept', 'timeliness', 'emr5', 'dermatology', 'ophthalmology', 'ent',
  ]),
  // 管理报表：人员/设备/运营概览/后勤/信息化
  'report:admin:read': new Set([
    'hr', 'staff', 'personnel', 'talent', 'recruitment', 'attendance',
    'succession', 'performance', 'kpi', 'dept', 'department', 'hospital',
    'admin', 'system', 'data', 'warehouse', 'governance', 'schedule',
    'roster', 'logistics', 'procurement', 'consumable', 'asset', 'device',
    'equipment', 'elevator', 'energy', 'environmental', 'environment',
    'sewage', 'fire', 'security', 'parking', 'laundry', 'catering',
    'resource', 'ops', 'strategic', 'infra', 'it', 'network',
    'interoperability', 'intercon4', 'interop', 'integrity',
    'backup', 'api', 'cybersecurity', 'privacy', 'personal',
    'information', 'continuing', 'learning', 'training',
    'service', 'convenience', 'social', 'volunteer', 'publicity', 'public',
    'party', 'honor', 'contribution', 'meeting', 'administrative',
    'workload', 'dashboard', 'overview', 'overview', 'flywheel',
  ]),
  // 财务报表：DRG/DIP/医保/成本/收费结算
  'report:finance:read': new Set([
    'drg', 'dip', 'insurance', 'cost', 'billing', 'payment', 'settlement',
    'fee', 'revenue', 'expense', 'price', 'invoice', 'budget', 'profit',
    'salary', 'bonus', 'online', 'operating-cost', 'financial', 'finance',
    'accounting', 'audit', 'reconciliation', 'refund', 'charge',
  ]),
  // 质控报表：病历质量/不良事件/院感/患者安全
  'report:quality:read': new Set([
    'medical-qc', 'medical', 'adverse-event', 'adverse', 'event',
    'infection', 'quality', 'event-review', 'improvement', 'qc',
    'nosocomial', 'readmission', 'complaint', 'satisfaction', 'safety',
    'discipline', 'nursing-quality', 'medical-record-quality',
    'death-review', 'risk', 'jci', 'accreditation', 'grade',
    'review', 'reviewer', 'sop', 'guideline', 'evidence', 'statistics',
    'core', 'inspection', 'inspector', 'timeliness', 'emr-assessment',
  ]),
};

/**
 * 敏感（PHI）权限码（S44-C3）：**不接受** admin 角色直通，也不接受 report 分组通配（含 `report:*`），
 * 只能显式授予 —— `permissions` 里显式持有该码，或 `'*'` 显式全授。
 *
 * 依据：PHI 读取适用最小必要原则 —— 「管理员」是运维身份，不是数据使用权；
 * 若沿用 admin 恒通过，任何一次 admin 账号被借出即可读全量患者画像，且 JWT 里不会留下授权痕迹。
 * 其余非 PHI 码仍保持 admin 直通（`basis='admin'`）不变 —— 单入口不变，只在「PHI 收窄」这一处有差异。
 *
 * **单一来源（S45-C1）**：`WILDCARD_EXEMPT_CODES` 直接由此派生，新增 PHI 码只改这里一处，
 * 不存在「两条豁免路径各有一份名单、被分别改坏」的可能。
 */
export const PHI_EXPLICIT_ONLY_CODES: readonly string[] = ['patient_profile:read'];

/**
 * 分组通配豁免清单：**派生**自 PHI 清单（S45-C1 单一来源，勿单独维护第二份名单）。
 * 同一组码既不吃 `report:*`/分组通配，也不吃 admin 直通：两条豁免路径的判据必须是同一份名单，
 * 否则「把码从豁免名单摘掉、换壳走 admin 直通」会出现两个可被分别改动的开关。
 */
export const WILDCARD_EXEMPT_CODES: readonly string[] = PHI_EXPLICIT_ONLY_CODES;

/**
 * v5.0试点扩展（P1权限码收敛）：分组码通配判定。
 * 仅当请求码以 ":read" 结尾时参与通配；精确匹配由调用方先做。
 */
export function matchReportGroupWildcard(userPerms: string[], code: string): boolean {
  if (!code.endsWith(':read')) return false;
  if (WILDCARD_EXEMPT_CODES.includes(code)) return false;
  const resource = code.slice(0, -':read'.length);
  const domainKey = resource.split('-')[0];
  if (!domainKey) return false;
  for (const p of userPerms) {
    if (p === 'report:*') return true;
    const domains = REPORT_GROUP_DOMAINS[p];
    if (domains?.has(domainKey)) return true;
  }
  return false;
}
/** 参与权限判定的主体（JWT claims 的最小投影） */
export interface AuthzSubject {
  roles: readonly string[];
  permissions?: readonly string[];
}

/** 判定依据：admin 直通 / 显式权限码 / report 分组通配 / 均不命中 */
export type PermissionBasis = 'admin' | 'explicit' | 'report-group' | 'none';

/** 一次权限判定的完整结论（allowed 与依据一起返回，便于日志与门禁断言） */
export interface PermissionDecision {
  code: string;
  allowed: boolean;
  basis: PermissionBasis;
}

/** 是否 admin（唯一豁免路径，集中在此以便审计） */
export function isAdminSubject(subject: AuthzSubject | null | undefined): boolean {
  return subject?.roles.includes('admin') ?? false;
}

/**
 * 角色列表里是否含 admin（S18-C2 全仓收口用：给只拿到 `roles[]` 的历史调用点一个统一出口，
 * 避免各模块继续自写角色数组成员判定）。null/undefined 一律 false。
 */
export function hasAdminRole(roles: readonly string[] | null | undefined): boolean {
  return roles?.includes('admin') ?? false;
}

/** 角色列表里是否含指定角色（等价于对角色数组做成员判定，语义不叠加任何豁免） */
export function hasRole(roles: readonly string[] | null | undefined, code: string): boolean {
  return roles?.includes(code) ?? false;
}

/** 是否具备任一角色（仅表达角色归属，不用于权限码判定；实现委托 decideRoleAccess，避免两套判定） */
export function hasAnyRole(subject: AuthzSubject | null | undefined, roles: readonly string[]): boolean {
  return decideRoleAccess(subject, roles).allowed;
}

/** 角色策略判定依据：命中要求角色 / 均不命中 */
export type RoleBasis = 'role' | 'none';

/** 一次角色策略判定的结论（allowed + 依据 + 命中的角色，便于审计与门禁断言） */
export interface RoleAccessDecision {
  /** 本次要求的角色集合（空集合表示「不限制」） */
  requiredRoles: readonly string[];
  allowed: boolean;
  basis: RoleBasis;
  /** 命中的角色（basis='role' 时非空） */
  matchedRole: string | null;
}

/**
 * 角色策略判定（纯函数，S17-C2 收口）：
 *  - 只要持有 requiredRoles 中任一角色即放行（basis='role'，回带 matchedRole）；
 *  - requiredRoles 为空表示该路由不限制角色（basis='role'、matchedRole=null）；
 *  - 未登录一律拒绝（401 由调用方按登录态返回，本函数只回答授权问题）。
 *
 * 【安全不变量】角色判定**不做 admin 豁免**：院内 admin 不得凭 admin 角色进入平台超管面
 * （`/superadmin/*` 只认 superadmin 角色）。admin 豁免只存在于权限码判定 `decidePermission`，
 * 两者语义不同，不可互相借用 —— 此前若让 admin 直通角色集合，会把「单院管理员」越权放到
 * 平台级租户控制台，属等保三级不可接受的越权。
 *
 * 角色策略只回答「这个主体是否属于允许的角色集合」，不涉及权限码；
 * 权限码判定见 `decidePermission`。两者共用同一 `AuthzSubject`，避免旁路判定。
 */
export function decideRoleAccess(
  subject: AuthzSubject | null | undefined,
  requiredRoles: readonly string[],
): RoleAccessDecision {
  if (subject === null || subject === undefined) {
    return { requiredRoles, allowed: false, basis: 'none', matchedRole: null };
  }
  if (requiredRoles.length === 0) {
    return { requiredRoles, allowed: true, basis: 'role', matchedRole: null };
  }
  const matched = subject.roles.find((role) => requiredRoles.includes(role)) ?? null;
  return {
    requiredRoles,
    allowed: matched !== null,
    basis: matched === null ? 'none' : 'role',
    matchedRole: matched,
  };
}

/**
 * PHI 收窄判据（S44-C3，声明在文件上半部 `PHI_EXPLICIT_ONLY_CODES` 单一来源处）。
 *
 * 权限码判定（纯函数）：显式码 > PHI 收窄（admin 不直通）> admin > report:* 分组通配 > 拒绝。
 *
 * 注意：入参允许 null（未登录），此时一律拒绝；401 由调用方根据登录态自行返回，
 * 因此本函数只回答「这个主体是否被授权该码」，不负责 HTTP 语义。
 */
export function decidePermission(
  subject: AuthzSubject | null | undefined,
  code: string,
): PermissionDecision {
  if (subject === null || subject === undefined) {
    return { code, allowed: false, basis: 'none' };
  }
  const perms = subject.permissions ?? [];
  // `*` = 显式全授（与 hasPermission 的通配语义同源）：属于「显式持有」，不依赖 admin 角色。
  if (perms.includes(code) || perms.includes('*')) {
    return { code, allowed: true, basis: 'explicit' };
  }
  // PHI 收窄：显式码之外无豁免（admin 也不直通）。必须排在 admin 判定之前，否则会被恒通过覆盖。
  if (PHI_EXPLICIT_ONLY_CODES.includes(code)) {
    return { code, allowed: false, basis: 'none' };
  }
  if (isAdminSubject(subject)) {
    return { code, allowed: true, basis: 'admin' };
  }
  if (matchReportGroupWildcard(Array.from(perms), code)) {
    return { code, allowed: true, basis: 'report-group' };
  }
  return { code, allowed: false, basis: 'none' };
}

/** 便捷布尔版（供聚合器/表单做「能不能显示某动作」这类非路由判定） */
export function hasPermissionCode(subject: AuthzSubject | null | undefined, code: string): boolean {
  return decidePermission(subject, code).allowed;
}
