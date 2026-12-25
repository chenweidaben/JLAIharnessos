/**
 * S47-C2 反证与自测：gate:all 编排器的三类反证
 *
 * 本文件只做「反证」——不是验证功能正常，而是验证**出错时一定会红**：
 *  Ⅰ 计划反证：把注册表顺序/完整性/阻塞语义弄坏，编排器必须给出 reason 码并拒绝执行；
 *  Ⅱ 摘要反证：伪造 exit 码 / 篡改 totals / 把红写成绿，校验必须红（自欺拦在源头）；
 *  Ⅲ 执行反证：故意让某一步红，整体必须非 0、后续 fail-fast 跳过、摘要标红；
 *  Ⅳ 简报反证：区块与摘要不一致、手抄数字、红摘要却宣称全绿，`gateSummaryReportCheck` 必须红。
 *
 * 所有用例都不改仓库里的真实命令，只在内存里构造计划/摘要；临时文件全部落在系统临时目录。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'bun:test';

import { GATE_PIPELINE_STEPS, GATE_STEPS, pipelineStepCounts } from '../../scripts/ci/ciWorkflowPolicy';
import { executePlanSteps } from '../../scripts/ci/gateAll';
import {
  buildGatePlan,
  GATE_PLAN_PROBLEM_CODES,
  validateGatePlan,
  type GateContext,
  type GatePlan,
  type PlannedStep,
} from '../../scripts/ci/gatePlan';
import {
  computeOverall,
  computeTotals,
  GATE_SUMMARY_BLOCK_BEGIN,
  GATE_SUMMARY_BLOCK_END,
  GATE_SUMMARY_SCHEMA,
  renderGateSummaryBlock,
  validateGateSummary,
  type GateStepRecord,
  type GateSummary,
} from '../../scripts/ci/gateSummary';
import { checkReportAgainstSummary } from '../../scripts/ci/gateSummaryReportCheck';

const HEAD = '54832cca2d348e46ffeda6f6871fc4b5e176bf5f';
const RANGE_BASE = 'c5773d70a1b2c3d4e5f60718293a4b5c6d7e8f90';

function context(overrides: Partial<GateContext> = {}): GateContext {
  return { head: HEAD, branch: 'consult-agent-m86', rangeBase: RANGE_BASE, dirty: false, ...overrides };
}

function codes(plan: GatePlan): string[] {
  return validateGatePlan(plan).map((problem) => problem.code);
}

/** 深拷一份合法计划，便于逐例篡改 */
function clonePlan(plan: GatePlan): GatePlan {
  return {
    ...plan,
    steps: plan.steps.map((step) => ({ ...step, dependsOn: [...step.dependsOn] })),
  };
}

function stepById(plan: GatePlan, id: string): PlannedStep {
  const found = plan.steps.find((step) => step.id === id);
  if (!found) throw new Error(`计划里没有 ${id}`);
  return found;
}

/** 把某步提到指定位置（用于「顺序被扰乱」反证） */
function moveStep(plan: GatePlan, id: string, targetIndex: number): GatePlan {
  const cloned = clonePlan(plan);
  const index = cloned.steps.findIndex((step) => step.id === id);
  const [moved] = cloned.steps.splice(index, 1);
  cloned.steps.splice(targetIndex, 0, moved);
  cloned.steps = cloned.steps.map((step, order) => ({ ...step, order }));
  return cloned;
}

function record(partial: Partial<GateStepRecord> & { id: string }): GateStepRecord {
  return {
    kind: 'gate',
    name: partial.id,
    run: `run-${partial.id}`,
    exitCode: 0,
    durationMs: 1,
    status: 'pass',
    inReport: true,
    ...partial,
  };
}

