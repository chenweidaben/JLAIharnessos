/**
 * 健康画像 PHI 收窄 · 可切换实现（S49-C3 / r68）
 *
 * 背景（S44-C3 → S45 → r68）：
 *  - `patient_profile:read` 已被 `PHI_EXPLICIT_ONLY_CODES` 收窄为「显式码才放行、admin 不直通」；
 *    但 `decidePermission` 里 `permissions.includes('*')` 仍算**显式全授**，于是
 *    「admin 只带 `permissions:['*']`」照样能读全量画像。这是**现状**，不是 bug，
 *    但必须被明示（本轮不改变它，只把三种可选收窄做成可切换分支）。
 *
 * 本模块提供四个模式（开关 `MEDMUSE_PROFILE_PHI_NARROWING`，未知值一律回落 `off`）：
 *  - `off`（**默认**）：现状不变 —— 放行，不做任何额外判定；
 *  - `explicit-code`：要求 JWT claims 显式持有 `patient_profile:read` 或 `*`（把「显式」写成代码可断言的事实）；
 *  - `admin-phi-role`：在 `explicit-code` 之上，还接受新增子角色 `admin_phi`（专责 PHI 的运维角色）；
 *  - `step-up-confirm`：在 `explicit-code`/`admin_phi` 之上再要求一次读前二次确认（票据面尚未实现，
 *    因此该模式在本轮等价于「一律拒绝」—— fail-closed，绝不会悄悄放行）。
 *
 * 设计原则：**纯函数**、无 IO、不改 `decidePermission` 的判定链（收窄发生在「已通过码门禁之后」的追加闸），
 * 因此第 13 条 PHI 权限面审计（每个端点恰好 1 处同码门禁、零内联角色判定）**不受影响**。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { hasPermissionCode, hasRole } from '../authz.js';

/** 环境开关名（默认不设 = off） */
export const PHI_NARROWING_ENV = 'MEDMUSE_PROFILE_PHI_NARROWING';

/** 可选模式（顺序即文档顺序；未知值回落第一个 `off`） */
export const PHI_NARROWING_MODES = ['off', 'explicit-code', 'admin-phi-role', 'step-up-confirm'] as const;

export type PhiNarrowingMode = (typeof PHI_NARROWING_MODES)[number];

export const DEFAULT_PHI_NARROWING_MODE: PhiNarrowingMode = 'off';

/** 专责 PHI 的子角色名（`admin-phi-role` 模式认可；不改 `ROLE_PERMISSIONS['admin']`） */
export const ADMIN_PHI_ROLE = 'admin_phi';

/** 判定依据码（诊断/日志用；不含明文 PHI） */
export const PHI_NARROWING_BASES = [
  'off',
  'explicit-code',
  'admin-phi-role',
  'step-up-confirm',
  'denied-no-explicit-code',
  'denied-no-admin-phi-role',
  'denied-step-up-missing',
] as const;

export type PhiNarrowingBasis = (typeof PHI_NARROWING_BASES)[number];

export interface PhiNarrowingSubject {
  roles: readonly string[];
  permissions: readonly string[];
}

export interface PhiNarrowingInput {
  mode: PhiNarrowingMode;
  subject: PhiNarrowingSubject;
  /** 被收窄保护的权限码（当前只有 `patient_profile:read`） */
  code: string;
  /** 读前二次确认是否已完成（票据面未实现时恒 false） */
  stepUpConfirmed: boolean;
}

export interface PhiNarrowingDecision {
  allowed: boolean;
  mode: PhiNarrowingMode;
  basis: PhiNarrowingBasis;
  /** 面向日志/审计的一句话（不含患者标识） */
  reason: string;
}

/** 解析开关：未知值一律回落 `off`（拼错开关名不会意外收紧到「全拒绝」） */
export function resolvePhiNarrowingMode(
  env: Readonly<Record<string, string | undefined>> = process.env,
): PhiNarrowingMode {
  const raw = env[PHI_NARROWING_ENV]?.trim() ?? '';
  return (PHI_NARROWING_MODES as readonly string[]).includes(raw) ? (raw as PhiNarrowingMode) : DEFAULT_PHI_NARROWING_MODE;
}

function hasExplicitGrant(subject: PhiNarrowingSubject, code: string): boolean {
  // 复用 authz.ts 的单一判定入口（`permissions` 里持有该码、或持有 `*` 显式全授）
  return hasPermissionCode(subject, code);
}

function hasAdminPhiRole(subject: PhiNarrowingSubject): boolean {
  // 复用 authz.ts 的角色判定出口（本模块不做任何内联角色判定，旁路扫描会判红）
  return hasRole(subject.roles, ADMIN_PHI_ROLE);
}

/**
 * 收窄判定（纯函数）。调用时机：`requirePermissionCode` **已通过之后**。
 *
 * 注意：`off` 模式**不复制**权限判定，只返回放行 —— 现状由既有码门禁负责，
 * 本模块只在被显式打开时才追加约束。
 */
export function evaluatePhiNarrowing(input: PhiNarrowingInput): PhiNarrowingDecision {
  switch (input.mode) {
    case 'off':
      return { allowed: true, mode: 'off', basis: 'off', reason: 'PHI 收窄未启用（默认现状：仅由 patient_profile:read 码门禁负责）' };
    case 'explicit-code':
      return hasExplicitGrant(input.subject, input.code)
        ? { allowed: true, mode: 'explicit-code', basis: 'explicit-code', reason: '显式持有权限码（或 * 显式全授）' }
        : { allowed: false, mode: 'explicit-code', basis: 'denied-no-explicit-code', reason: '缺少显式 patient_profile:read（admin 角色/分组通配不构成授权）' };
    case 'admin-phi-role':
      if (hasExplicitGrant(input.subject, input.code)) {
        return { allowed: true, mode: 'admin-phi-role', basis: 'explicit-code', reason: '显式持有权限码' };
      }
      return hasAdminPhiRole(input.subject)
        ? { allowed: true, mode: 'admin-phi-role', basis: 'admin-phi-role', reason: `持有专责角色 ${ADMIN_PHI_ROLE}` }
        : { allowed: false, mode: 'admin-phi-role', basis: 'denied-no-admin-phi-role', reason: `既无显式权限码、也无 ${ADMIN_PHI_ROLE} 角色` };
    case 'step-up-confirm': {
      const base = hasExplicitGrant(input.subject, input.code) || hasAdminPhiRole(input.subject);
      if (!base) {
        return { allowed: false, mode: 'step-up-confirm', basis: 'denied-no-explicit-code', reason: '缺乏授权基础（显式码与 admin_phi 均不具备）' };
      }
      return input.stepUpConfirmed
        ? { allowed: true, mode: 'step-up-confirm', basis: 'step-up-confirm', reason: '读前二次确认已完成' }
        : { allowed: false, mode: 'step-up-confirm', basis: 'denied-step-up-missing', reason: '缺少读前二次确认（票据面未实现前一律拒绝）' };
    }
    default:
      // 类型上不可达；运行期兜底按「放行+现状」处理，绝不因未知模式把临床读路径打死
      return { allowed: true, mode: 'off', basis: 'off', reason: '未知模式回落 off' };
  }
}
