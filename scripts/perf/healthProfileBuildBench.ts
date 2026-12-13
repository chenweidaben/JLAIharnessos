/**
 * S31-C2 画像构建微基准：`buildHealthProfile` 的 P50/P95 基线与回归阈值
 *
 * 为什么：`buildHealthProfile` 是纯函数（无 IO、无时钟），是画像域唯一「吃 CPU」的环节。
 * 真实数据源一旦接上，单患者整包可能到数百条 Observation —— 构建耗时如果悄悄翻十倍，
 * 接口会从「毫秒级」变成「秒级」。所以先冻结两个固定输入（不连库、不含真实患者数据）：
 *
 *  1) `frozen`    —— `tests/fixtures/healthProfileRichBundle.ts` 的 r43 冻结富 Bundle（小包）；
 *  2) `synthetic` —— 500 Observation / 100 Condition / 50 MedicationStatement 的合成大包
 *                    （真实数据量的保守上界，对应「一次 $everything 取回整包」的最坏形状）。
 *
 * 用法：
 *   bun run scripts/perf/healthProfileBuildBench.ts            # 只打印本机实测（不写文件）
 *   bun run scripts/perf/healthProfileBuildBench.ts --write    # 写入基线文件（仅在确认本机为基线机时）
 *   bun run scripts/perf/healthProfileBuildBench.ts --assert   # 与既有基线比对，超阈值则退出码非 0
 *
 * 回归阈值与依据写在 `reports/perf/health-profile-build-baseline.md`（阈值变动必须改依据）。
 *
 * CI 可跳过（`tests/unit/healthProfileBuildPerf.test.ts` 在 `CI=1` 时 skip），本地必须可复现。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { cpus, platform, release } from 'node:os';
import path from 'node:path';

import { buildHealthProfile } from '../../src/bff/agents/healthProfile.js';
import { RICH_AS_OF, RICH_BUNDLE } from '../../tests/fixtures/healthProfileRichBundle.js';

export const BASELINE_PATH = 'reports/perf/health-profile-build-baseline.json';
export const BASELINE_VERSION = 's31-v1';

/** 合成大包规模（与 S31 口径逐字一致：500 Observation / 100 Condition / 50 MedicationStatement） */
export const SYNTHETIC_SCALE = { observations: 500, conditions: 100, medications: 50 } as const;

/** 回归阈值倍数：实测 P50/P95 超过基线 × 该倍数即失败（依据见 baseline md） */
export const REGRESSION_FACTOR = 3;

/**
 * 亚毫秒工作量（frozen 富包）的绝对宽限：0.1ms 级基线上 3× 只有 0.2ms，
 * 光是调度抖动就能越线；阈值取 `max(基线 × 倍数, 基线 + 1ms)`，只对「数量级回归」报警。
 */
export const REGRESSION_MIN_SLACK_MS = 1;

/** 计算某指标的允许上限（CLI 与单测共用同一函数，避免两处各算一遍） */
export function regressionLimit(baseMs: number, factor: number, minSlackMs: number): number {
  return Number(Math.max(baseMs * factor, baseMs + minSlackMs).toFixed(3));
}

/** 预热与测量轮数（取固定轮数而非固定时长，保证不同机器上「同一工作量」可比） */
export const BENCH_ROUNDS = { warmup: 8, measure: 60 } as const;

const LAB_CODES = ['2339-0', '4548-4', '2160-0', '718-7', '2951-2'] as const;
const CONDITION_CODES = ['E11.9', 'I10', 'N18.3', 'J44.9', 'E78.5'] as const;
const MEDICATION_CODES = ['860975', '197361', '310798', '314076'] as const;

type FhirEntryLike = { resource: Record<string, unknown> };

