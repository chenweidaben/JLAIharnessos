/**
 * 门禁流水线 · 执行计划生成与校验（S47-C1/C2）
 *
 * 单一真相：计划**只**从 `scripts/ci/ciWorkflowPolicy.ts` 的 `GATE_PIPELINE_STEPS`（其 13 条门禁又派生自
 * `GATE_STEPS`）生成，本文件不写任何命令字面 —— 改门禁命令只需改那一处。
 *
 * 计划是**纯函数产物**（除 git 上下文由调用方传入）：先算计划，再校验，校验不过就拒绝执行并给 reason 码，
 * 绝不允许「先把步骤跑起来再说」。这是 S47-C2 反证用例的基础。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { GATE_ID_PATTERN, GATE_PIPELINE_STEPS, type PipelineStepRule } from './ciWorkflowPolicy';

export const GATE_PLAN_SCHEMA = 'gate-plan/v1';

/** git 上下文（由 CLI 取真实值后传入；计划本身是纯函数） */
export interface GateContext {
  /** 完整 HEAD SHA */
  head: string;
  /** 分支名 */
  branch: string;
  /** 第 9 条自动区间的起点（`git merge-base <upstream> HEAD` 或 `HEAD~1` 兜底）；无法确定时为 null */
  rangeBase: string | null;
  /** 工作区是否有未提交改动 */
  dirty: boolean;
}

/**
 * 步骤阻塞类型：
 *  - `env`：缺依赖/被系统策略拦（JDK21、SAC 拦 plpgsql.dll）
 *  - `context`：缺运行时上下文（第 9 条没有可用提交区间）
 * 两类都必须在计划里显式标注，禁止静默跳过。
 */
export type StepBlockKind = 'env' | 'context';

export interface PlannedStep {
  id: string;
  kind: PipelineStepRule['kind'];
  name: string;
  /** 已解析的真实命令（含 `--range=…` 等运行期参数） */
  run: string;
  cwd?: string;
  env?: Readonly<Record<string, string>>;
  dependsOn: readonly string[];
  /** 执行序（0 起，按计划数组顺序） */
  order: number;
  inReport: boolean;
  /** 非 null 即不执行，但仍在摘要里留痕 */
  blocked: StepBlockKind | null;
  blockedReason: string | null;
  /** 被 `--only` / `--skip` 过滤掉的调试态（摘要里也留痕） */
  filteredOut: boolean;
  /**
   * 该 step 的「环境不可用」退出码：命中即记 `blocked:env`（**不计通过**）。
   * 不伪造 exit、不记 pass；门禁级 blocked 会让整体 `ok=false`。
   */
  blockedExitCodes?: readonly number[];
}

export interface GatePlan {
  schemaVersion: typeof GATE_PLAN_SCHEMA;
  head: string;
  branch: string;
  dirty: boolean;
  /** 第 9 条实际用的区间字符串（`<base>..HEAD`）；为 null 表示无可用区间 */
  range: string | null;
  steps: PlannedStep[];
}

export interface PlanProblem {
  code: string;
  message: string;
}

export interface GatePlanBuildResult {
  plan: GatePlan;
  problems: PlanProblem[];
}

/** 计划校验的 reason 码（C2 反证按码断言，不改文案也能测） */
export const GATE_PLAN_PROBLEM_CODES = [
  'PLAN_EMPTY',
  'PLAN_UNKNOWN_STEP',
  'PLAN_DUPLICATE_STEP',
  'PLAN_MISSING_STEP',
  'PLAN_ORDER_VIOLATION',
  'PLAN_DEP_SKIPPED',
  'PLAN_DEP_UNRESOLVED',
  'PLAN_BLOCKED_WITHOUT_REASON',
  'PLAN_BLOCKED_GATE',
  'PLAN_EXECUTABLE_BLOCKED',
  'PLAN_REPORT_NOT_LAST',
  'PLAN_RANGE_MISSING',
] as const;

export type GatePlanProblemCode = (typeof GATE_PLAN_PROBLEM_CODES)[number];

function gateIndexOf(id: string): number | null {
  const match = GATE_ID_PATTERN.exec(id);
  if (!match) return null;
  return Number(match[1]);
}

/** 解析一步的真实命令：只对带 `argTemplate` 的步骤注入运行期参数（目前仅第 9 条） */
export function resolveStepRun(rule: PipelineStepRule, context: GateContext): string {
  if (!rule.argTemplate) return rule.run;
  const range = context.rangeBase ? `${context.rangeBase}..${context.head}` : 'UNRESOLVED';
  return `${rule.run} ${rule.argTemplate.replace('{range}', range)}`;
}

