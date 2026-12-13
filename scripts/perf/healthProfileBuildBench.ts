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
import { arch, cpus, platform, release } from 'node:os';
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

/**
 * 基线文件的平台维度（S32-C2）：计时数字只在「同 os/arch/CPU/运行时」之间可比。
 * 缺这几项时，Linux CI 或另一台机器会拿 Windows 开发机的毫秒数当基线，阈值既可能误红也可能放过。
 */
export interface PlatformInfo {
  /** `node:os` 的 platform()，如 win32 / linux */
  os: string;
  /** CPU 架构，如 x64 / arm64 */
  arch: string;
  /** CPU 型号（基线机第一颗核的 model） */
  cpuModel: string;
  cpuCount: number;
  /** 含版本号的运行时，如 `bun 1.2.0` */
  runtime: string;
  /** 仅版本号，供脚本比对 */
  bunVersion: string;
  /** 内核版本（Windows 上是 NT 版本号） */
  kernelRelease: string;
}

export interface BenchReport {
  version: string;
  /** 采集时刻（ISO-8601 UTC）；与 platform 一起构成「这份数字从哪台机器、什么时候来的」 */
  capturedAt: string;
  platform: PlatformInfo;
  runner: string;
  rounds: typeof BENCH_ROUNDS;
  scale: typeof SYNTHETIC_SCALE;
  datasets: { frozen: DatasetTiming; synthetic: DatasetTiming };
  regression: { factor: number; minSlackMs: number; rationaleFile: string };
}

/** 基线文件顶层键（schema 棘轮：多一键/少一键都视为格式漂移，必须同步改代码与文档） */
export const BASELINE_SCHEMA_KEYS = [
  'version',
  'capturedAt',
  'platform',
  'runner',
  'rounds',
  'scale',
  'datasets',
  'regression',
  'thresholdBasis',
] as const;

/** 平台维度必填字段（schema 棘轮：缺任一即失败，防止「半套元数据」混进来） */
export const PLATFORM_FIELDS = ['os', 'arch', 'cpuModel', 'cpuCount', 'runtime', 'bunVersion', 'kernelRelease'] as const;

export function currentPlatform(): PlatformInfo {
  const cpuList = cpus();
  const bunVersion = typeof Bun === 'undefined' ? 'unknown' : Bun.version;
  return {
    os: platform(),
    arch: arch(),
    cpuModel: cpuList[0]?.model ?? 'unknown',
    cpuCount: cpuList.length,
    runtime: `bun ${bunVersion}`,
    bunVersion,
    kernelRelease: release(),
  };
}

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertTiming(value: unknown, label: string, problems: string[]): void {
  if (!isRecord(value)) {
    problems.push(`${label} 不是对象`);
    return;
  }
  for (const metric of ['entries', 'rounds', 'p50ms', 'p95ms', 'minMs', 'maxMs'] as const) {
    const metricValue = value[metric];
    if (typeof metricValue !== 'number' || !Number.isFinite(metricValue)) problems.push(`${label}.${metric} 不是有限数字`);
  }
  if (typeof value.p50ms === 'number' && typeof value.p95ms === 'number' && value.p95ms < value.p50ms) {
    problems.push(`${label}.p95ms 小于 p50ms（百分位反了）`);
  }
}

/**
 * 基线文件 schema 棘轮（S32-C2）：键集合、平台字段、capturedAt 形态、数据集与阈值常量一致。
 * 抛错即失败；`--assert` 在比对阈值之前先过这一关，避免「格式漂了一半仍然安静比对」。
 */