function summaryOf(steps: GateStepRecord[], overrides: Partial<GateSummary> = {}): GateSummary {
  const totals = computeTotals(steps);
  const overall = computeOverall(steps);
  const reportSync = overrides.reportSync;
  // r76 / S57-C1：步数口径与生产同源派生（计划 − 自指 = 入表），测试辅助函数不得自造数字
  const selfReferential = reportSync ? 1 : 0;
  return {
    schemaVersion: GATE_SUMMARY_SCHEMA,
    generatedAt: '2026-12-15T11:35:00.000Z',
    head: HEAD,
    branch: 'consult-agent-m86',
    dirty: false,
    range: `${RANGE_BASE}..${HEAD}`,
    partial: false,
    keepGoing: false,
    steps,
    ok: overall.ok,
    failed: overall.failed,
    blocked: overall.blocked,
    stepCounts: {
      planned: totals.steps + selfReferential,
      inReport: totals.steps,
      selfReferential,
      gates: steps.filter((step) => step.kind === 'gate').length,
      blocked: steps.filter((step) => step.status === 'blocked').length,
    },
    totals,
    ...overrides,
  };
}

function summaryCodes(raw: unknown): string[] {
  return validateGateSummary(raw).problems.map((problem) => problem.code);
}

describe('Ⅰ 计划反证：单一真相 + 顺序 + 阻塞语义', () => {
  const base = buildGatePlan({ context: context() });

  it('注册表里的门禁逐字派生自 GATE_STEPS（不存在第二份命令清单）', () => {
    const gateRules = GATE_PIPELINE_STEPS.filter((rule) => rule.kind === 'gate');
    expect(gateRules.length).toBe(GATE_STEPS.length);
    // 门禁条数由注册表单一来源派生（pipelineStepCounts().gates），不手抄魔数
    expect(gateRules.length).toBe(pipelineStepCounts().gates);
    expect(gateRules.map((rule) => rule.id)).toEqual(
      GATE_STEPS.map((_, index) => `gate-${index + 1}`),
    );
    for (const [index, rule] of gateRules.entries()) {
      expect(rule.run).toBe(GATE_STEPS[index].run);
      expect(rule.name).toBe(GATE_STEPS[index].name);
    }
  });

  it('合法计划零 problem：门禁升序、report-sync 末位、env 阻塞带原因、第 9 条自动取真实区间', () => {
    expect(validateGatePlan(base)).toEqual([]);
    const gateIndexes = base.steps
      .filter((step) => step.kind === 'gate')
      .map((step) => Number(step.id.slice('gate-'.length)));
    // 门禁编号由 GATE_STEPS 条数派生（1..N），不手抄编号清单
    expect(gateIndexes).toEqual(Array.from({ length: GATE_STEPS.length }, (_, i) => i + 1));
    expect(base.steps[base.steps.length - 1].id).toBe('report-sync');
    const blocked = base.steps.filter((step) => step.blocked);
    // 阻塞步 id 清单由注册表 kind==='blocked' 派生，不手抄
    expect(blocked.map((step) => step.id)).toEqual(
      GATE_PIPELINE_STEPS.filter((step) => step.kind === 'blocked').map((step) => step.id),
    );
    for (const step of blocked) expect(step.blockedReason).toBeTruthy();
    expect(stepById(base, 'gate-9').run).toContain(`--range=${RANGE_BASE}..${HEAD}`);
    expect(base.range).toBe(`${RANGE_BASE}..${HEAD}`);
  });

  it('反证：把第 9 条提到第 1 条前面 → PLAN_ORDER_VIOLATION 且拒绝执行', () => {
    const tampered = moveStep(base, 'gate-9', 0);
    const found = codes(tampered);
    expect(found).toContain('PLAN_ORDER_VIOLATION');
    expect(found).toContain('PLAN_DEP_UNRESOLVED');
  });

  it('反证：悄悄删掉第 12 条 → PLAN_MISSING_STEP（不许静默少跑一条）', () => {
    const tampered = clonePlan(base);
    tampered.steps = tampered.steps
      .filter((step) => step.id !== 'gate-12')
      .map((step, order) => ({ ...step, order }));
    expect(codes(tampered)).toContain('PLAN_MISSING_STEP');
  });

  it('反证：重复登记同一条 → PLAN_DUPLICATE_STEP', () => {
    const tampered = clonePlan(base);
    const duplicated = stepById(tampered, 'gate-3');
    tampered.steps.splice(3, 0, { ...duplicated, order: 3 });
    tampered.steps = tampered.steps.map((step, order) => ({ ...step, order }));
    expect(codes(tampered)).toContain('PLAN_DUPLICATE_STEP');
  });

  it('反证：计划自造一条注册表里没有的步骤 → PLAN_UNKNOWN_STEP', () => {
    const tampered = clonePlan(base);
    tampered.steps.push({
      ...stepById(tampered, 'gate-13'),
      id: 'gate-99',
      name: '自造门禁',
      order: tampered.steps.length,
    });
    expect(codes(tampered)).toContain('PLAN_UNKNOWN_STEP');
  });

  it('反证：把门禁伪装成 blocked → PLAN_BLOCKED_GATE（门禁要么跑绿要么红，不许被阻塞掩盖）', () => {
    const tampered = clonePlan(base);
    const target = stepById(tampered, 'gate-13');
    target.blocked = 'env';
    target.blockedReason = '伪造：假装环境不支持';
    expect(codes(tampered)).toContain('PLAN_BLOCKED_GATE');
  });

  it('反证：标了 blocked 却不给原因 → PLAN_BLOCKED_WITHOUT_REASON', () => {
    const tampered = clonePlan(base);
    // 2026-12-25 纠偏：pg-integration 已改为必跑（不再是 blocked 步），
    // 这条反证改用仍然是 blocked 的 java-monolith-it（无 JDK21），语义不变。
    const target = stepById(tampered, 'java-monolith-it');
    target.blockedReason = null;
    expect(codes(tampered)).toContain('PLAN_BLOCKED_WITHOUT_REASON');
  });

  it('反证：把 report-sync 挪到中间 → PLAN_REPORT_NOT_LAST', () => {
    const tampered = moveStep(base, 'report-sync', 1);
    expect(codes(tampered)).toContain('PLAN_REPORT_NOT_LAST');
  });

  it('反证：区间取不到时第 9 条显式 blocked:context；若硬当可执行 → PLAN_RANGE_MISSING', () => {
    const noRange = buildGatePlan({ context: context({ rangeBase: null }) });
    expect(validateGatePlan(noRange)).toEqual([]);
    const gate9 = stepById(noRange, 'gate-9');
    expect(gate9.blocked).toBe('context');
    expect(gate9.blockedReason).toBeTruthy();

    const forced = clonePlan(noRange);
    const forcedGate9 = stepById(forced, 'gate-9');
    forcedGate9.blocked = null;
    forcedGate9.blockedReason = null;
    expect(forcedGate9.run).toContain('UNRESOLVED');
    expect(codes(forced)).toContain('PLAN_RANGE_MISSING');
  });

  it('反证：--skip 掉被依赖的步骤 → PLAN_DEP_SKIPPED（调试过滤不许破坏依赖）', () => {
    const skipped = buildGatePlan({ context: context(), skip: ['gate-2'] });
    const found = codes(skipped);
    expect(found).toContain('PLAN_DEP_SKIPPED');
    expect(stepById(skipped, 'gate-2').filteredOut).toBe(true);
  });

  it('反证：--only 少带依赖 → PLAN_DEP_SKIPPED（不许只跑一条门禁却假装全绿）', () => {
    const only = buildGatePlan({ context: context(), only: ['gate-9', 'report-sync'] });
    expect(codes(only)).toContain('PLAN_DEP_SKIPPED');
  });

  it('S49-C1：第 14 条（环境隔离）排在所有测试型步骤之前，且单步验收路径可通', () => {
    // 1) 位置不变式：环境隔离断言必须比任何「会连库/开连接」的步骤更早
    const indexOf = (id: string): number => base.steps.findIndex((step) => step.id === id);
    const guardIndex = indexOf('gate-14');
    expect(guardIndex).toBeGreaterThanOrEqual(0);
    for (const later of ['unit-full', 'web-vitest-profile', 'pytest', 'mvn-compile', 'golden']) {
      expect(guardIndex, `第 14 条必须早于 ${later}`).toBeLessThan(indexOf(later));
    }

    // 2) 单步实跑（②）的可用路径：`--only=typecheck-root,gate-14,report-sync` 必须零 problem。
    //    注册表的硬规则是「每条门禁都依赖 typecheck-root」（不许跳过类型检查直接跑门禁），
    //    因此单步验收必须带上 typecheck-root —— 它只跑 tsc，**不触发任何测试**，
    //    与「跑 guard 之前不得有测试进程」的要求不冲突。
    const singleStep = buildGatePlan({ context: context(), only: ['typecheck-root', 'gate-14', 'report-sync'] });
    expect(validateGatePlan(singleStep)).toEqual([]);
    expect(singleStep.steps.filter((step) => !step.filteredOut).map((step) => step.id)).toEqual([
      'typecheck-root',
      'gate-14',
      'report-sync',
    ]);
    // 减配反证：只带 gate-14 + report-sync 会被 PLAN_DEP_SKIPPED 拒绝（缺 typecheck-root 前置）
    const missingDep = buildGatePlan({ context: context(), only: ['gate-14', 'report-sync'] });
    expect(codes(missingDep)).toContain('PLAN_DEP_SKIPPED');

    // 3) report-sync 的依赖显式为空，但「必须是最后一步」这条结构约束仍在（走 PLAN_REPORT_NOT_LAST 反证）
    expect(stepById(base, 'report-sync').dependsOn).toEqual([]);
  });

  it('反证：把第 14 条提到最前面 → PLAN_ORDER_VIOLATION（门禁序号必须升序，不许插队）', () => {
    const tampered = moveStep(base, 'gate-14', 0);
    expect(codes(tampered)).toContain('PLAN_ORDER_VIOLATION');
  });

  it('reason 码全集登记齐全（新增码必须同时登记到 GATE_PLAN_PROBLEM_CODES）', () => {
    expect(new Set(GATE_PLAN_PROBLEM_CODES).size).toBe(GATE_PLAN_PROBLEM_CODES.length);
    expect(GATE_PLAN_PROBLEM_CODES.length).toBeGreaterThanOrEqual(12);
  });
});

