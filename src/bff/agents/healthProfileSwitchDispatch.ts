/**
 * 健澜科技 jlmedaios - S44-C1 灰度切换**执行器**（纯函数状态机）
 *
 * 背景：S43-C1 的 `planHealthProfileSwitch` 只回答「该不该切」。本模块回答「怎么切、切到哪一步」：
 * 消费 `SwitchPlan` 的结论，产出**可执行步骤**与**状态迁移**，供灰度放行工单/值班脚本顺序执行。
 *
 * 设计红线（全部写进返回值，可断言）：
 *  - **计划未 PASS 即拒执行**：`plan.decision !== 'allow'` 一律 `refused`，不产生任何可执行步骤；
 *  - **默认 dry-run**：`mode` 缺省 `'dry-run'`，dry-run **只回步骤、不改状态**（状态迁移只在 apply/rollback 发生）；
 *  - **单向可回滚**：合法相位序列 idle → armed → dispatched → rolled-back；
 *    `dispatched` 不得直接改挂别的目标，必须先 `rollback`（回滚到 memory 一行装配）；
 *  - **幂等**：同一 `attemptId` 在同一 `dispatched` 相位重放 → `replayed`，零步骤、不重复装配；
 *  - **只碰 loopback**：执行器自带端点白名单校验（`SWITCH_PLAN_LOOPBACK_HOSTS`），与决策层探针口径同源；
 *    空数组按「未证明零外发」拒绝；
 *  - **不触网**：本模块无 fetch / 无 DB / 无 fs / 无时钟；`networkUsed` 恒 `false`。
 *    真实装配由既有 `healthProfileSourcePort` 在调用方完成 —— 本模块只交付「可执行的步骤清单」与状态迁移；
 *  - **不新增契约面**：不进快照 12 键、不进 9 键信封、不进 `/contract` 渲染。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import type { SwitchPlan } from './healthProfileSwitchPlan.js';
import { SWITCH_PLAN_LOOPBACK_HOSTS } from './healthProfileSwitchPlan.js';
import type { ProfileSourceKind } from './healthProfileSource.js';

/** 合法相位（单向状态机的全部状态） */
export const SWITCH_DISPATCH_PHASES = ['idle', 'armed', 'dispatched', 'rolled-back'] as const;
export type SwitchDispatchPhase = (typeof SWITCH_DISPATCH_PHASES)[number];

/** 执行模式：dry-run（默认，不改状态）/ apply（推进装配）/ rollback（回滚到 memory） */
export const SWITCH_DISPATCH_MODES = ['dry-run', 'apply', 'rollback'] as const;
export type SwitchDispatchMode = (typeof SWITCH_DISPATCH_MODES)[number];
export const SWITCH_DISPATCH_MODE_DEFAULT: SwitchDispatchMode = 'dry-run';

/** 执行结果码（稳定英文常量；值班与工单按码定位，不用自由文本） */
export const SWITCH_DISPATCH_RESULT_CODES = [
  /** dry-run 已算出步骤但未改状态 */
  'DISPATCH_DRY_RUN',
  /** 装配已推进到 dispatched */
  'DISPATCH_APPLIED',
  /** 回滚已推进到 rolled-back */
  'DISPATCH_ROLLED_BACK',
  /** 同 attemptId 重放，零步骤 */
  'DISPATCH_REPLAYED',
  /** 计划结论为 noop（目标即当前），无需执行 */
  'DISPATCH_NOOP',
  /** 计划未 PASS，拒执行 */
  'DISPATCH_BLOCKED_BY_PLAN',
  /** 相位迁移非法（例如未回滚就想改挂目标） */
  'DISPATCH_ILLEGAL_TRANSITION',
  /** 端点 host 出现非回环 */
  'DISPATCH_ENDPOINT_NOT_LOOPBACK',
  /** 端点 host 为空（未证明零外发，按拒绝处理） */
  'DISPATCH_ENDPOINT_EMPTY',
  /** 目标源种类未登记 */
  'DISPATCH_TARGET_UNKNOWN',
  /** 入参状态损坏（相位/已装配目标/幂等键不自洽） */
  'DISPATCH_STATE_CORRUPT',
] as const;
export type SwitchDispatchResultCode = (typeof SWITCH_DISPATCH_RESULT_CODES)[number];

/** 执行结论（`refused` 一律无步骤、状态不变） */
export const SWITCH_DISPATCH_OUTCOMES = ['refused', 'dry-run', 'applied', 'rolled-back', 'replayed', 'noop'] as const;
export type SwitchDispatchOutcome = (typeof SWITCH_DISPATCH_OUTCOMES)[number];