function isBlockedRule(rule: PipelineStepRule, context: GateContext): boolean {
  if (rule.envBlockedReason) return true;
  if (rule.argTemplate?.includes('{range}') && !context.rangeBase) return true;
  return false;
}

function blockReasonFor(rule: PipelineStepRule, context: GateContext): string | null {
  if (rule.envBlockedReason) return rule.envBlockedReason;
  if (rule.argTemplate?.includes('{range}') && !context.rangeBase) {
    return '没有可用提交区间（merge-base 与 HEAD~1 都取不到），拒绝用假区间糊过去';
  }
  return null;
}

export interface BuildGatePlanOptions {
  context: GateContext;
  /** 调试用：只跑这些 id（其余标 filteredOut，摘要 partial=true） */
  only?: readonly string[];
  /** 调试用：跳过这些 id（其余全跑） */
  skip?: readonly string[];
}

/** 由注册表生成计划（不校验；校验在 validateGatePlan） */
export function buildGatePlan({ context, only, skip }: BuildGatePlanOptions): GatePlan {
  const onlySet = only && only.length > 0 ? new Set(only) : null;
  const skipSet = skip && skip.length > 0 ? new Set(skip) : null;

  const steps: PlannedStep[] = GATE_PIPELINE_STEPS.map((rule, order) => {
    const filteredOut = Boolean((onlySet && !onlySet.has(rule.id)) || skipSet?.has(rule.id));
    const blocked = isBlockedRule(rule, context);
    return {
      id: rule.id,
      kind: rule.kind,
      name: rule.name,
      run: resolveStepRun(rule, context),
      cwd: rule.cwd,
      env: rule.env,
      dependsOn: rule.dependsOn,
      order,
      inReport: rule.inReport !== false,
      blocked: filteredOut ? null : blocked ? (rule.envBlockedReason ? 'env' : 'context') : null,
      blockedReason: filteredOut ? null : blockReasonFor(rule, context),
      filteredOut,
      blockedExitCodes: rule.blockedExitCodes,
    };
  });

  return {
    schemaVersion: GATE_PLAN_SCHEMA,
    head: context.head,
    branch: context.branch,
    dirty: context.dirty,
    range: context.rangeBase ? `${context.rangeBase}..${context.head}` : null,
    steps,
  };
}

const REGISTRY_IDS = new Set(GATE_PIPELINE_STEPS.map((rule) => rule.id));

/**
 * 校验计划。任何一条不过，编排器都必须**拒绝执行**（exit 2 + reason 码），
 * 不允许「先跑一半再发现顺序错了」。
 *
 * 校验项：
 *  1) 非空、id 不重复、id 必须在注册表里；
 *  2) 注册表里每个 id 要么在计划里、要么被显式过滤（不许悄悄少一条）；
 *  3) 门禁顺序按编号升序（把第 9 条提到第 1 条前面 → PLAN_ORDER_VIOLATION）；
 *  4) 依赖必须已在前序且未被过滤（把第 9 条提到 typecheck-root 前面 → PLAN_DEP_UNRESOLVED）；
 *  5) blocked 步骤必须有原因；门禁本身不许被环境因素标 blocked（门禁要么跑，要么红）；
 *  6) 被标 blocked 的步骤不得在同一次计划里被当作可执行；
 *  7) report-sync 必须是最后一步（它要读本次刚写出的摘要）；
 *  8) 第 9 条可执行但区间缺失 → PLAN_RANGE_MISSING。
 */
