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
  'REPORT_COUNT_UNTRACEABLE',
  'REPORT_TIME_UNTRACEABLE',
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
  facts: {
    reportPath: string | null;
    summaryPath: string | null;
    linesCompared: number;
    /** r77：本次用到的事实来源清单（简报正文引用的外部读数必须能指到这里之一） */
    factPaths?: readonly string[];
    /** r77：正文里被机检的"带单位数字主张"条数（0 条也算合规，只是没东西可核） */
    claimsChecked?: number;
  };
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

/**
 * r77 / S58-C3：把"人工写死数字"从步数扩到**全类计数**。
 *
 * 只认**带单位**的数字（耗时 / 文件 / 用例 / pass·blocked 条数），因为裸数字在正文里几乎无法与
 * 年份、gate 编号、sha、seq 区分（r76 就踩过 `C1 步` 被误判）。带单位后误判面小得多。
 */
export const COUNT_CLAIM_PATTERNS: readonly { readonly kind: 'duration' | 'count'; readonly re: RegExp; readonly unit: string }[] = [
  { kind: 'duration', re: /(\d+(?:\.\d+)?)\s*(?:毫秒|ms|秒|s(?![a-zA-Z]))/gu, unit: '耗时(秒)' },
  { kind: 'duration', re: /(\d+(?:\.\d+)?)\s*(?:分钟|分(?![钟])|min)/gu, unit: '耗时(分钟)' },
  { kind: 'count', re: /(\d+)\s*(?:个)?文件/gu, unit: '文件数' },
  { kind: 'count', re: /(\d+)\s*(?:个)?(?:测试用例|用例|单测用例)/gu, unit: '用例数' },
  { kind: 'count', re: /(\d+)\s*(?:条|项|次)/gu, unit: '条数' },
];

/** 时间声明：`HH:MMZ` / `HH:MM CST` —— 也必须能回溯（Z 归摘要起跑时刻，CST 归摘要或简报自声明定稿时刻） */
const TIME_TOKEN_RE = /(?<!\d)(\d{1,2}):(\d{2})(?::\d{2})?\s*(Z|CST)/gu;
/** 简报可以自声明"定稿时间"，但只许声明一次，且正文里的 CST 时间必须与它一致 */
const DECLARED_FINALIZED_RE = /定稿时间：`(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:[+-]\d{2}:\d{2}|Z))`/u;

export interface CountClaim {
  readonly kind: 'duration' | 'count' | 'time';
  readonly unit: string;
  readonly raw: string;
  readonly values: readonly string[];
  readonly snippet: string;
}

/** 从正文里抽"带单位的数字主张"（步数另由 STEP_COUNT_HARDCODE_RE 管） */
export function extractCountClaims(text: string): CountClaim[] {
  const claims: CountClaim[] = [];
  const lines = text.split('\n');
  for (const pattern of COUNT_CLAIM_PATTERNS) {
    for (const m of text.matchAll(pattern.re)) {
      const index = m.index ?? 0;
      // 「第 14 条」「第 3 项」是门禁编号，不是条数 —— 跳过
      const before = text.slice(Math.max(0, index - 4), index);
      if (/第\s{0,2}$/u.test(before)) continue;
      const value = m[1]!;
      claims.push({
        kind: pattern.kind,
        unit: pattern.unit,
        raw: m[0]!.trim(),
        values: [value],
        snippet: snippetAround(lines, index),
      });
    }
  }
  for (const m of text.matchAll(TIME_TOKEN_RE)) {
    const hh = m[1]!.padStart(2, '0');
    const mm = m[2]!;
    claims.push({
      kind: 'time',
      unit: m[3] === 'Z' ? '时刻(UTC)' : '时刻(CST)',
      raw: m[0]!.trim(),
      values: [`${hh}:${mm}`, m[3]!],
      snippet: snippetAround(lines, m.index ?? 0),
    });
  }
  return claims;
}