/** 步骤动作（顺序执行的原子动作；只描述意图，不含任何配置原文/令牌） */
export const SWITCH_DISPATCH_STEP_ACTIONS = [
  /** 校验计划结论（decision=allow 且六项齐备） */
  'validate-plan',
  /** 校验端点 host 全为回环 */
  'assert-loopback',
  /** 置 armed（已装弹，尚未装配） */
  'arm',
  /** 装配目标源（由调用方的 source-port 工厂执行） */
  'assemble',
  /** 装配后只读验证（走既有读路径，不额外造入口） */
  'verify-read',
  /** 回滚到 memory 一行装配 */
  'rollback-memory',
] as const;
export type SwitchDispatchStepAction = (typeof SWITCH_DISPATCH_STEP_ACTIONS)[number];

/** 已登记的目标源种类（与 `ProfileSourceKind` 同源） */
export const SWITCH_DISPATCH_TARGETS: readonly ProfileSourceKind[] = ['memory', 'test-db-readonly', 'fhir-gateway'];

/** 执行器持有的最小状态（调用方持久化；本模块不写任何存储） */
export interface SwitchDispatchState {
  readonly phase: SwitchDispatchPhase;
  /** 已装配的目标源；未装配为 null */
  readonly appliedTarget: ProfileSourceKind | null;
  /** 当前 attempt 标识（幂等键；未装配为 null） */
  readonly attemptId: string | null;
}

export const SWITCH_DISPATCH_INITIAL_STATE: SwitchDispatchState = {
  phase: 'idle',
  appliedTarget: null,
  attemptId: null,
};

export interface SwitchDispatchStep {
  readonly action: SwitchDispatchStepAction;
  /** 该步骤作用的目标源（校验/回滚类为 null） */
  readonly target: ProfileSourceKind | null;
  /** 固定说明（不含配置原文/令牌/host 明细） */
  readonly note: string;
}

export interface SwitchDispatchInput {
  readonly plan: SwitchPlan;
  /** 本次要装配的目标源种类（取自决策层的 plan 输入；决策层 `SwitchPlan` 本身不携带 target） */
  readonly target: string;
  readonly state: SwitchDispatchState;
  /** 缺省 dry-run：不传即不推进状态 */
  readonly mode?: SwitchDispatchMode;
  /** 本次装配的幂等键（apply 必填；dry-run/rollback 可缺省） */
  readonly attemptId?: string | null;
  /** 本次执行会触达的端点 host（必须全是回环；空数组按拒绝处理） */
  readonly endpointHosts: readonly string[];
}

export interface SwitchDispatchResult {
  readonly outcome: SwitchDispatchOutcome;
  readonly reason: SwitchDispatchResultCode;
  /** 执行后的状态（dry-run/refused/replayed 时为入参原状态） */
  readonly state: SwitchDispatchState;
  readonly steps: readonly SwitchDispatchStep[];
  /** 是否触网（恒 false，作为可断言的不变量） */
  readonly networkUsed: false;
}

const NOTE_VALIDATE_PLAN = '校验决策层结论（decision=allow 且六项齐备）';
const NOTE_ASSERT_LOOPBACK = '校验本次执行端点全为回环（127.0.0.1 / ::1）';
const NOTE_ARM = '置 armed：已具备装配条件，尚未装配';
const NOTE_ASSEMBLE = '按目标源种类装配只读端口（由调用方 source-port 工厂执行）';
const NOTE_VERIFY = '装配后走既有读路径做一次只读验证';
const NOTE_ROLLBACK = '回滚到 memory 一行装配，恢复默认源';

function step(action: SwitchDispatchStepAction, target: ProfileSourceKind | null, note: string): SwitchDispatchStep {
  return { action, target, note };
}

function isPhase(value: unknown): value is SwitchDispatchPhase {
  return typeof value === 'string' && (SWITCH_DISPATCH_PHASES as readonly string[]).includes(value);
}

function isTarget(value: unknown): value is ProfileSourceKind | null {
  if (value === null) return true;
  return typeof value === 'string' && (SWITCH_DISPATCH_TARGETS as readonly string[]).includes(value);
}

function refused(
  reason: SwitchDispatchResultCode,
  state: SwitchDispatchState,
  steps: readonly SwitchDispatchStep[] = [],
): SwitchDispatchResult {
  return { outcome: 'refused', reason, state, steps, networkUsed: false };
}

/** 端点 host 白名单校验：非空且全部回环 */
function checkEndpointHosts(hosts: readonly string[]): SwitchDispatchResultCode | null {
  if (hosts.length === 0) return 'DISPATCH_ENDPOINT_EMPTY';
  for (const host of hosts) {
    if (!(SWITCH_PLAN_LOOPBACK_HOSTS as readonly string[]).includes(host)) {
      return 'DISPATCH_ENDPOINT_NOT_LOOPBACK';
    }
  }
  return null;
}

/** apply 在给定相位下应当执行的步骤序列（armed 已装弹，不重复 arm） */
function applySteps(from: SwitchDispatchPhase, target: ProfileSourceKind): SwitchDispatchStep[] {
  const head =
    from === 'armed'
      ? [step('assert-loopback', null, NOTE_ASSERT_LOOPBACK)]
      : [
          step('validate-plan', null, NOTE_VALIDATE_PLAN),
          step('assert-loopback', null, NOTE_ASSERT_LOOPBACK),
          step('arm', null, NOTE_ARM),
        ];
  return [...head, step('assemble', target, NOTE_ASSEMBLE), step('verify-read', target, NOTE_VERIFY)];
}

