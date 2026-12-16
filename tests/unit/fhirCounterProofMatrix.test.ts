/**
 * r79 / S60-C1：FHIR 验收尺子的**反证矩阵**（12 项判据的灵敏度与三态语义）
 *
 * 这个测试不看"参考网关是否全 PASS"（那是 --self-test 的事），只看：
 *  - 注入一条缺陷时**只有被点名的那一项改变**（其余 11 项仍 PASS）——证明判据是逐项咬住的；
 *  - 能力缺失落 `UNSUPPORTED`、**不许冒充 PASS**；
 *  - 非法 JSON / 坏 Bundle 落 `FAIL`，且执行器**不崩**（crash=null、进程正常返回）；
 *  - 全程只打 loopback，`externalRequests=0`。
 */
import { describe, expect, test } from 'bun:test';

import {
  CONFORMANCE_CHECK_IDS,
  COUNTER_PROOF_CASES,
  runCounterProofMatrix,
  type CounterProofMatrixReport,
} from '../../scripts/ci/fhir-gateway-conformance';

// 18 套 stub × 12 项只跑一次：本测试文件内复用同一份矩阵结果
let cached: Promise<CounterProofMatrixReport> | null = null;
function matrix(): Promise<CounterProofMatrixReport> {
  cached ??= runCounterProofMatrix();
  return cached;
}

describe('FHIR 反证矩阵', () => {

  test('18 个用例全部达标（含参考网关 12 项全 PASS）', async () => {
    const report = await matrix();
    expect(report.mode).toBe('counter-proof-matrix');
    expect(report.loopback).toBe(true);
    expect(report.externalRequests).toBe(0);
    expect(report.baselineAllPass).toBe(true);
    expect(report.summary.cases).toBe(COUNTER_PROOF_CASES.length);
    expect(report.summary.unsatisfied).toBe(0);
    expect(report.summary.failIsolated).toBe(true);
    expect(report.summary.unsupportedNotPass).toBe(true);
    expect(report.summary.malformedNoCrash).toBe(true);
  }, 120_000);

  test('每个用例都覆盖了 12 项（single-check 用例只跑目标项，其余不参与）', async () => {
    const report = await matrix();
    for (const entry of report.cases) {
      if (entry.id === 'u-content-type') {
        expect(Object.keys(entry.observed)).toEqual(['CONTENT_TYPE']);
        continue;
      }
      expect(Object.keys(entry.observed).sort()).toEqual([...CONFORMANCE_CHECK_IDS].sort());
    }
  }, 120_000);

  test('失败路径：注入的缺陷必须让目标项落 FAIL（不是 UNSUPPORTED、不是 PASS）', async () => {
    const report = await matrix();
    const failCases = report.cases.filter((entry) => entry.expected === 'FAIL' && entry.target !== null);
    expect(failCases.length).toBeGreaterThanOrEqual(12);
    for (const entry of failCases) {
      expect(entry.observed[entry.target!]).toBe('FAIL');
    }
  }, 120_000);

  test('能力缺失路径：必须落 UNSUPPORTED，且不得有任何一项被误判成 PASS', async () => {
    const report = await matrix();
    const unsupported = report.cases.filter((entry) => entry.expected === 'UNSUPPORTED');
    expect(unsupported.length).toBe(3);
    for (const entry of unsupported) {
      expect(entry.observed[entry.target!]).toBe('UNSUPPORTED');
      // 该用例里除目标项外的任何项都不得是"PASS 之外的静默通过"（affected 只允许目标项）
      expect(entry.affected).toEqual([entry.target!]);
    }
  }, 120_000);

  test('非法报文路径：坏 JSON / 坏 Bundle 判 FAIL 且执行器不崩', async () => {
    const report = await matrix();
    for (const id of ['m-json', 'm-entry']) {
      const entry = report.cases.find((candidate) => candidate.id === id);
      expect(entry).toBeDefined();
      expect(entry!.crash).toBeNull();
      expect(entry!.observed.BUNDLE_SHAPE).toBe('FAIL');
    }
  }, 120_000);

  test('隔离性样例：条件请求缺陷只动 CONDITIONAL_REQUEST', async () => {
    const report = await matrix();
    const etagCase = report.cases.find((entry) => entry.id === 'd-etag');
    expect(etagCase).toBeDefined();
    expect(etagCase!.affected).toEqual(['CONDITIONAL_REQUEST']);
  }, 120_000);
});
