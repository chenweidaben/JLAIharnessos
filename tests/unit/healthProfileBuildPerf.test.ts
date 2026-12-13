/**
 * S31-C2 画像构建性能回归：`buildHealthProfile` P50/P95 与基线比对
 *
 * 策略（用户口径：基准在 CI 可跳过，本地必须可复现）：
 *  - 结构类断言（规模 / 确定性 / 基线文件形态 / 阈值依据）**任何环境都跑**；
 *  - 计时类断言在 `CI=1`/`CI=true` 时 skip（共享 CI 机器性能不可控，判红只会变成噪声），
 *    本地与每小时巡检默认执行。
 *
 * 阈值：`max(基线 × 3, 基线 + 1ms)`，依据写在 `reports/perf/health-profile-build-baseline.md`。
 * 禁止为了过用例放宽阈值/改基线数值——那等于删掉守护。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, it } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { buildHealthProfile } from '../../src/bff/agents/healthProfile';
import { RICH_AS_OF, RICH_BUNDLE } from '../../tests/fixtures/healthProfileRichBundle';
import {
  assertBaselineFileShape,
  assertBaselinePlatform,
  BASELINE_PATH,
  BASELINE_SCHEMA_KEYS,
  BENCH_ROUNDS,
  buildSyntheticBundle,
  currentPlatform,
  percentile,
  PLATFORM_FIELDS,
  regressionLimit,
  REGRESSION_FACTOR,
  REGRESSION_MIN_SLACK_MS,
  runBench,
  SYNTHETIC_SCALE,
  type BaselineFile,
} from '../../scripts/perf/healthProfileBuildBench';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const BASELINE = JSON.parse(readFileSync(join(REPO_ROOT, BASELINE_PATH), 'utf8')) as BaselineFile;
const BASIS_DOC = 'reports/perf/health-profile-build-baseline.md';
const PERF_SKIP = process.env.CI === '1' || process.env.CI === 'true';
const AS_OF = '2026-12-13T10:00:00.000Z';

function bundleOf(): Record<string, unknown> {
  return buildSyntheticBundle();
}

function countByType(bundle: Record<string, unknown>): Record<string, number> {
  const counts: Record<string, number> = {};
  const entries = Array.isArray(bundle.entry) ? bundle.entry : [];
  for (const entry of entries) {
    const resource = (entry as { resource?: Record<string, unknown> }).resource;
    const type = typeof resource?.resourceType === 'string' ? resource.resourceType : '(none)';
    counts[type] = (counts[type] ?? 0) + 1;
  }
  return counts;
}

describe('S31-C2 画像构建基准 · 输入形状与阈值依据（任何环境都跑）', () => {
  it('合成大包规模逐字等于口径：500 Observation / 100 Condition / 50 MedicationStatement', () => {
    const counts = countByType(bundleOf());
    expect(SYNTHETIC_SCALE).toEqual({ observations: 500, conditions: 100, medications: 50 });
    expect(counts.Observation).toBe(500);
    expect(counts.Condition).toBe(100);
    expect(counts.MedicationStatement).toBe(50);
    expect(counts.Patient).toBe(1);
    expect((bundleOf().entry as unknown[]).length).toBe(651);
  });

  it('合成包逐字可复现（两次构造完全一致，基准才是「同一工作量」）', () => {
    expect(JSON.stringify(bundleOf())).toBe(JSON.stringify(bundleOf()));
  });

  it('构建结果确定性：同一合成包两次构建逐字相等（不允许靠少算条目换速度）', () => {
    const snapshot = buildHealthProfile(bundleOf(), { asOf: AS_OF });
    expect(JSON.stringify(buildHealthProfile(bundleOf(), { asOf: AS_OF }))).toBe(JSON.stringify(snapshot));
    // 500 条 Observation 确实被吃掉：labs 非空（规模被静默截断时这里会先红）
    expect(snapshot.labs.length).toBeGreaterThan(0);
    expect(snapshot.diagnoses.length).toBeGreaterThan(0);
    expect(snapshot.medications.length).toBeGreaterThan(0);
    expect(snapshot.asOf).toBe(AS_OF);
  });

  it('基线文件形态：版本 / 双数据集 P50·P95 正数 / 阈值倍数与宽限与代码常量一致', () => {
    expect(existsSync(join(REPO_ROOT, BASELINE_PATH))).toBe(true);
    expect(BASELINE.version).toBe('s31-v1');
    expect(BASELINE.datasets.frozen.entries).toBe((RICH_BUNDLE.entry as readonly unknown[]).length);
    expect(BASELINE.datasets.synthetic.entries).toBe(651);
    for (const key of ['frozen', 'synthetic'] as const) {
      expect(BASELINE.datasets[key].p50ms).toBeGreaterThan(0);
      expect(BASELINE.datasets[key].p95ms).toBeGreaterThanOrEqual(BASELINE.datasets[key].p50ms);
      expect(BASELINE.datasets[key].rounds).toBe(BENCH_ROUNDS.measure);
    }
    expect(BASELINE.rounds).toEqual(BENCH_ROUNDS);
    expect(BASELINE.scale).toEqual(SYNTHETIC_SCALE);
    expect(BASELINE.regression.factor).toBe(REGRESSION_FACTOR);
    expect(BASELINE.regression.minSlackMs).toBe(REGRESSION_MIN_SLACK_MS);
  });

  it('阈值依据落盘且写清「为什么是 3×」与「不得为过测试放宽」', () => {
    const doc = readFileSync(join(REPO_ROOT, BASIS_DOC), 'utf8');
    expect(BASELINE.thresholdBasis).toContain('3×');
    expect(doc).toContain('允许上限 = `max(基线 × 3, 基线 + 1ms)`');
    expect(doc).toContain('不得为过测试放宽');
    expect(doc).toContain('CI=1');
    expect(doc).toContain('r43 冻结富 Bundle');
    expect(doc).toContain('500 Observation + 100 Condition + 50 MedicationStatement');
  });

  it('最近秩百分位：边界取值不插值（样本 1..10 → P50=5、P95=10）', () => {
    const samples = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(percentile(samples, 50)).toBe(5);
    expect(percentile(samples, 95)).toBe(10);
    expect(percentile([], 50)).toBe(0);
    expect(regressionLimit(0.1, 3, 1)).toBe(1.1);
    expect(regressionLimit(4, 3, 1)).toBe(12);
  });
});

describe('S32-C2 基线平台维度与 schema 棘轮（任何环境都跑）', () => {
  it('基线自带 platform 全部字段与 capturedAt，且通过 schema 棘轮', () => {
    expect(Object.keys(BASELINE).sort()).toEqual([...BASELINE_SCHEMA_KEYS].sort());
    for (const field of PLATFORM_FIELDS) expect(field in BASELINE.platform).toBe(true);
    expect(BASELINE.platform.os).toBe('win32');
    expect(BASELINE.platform.arch).toBe('x64');
    expect(BASELINE.platform.bunVersion).toMatch(/^\d+\.\d+\.\d+/);
    expect(BASELINE.platform.cpuCount).toBeGreaterThan(0);
    expect(BASELINE.capturedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(Number.isNaN(Date.parse(BASELINE.capturedAt))).toBe(false);
    expect(() => assertBaselineFileShape(BASELINE)).not.toThrow();
  });

  it('schema 棘轮是确定性反证：缺平台字段 / 多键 / 坏 capturedAt / 阈值常量不一致都必抛', () => {
    const clone = (): Record<string, unknown> => JSON.parse(JSON.stringify(BASELINE)) as Record<string, unknown>;

    const missingField = clone();
    delete (missingField.platform as Record<string, unknown>).bunVersion;
    expect(() => assertBaselineFileShape(missingField)).toThrow(/platform\.bunVersion 缺失/);

    const extraKey = clone();
    extraKey.machine = { platform: 'win32' };
    expect(() => assertBaselineFileShape(extraKey)).toThrow(/顶层键漂移/);

    const badCaptured = clone();
    badCaptured.capturedAt = '2026-12-13 15:12:52';
    expect(() => assertBaselineFileShape(badCaptured)).toThrow(/capturedAt/);

    const weakened = clone();
    (weakened.regression as Record<string, unknown>).factor = 10;
    expect(() => assertBaselineFileShape(weakened)).toThrow(/regression\.factor/);

    const thinBasis = clone();
    thinBasis.thresholdBasis = '';
    expect(() => assertBaselineFileShape(thinBasis)).toThrow(/thresholdBasis/);

    expect(() => assertBaselineFileShape(null)).toThrow(/不是 JSON 对象/);
  });

  it('跨平台护栏：os/arch 不同即拒绝套用基线（Windows 数字不得判 Linux）', () => {
    expect(() => assertBaselinePlatform(BASELINE, { os: 'win32', arch: 'x64' })).not.toThrow();
    expect(() => assertBaselinePlatform(BASELINE, { os: 'linux', arch: 'x64' })).toThrow(/跨平台不可直接套用/);
    expect(() => assertBaselinePlatform(BASELINE, { os: 'win32', arch: 'arm64' })).toThrow(/跨平台不可直接套用/);
    expect(() => assertBaselinePlatform(BASELINE, { os: 'linux', arch: 'arm64' })).toThrow(/重新执行 --write/);
  });

  it('采集侧元数据齐全：runBench 也带 platform/capturedAt（写基线前即可校验）', () => {
    const report = runBench('tests/unit/healthProfileBuildPerf.test.ts');
    expect(report.capturedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(Number.isNaN(Date.parse(report.capturedAt))).toBe(false);
    expect(report.platform).toEqual(currentPlatform());
    for (const field of PLATFORM_FIELDS) expect(field in report.platform).toBe(true);
  });

  it('CI 跳过计时 ≠ 阈值失效：阈值常量、规则与依据文档在 CI 同样硬断言', () => {
    // 说明：CI=1 时跳过的是「本机毫秒数测量」，不是「阈值本身」。
    // 这一组断言在任何环境都跑；若有人为了让 CI 变绿去放宽倍数/宽限，这里先红。
    expect(REGRESSION_FACTOR).toBe(3);
    expect(REGRESSION_MIN_SLACK_MS).toBe(1);
    expect(BASELINE.regression.factor).toBe(REGRESSION_FACTOR);
    expect(BASELINE.regression.minSlackMs).toBe(REGRESSION_MIN_SLACK_MS);
    const limit50ms = regressionLimit(BASELINE.datasets.synthetic.p50ms, REGRESSION_FACTOR, REGRESSION_MIN_SLACK_MS);
    const limit95ms = regressionLimit(BASELINE.datasets.synthetic.p95ms, REGRESSION_FACTOR, REGRESSION_MIN_SLACK_MS);
    // 阈值必须是「严格大于基线」的有限值：若被改成 1× 且宽限 0，则等于基线本身，失去守护
    expect(limit50ms).toBeGreaterThan(BASELINE.datasets.synthetic.p50ms);
    expect(limit95ms).toBeGreaterThan(BASELINE.datasets.synthetic.p95ms);
    const doc = readFileSync(join(REPO_ROOT, BASIS_DOC), 'utf8');
    expect(doc).toContain('Linux');
    expect(doc).toContain('--write');
    expect(doc).toContain(`capturedAt`);
  });
});

(PERF_SKIP ? describe.skip : describe)('S31-C2 画像构建基准 · 计时回归（本地默认执行，CI 可跳过）', () => {
  it('P50/P95 未超过 max(基线×3, 基线+1ms)', () => {
    const report = runBench('tests/unit/healthProfileBuildPerf.test.ts');
    const problems: string[] = [];
    for (const key of ['frozen', 'synthetic'] as const) {
      const now = report.datasets[key];
      const base = BASELINE.datasets[key];
      for (const metric of ['p50ms', 'p95ms'] as const) {
        const limit = regressionLimit(base[metric], BASELINE.regression.factor, BASELINE.regression.minSlackMs);
        if (now[metric] > limit) {
          problems.push(`${key}.${metric}=${now[metric]}ms > ${limit}ms（基线 ${base[metric]}ms）`);
        }
      }
      // 规模必须与基线一致，否则「变快」可能是工作量变了而不是代码变快
      expect(now.entries).toBe(base.entries);
    }
    expect(problems).toEqual([]);
    void RICH_AS_OF;
  });
});
