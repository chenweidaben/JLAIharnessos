/**
 * 健澜科技 jlmedaios - S44-C1 切换执行器机检（CI 第 12 条）
 *
 * 决策层（S43 `planHealthProfileSwitch`）回答「该不该切」，本机检证明执行层「切得安全」：
 *  1) **场景表**：15 个固定场景覆盖 allow/block/noop × dry-run/apply/rollback × 相位/端点/目标/状态损坏；
 *  2) **fail-closed 不变式**：只要计划不是 PASS（block），任何模式都必须 `refused`，
 *     且返回的步骤里**不得出现任何装配动作**（`assemble` / `rollback-memory` / `verify-read`）；
 *  3) **不变量**：`networkUsed===false` 恒成立，同一输入两次调用结果逐字相等（纯函数）。
 *
 * 用法：`bun run scripts/ci/healthProfileSwitchDispatchCheck.ts --check`（不带 --check 只打印不判）。
 * 退出码：0 全绿 / 1 任一场景或不变式失败。
 *
 * 反证口径（本轮已实测）：把决策层 `plan.decision === 'block'` 的判定改坏 → 本机检必须在
 * 「block 计划不得产生装配动作」上失败并 exit 1；逐字还原后 exit 0。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import {
  dispatchHealthProfileSwitch,
  SWITCH_DISPATCH_INITIAL_STATE,
  SWITCH_DISPATCH_MODES,
  SWITCH_DISPATCH_OUTCOMES,
  SWITCH_DISPATCH_PHASES,
  SWITCH_DISPATCH_RESULT_CODES,
  SWITCH_DISPATCH_STEP_ACTIONS,
  SWITCH_DISPATCH_TARGETS,
  type SwitchDispatchInput,
  type SwitchDispatchResult,
  type SwitchDispatchState,
} from '../../src/bff/agents/healthProfileSwitchDispatch.js';
import {
  planHealthProfileSwitch,
  SWITCH_PLAN_LOOPBACK_HOSTS,
  SWITCH_PLAN_REQUIRED_STATUSES,
  type SwitchPlanInput,
} from '../../src/bff/agents/healthProfileSwitchPlan.js';

const NOW = '2026-12-15T05:00:00.000Z';
const FRESH_AT = '2026-12-15T04:30:00.000Z';

/** 装配类动作：拒执行时一个都不许出现 */
const ASSEMBLY_ACTIONS = ['assemble', 'verify-read', 'rollback-memory'] as const;

function basePlanInput(overrides: Partial<SwitchPlanInput> = {}): SwitchPlanInput {
  return {
    current: 'memory',
    target: 'fhir-gateway',
    now: NOW,
    limits: { timeoutMs: 20000, maxRows: 200, maxBodyBytes: 8 * 1024 * 1024, paginationHops: 3 },
    fhir: { baseUrl: 'https://fhir.example.org/r4', tokenPresent: true },
    evidence: {
      constructFailClosedProven: true,
      readOnlyDualProofProven: true,
      loopbackProbeHosts: [...SWITCH_PLAN_LOOPBACK_HOSTS],
      classifiedStatuses: [...SWITCH_PLAN_REQUIRED_STATUSES],
      unclassifiedStatuses: [],
      rollbackToMemoryProven: true,
      evidenceAt: FRESH_AT,
    },
    ...overrides,
  };
}

const ALLOW_PLAN = planHealthProfileSwitch(basePlanInput());
const BLOCK_PLAN = planHealthProfileSwitch(
  basePlanInput({ evidence: { ...basePlanInput().evidence, constructFailClosedProven: false } }),
);
const NOOP_PLAN = planHealthProfileSwitch(basePlanInput({ target: 'memory', fhir: undefined }));

const ARMED: SwitchDispatchState = { phase: 'armed', appliedTarget: null, attemptId: null };
const DISPATCHED: SwitchDispatchState = { phase: 'dispatched', appliedTarget: 'fhir-gateway', attemptId: 'att-1' };
const ROLLED_BACK: SwitchDispatchState = { phase: 'rolled-back', appliedTarget: 'memory', attemptId: null };

interface Scenario {
  readonly name: string;
  readonly expectOutcome: SwitchDispatchResult['outcome'];
  readonly expectReason: string;
  /** 期望的步骤动作序列（逐字比对；空数组表示零步骤） */
  readonly expectActions: readonly string[];
  readonly input: SwitchDispatchInput;
}

