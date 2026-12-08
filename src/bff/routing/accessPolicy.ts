/**
 * 健澜AI原生医院操作系统OS - BFF 路由访问策略（纯函数）
 *
 * 从 src/bff/server.ts 外移的「医护白名单前缀」判定，并补上一处 fail-closed 缺口：
 *  原实现只对 `auth: true` 的路由追加医护角色校验；但注册表里存在 22 条落在
 *  临床前缀下却声明为 `auth: false` / 未声明 `auth` 的路由（如 /api/v1/pharmacy/narcotics、
 *  /api/v1/emr/archive-records、/api/v1/nursing/adverse-events），它们既不要求登录、
 *  也不做角色校验。另有 5 条路由存在两处注册且 auth 标志不一致，先注册的公开版本
 *  遮蔽了后注册的受保护版本。
 *
 * 策略：
 *  - `auth === true` 的路由要求登录；
 *  - 落在医护白名单前缀下的路由，无论自身 auth 标志如何，一律要求登录并校验医护角色。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import type { RouteDef } from '../types';

export const STAFF_ONLY_ROLES = [
  'doctor', 'nurse', 'pharmacist', 'technician',
  'ams_officer', 'finance', 'admin', 'dept_head', 'cashier',
] as const;

export const STAFF_ONLY_PREFIXES: readonly string[] = [
  // 病历 / EMR / 五级评审 / 文书
  '/api/v1/emr/', '/api/v1/emr-level5/', '/api/v1/emr-template/',
  '/api/v1/emr-assessment/', '/api/v1/emr-rating/',
  '/api/v1/medical-record/', '/api/v1/medical-headers/',
  '/api/v1/medical-archives/', '/api/v1/medical-copy-requests/',
  '/api/v1/admission-notes/', '/api/v1/progress-notes/',
  '/api/v1/discharge-summaries/', '/api/v1/discharge-plans/',
  // DRG / DIP / 医保审核
  '/api/v1/drg/', '/api/v1/drg-budgets/', '/api/v1/drg-attribution/', '/api/v1/drg-dip/',
  '/api/v1/insurance/',
  // 电子签名
  '/api/v1/e-sign/', '/api/v1/esignature/',
  // 处方审核 / 审方
  '/api/v1/prescription-review/',
  // 科研导出（patient/researcher 均挡在临床科研导出之外）
  '/api/v1/research/',
  // 质控
  '/api/v1/medical-qc/', '/api/v1/terminal-qc/', '/api/v1/ai-note-qc/',
  '/api/v1/mr-quality/', '/api/v1/qc/',
  // 管理驾驶舱 / 月报 / 科主任
  '/api/v1/dept/', '/api/v1/ceo-dashboard/', '/api/v1/monthly-report/',
  // 临床 / 护理 / 药房
  '/api/v1/clinical/', '/api/v1/nursing/', '/api/v1/nursing-records/',
  '/api/v1/nursing-io/', '/api/v1/nursing-risk/',
  '/api/v1/nurse/', '/api/v1/nurse-station/', '/api/v1/medication-admin/',
  '/api/v1/pharmacy/', '/api/v1/pharmacy-tasks/', '/api/v1/smart-pharmacy/',
  '/api/v1/drug-inventory/', '/api/v1/drug-supply/',
];

export function isStaffOnlyPath(pathname: string): boolean {
  return STAFF_ONLY_PREFIXES.some((p) => pathname.startsWith(p));
}

export interface AccessDecision {
  /** 是否要求登录。 */
  requiresAuth: boolean;
  /** 登录之后是否还要求具备医护角色。 */
  requiresStaffRole: boolean;
}

/**
 * 计算一条已命中路由的访问要求。
 * 医护白名单前缀下的路由无论自身 auth 标志如何都要求登录（fail-closed）。
 */
export function decideAccess(def: Pick<RouteDef, 'auth'>, pathname: string): AccessDecision {
  const staffOnly = isStaffOnlyPath(pathname);
  return {
    requiresAuth: def.auth === true || staffOnly,
    requiresStaffRole: staffOnly,
  };
}
