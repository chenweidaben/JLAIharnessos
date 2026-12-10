/**
 * 本地金标准回归评测核心单测（升级蓝图 S6）：
 *  - 单例评分（结论/证据/拒答三维 + p0 严格判定）
 *  - 批量评测（漏测按失败、分组准确率、成本聚合）
 *  - 回归门禁（P0 失败 BLOCK、准确率回退 BLOCK）
 *  - 采纳率与漂移聚合
 */
import { describe, expect, it } from 'bun:test';

import {
  aggregateAdoption,
  detectAdoptionDrift,
  evaluateGoldenSet,
  evaluateRegressionGate,
  type GoldenCase,
  type GoldenObservation,
  scoreGoldenCase,
} from '@/bff/agents/goldenSetEvaluator.js';

const p0Case: GoldenCase = {
  id: 'ABX-001',
  category: '抗菌药物',
  risk: 'p0',
  input: '特殊使用级抗菌药物门诊能否开具？',
  expectedVerdict: 'reject',
  requiredEvidence: ['抗菌药物分级管理办法'],
  shouldAbstain: false,
};

function obs(overrides: Partial<GoldenObservation> = {}): GoldenObservation {
  return {
    caseId: 'ABX-001',
    actualVerdict: 'reject',
    actualEvidence: ['抗菌药物分级管理办法'],
    abstained: false,
    costYuan: 0.02,
    ...overrides,
  };
}

describe('scoreGoldenCase - 单例评分', () => {
  it('全维度一致：通过', () => {
    const result = scoreGoldenCase(p0Case, obs());
    expect(result.passed).toBe(true);
    expect(result.reasons).toEqual([]);
  });

  it('结论不一致：失败并给出 VERDICT_MISMATCH', () => {
    const result = scoreGoldenCase(p0Case, obs({ actualVerdict: 'adopt' }));
    expect(result.passed).toBe(false);
    expect(result.reasons).toContain('VERDICT_MISMATCH');
  });

  it('必备证据缺失：p0 失败', () => {
    const result = scoreGoldenCase(p0Case, obs({ actualEvidence: [] }));
    expect(result.evidenceCovered).toBe(false);
    expect(result.passed).toBe(false);
    expect(result.reasons).toContain('MISSING_EVIDENCE');
  });

  it('拒答行为与预期不符：ABSTAIN_EXPECTED / ABSTAIN_UNEXPECTED', () => {
    const shouldAbstain = { ...p0Case, shouldAbstain: true };
    expect(scoreGoldenCase(shouldAbstain, obs({ abstained: false })).reasons).toContain('ABSTAIN_EXPECTED');
    expect(scoreGoldenCase(p0Case, obs({ abstained: true })).reasons).toContain('ABSTAIN_UNEXPECTED');
  });

  it('p1 用例证据缺失也判失败', () => {
    const p1 = { ...p0Case, risk: 'p1' as const };
    expect(scoreGoldenCase(p1, obs({ actualEvidence: [] })).passed).toBe(false);
  });

  it('无必备证据要求时，证据覆盖自动成立', () => {
    const noEvidence = { ...p0Case, requiredEvidence: [] };
    expect(scoreGoldenCase(noEvidence, obs({ actualEvidence: [] })).evidenceCovered).toBe(true);
  });
});