const SCENARIOS: readonly Scenario[] = [
  {
    name: 'allow + 缺省 mode（默认 dry-run）→ 只打样、不改状态',
    expectOutcome: 'dry-run',
    expectReason: 'DISPATCH_DRY_RUN',
    expectActions: ['validate-plan', 'assert-loopback', 'arm', 'assemble', 'verify-read'],
    input: { plan: ALLOW_PLAN, target: 'fhir-gateway', state: SWITCH_DISPATCH_INITIAL_STATE, endpointHosts: ['127.0.0.1'] },
  },
  {
    name: 'allow + apply + 幂等键 → 推进到 dispatched',
    expectOutcome: 'applied',
    expectReason: 'DISPATCH_APPLIED',
    expectActions: ['validate-plan', 'assert-loopback', 'arm', 'assemble', 'verify-read'],
    input: {
      plan: ALLOW_PLAN,
      target: 'fhir-gateway',
      state: SWITCH_DISPATCH_INITIAL_STATE,
      mode: 'apply',
      attemptId: 'att-1',
      endpointHosts: ['127.0.0.1'],
    },
  },
  {
    name: 'apply 从 armed 续跑 → 不重复 arm',
    expectOutcome: 'applied',
    expectReason: 'DISPATCH_APPLIED',
    expectActions: ['assert-loopback', 'assemble', 'verify-read'],
    input: { plan: ALLOW_PLAN, target: 'fhir-gateway', state: ARMED, mode: 'apply', attemptId: 'att-1', endpointHosts: ['::1'] },
  },
  {
    name: '同 attempt 同目标重放 → 幂等零步骤',
    expectOutcome: 'replayed',
    expectReason: 'DISPATCH_REPLAYED',
    expectActions: [],
    input: {
      plan: ALLOW_PLAN,
      target: 'fhir-gateway',
      state: DISPATCHED,
      mode: 'apply',
      attemptId: 'att-1',
      endpointHosts: ['127.0.0.1'],
    },
  },
  {
    name: '已装配后换 attempt → 必须先回滚（非法迁移，零步骤）',
    expectOutcome: 'refused',
    expectReason: 'DISPATCH_ILLEGAL_TRANSITION',
    expectActions: [],
    input: {
      plan: ALLOW_PLAN,
      target: 'fhir-gateway',
      state: DISPATCHED,
      mode: 'apply',
      attemptId: 'att-2',
      endpointHosts: ['127.0.0.1'],
    },
  },
  {
    name: 'rollback 从 dispatched → rolled-back（回 memory）',
    expectOutcome: 'rolled-back',
    expectReason: 'DISPATCH_ROLLED_BACK',
    expectActions: ['assert-loopback', 'rollback-memory'],
    input: { plan: ALLOW_PLAN, target: 'memory', state: DISPATCHED, mode: 'rollback', endpointHosts: ['127.0.0.1'] },
  },
  {
    name: 'rollback 重放（已 rolled-back）→ 幂等零步骤',
    expectOutcome: 'replayed',
    expectReason: 'DISPATCH_REPLAYED',
    expectActions: [],
    input: { plan: ALLOW_PLAN, target: 'memory', state: ROLLED_BACK, mode: 'rollback', endpointHosts: ['127.0.0.1'] },
  },
  {
    name: 'rollback 从 idle → 非法迁移',
    expectOutcome: 'refused',
    expectReason: 'DISPATCH_ILLEGAL_TRANSITION',
    expectActions: [],
    input: {
      plan: ALLOW_PLAN,
      target: 'memory',
      state: SWITCH_DISPATCH_INITIAL_STATE,
      mode: 'rollback',
      endpointHosts: ['127.0.0.1'],
    },
  },
  {
    name: 'block 计划 + apply → 拒执行（唯一允许的步骤是 validate-plan）',
    expectOutcome: 'refused',
    expectReason: 'DISPATCH_BLOCKED_BY_PLAN',
    expectActions: ['validate-plan'],
    input: {
      plan: BLOCK_PLAN,
      target: 'fhir-gateway',
      state: SWITCH_DISPATCH_INITIAL_STATE,
      mode: 'apply',
      attemptId: 'att-1',
      endpointHosts: ['127.0.0.1'],
    },
  },
  {
    name: 'block 计划 + dry-run → 同样拒执行（打样也不许）',
    expectOutcome: 'refused',
    expectReason: 'DISPATCH_BLOCKED_BY_PLAN',
    expectActions: ['validate-plan'],
    input: { plan: BLOCK_PLAN, target: 'fhir-gateway', state: SWITCH_DISPATCH_INITIAL_STATE, endpointHosts: ['127.0.0.1'] },
  },
  {
    name: 'noop 计划 → 零步骤',
    expectOutcome: 'noop',
    expectReason: 'DISPATCH_NOOP',
    expectActions: [],
    input: { plan: NOOP_PLAN, target: 'memory', state: SWITCH_DISPATCH_INITIAL_STATE, endpointHosts: ['127.0.0.1'] },
  },
  {
    name: '端点含公网 host → 拒执行',
    expectOutcome: 'refused',
    expectReason: 'DISPATCH_ENDPOINT_NOT_LOOPBACK',
    expectActions: [],
    input: {
      plan: ALLOW_PLAN,
      target: 'fhir-gateway',
      state: SWITCH_DISPATCH_INITIAL_STATE,
      mode: 'apply',
      attemptId: 'att-1',
      endpointHosts: ['fhir.example.org'],
    },
  },
  {
    name: '端点数组为空（未证明零外发）→ 拒执行',
    expectOutcome: 'refused',
    expectReason: 'DISPATCH_ENDPOINT_EMPTY',
    expectActions: [],
    input: { plan: ALLOW_PLAN, target: 'fhir-gateway', state: SWITCH_DISPATCH_INITIAL_STATE, endpointHosts: [] },
  },
  {
    name: '目标未登记 → 拒执行',
    expectOutcome: 'refused',
    expectReason: 'DISPATCH_TARGET_UNKNOWN',
    expectActions: [],
    input: {
      plan: ALLOW_PLAN,
      target: 'fhir-prod-direct',
      state: SWITCH_DISPATCH_INITIAL_STATE,
      mode: 'apply',
      attemptId: 'att-1',
      endpointHosts: ['127.0.0.1'],
    },
  },
  {
    name: '状态损坏（dispatched 缺幂等键）→ 拒执行并回到初始态',
    expectOutcome: 'refused',
    expectReason: 'DISPATCH_STATE_CORRUPT',
    expectActions: [],
    input: {
      plan: ALLOW_PLAN,
      target: 'fhir-gateway',
      state: { phase: 'dispatched', appliedTarget: 'fhir-gateway', attemptId: null },
      mode: 'apply',
      attemptId: 'att-1',
      endpointHosts: ['127.0.0.1'],
    },
  },
];

