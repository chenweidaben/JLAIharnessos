/**
 * scripts/ci/golden-gate.ts — 金标准回归门禁 CLI（升级蓝图 S6/S8）
 *
 * 用法（Bun 运行，TS 直跑；不依赖 Node 转译）：
 *   bun run scripts/ci/golden-gate.ts \
 *     --dataset evals/golden/clinic-gate-v1.dataset.jsonl \
 *     --observations evals/golden/clinic-gate-v1.observations.jsonl \
 *     --baseline evals/golden/clinic-gate-v1.baseline.json
 *
 * 首次建立基线（人工复核后执行一次，输出基线入库）：
 *   bun run scripts/ci/golden-gate.ts --dataset ... --observations ... \
 *     --update-baseline --note "2026-12-11 药事/质控/院感专家复核"
 *
 * 退出码：0 PASS/WARN（不阻断）；1 BLOCK（P0 失败 / 数据漂移 / 准确率回退）；2 输入非法。
 *
 * 设计约束：
 *   - BLOCK 状态下拒绝写基线，避免把红灯固化为「新常态」；
 *   - 报告与基线均为确定性输出（时间由 --now 注入），便于回归 diff；
 *   - 不打印任何患者数据：数据集本身只含场景描述与制度名。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司。Apache-2.0。
 */
import fs from 'node:fs';
import path from 'node:path';

import {
  buildBaseline,
  datasetFingerprint,
  type GoldenBaseline,
  parseBaseline,
  parseGoldenCases,
  parseGoldenObservations,
  runGoldenGate,
  serializeBaseline,
  verifyObservationCoverage,
} from '../../src/bff/agents/goldenGate.js';

interface Args {
  dataset: string;
  observations: string;
  baseline: string | null;
  updateBaseline: boolean;
  note: string | undefined;
  out: string | null;
  maxRegression: number | undefined;
  now: string;
}

function parseArgs(argv: string[]): Args {
  const map = new Map<string, string>();
  const flags = new Set<string>();
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      flags.add(key);
    } else {
      map.set(key, next);
      i += 1;
    }
  }

  const dataset = map.get('dataset');
  const observations = map.get('observations');
  if (!dataset || !observations) {
    throw new UsageError('必须提供 --dataset 与 --observations');
  }
  const maxRegressionRaw = map.get('max-regression');
  const maxRegression = maxRegressionRaw === undefined ? undefined : Number(maxRegressionRaw);

  return {
    dataset,
    observations,
    baseline: map.get('baseline') ?? null,
    updateBaseline: flags.has('update-baseline'),
    note: map.get('note'),
    out: map.get('out') ?? null,
    maxRegression,
    now: map.get('now') ?? new Date().toISOString(),
  };
}

class UsageError extends Error {}

function readText(file: string): string {
  const abs = path.resolve(process.cwd(), file);
  if (!fs.existsSync(abs)) throw new UsageError(`文件不存在：${file}`);
  return fs.readFileSync(abs, 'utf8');
}

function main(): number {
  let args: Args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[golden-gate] 用法错误：${message}`);
    console.error('用法：bun run scripts/ci/golden-gate.ts --dataset <jsonl> --observations <jsonl> [--baseline <json>] [--update-baseline] [--note <说明>] [--out <md>]');
    return 2;
  }

  let datasetRaw: string;
  let obsRaw: string;
  let baselineRaw: string | null = null;
  try {
    datasetRaw = readText(args.dataset);
    obsRaw = readText(args.observations);
    if (args.baseline) {
      const baselineAbs = path.resolve(process.cwd(), args.baseline);
      if (fs.existsSync(baselineAbs)) baselineRaw = fs.readFileSync(baselineAbs, 'utf8');
      else if (!args.updateBaseline) throw new UsageError(`基线文件不存在：${args.baseline}（首次建立基线请加 --update-baseline）`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[golden-gate] 读取失败：${message}`);
    return 2;
  }

  const casesParse = parseGoldenCases(datasetRaw);
  const obsParse = parseGoldenObservations(obsRaw);
  const inputErrors = [...casesParse.errors, ...obsParse.errors];

  if (inputErrors.length > 0) {
    console.error(`[golden-gate] 输入结构非法：共 ${inputErrors.length} 处`);
    for (const err of inputErrors.slice(0, 20)) {
      console.error(`  - ${err.code} @line ${err.lineNo ?? '-'} ${err.caseId ?? ''} ${err.detail}`);
    }
    return 2;
  }
  const coverageErrors = verifyObservationCoverage(casesParse.items, obsParse.items);
  if (coverageErrors.length > 0) {
    console.error('[golden-gate] 观测引用了不存在的用例：');
    for (const err of coverageErrors) console.error(`  - ${err.code} ${err.caseId ?? ''} ${err.detail}`);
    return 2;
  }

  let baseline: GoldenBaseline | null = null;
  if (baselineRaw !== null) {
    const parsed = parseBaseline(baselineRaw);
    if (parsed.error) {
      console.error(`[golden-gate] 基线文件非法：${parsed.error}`);
      return 2;
    }
    baseline = parsed.baseline;
  }

  const gate = runGoldenGate({
    cases: casesParse.items,
    observations: obsParse.items,
    baseline,
    maxRegression: args.maxRegression,
    now: args.now,
    datasetRef: path.basename(args.dataset),
  });

  console.log(gate.report);

  if (args.out) {
    const outAbs = path.resolve(process.cwd(), args.out);
    fs.mkdirSync(path.dirname(outAbs), { recursive: true });
    fs.writeFileSync(outAbs, `${gate.report}\n`, 'utf8');
    console.log(`\n[golden-gate] 报告已写入 ${args.out}`);
  }

  if (args.updateBaseline) {
    if (gate.level === 'BLOCK') {
      console.error('[golden-gate] 拒绝写基线：当前门禁为 BLOCK，先把红灯修绿再更新基线。');
      return 1;
    }
    const fingerprint = datasetFingerprint(casesParse.items);
    const next = buildBaseline(gate.result, fingerprint, args.now, args.note);
    const target = args.baseline ?? 'evals/golden/clinic-gate-v1.baseline.json';
    const targetAbs = path.resolve(process.cwd(), target);
    fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
    fs.writeFileSync(targetAbs, serializeBaseline(next), 'utf8');
    console.log(`[golden-gate] 基线已写入 ${target}（accuracy=${next.accuracy === null ? '—' : (next.accuracy * 100).toFixed(1) + '%'}，用例 ${next.total}）`);
  }

  console.log(`\n[golden-gate] 结论 ${gate.level}，exit=${gate.exitCode}`);
  return gate.exitCode;
}

process.exit(main());