describe('Ⅱ 摘要反证：伪造字段必须红', () => {
  const okSteps: GateStepRecord[] = [
    record({ id: 'typecheck-root' }),
    record({ id: 'gate-1' }),
    record({ id: 'gate-2' }),
  ];

  it('合法摘要过校验', () => {
    expect(validateGateSummary(summaryOf(okSteps))).toEqual({ ok: true, problems: [] });
  });

  it('反证：记 pass 却填 exit=3（伪造 exit 码）→ SUMMARY_STATUS_EXIT_MISMATCH', () => {
    const steps = okSteps.map((step) => (step.id === 'gate-2' ? { ...step, exitCode: 3 } : step));
    expect(summaryCodes(summaryOf(steps))).toContain('SUMMARY_STATUS_EXIT_MISMATCH');
  });

  it('反证：整体写 ok=true，明细里却有红 → SUMMARY_RED_AS_GREEN（自欺）', () => {
    const steps = okSteps.map((step) => (step.id === 'gate-2' ? { ...step, status: 'fail' as const, exitCode: 1 } : step));
    const forged = summaryOf(steps, { ok: true, failed: [] });
    const found = summaryCodes(forged);
    expect(found).toContain('SUMMARY_RED_AS_GREEN');
    expect(found).toContain('SUMMARY_OK_INCONSISTENT');
    expect(found).toContain('SUMMARY_FAILED_LIST_MISMATCH');
  });

  it('反证：手改 totals → SUMMARY_TOTALS_MISMATCH', () => {
    const good = summaryOf(okSteps);
    const forged = { ...good, totals: { ...good.totals, pass: good.totals.pass + 1 } };
    expect(summaryCodes(forged)).toContain('SUMMARY_TOTALS_MISMATCH');
  });

  it('反证：blocked 步骤不给原因 → SUMMARY_BLOCKED_NO_REASON', () => {
    const steps = [record({ id: 'pg-integration', kind: 'blocked', status: 'blocked', exitCode: null, blocked: 'env' })];
    expect(summaryCodes(summaryOf(steps))).toContain('SUMMARY_BLOCKED_NO_REASON');
  });

  it('反证：blocked 步骤却填 exit=0（假装跑过）→ SUMMARY_EXIT_INVALID', () => {
    const steps = [
      record({ id: 'pg-integration', kind: 'blocked', status: 'blocked', exitCode: 0, blocked: 'env', blockedReason: 'SAC 拦 plpgsql.dll' }),
    ];
    expect(summaryCodes(summaryOf(steps))).toContain('SUMMARY_EXIT_INVALID');
  });

  it('反证：空 steps（空跑写成通过）→ SUMMARY_NO_STEPS', () => {
    expect(summaryCodes(summaryOf([]))).toContain('SUMMARY_NO_STEPS');
  });

  it('反证：head 不是 40 位 SHA → SUMMARY_HEAD_INVALID', () => {
    expect(summaryCodes(summaryOf(okSteps, { head: 'HEAD' }))).toContain('SUMMARY_HEAD_INVALID');
  });

  it('反证：schemaVersion 被改 → SUMMARY_SCHEMA_VERSION', () => {
    expect(summaryCodes(summaryOf(okSteps, { schemaVersion: 'gate-all/v0' }))).toContain(
      'SUMMARY_SCHEMA_VERSION',
    );
  });

  it('反证：failed 列表漏登记 → SUMMARY_FAILED_LIST_MISMATCH', () => {
    const steps = okSteps.map((step) => (step.id === 'gate-2' ? { ...step, status: 'fail' as const, exitCode: 1 } : step));
    const forged = summaryOf(steps);
    forged.ok = false;
    forged.failed = [];
    expect(summaryCodes(forged)).toContain('SUMMARY_FAILED_LIST_MISMATCH');
  });
});