export function assertBaselineFileShape(value: unknown): asserts value is BaselineFile {
  const problems: string[] = [];
  if (!isRecord(value)) throw new Error('[perf] 基线文件不是 JSON 对象');
  const actualKeys = Object.keys(value).sort();
  const expectedKeys = [...BASELINE_SCHEMA_KEYS].sort();
  if (actualKeys.join(',') !== expectedKeys.join(',')) {
    problems.push(`顶层键漂移：实际 [${actualKeys.join(', ')}]，期望 [${expectedKeys.join(', ')}]`);
  }

  if (value.version !== BASELINE_VERSION) problems.push(`version=${String(value.version)}，期望 ${BASELINE_VERSION}`);
  if (typeof value.capturedAt !== 'string' || !ISO_UTC.test(value.capturedAt)) {
    problems.push('capturedAt 必须是 ISO-8601 UTC（如 2026-12-13T15:12:52.678Z）');
  } else if (Number.isNaN(Date.parse(value.capturedAt))) {
    problems.push('capturedAt 不可解析');
  }

  if (!isRecord(value.platform)) {
    problems.push('platform 缺失或不是对象');
  } else {
    for (const field of PLATFORM_FIELDS) {
      if (!(field in value.platform)) problems.push(`platform.${field} 缺失`);
    }
    const p = value.platform;
    for (const field of ['os', 'arch', 'cpuModel', 'runtime', 'bunVersion', 'kernelRelease'] as const) {
      if (field in p && (typeof p[field] !== 'string' || String(p[field]).trim() === '')) problems.push(`platform.${field} 必须是非空字符串`);
    }
    if ('cpuCount' in p && (typeof p.cpuCount !== 'number' || !Number.isInteger(p.cpuCount) || p.cpuCount <= 0)) {
      problems.push('platform.cpuCount 必须是正整数');
    }
  }

  assertTiming(value.datasets === undefined ? undefined : (value.datasets as Record<string, unknown>).frozen, 'datasets.frozen', problems);
  assertTiming(value.datasets === undefined ? undefined : (value.datasets as Record<string, unknown>).synthetic, 'datasets.synthetic', problems);
  const syntheticEntries = (value.datasets as { synthetic?: { entries?: unknown } } | undefined)?.synthetic?.entries;
  if (syntheticEntries !== undefined && syntheticEntries !== SYNTHETIC_SCALE.observations + SYNTHETIC_SCALE.conditions + SYNTHETIC_SCALE.medications + 1) {
    problems.push(`datasets.synthetic.entries=${String(syntheticEntries)}，期望 651（500+100+50+1）`);
  }
  if (value.rounds === undefined || JSON.stringify(value.rounds) !== JSON.stringify(BENCH_ROUNDS)) {
    problems.push(`rounds 必须等于 ${JSON.stringify(BENCH_ROUNDS)}`);
  }
  if (value.scale === undefined || JSON.stringify(value.scale) !== JSON.stringify(SYNTHETIC_SCALE)) {
    problems.push(`scale 必须等于 ${JSON.stringify(SYNTHETIC_SCALE)}`);
  }

  if (!isRecord(value.regression)) {
    problems.push('regression 缺失或不是对象');
  } else {
    if (value.regression.factor !== REGRESSION_FACTOR) problems.push(`regression.factor 必须等于代码常量 ${REGRESSION_FACTOR}`);
    if (value.regression.minSlackMs !== REGRESSION_MIN_SLACK_MS) problems.push(`regression.minSlackMs 必须等于代码常量 ${REGRESSION_MIN_SLACK_MS}`);
    if (value.regression.rationaleFile !== 'reports/perf/health-profile-build-baseline.md') problems.push('regression.rationaleFile 指向的不是依据文档');
  }

  if (typeof value.thresholdBasis !== 'string' || value.thresholdBasis.trim() === '') problems.push('thresholdBasis 必须是非空字符串（阈值依据）');

  if (problems.length > 0) throw new Error(`[perf] 基线文件 schema 不合规：\n - ${problems.join('\n - ')}`);
}

/**
 * 跨平台护栏（S32-C2）：基线数字只在同 os/arch 之间可比。
 * Windows 开发机的毫秒数不能拿去判 Linux CI；需要新平台数字时在该平台 `--write` 重采并更新依据文档。
 */
export function assertBaselinePlatform(baseline: BaselineFile, current: Pick<PlatformInfo, 'os' | 'arch'> = currentPlatform()): void {
  const from = `${baseline.platform.os}/${baseline.platform.arch}`;
  const now = `${current.os}/${current.arch}`;
  if (from !== now) {
    throw new Error(
      `[perf] 基线平台 ${from} 与当前平台 ${now} 不同：跨平台不可直接套用（CPU/内存/运行时差异会让阈值失真），` +
        `请在该平台重新执行 --write 采集并同步更新 reports/perf/health-profile-build-baseline.md`,
    );
  }
}

export function runBench(hrtimeBudgetHint = ''): BenchReport {
  const platformInfo = currentPlatform();
  return {
    version: BASELINE_VERSION,
    capturedAt: new Date().toISOString(),
    platform: platformInfo,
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
    // 写之前先过 schema 棘轮：写出去的基线必须自带平台维度与采集时刻
    assertBaselineFileShape(file);
    const repoRoot = path.resolve(import.meta.dir, '..', '..');
    writeFileSync(path.join(repoRoot, BASELINE_PATH), `${JSON.stringify(file, null, 2)}\n`, 'utf8');
    console.log(`[perf] WROTE ${BASELINE_PATH}（platform=${file.platform.os}/${file.platform.arch}，capturedAt=${file.capturedAt}）`);
  }

  if (assertMode) {
    const repoRoot = path.resolve(import.meta.dir, '..', '..');
    const baseline = JSON.parse(readFileSync(path.join(repoRoot, BASELINE_PATH), 'utf8')) as unknown;
    assertBaselineFileShape(baseline);
    assertBaselinePlatform(baseline);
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


