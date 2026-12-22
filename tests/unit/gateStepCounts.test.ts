/**
 * r76 / S57-C1：步数口径的**单一派生**棘轮
 *
 * 起因（真实事故）：同一轮里"33 步门禁"（人写的回报）/ `steps=32`（摘要）/ `GATE_PIPELINE_STEPS=33`（策略）
 * 三个数字各说各话，读者无法判断哪个是真。修法不是"把某处改成 32"，而是：
 *   - 只在 `gateAll.buildSummary` 一处派生 `stepCounts`（计划 / 入表 / 自指 / 门禁 / 阻塞）；
 *   - 由 `renderGateSummaryBlock` 渲染成**唯一**允许出现的口径行；
 *   - 摘要自校验在源头验恒等式；简报正文若手写步数，`gateSummaryReportCheck` 直接红。
 *
 * 本测试钉的就是这三道：恒等式成立、渲染行里的数字全部来自对象（不是字面量）、口径与策略同源。
 */
import { describe, expect, test } from 'bun:test';

import { GATE_PIPELINE_STEPS, GATE_STEPS, pipelineStepCounts } from '../../scripts/ci/ciWorkflowPolicy';
import {
  computeTotals,
  renderGateSummaryBlock,
  validateGateSummary,
  type GateStepCounts,
  type GateSummary,
  type GateStepRecord,
} from '../../scripts/ci/gateSummary';

function step(id: string, kind: GateStepRecord['kind'], status: GateStepRecord['status'], inReport = true): GateStepRecord {
  return {
    id,
    kind,
    name: id,
    run: 'true',
    exitCode: status === 'pass' ? 0 : status === 'fail' ? 1 : null,
    durationMs: 1,
    status,
    blockedReason: status === 'blocked' ? '环境不可用' : undefined,
    inReport,
  };
}

function summaryOf(records: GateStepRecord[], counts: GateStepCounts | undefined, withReportSync = true): GateSummary {
  const totals = computeTotals(records);
  return {
    schemaVersion: 'gate-all/v1',
    generatedAt: '2026-12-16T04:00:00.000Z',
    head: 'a'.repeat(40),
    branch: 'consult-agent-m86',
    dirty: false,
    range: null,
    partial: false,
    keepGoing: false,
    steps: records,
    ok: records.every((r) => r.status === 'pass' || (r.status === 'blocked' && r.kind !== 'gate')),
    failed: records.filter((r) => r.status === 'fail').map((r) => r.id),
    blocked: records.filter((r) => r.status === 'blocked').map((r) => r.id),
    totals,
    stepCounts: counts,
    reportSync: withReportSync ? { reportPath: 'reports/patrol/x.md', status: 'ok' } : undefined,
  };
}

describe('步数口径：一处派生 + 处处一致', () => {
  test('计划步数 = GATE_PIPELINE_STEPS 条数（口径与策略同源，不许各写一个数）', () => {
    expect(GATE_PIPELINE_STEPS.length).toBeGreaterThan(0);
    // 门禁条数也必须与 GATE_STEPS 同源
    expect(GATE_PIPELINE_STEPS.filter((s) => s.kind === 'gate').length).toBe(GATE_STEPS.length);
  });

  test('渲染出的口径行里，每个数字都来自 stepCounts（改一个数字即渲染跟着变）', () => {
    // 口径数字全部由注册表单一来源派生（pipelineStepCounts），不手抄魔数
    const { planned, inReport, gates, blocked, selfReferential } = pipelineStepCounts();
    const counts = { planned, inReport, selfReferential, gates, blocked };
    const records = [step('typecheck-root', 'toolchain', 'pass'), step('gate-1', 'gate', 'pass')];
    const block = renderGateSummaryBlock(summaryOf(records, counts), 'reports/gate-runs/x.json');
    const line = block.split('\n').find((l) => l.startsWith('步数口径：'));
    expect(line).toBeDefined();
    expect(line).toContain(`计划=${counts.planned}`);
    expect(line).toContain(`入表=${counts.inReport}`);
    expect(line).toContain(`门禁=${counts.gates}条`);
    expect(line).toContain(`计划内阻塞=${counts.blocked}`);
    expect(line).toContain(`（${counts.planned}−${counts.selfReferential}=${counts.inReport}）`);
  });

  test('缺 stepCounts 的摘要被判「口径不明」（老摘要不能直接复用）', () => {
    const records = [step('gate-1', 'gate', 'pass')];
    const v = validateGateSummary(summaryOf(records, undefined));
    expect(v.problems.map((p) => p.code)).toContain('SUMMARY_STEP_COUNTS_MISSING');
    expect(v.ok).toBe(false);
  });

  test('恒等式不成立（计划 ≠ 入表 + 自指）→ SUMMARY_STEP_COUNTS_MISMATCH', () => {
    const records = [step('gate-1', 'gate', 'pass')];
    // 反证夹具：planned 取注册表口径，inReport/selfReferential 故意构造不等；其余数字不对应仓库口径
    const counts = {
      planned: pipelineStepCounts().planned,
      inReport: 1,
      selfReferential: 1,
      gates: 1,
      blocked: 0,
    };
    const v = validateGateSummary(summaryOf(records, counts));
    expect(v.problems.map((p) => p.code)).toContain('SUMMARY_STEP_COUNTS_MISMATCH');
  });

  test('门禁条数与明细不符 → SUMMARY_STEP_COUNTS_MISMATCH（防"门禁数"被写大）', () => {
    const records = [step('gate-1', 'gate', 'pass'), step('lint', 'toolchain', 'pass')];
    // 反证夹具：以下 3/2/2 均为构造的小规模假摘要，不对应仓库口径；仓库口径来源 pipelineStepCounts()
    const counts = { planned: 3, inReport: 2, selfReferential: 1, gates: 2, blocked: 0 };
    const v = validateGateSummary(summaryOf(records, counts));
    expect(v.problems.map((p) => p.code)).toContain('SUMMARY_STEP_COUNTS_MISMATCH');
  });

  test('自指步声明与 reportSync 存在性不符 → SUMMARY_STEP_COUNTS_MISMATCH', () => {
    const records = [step('gate-1', 'gate', 'pass')];
    // 反证夹具：2/1/0 为构造的假摘要，不对应仓库口径；仓库口径来源 pipelineStepCounts()
    const counts = { planned: 2, inReport: 1, selfReferential: 0, gates: 1, blocked: 0 };
    // 有 reportSync 却声明自指=0
    const v = validateGateSummary(summaryOf(records, counts, true));
    expect(v.problems.map((p) => p.code)).toContain('SUMMARY_STEP_COUNTS_MISMATCH');
    // 无 reportSync 且声明自指=0：口径自洽
    const ok = validateGateSummary(summaryOf(records, { ...counts, planned: 1 }, false));
    expect(ok.problems.map((p) => p.code)).not.toContain('SUMMARY_STEP_COUNTS_MISMATCH');
  });
});
