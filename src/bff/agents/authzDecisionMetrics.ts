/**
 * 健澜AI原生医院操作系统OS - 权限判定「可观测」（S45-C2）
 *
 * 背景：S44-C3 收窄后，admin 持角色但无 `patient_profile:read` 访问画像会得到 403。值班侧只能看到一行
 * 「权限不足：需要 patient_profile:read」，**看不出为什么**：是被 PHI 收窄挡的？是分组通配对 PHI 无效？
 * 还是主体根本没有这个码？本模块把 `decidePermission` 的结论按**有界计数**露出，供只读端点下发。
 *
 * 红线（全部写进返回值/常量，可断言）：
 *  - **不含任何主体标识**：只累计「依据 / 拒绝原因 / 权限码」三类维度，绝不记录 userId / roles / JWT / 患者标识；
 *  - **有界**：`byCode` 只保留最近 `AUTHZ_METRICS_CODE_CAP` 个不同码，其余归入 `other`；
 *    每格计数按 `AUTHZ_METRICS_COUNT_CAP` 饱和（不溢出、不无限增长）；
 *  - **进程内、不持久化**：进程重启即清零；不落库、不写 `audit.*`（审计备份授权 seq1647 仍挂起）、不发网络；
 *  - **不编造 0**：一次判定都没发生时 `available=false` + `reason='no-decisions-yet'` + `window=null`；
 *  - **口径如实**：本窗只统计「走到权限码判定的请求」。带鉴权路由的 401 由 `requireAuth` 在进 handler
 *    之前短路，守卫不会执行，因此 401 不计入本窗（`unauthenticated` 档只在 handler 级守卫遇到无主体时命中），
 *    这一点写进设计文档与 runbook，不把「401 也进了权限面」当成已覆盖；
 *  - **判定本身纯函数**：埋点在 `requirePermissionCode`（消费结论处），不是 `decidePermission` 内部 ——
 *    `decidePermission` 保持纯函数（同输入两次调用逐字相等），埋点失败也不得影响鉴权结果（best-effort 记录）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { type AuthzSubject, isAdminSubject, matchReportGroupWildcard, type PermissionDecision,PHI_EXPLICIT_ONLY_CODES } from '../authz.js';

/** byCode 维度保留的不同权限码上限（其余归入 `other`） */
export const AUTHZ_METRICS_CODE_CAP = 24;

/** 单格计数饱和上限（饱和而非回绕，避免「计数翻负」被当成无谓告警） */
export const AUTHZ_METRICS_COUNT_CAP = 1_000_000_000;

/** 允许依据（与 PermissionBasis 一致，外加 `wildcard` 表示 `permissions:['*']` 显式全授） */
export const AUTHZ_METRICS_BASIS_KEYS = ['explicit', 'wildcard', 'admin', 'report-group', 'none'] as const;
export type AuthzMetricsBasis = (typeof AUTHZ_METRICS_BASIS_KEYS)[number];

/**
 * 拒绝原因（403 / 401 的「为什么」）：
 *  - `unauthenticated`：未登录（401，不是权限码问题）；
 *  - `phi-admin-bypass-blocked`：PHI 码且主体是 admin 但没有显式持有 —— **S44-C3 收窄的预期结果**；
 *  - `phi-wildcard-exempt`：PHI 码且主体只有 report 分组/通配码 —— 分组码对 PHI 无效；
 *  - `no-code`：主体既非 admin、也没有命中任何码 —— 常规缺码。
 */
export const AUTHZ_METRICS_DENY_CAUSES = [
  'unauthenticated',
  'phi-admin-bypass-blocked',
  'phi-wildcard-exempt',
  'no-code',
] as const;
export type AuthzMetricsDenyCause = (typeof AUTHZ_METRICS_DENY_CAUSES)[number];

/** report 顶层键（只增不改；顺序即契约） */
export const AUTHZ_METRICS_REPORT_KEYS = ['available', 'reason', 'window'] as const;

/** window 段键（只增不改；顺序即契约） */
export const AUTHZ_METRICS_WINDOW_KEYS = [
  'codeCap',
  'countCap',
  'decisions',
  'allowed',
  'denied',
  'byBasis',
  'byDenyCause',
  'byCode',
  'overflowedCodes',
  'lastDecisionAt',
] as const;

const OTHER_CODE_KEY = 'other';

interface Counter {
  decisions: number;
  allowed: number;
  denied: number;
  byBasis: Record<AuthzMetricsBasis, number>;
  byDenyCause: Record<AuthzMetricsDenyCause, number>;
  byCode: Record<string, number>;
  overflowedCodes: number;
  lastDecisionAt: string | null;
}

function emptyCounter(): Counter {
  const byBasis = {} as Record<AuthzMetricsBasis, number>;
  for (const key of AUTHZ_METRICS_BASIS_KEYS) byBasis[key] = 0;
  const byDenyCause = {} as Record<AuthzMetricsDenyCause, number>;
  for (const key of AUTHZ_METRICS_DENY_CAUSES) byDenyCause[key] = 0;
  return {
    decisions: 0,
    allowed: 0,
    denied: 0,
    byBasis,
    byDenyCause,
    byCode: {},
    overflowedCodes: 0,
    lastDecisionAt: null,
  };
}