function snippetAround(lines: readonly string[], index: number): string {
  let cursor = 0;
  for (const line of lines) {
    if (index < cursor + line.length + 1) return line.trim().slice(0, 120);
    cursor += line.length + 1;
  }
  return '';
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export interface FactBook {
  /** 可回溯的数字（整数字符串，或带 1/2 位小数的字符串） */
  readonly numbers: Set<string>;
  /** 可回溯的 UTC 时刻（HH:MM） */
  readonly utcTimes: Set<string>;
  /** 可回溯的 CST 时刻（HH:MM） */
  readonly cstTimes: Set<string>;
}

function addNumberForms(sink: Set<string>, v: number): void {
  if (!Number.isFinite(v)) return;
  if (Number.isInteger(v)) {
    sink.add(String(v));
    return;
  }
  sink.add(v.toFixed(1));
  sink.add(v.toFixed(2));
}

/**
 * 收集"事实数"：
 *  - 摘要里所有数值（跳过长度 > 50 的数组——那是 bulk seq 清单，收进来会把判定池泡成什么都通过）；
 *  - 同一文件/摘要树里出现的数值（多份：基线、guard、看门狗快照、显式 --facts 证据）；
 *  - 耗时派生：durationMs → 秒（1/2 位小数、取整）、分钟（1 位小数），保证 `529.3s` 这类可回溯。
 */
export function collectFacts(values: readonly unknown[], durationMsList: readonly number[] = []): FactBook {
  const numbers = new Set<string>();
  const utcTimes = new Set<string>();
  const cstTimes = new Set<string>();

  const walk = (node: unknown): void => {
    if (node === null || node === undefined) return;
    if (typeof node === 'number') {
      addNumberForms(numbers, node);
      return;
    }
    if (typeof node === 'string') {
      const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(Z|[+-]\d{2}:\d{2})$/u.exec(node);
      if (iso) registerTime(iso[0]);
      return;
    }
    if (Array.isArray(node)) {
      if (node.length > 50) return;
      for (const item of node) walk(item);
      return;
    }
    if (typeof node === 'object') {
      for (const value of Object.values(node as Record<string, unknown>)) walk(value);
    }
  };

  const registerTime = (iso: string): void => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return;
    utcTimes.add(`${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`);
    const plus8 = new Date(d.getTime() + 8 * 3600 * 1000);
    cstTimes.add(`${pad2(plus8.getUTCHours())}:${pad2(plus8.getUTCMinutes())}`);
  };

  for (const v of values) walk(v);
  for (const ms of durationMsList) {
    addNumberForms(numbers, ms / 1000);
    addNumberForms(numbers, ms / 60000);
    numbers.add(String(Math.round(ms / 1000)));
    numbers.add(String(ms));
  }
  return { numbers, utcTimes, cstTimes };
}

/** 正文里的任意 ISO 时间（含"定稿时间"声明）也进 CST/UTC 池，但声明只许一次 */
export function declaredFinalizedAt(text: string): string | null {
  const m = DECLARED_FINALIZED_RE.exec(text);
  return m ? m[1]! : null;
}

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
  /** 额外事实来源（证据文件绝对/相对路径），用于正文引用"摘要里没有的读数"（如 pytest 汇总行） */
  factPaths?: readonly string[];
}

