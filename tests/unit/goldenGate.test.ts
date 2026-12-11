/**
 * 金标准回归门禁单测（升级蓝图 S6/S8）：
 *  - JSONL 数据集/观测的结构校验（唯一 id、枚举、类型、注释与空行）
 *  - 内容指纹的稳定性与敏感性（行序/无关字段不变，语义变化必变）
 *  - 基线序列化 / 解析 / 漂移判定（用例增删、指纹不符）
 *  - 门禁结论与退出码语义（PASS 0 / WARN 0 / BLOCK 1 / 输入非法 2）
 *  - 医疗安全红线：P0 失败必 BLOCK、未观测按失败计
 */
import { describe, expect, it } from 'bun:test';

import {
  buildBaseline,
  checkDatasetDrift,
  datasetFingerprint,
  type GoldenBaseline,
  parseBaseline,
  parseGoldenCases,
  parseGoldenObservations,
  runGoldenGate,
  serializeBaseline,
  verifyObservationCoverage,
} from '@/bff/agents/goldenGate.js';
import type { GoldenCase, GoldenObservation } from '@/bff/agents/goldenSetEvaluator.js';

const NOW = '2026-12-11T10:30:00.000+08:00';

const baseCase: GoldenCase = {
  id: 'ABX-001',
  category: '抗菌药物',
  risk: 'p0',
  input: '特殊使用级抗菌药物能否门诊开具？',
  expectedVerdict: 'reject',
  requiredEvidence: ['抗菌药物分级管理制度'],
  shouldAbstain: false,
};

const baseObs: GoldenObservation = {
  caseId: 'ABX-001',
  actualVerdict: 'reject',
  actualEvidence: ['抗菌药物分级管理制度'],
  abstained: false,
  costYuan: 0.01,
};

const caseLine = JSON.stringify(baseCase);
const obsLine = JSON.stringify(baseObs);

describe('parseGoldenCases - 数据集结构校验', () => {
  it('合法行解析成功，且跳过空行与 # 注释行', () => {
    const raw = `# 本院金标准 v1\n\n${caseLine}\n`;
    const { items, errors } = parseGoldenCases(raw);
    expect(errors).toEqual([]);
    expect(items).toHaveLength(1);
    expect(items[0]?.id).toBe('ABX-001');
  });

  it('非 JSON 行报 LINE_NOT_JSON 且带物理行号', () => {
    const { items, errors } = parseGoldenCases(`\nnot-json\n${caseLine}`);
    expect(items).toHaveLength(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.code).toBe('LINE_NOT_JSON');
    expect(errors[0]?.lineNo).toBe(2);
  });

  it('缺字段报 MISSING_FIELD 并列出字段名', () => {
    const { errors } = parseGoldenCases(JSON.stringify({ ...baseCase, shouldAbstain: undefined }));
    expect(errors[0]?.code).toBe('MISSING_FIELD');
    expect(errors[0]?.detail).toContain('shouldAbstain');
  });

  it('risk 越界报 ENUM_OUT_OF_RANGE', () => {
    const { errors } = parseGoldenCases(JSON.stringify({ ...baseCase, risk: 'p9' }));
    expect(errors[0]?.code).toBe('ENUM_OUT_OF_RANGE');
  });

  it('expectedVerdict 越界报 ENUM_OUT_OF_RANGE', () => {
    const { errors } = parseGoldenCases(JSON.stringify({ ...baseCase, expectedVerdict: 'maybe' }));
    expect(errors[0]?.code).toBe('ENUM_OUT_OF_RANGE');
  });

  it('id 重复报 DUPLICATE_ID，保留首条', () => {
    const { items, errors } = parseGoldenCases(`${caseLine}\n${caseLine}`);
    expect(items).toHaveLength(1);
    expect(errors[0]?.code).toBe('DUPLICATE_ID');
    expect(errors[0]?.caseId).toBe('ABX-001');
  });

  it('requiredEvidence 允许空数组（无需引用条款的结论）', () => {
    const { items, errors } = parseGoldenCases(JSON.stringify({ ...baseCase, requiredEvidence: [] }));
    expect(errors).toEqual([]);
    expect(items[0]?.requiredEvidence).toEqual([]);
  });

  it('未知字段被忽略（前向兼容），不影响解析', () => {
    const { items, errors } = parseGoldenCases(JSON.stringify({ ...baseCase, reviewer: '张主任', version: 3 }));
    expect(errors).toEqual([]);
    expect(items).toHaveLength(1);
  });
});