let counter: Counter = emptyCounter();

function saturatingIncrement(value: number): number {
  return value >= AUTHZ_METRICS_COUNT_CAP ? AUTHZ_METRICS_COUNT_CAP : value + 1;
}

/**
 * 把判定结论归类成「依据」（纯函数）。
 * `permissions:['*']` 单列成 `wildcard`，以便值班区分「显式授了这个码」与「一把通配全授」。
 */
export function classifyAllowedBasis(subject: AuthzSubject | null | undefined, decision: PermissionDecision): AuthzMetricsBasis {
  if (decision.allowed) {
    if (decision.basis === 'admin') return 'admin';
    if (decision.basis === 'report-group') return 'report-group';
    const perms = subject?.permissions ?? [];
    if (!perms.includes(decision.code) && perms.includes('*')) return 'wildcard';
    return 'explicit';
  }
  return 'none';
}

/** 把拒绝归因成原因码（纯函数） */
export function classifyDenyCause(subject: AuthzSubject | null | undefined, code: string): AuthzMetricsDenyCause {
  if (subject === null || subject === undefined) return 'unauthenticated';  if (PHI_EXPLICIT_ONLY_CODES.includes(code)) {
    const perms = subject.permissions ?? [];
    if (!perms.includes(code) && !perms.includes('*')) {
      if (isAdminSubject(subject)) return 'phi-admin-bypass-blocked';
      if (matchReportGroupWildcard(Array.from(perms), code)) return 'phi-wildcard-exempt';
      // 通用分组码持有者（含 `report:*`）也归入通配豁免这一类：分组码对 PHI 无效是同一个语义
      if (perms.some((p) => p.startsWith('report:'))) return 'phi-wildcard-exempt';
    }
  }
  return 'no-code';
}

/**
 * 记录一次权限判定（在 `requirePermissionCode` 消费结论处调用；best-effort，不抛错）。
 * `decision` 传 null 表示「未登录」（401 路径），此时按 `unauthenticated` 归类。
 */
export function recordAuthzDecision(
  code: string,
  subject: AuthzSubject | null | undefined,
  decision: PermissionDecision | null,
  at: string = new Date().toISOString(),
): void {
  try {
    const basis: AuthzMetricsBasis = decision === null ? 'none' : classifyAllowedBasis(subject, decision);
    const cause: AuthzMetricsDenyCause | null =
      decision?.allowed
        ? null
        : subject === null || subject === undefined
          ? 'unauthenticated'
          : classifyDenyCause(subject, code);

    counter.decisions = saturatingIncrement(counter.decisions);
    if (decision?.allowed) counter.allowed = saturatingIncrement(counter.allowed);
    else counter.denied = saturatingIncrement(counter.denied);
    counter.byBasis[basis] = saturatingIncrement(counter.byBasis[basis]);
    if (cause !== null) counter.byDenyCause[cause] = saturatingIncrement(counter.byDenyCause[cause]);

    const hasCodeKey = Object.prototype.hasOwnProperty.call(counter.byCode, code);
    if (hasCodeKey || Object.keys(counter.byCode).length < AUTHZ_METRICS_CODE_CAP) {
      counter.byCode[code] = saturatingIncrement(counter.byCode[code] ?? 0);
    } else {
      counter.byCode[OTHER_CODE_KEY] = saturatingIncrement(counter.byCode[OTHER_CODE_KEY] ?? 0);
      counter.overflowedCodes = saturatingIncrement(counter.overflowedCodes);
    }
    counter.lastDecisionAt = at;
  } catch {
    // 观测埋点绝不影响鉴权：任何异常都静默吞掉（无日志、无外发）
  }
}

export interface AuthzDecisionWindow {
  codeCap: number;
  countCap: number;
  decisions: number;
  allowed: number;
  denied: number;
  byBasis: Record<AuthzMetricsBasis, number>;
  byDenyCause: Record<AuthzMetricsDenyCause, number>;
  byCode: Record<string, number>;
  overflowedCodes: number;
  lastDecisionAt: string | null;
}

export interface AuthzDecisionReport {
  available: boolean;
  reason: 'no-decisions-yet' | null;
  window: AuthzDecisionWindow | null;
}

/** 只读视图：无判定时 `available=false` / `window=null`，绝不返回一排假零 */
export function getAuthzDecisionReport(): AuthzDecisionReport {
  if (counter.decisions === 0) {
    return { available: false, reason: 'no-decisions-yet', window: null };
  }
  return {
    available: true,
    reason: null,
    window: {
      codeCap: AUTHZ_METRICS_CODE_CAP,
      countCap: AUTHZ_METRICS_COUNT_CAP,
      decisions: counter.decisions,
      allowed: counter.allowed,
      denied: counter.denied,
      byBasis: { ...counter.byBasis },
      byDenyCause: { ...counter.byDenyCause },
      byCode: { ...counter.byCode },
      overflowedCodes: counter.overflowedCodes,
      lastDecisionAt: counter.lastDecisionAt,
    },
  };
}

/** 进程级复位（单测与重启语义用；不落盘故无需 flush） */
export function resetAuthzDecisionMetrics(): void {
  counter = emptyCounter();
}