describe('Ⅲ 执行反证：红即整体非 0 且 fail-fast', () => {
  const plan = buildGatePlan({ context: context() });
  // 可执行 = 去掉 report-sync（单独跑）与被 blocked 的步骤（本来就不执行）
  const executables = plan.steps.filter((step) => step.id !== 'report-sync' && !step.blocked);

  function fakeRun(outcomeById: Record<string, number>, calls: string[]): (step: PlannedStep) => { exitCode: number; durationMs: number } {
    return (step) => {
      calls.push(step.id);
      return { exitCode: outcomeById[step.id] ?? 0, durationMs: 5 };
    };
  }

  it('第 5 步故意红：整体 ok=false、failed 记红、其后可执行步骤全部 skipped(fail-fast)，且不再被执行', () => {
    const calls: string[] = [];
    const records = executePlanSteps(plan, { keepGoing: false, timeoutMs: 0 }, {
      execute: fakeRun({ 'gate-3': 1 }, calls),
      log: () => {},
      logError: () => {},
    });

    const overall = computeOverall(records);
    expect(overall.ok).toBe(false);
    expect(overall.failed).toEqual(['gate-3']);

    const gate3Index = calls.indexOf('gate-3');
    expect(gate3Index).toBeGreaterThanOrEqual(0);
    expect(calls.slice(gate3Index + 1)).toEqual([]);

    // fail-fast 之后：可执行步骤一律 skipped，环境阻塞项仍按 blocked 留痕（都不是「通过」）
    const after = records.slice(records.findIndex((item) => item.id === 'gate-3') + 1);
    const afterGates = after.filter((item) => item.kind === 'gate');
    expect(afterGates.every((item) => item.status === 'skipped')).toBe(true);
    const failFastMarks = after.filter((item) => item.status === 'skipped');
    expect(failFastMarks.length).toBeGreaterThan(0);
    for (const item of failFastMarks) expect(item.blockedReason).toContain('fail-fast');
    expect(computeTotals(records).fail).toBe(1);
  });

  it('--keep-going（仅调试）：红之后继续跑完，但整体仍 red', () => {
    const calls: string[] = [];
    const records = executePlanSteps(plan, { keepGoing: true, timeoutMs: 0 }, {
      execute: fakeRun({ 'gate-3': 1 }, calls),
      log: () => {},
      logError: () => {},
    });
    expect(calls.length).toBe(executables.length);
    expect(computeOverall(records).ok).toBe(false);
    expect(computeTotals(records).skipped).toBe(0);
  });

  it('blocked 步骤不执行、计入 blocked，且不会把整体刷成绿色', () => {
    const calls: string[] = [];
    const records = executePlanSteps(plan, { keepGoing: false, timeoutMs: 0 }, {
      execute: fakeRun({}, calls),
      log: () => {},
      logError: () => {},
    });
    // 2026-12-25 纠偏：pg-integration 不再是 blocked 步（「SAC 拦 plpgsql.dll」的理由实测不成立，
    // 实例可用、批次 6 pass/0 fail），改为必跑；因此它必须**被执行**而不是被跳过。
    expect(calls).toContain('pg-integration');
    expect(calls).not.toContain('java-monolith-it');
    expect(calls).not.toContain('monolith-mvn-test');
    const blocked = records.filter((item) => item.status === 'blocked').map((item) => item.id);
    expect(blocked).toEqual(['java-monolith-it', 'monolith-mvn-test']);
    expect(computeOverall(records).blocked).toEqual(blocked);
  });

  it('声明的 blockedExitCodes 命中 → status=blocked、exitCode=null（实测观测到的码只进 blockedReason，不许冒充「跑出某个码」）', () => {
    // r76 / S57-C2 实跑暴露的缺陷：首版把观测到的 exit 码原样写进 exitCode，
    // 摘要自校验 SUMMARY_EXIT_INVALID 立刻把这次**正确的** blocked:env 判成「假装跑过」。
    const calls: string[] = [];
    const records = executePlanSteps(plan, { keepGoing: false, timeoutMs: 0 }, {
      execute: fakeRun({ pytest: 3 }, calls),
      log: () => {},
      logError: () => {},
    });
    const pytestRec = records.find((item) => item.id === 'pytest');
    expect(pytestRec?.status).toBe('blocked');
    expect(pytestRec?.blocked).toBe('env');
    expect(pytestRec?.exitCode).toBeNull();
    expect(pytestRec?.blockedReason).toContain('exit=3');
    // 非门禁的环境阻塞不把整体拉红（但不是通过）
    expect(computeOverall(records).ok).toBe(true);
    expect(computeTotals(records).blocked).toBeGreaterThanOrEqual(1);
    // 摘要自校验必须过：blocked 步 exitCode=null 是它的硬要求
    expect(summaryCodes(summaryOf(records))).toEqual([]);
  });

  it('门禁被 blocked（第 9 条取不到真实区间）→ 整体不得 PASS（没跑过的门禁不算通过）', () => {
    const noRangePlan = buildGatePlan({ context: context({ rangeBase: null }) });
    const calls: string[] = [];
    const records = executePlanSteps(noRangePlan, { keepGoing: false, timeoutMs: 0 }, {
      execute: fakeRun({}, calls),
      log: () => {},
      logError: () => {},
    });
    expect(calls).not.toContain('gate-9');
    const overall = computeOverall(records);
    expect(overall.ok).toBe(false);
    expect(overall.blocked).toContain('gate-9');
    expect(overall.failed).toEqual([]);
  });

  it('report-sync 绝不由通用循环执行（必须先落盘摘要，它才有东西可校验）', () => {
    const calls: string[] = [];
    executePlanSteps(plan, { keepGoing: false, timeoutMs: 0 }, {
      execute: fakeRun({}, calls),
      log: () => {},
      logError: () => {},
    });
    expect(calls).not.toContain('report-sync');
  });
});

