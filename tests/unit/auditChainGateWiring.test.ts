/**
 * 健澜AI原生医院操作系统OS - r75 / S56-C2：第 16 条审计链完整性门禁**接线棘轮**
 *
 * 「脚本自己会红」不等于「门禁真的挂上了」。本用例只钉三件事：
 *  1. `GATE_STEPS` 第 16 条就是这一条（run 文本、所属作业、排在哪一步之前），且登记了 `blockedExitCodes: [3]`；
 *  2. `ci.yml` 里该 run **恰好出现 1 次**、位置在 `bun run test:unit` 之前、且没有 `continue-on-error` / `if` 跳过；
 *  3. 编排器语义：该步骤返回 3 时记 `blocked:env`（不计 pass、不伪造 exit），且门禁级 blocked → 整体 `ok=false`。
 *
 * 这三件事任一条被改回去（删步、改 run、加 continue-on-error、把 3 折算成 pass），本用例必红。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  checkCiGateText,
  GATE_PIPELINE_STEPS,
  GATE_STEPS,
  pipelineStepCounts,
} from '../../scripts/ci/ciWorkflowPolicy';
import { buildGatePlan, type GateContext } from '../../scripts/ci/gatePlan';
import { executePlanSteps } from '../../scripts/ci/gateAll';
import { computeOverall, computeTotals } from '../../scripts/ci/gateSummary';

const REPO_ROOT = resolve(import.meta.dir, '../..');
const CHAIN_GATE_RUN = 'bun run scripts/ci/auditChainIntegrityGate.ts --gate';

const CONTEXT: GateContext = {
  head: 'f'.repeat(40),
  branch: 'consult-agent-m86',
  dirty: false,
  rangeBase: 'a'.repeat(40),
};

describe('第 16 条审计链完整性门禁：登记与 CI 接线', () => {
  test('GATE_STEPS 条数与流水线 gate 步同源，审计链完整性门禁已登记 blockedExitCodes=[3]', () => {
    // 条数由注册表单一来源派生（pipelineStepCounts().gates），不手抄魔数
    expect(GATE_STEPS.length).toBe(pipelineStepCounts().gates);
    // r81/S62 第 6 批追加第 17 条（历史 API 前缀门禁）后，审计链门禁不再是「最后一条」：
    // 这里按 run 定位（更强的等价断言），不再把「当时正好在末尾」当成不变量。
    const auditGate = GATE_STEPS.find((rule) => rule.run === CHAIN_GATE_RUN);
    expect(auditGate).toBeDefined();
    expect(auditGate?.job).toBe('unit-test');
    expect(auditGate?.name).toContain('审计链完整性门禁');
    expect(auditGate?.mustPrecede).toContain('bun run test:unit');
    expect([...(auditGate?.blockedExitCodes ?? [])]).toEqual([3]);
    // 末尾一条只断言「也是 unit-test 作业内的前置门禁」，不绑定具体是哪条
    const last = GATE_STEPS[GATE_STEPS.length - 1]!;
    expect(last.job).toBe('unit-test');
    expect(last.mustPrecede).toContain('bun run test:unit');
  });

  test('GATE_PIPELINE_STEPS 计划步数与注册表同源，gate-16 命令与 GATE_STEPS 同源', () => {
    // 计划步数由注册表长度派生（pipelineStepCounts().planned），不手抄魔数
    expect(GATE_PIPELINE_STEPS.length).toBe(pipelineStepCounts().planned);
    const gate16 = GATE_PIPELINE_STEPS.find((rule) => rule.id === 'gate-16');
    expect(gate16?.run).toBe(CHAIN_GATE_RUN);
    expect(gate16?.kind).toBe('gate');
    expect([...(gate16?.blockedExitCodes ?? [])]).toEqual([3]);
    // 本地编排要给 gate-16 开运行态段（CI 的 ci.yml 不设该变量）
    expect(gate16?.env?.AUDIT_CHAIN_GATE_DB).toBe('1');
  });

  test('ci.yml：该 run 恰好 1 次、排在 test:unit 之前、无 continue-on-error / if 跳过', () => {
    const text = readFileSync(join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');
    expect(text.split(CHAIN_GATE_RUN).length - 1).toBe(1);
    const result = checkCiGateText(text);
    expect(result.problems).toEqual([]);
    // 只截「本 step 的 run 行到下一个 step 之前」，避免把注释里"不得 continue-on-error"的说明误判成配置
    const from = text.indexOf('- name: 审计链完整性门禁');
    const to = text.indexOf('- name: 运行后端单元测试');
    expect(from).toBeGreaterThan(0);
    expect(to).toBeGreaterThan(from);
    const stepBlock = text.slice(from, to);
    expect(stepBlock).toContain(CHAIN_GATE_RUN);
    expect(stepBlock).not.toContain('continue-on-error:');
    expect(stepBlock).not.toMatch(/^\\s*if:/m);
  });
});

describe('编排器：exit 3 = blocked:env，不计通过且整体不得 PASS', () => {
  const plan = buildGatePlan({ context: CONTEXT });

  test('gate-16 返回 3 → status=blocked(env)，pass 计数不含它，整体 ok=false', () => {
    const records = executePlanSteps(plan, { keepGoing: true, timeoutMs: 1000 }, {
      execute: (step) => ({ exitCode: step.id === 'gate-16' ? 3 : 0, durationMs: 1 }),
      log: () => {}, logError: () => {},
    });
    const gate16 = records.find((record) => record.id === 'gate-16');
    expect(gate16?.status).toBe('blocked');
    expect(gate16?.blocked).toBe('env');
    // r76 / S57-C2：blocked 步的 exitCode 必须是 null（摘要校验 SUMMARY_EXIT_INVALID 的硬要求：
    // 「没跑起来」不是「跑出某个码」）。观测到的 3 只进 blockedReason 留痕。
    expect(gate16?.exitCode).toBeNull();
    expect(gate16?.blockedReason).toContain('exit=3');
    const totals = computeTotals(records);
    expect(totals.pass).toBe(records.length - totals.blocked - totals.skipped - totals.fail);
    const overall = computeOverall(records);
    expect(overall.ok).toBe(false);
    expect(overall.blocked).toContain('gate-16');
    expect(overall.failed).not.toContain('gate-16');
  });

  test('未登记的退出码（如 1）仍按 fail 处理，不许借 blocked 通道洗白', () => {
    const records = executePlanSteps(plan, { keepGoing: true, timeoutMs: 1000 }, {
      execute: (step) => ({ exitCode: step.id === 'gate-16' ? 1 : 0, durationMs: 1 }),
      log: () => {}, logError: () => {},
    });
    const gate16 = records.find((record) => record.id === 'gate-16');
    expect(gate16?.status).toBe('fail');
    expect(computeOverall(records).ok).toBe(false);
    expect(computeOverall(records).failed).toContain('gate-16');
  });
});