/** 合成大包（纯构造，固定种子式循环 → 每次生成逐字相同，保证基准可复现） */
export function buildSyntheticBundle(): Record<string, unknown> {
  const entries: FhirEntryLike[] = [
    {
      resource: {
        resourceType: 'Patient',
        id: 'p-bench',
        birthDate: '1968-03-12',
        gender: 'female',
        name: [{ text: '基准用例' }],
        identifier: [{ system: 'urn:jln:pid', value: 'bench-0001' }],
      },
    },
  ];
  for (let i = 0; i < SYNTHETIC_SCALE.observations; i += 1) {
    const code = LAB_CODES[i % LAB_CODES.length];
    entries.push({
      resource: {
        resourceType: 'Observation',
        id: `obs-${i}`,
        category: [{ coding: [{ code: 'laboratory' }] }],
        code: { coding: [{ system: 'http://loinc.org', code, display: `检验 ${code}` }] },
        valueQuantity: { value: 4 + (i % 60) / 10, unit: i % 3 === 0 ? 'mmol/L' : 'g/L' },
        effectiveDateTime: `2026-${String(1 + (i % 12)).padStart(2, '0')}-${String(1 + (i % 28)).padStart(2, '0')}T02:00:00.000Z`,
      },
    });
  }
  for (let i = 0; i < SYNTHETIC_SCALE.conditions; i += 1) {
    const code = CONDITION_CODES[i % CONDITION_CODES.length];
    entries.push({
      resource: {
        resourceType: 'Condition',
        id: `cond-${i}`,
        code: { coding: [{ system: 'http://hl7.org/fhir/sid/icd-10', code, display: `诊断 ${code}` }] },
        onsetDateTime: `20${String(10 + (i % 15)).padStart(2, '0')}-06-01`,
        clinicalStatus: { coding: [{ code: i % 4 === 0 ? 'resolved' : 'active' }] },
      },
    });
  }
  for (let i = 0; i < SYNTHETIC_SCALE.medications; i += 1) {
    const code = MEDICATION_CODES[i % MEDICATION_CODES.length];
    entries.push({
      resource: {
        resourceType: 'MedicationStatement',
        id: `med-${i}`,
        medicationCodeableConcept: {
          coding: [{ system: 'http://www.nlm.nih.gov/research/umls/rxnorm', code, display: `药品 ${code}` }],
        },
        status: i % 5 === 0 ? 'stopped' : 'active',
        effectiveDateTime: '2026-11-01T01:00:00.000Z',
      },
    });
  }
  return { resourceType: 'Bundle', type: 'collection', entry: entries };
}

/** 最近秩百分位（不插值：rounds 很小，插值反而掩盖抖动） */
export function percentile(samples: readonly number[], p: number): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(rank - 1, sorted.length - 1)];
}

export interface DatasetTiming {
  /** 输入规模（entry 数） */
  entries: number;
  rounds: number;
  p50ms: number;
  p95ms: number;
  minMs: number;
  maxMs: number;
}

function timeDataset(bundle: Record<string, unknown>, asOf: string): DatasetTiming {
  for (let i = 0; i < BENCH_ROUNDS.warmup; i += 1) buildHealthProfile(bundle, { asOf });
  const samples: number[] = [];
  for (let i = 0; i < BENCH_ROUNDS.measure; i += 1) {
    const start = performance.now();
    buildHealthProfile(bundle, { asOf });
    samples.push(performance.now() - start);
  }
  return {
    entries: Array.isArray(bundle.entry) ? bundle.entry.length : 0,
    rounds: BENCH_ROUNDS.measure,
    p50ms: Number(percentile(samples, 50).toFixed(3)),
    p95ms: Number(percentile(samples, 95).toFixed(3)),
    minMs: Number(Math.min(...samples).toFixed(3)),
    maxMs: Number(Math.max(...samples).toFixed(3)),
  };
}

export interface BenchReport {
  version: string;
  generatedAt: string;
  machine: { platform: string; release: string; cpuModel: string; cpuCount: number; runtime: string };
  runner: string;
  rounds: typeof BENCH_ROUNDS;
  scale: typeof SYNTHETIC_SCALE;
  datasets: { frozen: DatasetTiming; synthetic: DatasetTiming };
  regression: { factor: number; minSlackMs: number; rationaleFile: string };
}