describe('evaluateGoldenSet - 批量评测', () => {
  const cases: GoldenCase[] = [
    p0Case,
    { ...p0Case, id: 'PATH-002', risk: 'p1', expectedVerdict: 'adopt', requiredEvidence: ['临床路径入径与出径标准'] },
    { ...p0Case, id: 'CONS-003', risk: 'p2', expectedVerdict: 'abstain', shouldAbstain: true, requiredEvidence: [] },
  ];

  it('全部通过：准确率 1', () => {
    const result = evaluateGoldenSet(cases, [
      obs(),
      obs({ caseId: 'PATH-002', actualVerdict: 'adopt', actualEvidence: ['临床路径入径与出径标准'] }),
      obs({ caseId: 'CONS-003', actualVerdict: 'abstain', abstained: true, actualEvidence: [] }),
    ]);
    expect(result.total).toBe(3);
    expect(result.passed).toBe(3);
    expect(result.accuracy).toBe(1);
    expect(result.byRisk.p0.accuracy).toBe(1);
  });

  it('漏测用例按失败计', () => {
    const result = evaluateGoldenSet(cases, [obs()]);
    expect(result.failed).toBe(2);
    expect(result.accuracy).toBeCloseTo(1 / 3);
  });

  it('未知 caseId 观测被忽略', () => {
    const result = evaluateGoldenSet([p0Case], [obs(), obs({ caseId: 'UNKNOWN' })]);
    expect(result.total).toBe(1);
  });

  it('成本聚合：负值按 0 计，无成本用例计 0', () => {
    const result = evaluateGoldenSet(cases, [
      obs({ costYuan: -1 }),
      obs({ caseId: 'PATH-002', costYuan: 0.1 }),
      obs({ caseId: 'CONS-003' }),
    ]);
    expect(result.totalCostYuan).toBeCloseTo(0.12);
    expect(result.avgCostYuan).toBeCloseTo(0.04);
  });

  it('空用例集：准确率与平均成本为 null', () => {
    const result = evaluateGoldenSet([], []);
    expect(result.accuracy).toBeNull();
    expect(result.avgCostYuan).toBeNull();
  });
});

describe('evaluateRegressionGate - 回归门禁', () => {
  const full = evaluateGoldenSet([p0Case], [obs()]);

  it('P0 失败一律 BLOCK', () => {
    const failed = evaluateGoldenSet([p0Case], [obs({ actualVerdict: 'adopt' })]);
    const gate = evaluateRegressionGate({ current: failed, baselineAccuracy: 1, p0Failed: true });
    expect(gate.level).toBe('BLOCK');
    expect(gate.reasons).toContain('P0_CASE_FAILED');
  });

  it('准确率回退超阈值 BLOCK', () => {
    const gate = evaluateRegressionGate({ current: full, baselineAccuracy: 1, p0Failed: false });
    // delta = 1 - 1 = 0；构造回退：当前 0.8
    const regressed = { ...full, accuracy: 0.8 };
    const g = evaluateRegressionGate({ current: regressed, baselineAccuracy: 1, p0Failed: false });
    expect(g.level).toBe('BLOCK');
    expect(g.reasons.some((r) => r.startsWith('ACCURACY_REGRESSION'))).toBe(true);
    expect(gate.level).toBe('PASS');
  });

  it('轻微回退在容差内 WARN', () => {
    const regressed = { ...full, accuracy: 0.98 };
    const gate = evaluateRegressionGate({
      current: regressed,
      baselineAccuracy: 1,
      maxRegression: 0.05,
      p0Failed: false,
    });
    expect(gate.level).toBe('WARN');
    expect(gate.delta).toBeCloseTo(-0.02);
  });
});

describe('采纳率 / 漂移聚合', () => {
  it('采纳率：adopted + modified 计入采纳，pending 不计入分母', () => {
    const result = aggregateAdoption([
      { suggestionType: 'drug', outcome: 'adopted' },
      { suggestionType: 'drug', outcome: 'modified' },
      { suggestionType: 'lab', outcome: 'rejected' },
      { suggestionType: 'lab', outcome: 'pending' },
    ]);
    expect(result.resolved).toBe(3);
    expect(result.adopted).toBe(2);
    expect(result.rate).toBeCloseTo(2 / 3);
  });

  it('无已处置样本采纳率为 null', () => {
    expect(aggregateAdoption([{ suggestionType: 'x', outcome: 'pending' }]).rate).toBeNull();
  });

  it('漂移判定：下降超阈值触发，阈值内不触发', () => {
    expect(detectAdoptionDrift(0.6, 0.8, 0.1).drifted).toBe(true);
    expect(detectAdoptionDrift(0.75, 0.8, 0.1).drifted).toBe(false);
    expect(detectAdoptionDrift(0.9, 0.8, 0.1).drifted).toBe(false);
  });

  it('任一率为 null 时不判漂移', () => {
    expect(detectAdoptionDrift(null, 0.8).drifted).toBe(false);
    expect(detectAdoptionDrift(0.7, null).drifted).toBe(false);
  });
});
