/**
 * 简报 ↔ 门禁摘要一致性门禁（S47-C3）
 *
 * 防的就是那类自欺：「简报写全绿、门禁其实没跑」或「简报数字是手抄的旧值」。
 *
 * 规则（任一不符 exit=1，并打印 reason 码）：
 *  1) 简报里必须有 `<!-- gate-summary:begin/end -->` 区块（没有 = 没引用摘要）；
 *  2) 区块必须**逐字等于**所引用摘要的渲染结果（改一个字都算 stale）；
 *  3) 区块引用的摘要必须是 `reports/gate-runs/` 里**最新**的一份（不许拿旧绿的摘要充数）；
 *  4) 摘要自身必须过 `validateGateSummary`（伪造 exit 码/状态不一致的红灯在源头就拦住）；
 *  5) 区块外不许出现手抄的门禁数字（`第 N 条…exit=0` 之类），也不许在摘要为红时写「全 PASS / 全绿」。
 *
 * 用法：
 *   bun run scripts/ci/gateSummaryReportCheck.ts --check --latest [--report=<path>]
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import {
  extractGateSummaryBlock,
  GATE_SUMMARY_PROBLEM_CODES,
  renderGateSummaryBlock,
  validateGateSummary,
  type GateSummary,
} from './gateSummary';

const REPO_ROOT = resolve(process.cwd());
const GATE_RUNS_DIR = join(REPO_ROOT, 'reports', 'gate-runs');
const PATROL_DIR = join(REPO_ROOT, 'reports', 'patrol');

export const GATE_REPORT_PROBLEM_CODES = [
  'REPORT_MISSING',
  'REPORT_BLOCK_MISSING',
  'REPORT_SUMMARY_REF_MISSING',
  'REPORT_SUMMARY_NOT_FOUND',
  'REPORT_SUMMARY_NOT_LATEST',
  'REPORT_SUMMARY_INVALID',
  'REPORT_BLOCK_STALE',
  'REPORT_HAND_COPIED_NUMBERS',
  'REPORT_STEP_COUNT_HARDCODED',
  'REPORT_CLAIM_CONTRADICTS_RED',
  'NO_SUMMARY',
  'NO_PATROL_REPORT',
] as const;

export interface ReportCheckProblem {
  code: string;
  message: string;
}

export interface ReportCheckResult {
  ok: boolean;
  problems: ReportCheckProblem[];
  facts: { reportPath: string | null; summaryPath: string | null; linesCompared: number };
}

/** 按文件名倒序取最新摘要（文件名带 timestamp，字典序即时间序） */
export function latestSummaryPath(dir: string = GATE_RUNS_DIR): string | null {
  if (!existsSync(dir)) return null;
  const names = readdirSync(dir)
    .filter((name) => name.startsWith('gate-all-') && name.endsWith('.json'))
    .sort();
  return names.length > 0 ? join(dir, names[names.length - 1]) : null;
}

/** 按文件名倒序取最新简报 */
export function latestPatrolReport(dir: string = PATROL_DIR): string | null {
  if (!existsSync(dir)) return null;
  const names = readdirSync(dir)
    .filter((name) => name.startsWith('patrol-') && name.endsWith('.md'))
    .sort();
  return names.length > 0 ? join(dir, names[names.length - 1]) : null;
}