export function runBench(hrtimeBudgetHint = ''): BenchReport {
  const cpuList = cpus();
  return {
    version: BASELINE_VERSION,
    generatedAt: new Date().toISOString(),
    machine: {
      platform: platform(),
      release: release(),
      cpuModel: cpuList[0]?.model ?? 'unknown',
      cpuCount: cpuList.length,
      runtime: `bun ${typeof Bun !== 'undefined' ? Bun.version : 'unknown'}`,
    },
    runner: hrtimeBudgetHint === '' ? 'scripts/perf/healthProfileBuildBench.ts' : hrtimeBudgetHint,
    rounds: BENCH_ROUNDS,
    scale: SYNTHETIC_SCALE,
    datasets: {
      frozen: timeDataset(RICH_BUNDLE, RICH_AS_OF),
      synthetic: timeDataset(buildSyntheticBundle(), '2026-12-13T10:00:00.000Z'),
    },
    regression: {
      factor: REGRESSION_FACTOR,
      minSlackMs: REGRESSION_MIN_SLACK_MS,
      rationaleFile: 'reports/perf/health-profile-build-baseline.md',
    },
  };
}

export interface BaselineFile extends BenchReport {
  /** 阈值依据（必须写清「为什么是这个倍数」，阈值变动必须改这里） */
  thresholdBasis: string;
}

export const THRESHOLD_BASIS =
  '取 3×：本机 JS 引擎 JIT 抖动、系统负载与不同机器单核性能差异通常在 2× 以内（同一输入、同一函数、无 IO），' +
  '而算法级回退（O(n²) 重排、逐条 JSON 深拷贝、正则回溯）实测通常是 5–10× 起。3× 既能容忍硬件差异，又能抓住数量级回归；' +
  '阈值只允许在「证明基线机本身变慢/变快」时按新实测调整，且必须同时更新本段依据。';

function main(argv: readonly string[]): number {
  const write = argv.includes('--write');
  const assertMode = argv.includes('--assert');
  const report = runBench();
  const frozen = report.datasets.frozen;
  const synthetic = report.datasets.synthetic;
  console.log(`[perf] frozen   p50=${frozen.p50ms}ms p95=${frozen.p95ms}ms entries=${frozen.entries} rounds=${frozen.rounds}`);
  console.log(`[perf] synthetic p50=${synthetic.p50ms}ms p95=${synthetic.p95ms}ms entries=${synthetic.entries} rounds=${synthetic.rounds}`);

  if (write) {
    const file: BaselineFile = { ...report, thresholdBasis: THRESHOLD_BASIS };
    const repoRoot = path.resolve(import.meta.dir, '..', '..');
    writeFileSync(path.join(repoRoot, BASELINE_PATH), `${JSON.stringify(file, null, 2)}\n`, 'utf8');
    console.log(`[perf] WROTE ${BASELINE_PATH}`);
  }

  if (assertMode) {
    const repoRoot = path.resolve(import.meta.dir, '..', '..');
    const baseline = JSON.parse(readFileSync(path.join(repoRoot, BASELINE_PATH), 'utf8')) as BaselineFile;
    const factor = baseline.regression.factor;
    const minSlack = baseline.regression.minSlackMs;
    const violations: string[] = [];
    for (const key of ['frozen', 'synthetic'] as const) {
      const now = report.datasets[key];
      const base = baseline.datasets[key];
      for (const metric of ['p50ms', 'p95ms'] as const) {
        const limit = regressionLimit(base[metric], factor, minSlack);
        if (now[metric] > limit) {
          violations.push(`${key}.${metric}=${now[metric]}ms 超过允许上限 ${limit}ms（基线 ${base[metric]}ms × ${factor}，宽限 ${minSlack}ms）`);
        }
      }
    }
    if (violations.length > 0) {
      for (const line of violations) console.error(`[perf] FAIL ${line}`);
      return 1;
    }
    console.log(`[perf] PASS 与基线比对（倍数 ${factor}×，基线 ${baseline.version}）`);
  }
  return 0;
}

if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2));
}