/** 默认事实来源：审计基线 + 登记 guard + 最新看门狗快照（这三份是简报里最常见的"外部读数"） */
export function defaultFactPaths(repoRoot: string): string[] {
  const out: string[] = [];
  for (const rel of ['reports/audit/chain-baseline.json', 'reports/audit/chain-baseline-guard.json']) {
    if (existsSync(join(repoRoot, rel))) out.push(rel);
  }
  const watchDir = join(repoRoot, 'reports', 'gate-runs');
  if (existsSync(watchDir)) {
    const watches = readdirSync(watchDir)
      .filter((name) => name.startsWith('audit-watch-') && name.endsWith('.json'))
      .sort();
    if (watches.length > 0) out.push(`reports/gate-runs/${watches[watches.length - 1]}`);
  }
  return out;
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
    factPaths: [] as readonly string[],
    claimsChecked: 0,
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

  // r77 / S58-C3：正文里带单位的数字（耗时/文件/用例/条数/时刻）必须能在事实集里找到同值。
  // 正向对照：正确引用（值取自摘要/基线/看门狗/显式证据）一律不罚。
  const factRelPaths = [
    ...defaultFactPaths(repoRoot),
    ...(options.factPaths ?? []).map((p) => relative(repoRoot, resolve(repoRoot, p)).split('\\').join('/')),
  ];
  const factValues: unknown[] = [summary];
  for (const rel of factRelPaths) {
    const abs = resolve(repoRoot, rel);
    if (!existsSync(abs)) continue;
    try {
      factValues.push(JSON.parse(readFileSync(abs, 'utf8')));
    } catch {
      // 非 JSON 证据（如 pytest 日志）按文本收：抽其中的数字与时刻
      factValues.push({ text: readFileSync(abs, 'utf8').slice(0, 200_000) });
    }
  }
  const facts_ = collectFacts(
    factValues,
    [summary.totals.durationMs, ...summary.steps.map((s) => s.durationMs)],
  );
  const finalizedAt = declaredFinalizedAt(region.outside);
  if (finalizedAt) {
    const book = collectFacts([finalizedAt]);
    for (const t of book.utcTimes) facts_.utcTimes.add(t);
    for (const t of book.cstTimes) facts_.cstTimes.add(t);
  }
  const claims = extractCountClaims(region.outside);
  const untraceable: CountClaim[] = [];
  const untraceableTime: CountClaim[] = [];
  for (const claim of claims) {
    if (claim.kind === 'time') {
      const [hhmm, zone] = [claim.values[0]!, claim.values[1]!];
      const pool = zone === 'Z' ? facts_.utcTimes : facts_.cstTimes;
      if (!pool.has(hhmm)) untraceableTime.push(claim);
      continue;
    }
    const value = claim.values[0]!;
    const matched =
      facts_.numbers.has(value) ||
      (Number.isFinite(Number(value)) && facts_.numbers.has(String(Math.round(Number(value)))));
    if (!matched) untraceable.push(claim);
  }
  for (const claim of untraceable) {
    problems.push({
      code: 'REPORT_COUNT_UNTRACEABLE',
      message: `正文 ${claim.unit}「${claim.raw}」在事实集里找不到同值（事实来源：${['摘要', ...factRelPaths].join(' + ')}）｜原文：${claim.snippet}`,
    });
  }
  for (const claim of untraceableTime) {
    problems.push({
      code: 'REPORT_TIME_UNTRACEABLE',
      message:
        `正文${claim.unit}「${claim.raw}」无法回溯（Z 归摘要 generatedAt[UTC]，CST 归摘要 generatedAt[+08:00] 或简报自声明「定稿时间：\`<ISO>\`」）｜原文：${claim.snippet}`,
    });
  }
  facts.factPaths = factRelPaths;
  facts.claimsChecked = claims.length;

  return { ok: problems.length === 0, problems, facts };
}

function main(): void {
  const argv = process.argv.slice(2);
  const reportArg = argv.find((arg) => arg.startsWith('--report='));
  const summaryArg = argv.find((arg) => arg.startsWith('--summary='));
  const factsArg = argv.find((arg) => arg.startsWith('--facts='));
  const wantLatest = argv.includes('--latest');
  const wantCheck = argv.includes('--check');

  if (!wantCheck) {
    console.error('[gate-report] 只支持 --check（可选 --latest / --report=<path> / --summary=<path> / --facts=<a,b>）');
    process.exit(2);
  }
  void wantLatest;

  const cliFacts = (factsArg ? factsArg.slice('--facts='.length) : '').split(',').map((s) => s.trim()).filter(Boolean);
  const envFacts = (process.env.GATE_REPORT_FACTS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const result = checkReportAgainstSummary({
    reportPath: reportArg ? reportArg.slice('--report='.length) : null,
    summaryPath: summaryArg ? summaryArg.slice('--summary='.length) : null,
    factPaths: [...cliFacts, ...envFacts],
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