export function validateGatePlan(plan: GatePlan): PlanProblem[] {
  const problems: PlanProblem[] = [];
  const push = (code: GatePlanProblemCode, message: string): void => {
    problems.push({ code, message });
  };

  if (plan.steps.length === 0) {
    push('PLAN_EMPTY', '计划为空：注册表至少要有 typecheck-root 与 13 条门禁');
    return problems;
  }

  // 1) id 合法性
  const seen = new Map<string, number>();
  for (const step of plan.steps) {
    if (seen.has(step.id)) {
      push('PLAN_DUPLICATE_STEP', `步骤 ${step.id} 重复出现（首次在序 ${seen.get(step.id)}）`);
    } else {
      seen.set(step.id, step.order);
    }
    if (!REGISTRY_IDS.has(step.id)) {
      push('PLAN_UNKNOWN_STEP', `步骤 ${step.id} 不在 GATE_PIPELINE_STEPS 注册表里（计划不得自造步骤）`);
    }
  }

  // 2) 注册表完整性（被过滤是允许的，但必须留痕）
  for (const id of REGISTRY_IDS) {
    const planned = plan.steps.find((step) => step.id === id);
    if (!planned) {
      push('PLAN_MISSING_STEP', `注册表步骤 ${id} 不在计划里（禁止静默少跑一条）`);
    }
  }

  // 3) 门禁升序
  let lastGateIndex = 0;
  for (const step of plan.steps) {
    if (step.filteredOut) continue;
    const gateIndex = gateIndexOf(step.id);
    if (gateIndex === null) continue;
    if (gateIndex < lastGateIndex) {
      push(
        'PLAN_ORDER_VIOLATION',
        `门禁顺序被扰乱：gate-${gateIndex} 排在 gate-${lastGateIndex} 之后（必须按编号升序）`,
      );
    }
    lastGateIndex = Math.max(lastGateIndex, gateIndex);
  }

  // 4) 依赖解析
  for (const step of plan.steps) {
    if (step.filteredOut) continue;
    for (const dep of step.dependsOn) {
      const depStep = plan.steps.find((candidate) => candidate.id === dep);
      if (!depStep) {
        push('PLAN_DEP_UNRESOLVED', `步骤 ${step.id} 依赖的 ${dep} 不在计划里`);
        continue;
      }
      if (depStep.filteredOut) {
        push('PLAN_DEP_SKIPPED', `步骤 ${step.id} 依赖的 ${dep} 被 --only/--skip 过滤，前置条件不成立`);
        continue;
      }
      if (depStep.blocked) {
        push('PLAN_DEP_SKIPPED', `步骤 ${step.id} 依赖的 ${dep} 被标 blocked(${depStep.blocked})，前置条件不成立`);
        continue;
      }
      if (!(depStep.order < step.order)) {
        push('PLAN_DEP_UNRESOLVED', `步骤 ${step.id} 依赖的 ${dep} 排在其后（序 ${depStep.order} ≥ ${step.order}）`);
      }
    }
  }

  // 5/6) blocked 语义 + 第 8 条区间
  for (const step of plan.steps) {
    if (!step.filteredOut && step.blocked) {
      if (!step.blockedReason) {
        push('PLAN_BLOCKED_WITHOUT_REASON', `步骤 ${step.id} 被标 blocked 却没有原因（禁止静默跳过）`);
      }
      // 门禁不许被**环境**因素标 blocked（环境不支持不等于门禁通过）；
      // 缺真实区间属 context 阻塞：允许显式标注，但整体结论必然非 PASS（见 computeOverall）
      if (step.kind === 'gate' && step.blocked === 'env') {
        push('PLAN_BLOCKED_GATE', `门禁 ${step.id} 不得标 blocked：门禁要么跑绿，要么红`);
      }
    }
    if (!step.filteredOut && step.blocked === null && step.kind === 'blocked') {
      push('PLAN_EXECUTABLE_BLOCKED', `步骤 ${step.id} 是 blocked 类却被当作可执行`);
    }
    if (
      gateIndexOf(step.id) !== null &&
      step.run.includes('UNRESOLVED') &&
      !step.blocked &&
      !step.filteredOut
    ) {
      push('PLAN_RANGE_MISSING', `${step.id} 需要真实提交区间，但区间未解析`);
    }
  }

  // 7) report-sync 必须最后
  const executable = plan.steps.filter((step) => !step.filteredOut);
  const last = executable[executable.length - 1];
  if (last && last.id !== 'report-sync') {
    push('PLAN_REPORT_NOT_LAST', `report-sync 必须是最后一步（当前最后一步是 ${last.id}）`);
  }

  return problems;
}

/** 计划里被过滤 / 被阻塞的步骤（给摘要与打印用） */
export function planAnnotations(plan: GatePlan): {
  filtered: string[];
  blocked: { id: string; kind: StepBlockKind; reason: string | null }[];
} {
  return {
    filtered: plan.steps.filter((step) => step.filteredOut).map((step) => step.id),
    blocked: plan.steps
      .filter((step) => !step.filteredOut && step.blocked)
      .map((step) => ({ id: step.id, kind: step.blocked as StepBlockKind, reason: step.blockedReason })),
  };
}
