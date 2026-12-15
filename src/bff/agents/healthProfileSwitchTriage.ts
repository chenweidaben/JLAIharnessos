/**
 * 健澜科技 jlmedaios - S44-C1 切换闸阻断项「值班分流映射（triage）」纯函数
 *
 * 背景：S43-C1 的 `planHealthProfileSwitch` 只回答「该不该切」（decision / blockingReason / 六项 items）。
 * 本模块补决策层下游的**分流口径**：把每条阻断 reason 码映射成固定的「责任方 + SLA 等级 + 处置动作」，
 * 供灰度放行工单 / 值班表逐项落地，不新增网外面。
 *
 * 设计约束（与决策层一致，全部写死在类型与返回值里）：
 *  - **只算不触网**：纯函数，无 fetch / 无 DB / 无 fs / 无时钟副作用；
 *  - **fail-closed**：未登记的阻断码兜底为 P1 转人工，绝不静默归到低 SLA；
 *  - **不含入参原文**：动作文案是固定常量，不回显 host / 配置 / 令牌 / 患者标识；
 *  - **不新增契约面**：不进快照 12 键、不进 9 键信封、不进 `/contract` 渲染；
 *  - **分工与 SLA 写死在映射表**：避免「都以为别人在看」。
 *
 * 分工口径（与 runbook「切换闸决策层纪律」第 5 条及既有处置表对齐）：
 *  - `platform-ops` 平台值班：上限区间、回滚演练、目标源种类；
 *  - `data-governance` 证据 / 数据治理：证据缺失、过期、时刻合法性；
 *  - `security` 安全 / 外发红线：探针零外发、网关基址形态、网关令牌；
 *  - `backend-ops` 后端值班：错误分类映射覆盖。
 *
 * SLA 等级：
 *  - `P1` 红线阻断：涉及外发、网关配置、回滚不可达，须立即处置；
 *  - `P2` 当班处置：补齐证据 / 回到允许区间 / 补映射，当班内闭环。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import type {
  SwitchPlan,
  SwitchPlanItemId,
  SwitchPlanReasonCode,
} from './healthProfileSwitchPlan.js';

/** 责任分工角色（外显为稳定英文常量，中文口径见模块头注释） */
export const SWITCH_DISPATCH_OWNERS = ['platform-ops', 'data-governance', 'security', 'backend-ops'] as const;
export type SwitchDispatchOwner = (typeof SWITCH_DISPATCH_OWNERS)[number];

/** 处置 SLA 等级 */
export const SWITCH_DISPATCH_SLAS = ['P1', 'P2'] as const;
export type SwitchDispatchSla = (typeof SWITCH_DISPATCH_SLAS)[number];

/** 单条分流记录 */
export interface SwitchDispatchAssignment {
  /** 阻断原因码（稳定枚举） */
  readonly reason: SwitchPlanReasonCode;
  /** 对应证据条目；配置类硬阻断（网关基址 / 令牌）不挂具体条目时为 null */
  readonly itemId: SwitchPlanItemId | null;
  readonly owner: SwitchDispatchOwner;
  readonly sla: SwitchDispatchSla;
  /** 固定处置动作（不含任何配置原文 / 令牌 / host） */
  readonly action: string;
}

/** 分流结果顶层对象 */
export interface SwitchDispatch {
  readonly decision: SwitchPlan['decision'];
  readonly blockingReason: SwitchPlan['blockingReason'];
  readonly assignments: readonly SwitchDispatchAssignment[];
  /** 是否没有待分流阻断项（allow / noop / 全部分流完成） */
  readonly allResolved: boolean;
}

interface DispatchMeta {
  readonly owner: SwitchDispatchOwner;
  readonly sla: SwitchDispatchSla;
  readonly action: string;
  /** 非阻断码（PLAN_ALLOW / PLAN_NOOP）：不产生分流 */
  readonly nonBlocking?: boolean;
}

/** 未知 / 未登记阻断码的兜底处置（fail-closed：最高优先级转人工） */
const FALLBACK_OWNER: SwitchDispatchOwner = 'platform-ops';
const FALLBACK_SLA: SwitchDispatchSla = 'P1';
const FALLBACK_ACTION = '未登记的阻断原因码，转人工值班复核后再决定是否放行';

/**
 * reason → 分流口径映射表（单源）。新增阻断码必须在此登记，否则机检全覆盖断言会红。
 * 顺序与决策层 `SWITCH_PLAN_REASON_CODES` 一致，便于对照。
 */