const SUMMARY_REF_RE = /摘要：`([^`]+)`/;
const HAND_COPIED_RE = /\|\s*(?:第\s*\d+\s*条|gate-\d+)\s*\|[^|\n]*\|[^\n]*exit\s*=\s*0/i;
/**
 * r76 / S57-C1：正文里手写的"步数/条数"一律红。
 * 允许的说法是"步数口径见摘要区块首行"，数字只许出现在区块里（单一派生处）。
 */
const STEP_COUNT_HARDCODE_RE = /(?:steps\s*=\s*\d+)|(?:\d+\s*步)/;
const ALL_GREEN_RE = /全\s*PASS|全部\s*PASS|全绿|门禁全绿/;

function firstDifference(expected: string, actual: string): string {
  const expectedLines = expected.split('\n');
  const actualLines = actual.split('\n');
  const limit = Math.max(expectedLines.length, actualLines.length);
  for (let i = 0; i < limit; i += 1) {
    const left = expectedLines[i];
    const right = actualLines[i];
    if (left === right) continue;
    return `第 ${i + 1} 行不同：期望「${left ?? '<缺行>'}」实际「${right ?? '<缺行>'}」`;
  }
  return '内容相同（长度一致但字节不同，疑似不可见字符）';
}

export interface CheckReportOptions {
  reportPath?: string | null;
  summaryPath?: string | null;
  repoRoot?: string;
}

export function checkReportAgainstSummary(options: CheckReportOptions = {}): ReportCheckResult {
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const problems: ReportCheckProblem[] = [];

  const latestPath = latestSummaryPath(join(repoRoot, 'reports', 'gate-runs'));
  const summaryPath = options.summaryPath ? resolve(repoRoot, options.summaryPath) : latestPath;
  const reportPath = options.reportPath ? resolve(repoRoot, options.reportPath) : latestPatrolReport(join(repoRoot, 'reports', 'patrol'));

  const facts = {
    reportPath: reportPath ? relative(repoRoot, reportPath) : null,
    summaryPath: summaryPath ? relative(repoRoot, summaryPath) : null,
    linesCompared: 0,
  };

  if (!summaryPath) {
    problems.push({ code: 'NO_SUMMARY', message: 'reports/gate-runs/ 下没有 gate-all-*.json（门禁根本没跑过）' });
    return { ok: false, problems, facts };
  }
  if (!existsSync(summaryPath)) {
    problems.push({ code: 'REPORT_SUMMARY_NOT_FOUND', message: `摘要不存在：${facts.summaryPath}` });
    return { ok: false, problems, facts };
  }
  if (!reportPath || !existsSync(reportPath)) {
    problems.push({
      code: 'REPORT_MISSING',
      message: `简报不存在：${facts.reportPath ?? '（reports/patrol 下没有 patrol-*.md）'}`,
    });
    return { ok: false, problems, facts };
  }

  const summary = JSON.parse(readFileSync(summaryPath, 'utf8')) as GateSummary;
  const validation = validateGateSummary(summary);
  if (!validation.ok) {
    for (const problem of validation.problems) {
      problems.push({ code: 'REPORT_SUMMARY_INVALID', message: `${problem.code}：${problem.message}` });
    }
  }

  const reportText = readFileSync(reportPath, 'utf8');
  const region = extractGateSummaryBlock(reportText);
  if (!region) {
    problems.push({
      code: 'REPORT_BLOCK_MISSING',
      message: '简报里没有 gate-summary 区块（禁止手抄门禁数字，必须由 gate:all 渲染写入）',
    });
    return { ok: false, problems, facts };
  }

  const refMatch = SUMMARY_REF_RE.exec(region.block);
  if (!refMatch) {
    problems.push({ code: 'REPORT_SUMMARY_REF_MISSING', message: '摘要区块里没有「摘要：`<路径>`」引用行' });
  } else {
    const referenced = refMatch[1];
    const summaryRel = relative(repoRoot, summaryPath).split('\\').join('/');
    if (referenced.split('\\').join('/') !== summaryRel) {
      problems.push({
        code: 'REPORT_SUMMARY_NOT_LATEST',
        message: `区块引用的摘要是 ${referenced}，但最新摘要是 ${summaryRel}（不许拿旧摘要充数）`,
      });
    }
  }

  const expected = renderGateSummaryBlock(summary, relative(repoRoot, summaryPath).split('\\').join('/'));
  facts.linesCompared = expected.split('\n').length;
  if (region.block !== expected) {
    problems.push({ code: 'REPORT_BLOCK_STALE', message: `区块与摘要渲染不一致：${firstDifference(expected, region.block)}` });
  }

  if (HAND_COPIED_RE.test(region.outside)) {
    problems.push({
      code: 'REPORT_HAND_COPIED_NUMBERS',
      message: '区块外出现手抄的门禁数字（形如「第 N 条…exit=0」），数字只许来自摘要区块',
    });
  }
  if (STEP_COUNT_HARDCODE_RE.test(region.outside)) {
    const hit = STEP_COUNT_HARDCODE_RE.exec(region.outside)?.[0] ?? '';
    problems.push({
      code: 'REPORT_STEP_COUNT_HARDCODED',
      message: `区块外出现手写的步数（命中「${hit}」）：步数只许由摘要区块的口径行渲染（单一派生处），正文请改成"见摘要区块步数口径行"`,
    });
  }
  if (!summary.ok && ALL_GREEN_RE.test(region.outside)) {
    problems.push({ code: 'REPORT_CLAIM_CONTRADICTS_RED', message: '摘要为 FAIL，简报却在区块外宣称全 PASS/全绿' });
  }

  return { ok: problems.length === 0, problems, facts };
}

function main(): void {
  const argv = process.argv.slice(2);
  const reportArg = argv.find((arg) => arg.startsWith('--report='));
  const summaryArg = argv.find((arg) => arg.startsWith('--summary='));
  const wantLatest = argv.includes('--latest');
  const wantCheck = argv.includes('--check');

  if (!wantCheck) {
    console.error('[gate-report] 只支持 --check（可选 --latest / --report=<path> / --summary=<path>）');
    process.exit(2);
  }
  void wantLatest;

  const result = checkReportAgainstSummary({
    reportPath: reportArg ? reportArg.slice('--report='.length) : null,
    summaryPath: summaryArg ? summaryArg.slice('--summary='.length) : null,
  });

  console.log(
    `[gate-report] 简报=${result.facts.reportPath ?? 'n/a'}｜摘要=${result.facts.summaryPath ?? 'n/a'}｜比对 ${result.facts.linesCompared} 行`,
  );
  if (!result.ok) {
    for (const problem of result.problems) console.error(`[gate-report] FAIL ${problem.code}：${problem.message}`);
    process.exit(1);
  }
  console.log('[gate-report] PASS：简报区块与最新摘要逐字一致（数字无手抄）');
}

if (import.meta.main) main();

/** 供单测引用：problem code 全集（防漏登记） */
export const ALL_PROBLEM_CODES = [...GATE_SUMMARY_PROBLEM_CODES, ...GATE_REPORT_PROBLEM_CODES] as const;