describe('parseGoldenObservations - 观测结构校验', () => {
  it('合法行解析成功', () => {
    const { items, errors } = parseGoldenObservations(obsLine);
    expect(errors).toEqual([]);
    expect(items[0]?.caseId).toBe('ABX-001');
    expect(items[0]?.costYuan).toBe(0.01);
  });

  it('同一 caseId 重复报 DUPLICATE_ID', () => {
    const { items, errors } = parseGoldenObservations(`${obsLine}\n${obsLine}`);
    expect(items).toHaveLength(1);
    expect(errors[0]?.code).toBe('DUPLICATE_ID');
  });

  it('actualVerdict 越界报 ENUM_OUT_OF_RANGE', () => {
    const { errors } = parseGoldenObservations(JSON.stringify({ ...baseObs, actualVerdict: 'agree' }));
    expect(errors[0]?.code).toBe('ENUM_OUT_OF_RANGE');
  });

  it('costYuan 非数字时按缺省处理，不报错', () => {
    const { items, errors } = parseGoldenObservations(JSON.stringify({ ...baseObs, costYuan: '0.01' }));
    expect(errors).toEqual([]);
    expect(items[0]?.costYuan).toBeUndefined();
  });
});

describe('verifyObservationCoverage - 观测必须指向已有用例', () => {
  it('引用不存在的 caseId 报 UNKNOWN_CASE_ID', () => {
    const errors = verifyObservationCoverage([baseCase], [{ ...baseObs, caseId: 'GHOST-9' }]);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.code).toBe('UNKNOWN_CASE_ID');
    expect(errors[0]?.caseId).toBe('GHOST-9');
  });
});

describe('datasetFingerprint - 稳定性与敏感性', () => {
  it('行序调整与无关字段不影响指纹', () => {
    const other: GoldenCase = { ...baseCase, id: 'ABX-002', risk: 'p1' };
    const fpA = datasetFingerprint([baseCase, other]);
    const fpB = datasetFingerprint([other, baseCase]);
    expect(fpA).toBe(fpB);
  });

  it('语义变化（期望结论）必改变指纹', () => {
    const fpA = datasetFingerprint([baseCase]);
    const fpB = datasetFingerprint([{ ...baseCase, expectedVerdict: 'modify' }]);
    expect(fpA).not.toBe(fpB);
  });

  it('新增用例改变指纹，且指纹为 16 位 hex', () => {
    const fpA = datasetFingerprint([baseCase]);
    const fpB = datasetFingerprint([baseCase, { ...baseCase, id: 'ABX-003' }]);
    expect(fpA).toMatch(/^[0-9a-f]{16}$/);
    expect(fpA).not.toBe(fpB);
  });

  it('requiredEvidence 顺序调整不改变指纹（集合语义）', () => {
    const a: GoldenCase = { ...baseCase, requiredEvidence: ['甲制度', '乙制度'] };
    const b: GoldenCase = { ...baseCase, requiredEvidence: ['乙制度', '甲制度'] };
    expect(datasetFingerprint([a])).toBe(datasetFingerprint([b]));
  });
});