const SWITCH_DISPATCH_META: Readonly<Record<SwitchPlanReasonCode, DispatchMeta>> = {
  PLAN_ALLOW: { owner: FALLBACK_OWNER, sla: FALLBACK_SLA, action: '', nonBlocking: true },
  PLAN_NOOP: { owner: FALLBACK_OWNER, sla: FALLBACK_SLA, action: '', nonBlocking: true },

  PLAN_TARGET_KIND_UNKNOWN: {
    owner: 'platform-ops',
    sla: 'P2',
    action: '核对目标源种类（memory / test-db-readonly / fhir-gateway），不在未登记种类上放行',
  },

  EVIDENCE_MISSING: {
    owner: 'data-governance',
    sla: 'P2',
    action: '补跑对应证据并留当轮可复跑记录（构造期 fail-closed / 只读双重证明）',
  },
  EVIDENCE_STALE: {
    owner: 'data-governance',
    sla: 'P2',
    action: '证据超过 24h，当轮重跑演练并登记新的证据产生时刻',
  },
  EVIDENCE_TIMESTAMP_MISSING: {
    owner: 'data-governance',
    sla: 'P2',
    action: '补齐证据产生时刻（带时区 ISO-8601），缺失或非法格式不得视为有效证据',
  },
  EVIDENCE_IN_FUTURE: {
    owner: 'data-governance',
    sla: 'P2',
    action: '修正证据时刻，不得晚于决策基准时刻',
  },

  PROBE_HOST_EMPTY: {
    owner: 'security',
    sla: 'P1',
    action: '无探针记录等于未证明零外发；补 loopback 探针取证，记录全部回环 host',
  },
  PROBE_NON_LOOPBACK: {
    owner: 'security',
    sla: 'P1',
    action: '核查探针目标并剔除公网 host，切换证据只认 127.0.0.1 / ::1',
  },

  LIMIT_TIMEOUT_OUT_OF_RANGE: {
    owner: 'platform-ops',
    sla: 'P2',
    action: '把超时配置调回 1..30000ms 允许区间，不放大上限、不静默回落',
  },
  LIMIT_MAX_ROWS_INVALID: {
    owner: 'platform-ops',
    sla: 'P2',
    action: '把行数上限改为正整数',
  },
  LIMIT_BODY_BYTES_OUT_OF_RANGE: {
    owner: 'platform-ops',
    sla: 'P2',
    action: '把响应体上限调回 1..8MiB 允许区间',
  },
  LIMIT_PAGINATION_HOPS_OUT_OF_RANGE: {
    owner: 'platform-ops',
    sla: 'P2',
    action: '把分页跳数调回 1..3 允许区间',
  },

  STATUS_UNCLASSIFIED: {
    owner: 'backend-ops',
    sla: 'P2',
    action: '补错误分类映射，每个 HTTP 状态都必须落进既有六类原因码',
  },
  STATUS_SET_INCOMPLETE: {
    owner: 'backend-ops',
    sla: 'P2',
    action: '补齐必需状态覆盖，与传输层映射表同源核对',
  },

  FHIR_BASE_URL_INVALID: {
    owner: 'security',
    sla: 'P1',
    action: '核对网关基址：https 或 http loopback；禁 userinfo、禁查询串、禁片段',
  },
  FHIR_TOKEN_MISSING: {
    owner: 'security',
    sla: 'P1',
    action: '补齐网关令牌（长度 ≥16），基址与令牌两项同时合法才算配置齐全；令牌不得入工单',
  },

  ROLLBACK_UNPROVEN: {
    owner: 'platform-ops',
    sla: 'P1',
    action: '先演练回滚到 memory 一行装配，确认切过去回得来，再谈放行',
  },
};

/** 决策层 configBlock 硬阻断码（不出现在六项 items 中，需在分流时补挂） */
const CONFIG_BLOCK_REASONS: readonly SwitchPlanReasonCode[] = ['FHIR_BASE_URL_INVALID', 'FHIR_TOKEN_MISSING'];

/** 取单条 reason 的分流记录；未登记兜底为 P1 转人工（fail-closed）；非阻断码返回空动作。 */
export function dispatchAssignmentFor(reason: SwitchPlanReasonCode): SwitchDispatchAssignment {
  const meta = SWITCH_DISPATCH_META[reason];
  if (meta === undefined) {
    return { reason, itemId: null, owner: FALLBACK_OWNER, sla: FALLBACK_SLA, action: FALLBACK_ACTION };
  }
  if (meta.nonBlocking) {
    return { reason, itemId: null, owner: FALLBACK_OWNER, sla: FALLBACK_SLA, action: '' };
  }
  return { reason, itemId: null, owner: meta.owner, sla: meta.sla, action: meta.action };
}

/**
 * 把决策层计划转成值班分流结果。纯函数：同计划两次调用逐字相等，不触网、不读环境变量。
 *
 *  - 六项 items 中 `ok=false` 的逐项生成分流记录；
 *  - `blockingReason` 若是配置类硬阻断码且未被 items 覆盖，补挂一条（itemId=null）；
 *  - 同一 reason 只保留一条（按码去重）；
 *  - `allow` / `noop` 不产生分流记录。
 */
export function dispatchSwitchPlan(plan: SwitchPlan): SwitchDispatch {
  if (plan.decision !== 'block') {
    return { decision: plan.decision, blockingReason: plan.blockingReason, assignments: [], allResolved: true };
  }

  const seen = new Set<SwitchPlanReasonCode>();
  const assignments: SwitchDispatchAssignment[] = [];

  for (const item of plan.items) {
    if (item.ok) continue;
    if (seen.has(item.reason)) continue;
    seen.add(item.reason);
    const base = dispatchAssignmentFor(item.reason);
    assignments.push({ ...base, itemId: item.id });
  }

  // 配置类硬阻断不在六项 items 内；若 blockingReason 指向它且尚未登记，补挂一条
  if (plan.blockingReason !== null && !seen.has(plan.blockingReason)) {
    if (CONFIG_BLOCK_REASONS.includes(plan.blockingReason)) {
      seen.add(plan.blockingReason);
      assignments.push(dispatchAssignmentFor(plan.blockingReason));
    }
  }

  return {
    decision: plan.decision,
    blockingReason: plan.blockingReason,
    assignments,
    allResolved: assignments.length === 0,
  };
}