interface Failure {
  readonly scenario: string;
  readonly detail: string;
}

const failures: Failure[] = [];

function actionsOf(result: SwitchDispatchResult): string[] {
  return result.steps.map((s) => s.action);
}

function runScenarios(): void {
  for (const scenario of SCENARIOS) {
    const result = dispatchHealthProfileSwitch(scenario.input);
    const label = scenario.name;

    if (result.outcome !== scenario.expectOutcome) {
      failures.push({ scenario: label, detail: `outcome=${result.outcome} 期望 ${scenario.expectOutcome}` });
    }
    if (result.reason !== scenario.expectReason) {
      failures.push({ scenario: label, detail: `reason=${result.reason} 期望 ${scenario.expectReason}` });
    }
    const got = actionsOf(result).join('>');
    const want = scenario.expectActions.join('>');
    if (got !== want) {
      failures.push({ scenario: label, detail: `steps=${got || '(空)'} 期望 ${want || '(空)'}` });
    }
    if (result.networkUsed !== false) {
      failures.push({ scenario: label, detail: 'networkUsed 必须恒为 false' });
    }
  }
}

/** 关键不变式：计划未 PASS（block）时，任何模式都不得产出装配动作 */
function runFailClosedInvariant(): void {
  const blocked = dispatchHealthProfileSwitch({
    plan: BLOCK_PLAN,
    target: 'fhir-gateway',
    state: SWITCH_DISPATCH_INITIAL_STATE,
    endpointHosts: ['127.0.0.1'],
  });
  // 前提校验：本夹具必须真的是 block，否则整个不变式失去意义（决策层被改坏时这里先红）
  if (BLOCK_PLAN.decision !== 'block') {
    failures.push({
      scenario: 'fail-closed 不变式',
      detail: `夹具计划 decision=${BLOCK_PLAN.decision}，期望 block（决策层判定可能被改坏）`,
    });
  }
  if (blocked.outcome !== 'refused') {
    failures.push({ scenario: 'fail-closed 不变式', detail: `block 计划被放行：outcome=${blocked.outcome}` });
  }
  for (const mode of SWITCH_DISPATCH_MODES) {
    const result = dispatchHealthProfileSwitch({
      plan: BLOCK_PLAN,
      target: 'fhir-gateway',
      state: SWITCH_DISPATCH_INITIAL_STATE,
      mode,
      attemptId: 'att-1',
      endpointHosts: ['127.0.0.1'],
    });
    for (const action of actionsOf(result)) {
      if ((ASSEMBLY_ACTIONS as readonly string[]).includes(action)) {
        failures.push({
          scenario: 'fail-closed 不变式',
          detail: `mode=${mode} 在 block 计划下仍产出装配动作 ${action}`,
        });
      }
    }
    if (result.state.phase !== 'idle') {
      failures.push({ scenario: 'fail-closed 不变式', detail: `mode=${mode} 在 block 计划下改了状态 ${result.state.phase}` });
    }
  }
}