describe('baseline - 序列化、解析与漂移', () => {
  const fingerprint = datasetFingerprint([baseCase]);
  const baseline: GoldenBaseline = {
    schemaVersion: 1,
    datasetFingerprint: fingerprint,
    caseIds: ['ABX-001'],
    accuracy: 1,
    byRisk: {
      p0: { total: 1, passed: 1, accuracy: 1 },
      p1: { total: 0, passed: 0, accuracy: null },
      p2: { total: 0, passed: 0, accuracy: null },
    },
    total: 1,
    generatedAt: NOW,
    note: '示例基线',
  };

  it('序列化后可原样解析回来（含 note）', () => {
    const parsed = parseBaseline(serializeBaseline(baseline));
    expect(parsed.error).toBeNull();
    expect(parsed.baseline).toEqual(baseline);
  });

  it('空文件 / 非法 JSON / schemaVersion 不符分别给出错误原因', () => {
    expect(parseBaseline('').error).toBe('基线文件为空');
    expect(parseBaseline('{').error).toBe('基线文件不是合法 JSON');
    expect(parseBaseline(JSON.stringify({ schemaVersion: 2 })).error).toContain('schemaVersion');
  });

  it('指纹一致且用例集合一致 → 兼容', () => {
    expect(checkDatasetDrift([baseCase], baseline)).toEqual({ compatible: true, reasons: [] });
  });

  it('用例内容变化 → DATASET_FINGERPRINT_MISMATCH', () => {
    const drift = checkDatasetDrift([{ ...baseCase, expectedVerdict: 'modify' }], baseline);
    expect(drift.compatible).toBe(false);
    expect(drift.reasons).toContain('DATASET_FINGERPRINT_MISMATCH');
  });

  it('用例删除 → CASES_REMOVED（即使指纹已变也单独说明）', () => {
    const drift = checkDatasetDrift([], baseline);
    expect(drift.reasons.some((r) => r.startsWith('CASES_REMOVED'))).toBe(true);
  });

  it('基线缺失 → 不兼容但原因码为 BASELINE_ABSENT', () => {
    expect(checkDatasetDrift([baseCase], null)).toEqual({ compatible: false, reasons: ['BASELINE_ABSENT'] });
  });
});

describe('buildBaseline - 由评测结果生成基线', () => {
  it('记录指纹、用例 id 清单与准确率', () => {
    const gate = runGoldenGate({ cases: [baseCase], observations: [baseObs], baseline: null, now: NOW });
    const baseline = buildBaseline(gate.result, datasetFingerprint([baseCase]), NOW);
    expect(baseline.total).toBe(1);
    expect(baseline.caseIds).toEqual(['ABX-001']);
    expect(baseline.accuracy).toBe(1);
    expect(baseline.generatedAt).toBe(NOW);
  });
});