/**
 * 执行灰度切换（纯函数状态机）。同输入两次调用逐字相等；不触网、不读环境变量、不写存储。
 *
 * 判定顺序（先拒后干，任一条不满足即无步骤返回）：
 *  1) 入参状态损坏 → `DISPATCH_STATE_CORRUPT`
 *  2) 计划未 PASS（block） → `DISPATCH_BLOCKED_BY_PLAN`
 *  3) 目标种类未登记 → `DISPATCH_TARGET_UNKNOWN`
 *  4) 端点 host 非回环/为空 → `DISPATCH_ENDPOINT_NOT_LOOPBACK` / `DISPATCH_ENDPOINT_EMPTY`
 *  5) 计划结论 noop → `DISPATCH_NOOP`（零步骤）
 *  6) 按 mode 产出 dry-run / applied / rolled-back / replayed；相位非法即 `DISPATCH_ILLEGAL_TRANSITION`
 */
export function dispatchHealthProfileSwitch(input: SwitchDispatchInput): SwitchDispatchResult {
  const mode: SwitchDispatchMode = input.mode ?? SWITCH_DISPATCH_MODE_DEFAULT;
  const state = input.state;
  const mutate = mode !== 'dry-run';

  // 1) 状态自检：外部持久化被改坏时不得继续执行
  if (
    !isPhase(state.phase) ||
    !isTarget(state.appliedTarget) ||
    (state.phase === 'dispatched' && (state.appliedTarget === null || state.attemptId === null)) ||
    (state.phase === 'armed' && state.appliedTarget !== null) ||
    (state.phase === 'idle' && state.appliedTarget !== null)
  ) {
    return refused('DISPATCH_STATE_CORRUPT', SWITCH_DISPATCH_INITIAL_STATE);
  }

  // 2) 计划未 PASS 即拒执行（决策层是唯一许可来源）
  if (input.plan.decision === 'block') {
    return refused('DISPATCH_BLOCKED_BY_PLAN', state, [step('validate-plan', null, NOTE_VALIDATE_PLAN)]);
  }

  // 3) 目标种类必须已登记（target 运行期来自外部配置，不可假定合法）
  if (!(SWITCH_DISPATCH_TARGETS as readonly string[]).includes(input.target)) {
    return refused('DISPATCH_TARGET_UNKNOWN', state);
  }
  const target = input.target as ProfileSourceKind;

  // 4) 端点白名单（与决策层探针口径同源）
  const hostProblem = checkEndpointHosts(input.endpointHosts);
  if (hostProblem !== null) return refused(hostProblem, state);

  // 5) 决策层已判 noop：目标即当前，无需执行
  if (input.plan.decision === 'noop') {
    return { outcome: 'noop', reason: 'DISPATCH_NOOP', state, steps: [], networkUsed: false };
  }

  // 6a) 回滚路径
  if (mode === 'rollback') {
    if (state.phase === 'rolled-back') {
      return { outcome: 'replayed', reason: 'DISPATCH_REPLAYED', state, steps: [], networkUsed: false };
    }
    if (state.phase !== 'dispatched' && state.phase !== 'armed') {
      return refused('DISPATCH_ILLEGAL_TRANSITION', state);
    }
    const steps = [step('assert-loopback', null, NOTE_ASSERT_LOOPBACK), step('rollback-memory', null, NOTE_ROLLBACK)];
    return {
      outcome: 'rolled-back',
      reason: 'DISPATCH_ROLLED_BACK',
      state: { phase: 'rolled-back', appliedTarget: 'memory', attemptId: null },
      steps,
      networkUsed: false,
    };
  }

  // 6b) apply / dry-run（dry-run 视为「apply 打样」）
  const attemptId = input.attemptId ?? null;
  if (state.phase === 'dispatched') {
    // 幂等：同一 attempt 在同一目标重放 → 零步骤
    if (state.appliedTarget === target && state.attemptId === attemptId && attemptId !== null) {
      return { outcome: 'replayed', reason: 'DISPATCH_REPLAYED', state, steps: [], networkUsed: false };
    }
    // 单向可回滚：已装配到别的目标（或换 attempt）必须先 rollback，不允许直连改挂
    return refused('DISPATCH_ILLEGAL_TRANSITION', state);
  }

  const steps = applySteps(state.phase, target);
  if (!mutate) return { outcome: 'dry-run', reason: 'DISPATCH_DRY_RUN', state, steps, networkUsed: false };

  // apply 必须有幂等键（否则无法证明重放安全）
  if (attemptId === null || attemptId.trim() === '') return refused('DISPATCH_ILLEGAL_TRANSITION', state);

  return {
    outcome: 'applied',
    reason: 'DISPATCH_APPLIED',
    state: { phase: 'dispatched', appliedTarget: target, attemptId },
    steps,
    networkUsed: false,
  };
}