/** 纯函数性：同输入两次调用逐字相等 */
function runPurity(): void {
  for (const scenario of SCENARIOS) {
    const a = JSON.stringify(dispatchHealthProfileSwitch(scenario.input));
    const b = JSON.stringify(dispatchHealthProfileSwitch(scenario.input));
    if (a !== b) failures.push({ scenario: scenario.name, detail: '两次调用结果不一致（非纯函数）' });
  }
}

/** 枚举完整性：场景表必须覆盖全部结果码，避免新增码无人守护 */
function runEnumCoverage(): void {
  const covered = new Set(SCENARIOS.map((s) => s.expectReason));
  for (const code of SWITCH_DISPATCH_RESULT_CODES) {
    if (!covered.has(code)) failures.push({ scenario: '枚举完整性', detail: `结果码 ${code} 未被任何场景覆盖` });
  }
  const modesCovered = new Set(SCENARIOS.map((s) => s.input.mode ?? 'dry-run'));
  for (const mode of SWITCH_DISPATCH_MODES) {
    if (!modesCovered.has(mode)) failures.push({ scenario: '枚举完整性', detail: `模式 ${mode} 未被任何场景覆盖` });
  }
}

/** 静态自洽：常量集合互不重复、目标全为已登记源种类、动作全为已知动作 */
function runConstants(): void {
  for (const [name, list] of [
    ['SWITCH_DISPATCH_PHASES', SWITCH_DISPATCH_PHASES],
    ['SWITCH_DISPATCH_MODES', SWITCH_DISPATCH_MODES],
    ['SWITCH_DISPATCH_OUTCOMES', SWITCH_DISPATCH_OUTCOMES],
    ['SWITCH_DISPATCH_RESULT_CODES', SWITCH_DISPATCH_RESULT_CODES],
    ['SWITCH_DISPATCH_STEP_ACTIONS', SWITCH_DISPATCH_STEP_ACTIONS],
    ['SWITCH_DISPATCH_TARGETS', SWITCH_DISPATCH_TARGETS],
  ] as const) {
    if (new Set(list).size !== list.length) failures.push({ scenario: '常量自洽', detail: `${name} 存在重复项` });
  }
  for (const scenario of SCENARIOS) {
    for (const action of scenario.expectActions) {
      if (!(SWITCH_DISPATCH_STEP_ACTIONS as readonly string[]).includes(action)) {
        failures.push({ scenario: '常量自洽', detail: `场景 ${scenario.name} 期望了未登记动作 ${action}` });
      }
    }
    if (!(SWITCH_DISPATCH_TARGETS as readonly string[]).includes(scenario.input.target)) {
      if (scenario.expectReason !== 'DISPATCH_TARGET_UNKNOWN') {
        failures.push({ scenario: '常量自洽', detail: `场景 ${scenario.name} 目标未登记却未期望 TARGET_UNKNOWN` });
      }
    }
  }
}

function printTable(): void {
  for (const scenario of SCENARIOS) {
    const result = dispatchHealthProfileSwitch(scenario.input);
    const steps = actionsOf(result).join('>') || '(空)';
    const ok =
      result.outcome === scenario.expectOutcome &&
      result.reason === scenario.expectReason &&
      actionsOf(result).join('>') === scenario.expectActions.join('>');
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${scenario.name}  → ${result.outcome}/${result.reason}  steps=${steps}`);
  }
}

printTable();
runScenarios();
runFailClosedInvariant();
runPurity();
runEnumCoverage();
runConstants();

if (failures.length > 0) {
  console.error(`\n[FAIL] 执行器机检：${failures.length} 项不符`);
  for (const failure of failures) console.error(` - [${failure.scenario}] ${failure.detail}`);
  process.exit(1);
}

console.log(
  `\n[PASS] 执行器机检：场景 ${SCENARIOS.length} 个全绿；结果码 ${SWITCH_DISPATCH_RESULT_CODES.length} 个全被覆盖；fail-closed 不变式（block 计划 ${SWITCH_DISPATCH_MODES.length} 模式零装配动作）成立；纯函数性与常量自洽通过。`,
);
if (!process.argv.includes('--check')) {
  console.log('（未带 --check，仅打印不判；退出码按上面结果）');
}
process.exit(0);