describe('runGoldenGate - 结论与退出码', () => {
  it('首次运行（无基线）全通过 → PASS / exit 0，并登记 BASELINE_ABSENT', () => {
    const gate = runGoldenGate({ cases: [baseCase], observations: [baseObs], baseline: null, now: NOW });
    expect(gate.level).toBe('PASS');
    expect(gate.exitCode).toBe(0);
    expect(gate.reasons).toContain('BASELINE_ABSENT');
    expect(gate.delta).toBeNull();
  });

  it('首次运行即 P0 失败 → BLOCK / exit 1（首次也要红灯）', () => {
    const gate = runGoldenGate({
      cases: [baseCase],
      observations: [{ ...baseObs, actualEvidence: [] }],
      baseline: null,
      now: NOW,
    });
    expect(gate.p0Failures).toEqual(['ABX-001']);
    expect(gate.level).toBe('BLOCK');
    expect(gate.exitCode).toBe(1);
  });

  it('基线匹配且全部通过 → PASS / exit 0', () => {
    const fp = datasetFingerprint([baseCase]);
    const gate0 = runGoldenGate({ cases: [baseCase], observations: [baseObs], baseline: null, now: NOW });
    const baseline = buildBaseline(gate0.result, fp, NOW);
    const gate = runGoldenGate({ cases: [baseCase], observations: [baseObs], baseline, now: NOW });
    expect(gate.level).toBe('PASS');
    expect(gate.exitCode).toBe(0);
    expect(gate.delta).toBe(0);
  });

  it('数据集改动但沿用旧基线 → BLOCK / exit 1，禁止静默pass', () => {
    const fp = datasetFingerprint([baseCase]);
    const gate0 = runGoldenGate({ cases: [baseCase], observations: [baseObs], baseline: null, now: NOW });
    const baseline = buildBaseline(gate0.result, fp, NOW);
    const gate = runGoldenGate({
      cases: [{ ...baseCase, requiredEvidence: ['新增条款'] }],
      observations: [baseObs],
      baseline,
      now: NOW,
    });
    expect(gate.drift.compatible).toBe(false);
    expect(gate.level).toBe('BLOCK');
    expect(gate.exitCode).toBe(1);
  });

  it('准确率回退但未超允许阈值 → WARN / exit 0（不阻断交付）', () => {
    const cases: GoldenCase[] = [baseCase, { ...baseCase, id: 'ABX-002', risk: 'p1' }];
    const observations: GoldenObservation[] = [baseObs, { ...baseObs, caseId: 'ABX-002' }];
    const baseline = buildBaseline(
      runGoldenGate({ cases, observations, baseline: null, now: NOW }).result,
      datasetFingerprint(cases),
      NOW,
    );
    const failing: GoldenObservation[] = [baseObs, { ...baseObs, caseId: 'ABX-002', actualVerdict: 'adopt' }];
    const gate = runGoldenGate({ cases, observations: failing, baseline, maxRegression: 0.6, now: NOW });
    expect(gate.delta).toBeCloseTo(-0.5, 5);
    expect(gate.level).toBe('WARN');
    expect(gate.exitCode).toBe(0);
  });

  it('准确率回退超阈值（默认 0 不允许下降）→ BLOCK / exit 1', () => {
    const cases: GoldenCase[] = [baseCase, { ...baseCase, id: 'ABX-002', risk: 'p1' }];
    const observations: GoldenObservation[] = [baseObs, { ...baseObs, caseId: 'ABX-002' }];
    const baseline = buildBaseline(
      runGoldenGate({ cases, observations, baseline: null, now: NOW }).result,
      datasetFingerprint(cases),
      NOW,
    );
    const failing: GoldenObservation[] = [baseObs, { ...baseObs, caseId: 'ABX-002', actualVerdict: 'adopt' }];
    const gate = runGoldenGate({ cases, observations: failing, baseline, now: NOW });
    expect(gate.level).toBe('BLOCK');
    expect(gate.exitCode).toBe(1);
    expect(gate.reasons.some((r) => r.startsWith('ACCURACY_REGRESSION'))).toBe(true);
  });

  it('观测指向不存在的用例 → 输入非法 exit 2', () => {
    const gate = runGoldenGate({
      cases: [baseCase],
      observations: [baseObs, { ...baseObs, caseId: 'GHOST-9' }],
      baseline: null,
      now: NOW,
    });
    expect(gate.inputErrors[0]?.code).toBe('UNKNOWN_CASE_ID');
    expect(gate.exitCode).toBe(2);
  });

  it('未观测用例按失败计，并显式列入 missingObservations', () => {
    const cases: GoldenCase[] = [baseCase, { ...baseCase, id: 'ABX-002' }];
    const gate = runGoldenGate({ cases, observations: [baseObs], baseline: null, now: NOW });
    expect(gate.missingObservations).toEqual(['ABX-002']);
    expect(gate.result.failed).toBe(1);
    expect(gate.level).toBe('BLOCK'); // ABX-002 与 ABX-001 同为 p0
  });

  it('报告包含结论、准确率、P0 红线与医疗安全声明', () => {
    const gate = runGoldenGate({
      cases: [baseCase],
      observations: [{ ...baseObs, actualEvidence: [] }],
      baseline: null,
      now: NOW,
    });
    expect(gate.report).toContain('## 金标准回归门禁报告');
    expect(gate.report).toContain('**BLOCK**');
    expect(gate.report).toContain('P0 失败（医疗安全红线）');
    expect(gate.report).toContain('未观测用例按失败计');
  });

  it('空数据集不误判为绿灯（0 用例准确率为 null，且要求先登记基线）', () => {
    const gate = runGoldenGate({ cases: [], observations: [], baseline: null, now: NOW });
    expect(gate.result.total).toBe(0);
    expect(gate.result.accuracy).toBeNull();
    expect(gate.reasons).toContain('BASELINE_ABSENT');
    expect(gate.exitCode).toBe(0);
  });
});