describe('Ⅳ 简报反证：数字只许来自摘要', () => {
  function scratchRepo(): string {
    const root = mkdtempSync(join(tmpdir(), 'gate-all-s47-'));
    mkdirSync(join(root, 'reports', 'gate-runs'), { recursive: true });
    mkdirSync(join(root, 'reports', 'patrol'), { recursive: true });
    return root;
  }

  function writeSummary(root: string, name: string, summary: GateSummary): string {
    const path = join(root, 'reports', 'gate-runs', name);
    writeFileSync(path, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    return path;
  }

  it('区块逐字来自摘要 → PASS（这是简报唯一被允许的数字来源）', () => {
    const root = scratchRepo();
    const summary = summaryOf([record({ id: 'gate-1' }), record({ id: 'gate-2' })]);
    writeSummary(root, 'gate-all-20261215-1135.json', summary);
    const reportPath = join(root, 'reports', 'patrol', 'patrol-20261215-1135-r66-s47.md');
    const block = renderGateSummaryBlock(summary, 'reports/gate-runs/gate-all-20261215-1135.json');
    writeFileSync(reportPath, `# r66 简报\n\n${block}\n\n正文结论见上表。\n`, 'utf8');

    const result = checkReportAgainstSummary({ repoRoot: root, reportPath, summaryPath: null });
    expect(result.ok).toBe(true);
    expect(result.problems).toEqual([]);
    rmSync(root, { recursive: true, force: true });
  });

  it('反证：区块外手抄门禁数字 → REPORT_HAND_COPIED_NUMBERS', () => {
    const root = scratchRepo();
    const summary = summaryOf([record({ id: 'gate-1' })]);
    writeSummary(root, 'gate-all-20261215-1135.json', summary);
    const reportPath = join(root, 'reports', 'patrol', 'patrol-20261215-1135-r66-s47.md');
    const block = renderGateSummaryBlock(summary, 'reports/gate-runs/gate-all-20261215-1135.json');
    writeFileSync(reportPath, `# r66 简报\n\n| gate-2 | 契约文档机检 | PASS | exit=0 | 120 |\n\n${block}\n`, 'utf8');

    const result = checkReportAgainstSummary({ repoRoot: root, reportPath, summaryPath: null });
    expect(result.ok).toBe(false);
    expect(result.problems.map((problem) => problem.code)).toContain('REPORT_HAND_COPIED_NUMBERS');
    rmSync(root, { recursive: true, force: true });
  });

  it('反证：摘要为 FAIL，简报区块外却宣称「全 PASS」→ REPORT_CLAIM_CONTRADICTS_RED', () => {
    const root = scratchRepo();
    const summary = summaryOf([record({ id: 'gate-1', status: 'fail', exitCode: 1 })]);
    writeSummary(root, 'gate-all-20261215-1135.json', summary);
    const reportPath = join(root, 'reports', 'patrol', 'patrol-20261215-1135-r66-s47.md');
    const block = renderGateSummaryBlock(summary, 'reports/gate-runs/gate-all-20261215-1135.json');
    writeFileSync(reportPath, `# r66 简报\n\n本轮门禁全绿。\n\n${block}\n`, 'utf8');

    const result = checkReportAgainstSummary({ repoRoot: root, reportPath, summaryPath: null });
    expect(result.ok).toBe(false);
    expect(result.problems.map((problem) => problem.code)).toContain('REPORT_CLAIM_CONTRADICTS_RED');
    rmSync(root, { recursive: true, force: true });
  });

  it('反证：区块被手改一个字 → REPORT_BLOCK_STALE；引用旧摘要 → REPORT_SUMMARY_NOT_LATEST', () => {
    const root = scratchRepo();
    const older = summaryOf([record({ id: 'gate-1' })]);
    writeSummary(root, 'gate-all-20261215-1040.json', older);
    const latest = summaryOf([record({ id: 'gate-1' }), record({ id: 'gate-2' })]);
    writeSummary(root, 'gate-all-20261215-1135.json', latest);

    const reportPath = join(root, 'reports', 'patrol', 'patrol-20261215-1135-r66-s47.md');
    // 区块引旧摘要且被改成「全 PASS」文案 → 两处都该红
    const staleBlock = renderGateSummaryBlock(older, 'reports/gate-runs/gate-all-20261215-1040.json').replace(
      '整体：PASS',
      '整体：PASS（我确认过）',
    );
    writeFileSync(reportPath, `# r66 简报\n\n${staleBlock}\n`, 'utf8');

    const result = checkReportAgainstSummary({ repoRoot: root, reportPath, summaryPath: null });
    const found = result.problems.map((problem) => problem.code);
    expect(result.ok).toBe(false);
    expect(found).toContain('REPORT_SUMMARY_NOT_LATEST');
    expect(found).toContain('REPORT_BLOCK_STALE');
    rmSync(root, { recursive: true, force: true });
  });

  it('反证：简报没有 gate-summary 区块 → REPORT_BLOCK_MISSING（等于没引用摘要）', () => {
    const root = scratchRepo();
    writeSummary(root, 'gate-all-20261215-1135.json', summaryOf([record({ id: 'gate-1' })]));
    const reportPath = join(root, 'reports', 'patrol', 'patrol-20261215-1135-r66-s47.md');
    writeFileSync(reportPath, '# r66 简报\n\n全 PASS，13 条门禁都过了。\n', 'utf8');

    const result = checkReportAgainstSummary({ repoRoot: root, reportPath, summaryPath: null });
    expect(result.ok).toBe(false);
    expect(result.problems.map((problem) => problem.code)).toContain('REPORT_BLOCK_MISSING');
    rmSync(root, { recursive: true, force: true });
  });

  it('反证：摘要自身被伪造（exit 码乱填）→ REPORT_SUMMARY_INVALID（红在源头就拦住）', () => {
    const root = scratchRepo();
    const forged = summaryOf([{ ...record({ id: 'gate-1' }), status: 'pass', exitCode: 7 }]);
    writeSummary(root, 'gate-all-20261215-1135.json', forged);
    const reportPath = join(root, 'reports', 'patrol', 'patrol-20261215-1135-r66-s47.md');
    writeFileSync(
      reportPath,
      `# r66 简报\n\n${renderGateSummaryBlock(forged, 'reports/gate-runs/gate-all-20261215-1135.json')}\n`,
      'utf8',
    );

    const result = checkReportAgainstSummary({ repoRoot: root, reportPath, summaryPath: null });
    expect(result.ok).toBe(false);
    expect(result.problems.map((problem) => problem.code)).toContain('REPORT_SUMMARY_INVALID');
    rmSync(root, { recursive: true, force: true });
  });

  it('反证：完全没有摘要（门禁根本没跑）→ NO_SUMMARY', () => {
    const root = scratchRepo();
    const result = checkReportAgainstSummary({ repoRoot: root, reportPath: null, summaryPath: null });
    expect(result.ok).toBe(false);
    expect(result.problems.map((problem) => problem.code)).toContain('NO_SUMMARY');
    rmSync(root, { recursive: true, force: true });
  });

  it('区块标记常量固定（渲染与抽取必须用同一对标记）', () => {
    expect(renderGateSummaryBlock(summaryOf([record({ id: 'gate-1' })])).startsWith(GATE_SUMMARY_BLOCK_BEGIN)).toBe(true);
    expect(renderGateSummaryBlock(summaryOf([record({ id: 'gate-1' })])).endsWith(GATE_SUMMARY_BLOCK_END)).toBe(true);
  });
});
