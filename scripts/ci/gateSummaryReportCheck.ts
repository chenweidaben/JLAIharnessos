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
 *  5) 区块外不许出现手抄的门禁数字（`第 N 条…exit=0` 之类），也不许在摘要为红时写「全 PASS / 全绿」；
 *  6) r78/S59-C1：**选"最新简报"不许按文件名字典序** —— 简报命名有过两套（墙上时钟 `1155`、
 *     门禁起跑戳 `0551`），字典序会让旧轮永远赢（r75 的 `1155` 压住 r77 的 `0551`，照文档跑必假红）。
 *     改为：解析每份简报区块引用的摘要，按**摘要 generatedAt** 取最大；并列再按 mtime；
 *     仍并列即红并列出候选（不许静默挑一个）。判序依据打印到输出，可审计；
 *  7) r78/S59-C2：**被校验的对象必须就是交付的对象** —— 摘要记下简报字节的 sha256 与路径，
 *     校验时逐项比对：路径不存在 → `REPORT_PATH_MISSING`；路径被改（含改名）或字节被改
 *     （门禁后再改稿/回填）→ `REPORT_MUTATED_AFTER_GATE`；摘要里没有 sha → `REPORT_SHA_MISSING_IN_SUMMARY`
 *     （无法证明交付物未被改，等同红）。
 *
 * 用法：
 *   bun run scripts/ci/gateSummaryReportCheck.ts --check --latest [--report=<path>]
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';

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
  'REPORT_PROSE_FORBIDDEN_TOKEN',
  'REPORT_COUNT_UNTRACEABLE',
  'REPORT_TIME_UNTRACEABLE',
  'REPORT_CLAIM_CONTRADICTS_RED',
  /** r78/S59-C1：最新简报判序歧义（同一摘要 generatedAt 并列且 mtime 并列） */
  'REPORT_LATEST_AMBIGUOUS',
  /** r78/S59-C1：一份能解析的候选都没有（全部缺区块/引用摘要缺失） */
  'REPORT_LATEST_UNRESOLVED',
  /** r78/S59-C2：摘要记的简报路径不存在 */
  'REPORT_PATH_MISSING',
  /** r78/S59-C2：被校验的简报不是摘要记的那份（改名也算改）或字节被改 */
  'REPORT_MUTATED_AFTER_GATE',
  /** r78/S59-C2：摘要里没有简报 sha256 —— 无法证明交付物未被改 */
  'REPORT_SHA_MISSING_IN_SUMMARY',
  /** r78/S59-C2：简报文件名里的时钟戳与摘要戳不一致 */
  'REPORT_PATH_STAMP_MISMATCH',
  /** 收口档要求干净树：摘要 dirty=true 且无 dirtyWaiver 豁免 */
  'REPORT_SUMMARY_DIRTY_TREE',
  /** 收口档要求摘要 head 与当前 HEAD 一致 */
  'REPORT_SUMMARY_HEAD_MISMATCH',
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
    /** r78/S59-C1：未显式给 --report 时的判序依据（打印到输出即审计凭据） */
    selection?: {
      readonly kind: 'selected' | 'ambiguous' | 'none';
      readonly reportPath: string | null;
      readonly generatedAt: string | null;
      readonly by: 'generatedAt' | 'mtime' | null;
      readonly explanation: string;
      readonly candidates: readonly string[];
      readonly skipped: readonly string[];
    } | null;
    /**
     * r81/S62 第 7 批：批次豁免的审计凭据。
     * 只有「简报早于规则生效日」或「显式登记在 PROSE_RULE_EXEMPT_REPORTS」时才会出现；
     * 出现即说明该文件里有被抑制的禁写 token，条数如实记入。
     */
    proseExemption?: {
      readonly applied: boolean;
      readonly reason: string;
      readonly suppressed: number;
    } | null;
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

const SUMMARY_REF_RE = /摘要：`([^`]+)`/;

/**
 * r78 / S59-C1：简报判序的候选（一份巡逻简报 + 它引用的摘要 + 摘要实际起跑时刻）。
 * 判序只看摘要 `generatedAt`，**文件名不参与**——历史上有两套命名（墙上时钟 / 门禁起跑戳）。
 */
export interface PatrolReportCandidate {
  /** 简报相对 repoRoot 的路径（统一用 `/`） */
  readonly reportPath: string;
  /** 区块引用的摘要相对路径；解析不出为 null */
  readonly summaryRef: string | null;
  /** 引用摘要的 generatedAt（ISO）；读不到为 null */
  readonly generatedAt: string | null;
  /** 简报文件 mtime（毫秒，仅在 generatedAt 并列时作第二判据） */
  readonly mtimeMs: number;
  /** 未入选原因（候选可解析、但没赢） */
  readonly reason?: string;
}

export interface LatestPatrolSelection {
  readonly kind: 'selected' | 'ambiguous' | 'none';
  readonly reportPath: string | null;
  readonly summaryRef: string | null;
  readonly generatedAt: string | null;
  /** 选中的依据：generatedAt 最大 / 并列后 mtime 最大 / 未选出 */
  readonly by: 'generatedAt' | 'mtime' | null;
  /** 能解析的候选（按判序倒序） */
  readonly candidates: readonly PatrolReportCandidate[];
  /** 读不出摘要的简报（缺区块/缺引用/摘要不存在）—— 必须打印出来，不许静默忽略 */
  readonly skipped: readonly PatrolReportCandidate[];
  /** 人类可读判序说明（打印后即审计凭据） */
  readonly explanation: string;
}

function toPosix(path: string): string {
  return path.split('\\').join('/');
}

/** 读取当前 HEAD；失败返回空串（调用侧据此跳过 head 比对，不伪造读数） */
function readCurrentHead(repoRoot: string): string {
  const result = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' });
  return (result.stdout ?? '').trim();
}

function fileMtimeMs(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * 选出「最新一份简报」：按区块引用摘要的 `generatedAt` 取最大；并列再按 mtime；仍并列即 ambiguous。
 * 任何一步都不许静默：解析失败的简报进 `skipped`，并列的候选全部列出。
 */
export function selectLatestPatrolReport(opts: {
  repoRoot?: string;
  reportsDir?: string;
  gateRunsDir?: string;
} = {}): LatestPatrolSelection {
  const repoRoot = opts.repoRoot ? resolve(opts.repoRoot) : REPO_ROOT;
  const reportsDir = opts.reportsDir ?? join(repoRoot, 'reports', 'patrol');
  const candidates: PatrolReportCandidate[] = [];
  const skipped: PatrolReportCandidate[] = [];
  if (existsSync(reportsDir)) {
    const names = readdirSync(reportsDir)
      .filter((name) => name.startsWith('patrol-') && name.endsWith('.md'))
      .sort();
    for (const name of names) {
      const abs = join(reportsDir, name);
      const rel = toPosix(relative(repoRoot, abs));
      const mtimeMs = fileMtimeMs(abs);
      let text = '';
      try {
        text = readFileSync(abs, 'utf8');
      } catch {
        skipped.push({ reportPath: rel, summaryRef: null, generatedAt: null, mtimeMs, reason: '简报不可读' });
        continue;
      }
      const region = extractGateSummaryBlock(text);
      if (!region) {
        skipped.push({ reportPath: rel, summaryRef: null, generatedAt: null, mtimeMs, reason: '无 gate-summary 区块' });
        continue;
      }
      const refMatch = SUMMARY_REF_RE.exec(region.block);
      if (!refMatch) {
        skipped.push({ reportPath: rel, summaryRef: null, generatedAt: null, mtimeMs, reason: '区块里没有摘要引用行' });
        continue;
      }
      const summaryRef = toPosix(refMatch[1]!);
      const summaryAbs = resolve(repoRoot, summaryRef);
      if (!existsSync(summaryAbs)) {
        skipped.push({ reportPath: rel, summaryRef, generatedAt: null, mtimeMs, reason: `引用的摘要不存在：${summaryRef}` });
        continue;
      }
      let generatedAt: string | null = null;
      try {
        const parsed = JSON.parse(readFileSync(summaryAbs, 'utf8')) as { generatedAt?: unknown };
        if (typeof parsed.generatedAt === 'string' && !Number.isNaN(Date.parse(parsed.generatedAt))) {
          generatedAt = parsed.generatedAt;
        }
      } catch {
        generatedAt = null;
      }
      if (!generatedAt) {
        skipped.push({ reportPath: rel, summaryRef, generatedAt: null, mtimeMs, reason: `摘要 generatedAt 不可解析：${summaryRef}` });
        continue;
      }
      candidates.push({ reportPath: rel, summaryRef, generatedAt, mtimeMs });
    }
  }

  if (candidates.length === 0) {
    return {
      kind: 'none',
      reportPath: null,
      summaryRef: null,
      generatedAt: null,
      by: null,
      candidates,
      skipped,
      explanation:
        `没有可解析的简报（reports/patrol 下 patrol-*.md 需带 gate-summary 区块且引用存在的摘要）` +
        (skipped.length > 0 ? `；跳过 ${skipped.length} 份：${skipped.map((s) => `${s.reportPath}（${s.reason}）`).join('、')}` : ''),
    };
  }

  const maxTs = Math.max(...candidates.map((c) => Date.parse(c.generatedAt!)));
  const winners = candidates.filter((c) => Date.parse(c.generatedAt!) === maxTs);
  if (winners.length > 1) {
    const maxMtime = Math.max(...winners.map((c) => c.mtimeMs));
    const mtimeWinners = winners.filter((c) => c.mtimeMs === maxMtime);
    if (mtimeWinners.length === 1) {
      const chosen = mtimeWinners[0]!;
      return {
        kind: 'selected',
        reportPath: chosen.reportPath,
        summaryRef: chosen.summaryRef,
        generatedAt: chosen.generatedAt,
        by: 'mtime',
        candidates,
        skipped,
        explanation:
          `按摘要 generatedAt 并列（${chosen.generatedAt}，${winners.length} 份），再按 mtime 取最大 → ${chosen.reportPath}`,
      };
    }
    return {
      kind: 'ambiguous',
      reportPath: null,
      summaryRef: null,
      generatedAt: winners[0]!.generatedAt,
      by: null,
      candidates,
      skipped,
      explanation:
        `判序歧义：${winners.length} 份简报引用同一摘要时刻 ${winners[0]!.generatedAt} 且 mtime 相同（` +
        `${winners.map((c) => c.reportPath).join('、')}）—— 拒绝静默挑一个，请人工指定 --report=<path>`,
    };
  }

  const chosen = winners[0]!;
  return {
    kind: 'selected',
    reportPath: chosen.reportPath,
    summaryRef: chosen.summaryRef,
    generatedAt: chosen.generatedAt,
    by: 'generatedAt',
    candidates,
    skipped,
    explanation:
      `按区块引用摘要的 generatedAt 取最大 → ${chosen.reportPath}（摘要 ${chosen.summaryRef}｜generatedAt ${chosen.generatedAt}）` +
      `；候选 ${candidates.length} 份，文件名不参与判序`,
  };
}

/** 兼容旧调用：只取路径（判序同 selectLatestPatrolReport） */
export function latestPatrolReport(dir: string = PATROL_DIR): string | null {
  const resolvedDir = resolve(dir);
  const repoRoot = resolvedDir === resolve(PATROL_DIR) ? REPO_ROOT : resolve(resolvedDir, '..', '..');
  const selection = selectLatestPatrolReport({ reportsDir: resolvedDir, repoRoot });
  return selection.kind === 'selected' && selection.reportPath ? resolve(repoRoot, selection.reportPath) : null;
}

const HAND_COPIED_RE = /\|\s*(?:第\s*\d+\s*条|gate-\d+)\s*\|[^|\n]*\|[^\n]*exit\s*=\s*0/i;
/**
 * r76 / S57-C1：正文里手写的"步数/条数"一律红。
 * 允许的说法是"步数口径见摘要区块首行"，数字只许出现在区块里（单一派生处）。
 */
const STEP_COUNT_HARDCODE_RE = /(?:steps\s*=\s*\d+)|(?:\d+\s*步)/;
const ALL_GREEN_RE = /全\s*PASS|全部\s*PASS|全绿|门禁全绿/;

// ============================================================================
// r81/S62 第 7 批：把「正文禁手写数字」从文档教训升级为**可判定的机检规则**
// ============================================================================
//
// 事故回顾（gate-all-20261223-0513 唯一红因）：简报正文写了 `steps=34` 与「第 2/24 分片」，
// 前者被 STEP_COUNT_HARDCODE_RE 抓到，后者是「被顺带抓到」——`2/24 分片` 里的「24 分」命中了
// 耗时(分钟)模式，于是报了一条语义错位的 `REPORT_COUNT_UNTRACEABLE`。
// 教训只用文字写在文档里，换个人（或换模型）写简报照样踩。故本批补三件事：
//   1) 为每个禁写形态登记**独立规则**（命中即红，且报错文案指向正确原因）；
//   2) 计算「带单位数字主张」之前**先遮蔽**这些已被判红的 token，避免同处报两条互相矛盾的问题；
//   3) 提供**全简报普查**入口（`--all-prose`），让"现网所有简报是否合规"可一次跑出来。
//
// 白名单口径（**只允许一种**豁免，且是「sha 冻结」式的，不是「按日期整篇放过」）：
//  - 规则自 2026-12-23 起生效。此前的历史简报若**已被 git 提交且不可改写**，其违规只能登记进
//    `reports/ci/prose-token-baseline-20261223.json`，并**把该文件的 sha256 一起冻结**：
//      基线登记 + sha 一致 → 豁免（记进 facts.proseExemption，条数如实入账）；
//      基线登记但 sha 不一致 → 视同"有人改写了历史简报"，**按新写口径判红**（基线不可用来洗稿）；
//      基线未登记 → 一律受约束（历史简报本无违规，若已判红请改正文，而不是加白）。
//  - 生效日当批及以后的简报**在任何情况下都不接受豁免**（基线写入器直接拒绝收录这类文件，
//    `--all-prose` 与单测各再校验一次），避免"下次换个人换个模型就偷偷放水"。
//  - 豁免只作用于**正文 token 规则**，不影响这些文件被其他检查项（区块/回溯/摘要一致性）约束；
//    更不存在"整篇跳过校验"的开关。

/** 正文禁写 token 规则的生效日（简报文件名日期 ≥ 此日即无条件受约束） */
export const PROSE_RULE_EFFECTIVE_FROM = '2026-12-23';

/** 历史违规基线（sha 冻结白名单）；文件不存在等价于"没有任何历史豁免"，不是"跳过校验" */
export const PROSE_BASELINE_PATH = 'reports/ci/prose-token-baseline-20261223.json';

export interface ProseBaselineEntry {
  /** 相对 `reports/patrol/` 的文件名 */
  readonly report: string;
  /** 冻结时的文件 sha256（文件被改写即失配 → 豁免失效并判红） */
  readonly sha256: string;
  /** 冻结时的违规明细（按规则计数；与磁盘复算必须逐值相等） */
  readonly violations: readonly { readonly ruleId: string; readonly count: number }[];
}

export interface ProseBaseline {
  readonly effectiveFrom: string;
  readonly note: string;
  readonly entries: readonly ProseBaselineEntry[];
}

export interface ProseTokenRule {
  readonly id: string;
  readonly re: RegExp;
  readonly hint: string;
}

/**
 * 正文（gate-summary 区块之外）禁写的 token 形态。
 *
 * 覆盖对照（三条禁写形态各自落到哪个 problem code，避免"同一处报两条"）：
 *  - `steps=<数字>` 与 `<数字> 步` → 既有 `REPORT_STEP_COUNT_HARDCODED`（STEP_COUNT_HARDCODE_RE 已管，此处不重复登记）
 *  - `N/M 分片` → 本表 `SHARD_FRACTION`，报 `REPORT_PROSE_FORBIDDEN_TOKEN`
 *  - `计划=N` / `入表=N`（及英文 planned/inReport）→ 本表 `STEP_TABLE_HARDCODE`，同样报 `REPORT_PROSE_FORBIDDEN_TOKEN`
 *
 * 判据取向：宁可在正文写「中文数字 / 逐值见摘要 JSON / 见摘要区块步数口径行」，也不许把某次运行的
 * 具体数字手抄进散文——手抄数字是「摘要与正文二次来源」的唯一入口，必然漂移。
 */
export const PROSE_TOKEN_RULES: readonly ProseTokenRule[] = [
  {
    id: 'SHARD_FRACTION',
    re: /\d+\s*\/\s*\d+\s*分片/u,
    hint: '禁写 `N/M 分片`：分片进度属过程读数，正文请写「某分片」或「逐值见摘要 JSON」',
  },
  {
    id: 'STEP_TABLE_HARDCODE',
    re: /(?:计划|入表|planned|inReport)\s*[=：:]\s*\d+/u,
    hint: '禁写「计划=N / 入表=N」：计划与入表步数只许由摘要区块的步数口径行给出',
  },
];

export interface ProseTokenViolation {
  readonly ruleId: string;
  readonly hit: string;
  readonly hint: string;
  readonly snippet: string;
}

/** 从简报正文里抽禁写 token（调用方负责先剥掉 gate-summary 区块） */
export function extractProseTokenViolations(text: string): ProseTokenViolation[] {
  const lines = text.split('\n');
  const out: ProseTokenViolation[] = [];
  for (const rule of PROSE_TOKEN_RULES) {
    // 每条规则独立实例化，避免 /g 状态在多次调用间泄漏
    const re = new RegExp(rule.re.source, rule.re.flags.includes('g') ? rule.re.flags : `${rule.re.flags}g`);
    for (const m of text.matchAll(re)) {
      out.push({
        ruleId: rule.id,
        hit: m[0]!.trim(),
        hint: rule.hint,
        snippet: snippetAround(lines, m.index ?? 0),
      });
    }
  }
  return out;
}

/** 把已判红的禁写 token 从文本中遮蔽掉，避免它们再被"带单位数字主张"重复误判 */
export function maskProseTokenViolations(text: string): string {
  let masked = text;
  for (const rule of PROSE_TOKEN_RULES) {
    const flags = rule.re.flags.includes('g') ? rule.re.flags : `${rule.re.flags}g`;
    masked = masked.replace(new RegExp(rule.re.source, flags), (hit) => '﹤禁写token﹥'.padEnd(hit.length, '·'));
  }
  return masked;
}

/** 简报文件名里的批次日期（`patrol-YYYYMMDD-…`），取不到返回 null */
export function reportBatchDate(reportRelPath: string): string | null {
  const name = reportRelPath.split(/[\\/]/).pop() ?? reportRelPath;
  const m = /^patrol-(\d{4})(\d{2})(\d{2})(?:-|\.)/u.exec(name);
  if (!m) return null;
  return `${m[1]}-${m[2]}-${m[3]}`;
}

/** 读基线；文件缺失视为"无历史豁免"，返回 entries=[] 且 missing=true */
export function loadProseBaseline(repoRoot: string): { baseline: ProseBaseline; path: string; missing: boolean } {
  const path = join(repoRoot, PROSE_BASELINE_PATH);
  if (!existsSync(path)) {
    return {
      baseline: { effectiveFrom: PROSE_RULE_EFFECTIVE_FROM, note: '（基线文件缺失：无任何历史豁免）', entries: [] },
      path,
      missing: true,
    };
  }
  return { baseline: JSON.parse(readFileSync(path, 'utf8')) as ProseBaseline, path, missing: false };
}

export function sha256File(absPath: string): string {
  return createHash('sha256').update(readFileSync(absPath)).digest('hex');
}

/**
 * 简报是否受正文 token 规则约束（只作用于正文 token 规则，不跳过任何其它检查）。
 *
 * 判定顺序：生效日之后的文件无条件受约束 → 历史文件查 sha 冻结基线（一致才豁免）。
 */
export function proseRulesApplyTo(
  reportRelPath: string,
  opts: { readonly repoRoot?: string; readonly baseline?: ProseBaseline } = {},
): { readonly apply: boolean; readonly reason: string } {
  const repoRoot = opts.repoRoot ?? REPO_ROOT;
  const name = reportRelPath.split(/[\\/]/).pop() ?? reportRelPath;
  const dated = reportBatchDate(reportRelPath);
  if (!dated) return { apply: true, reason: '文件名无批次日期，按受约束处理（不接受豁免）' };
  if (dated >= PROSE_RULE_EFFECTIVE_FROM) {
    return { apply: true, reason: `受约束：${dated} ≥ 生效日 ${PROSE_RULE_EFFECTIVE_FROM}（此日及以后不接受任何豁免）` };
  }
  const baseline = opts.baseline ?? loadProseBaseline(repoRoot).baseline;
  const entry = baseline.entries.find((e) => e.report === name);
  if (!entry) {
    return { apply: true, reason: `历史简报 ${dated} 未登记基线 → 按受约束处理（本应无违规，请改正文而不是加白）` };
  }
  const abs = join(repoRoot, 'reports', 'patrol', name);
  if (!existsSync(abs)) {
    return { apply: true, reason: `基线登记了 ${name} 但文件已不存在 → 基线失效，按受约束处理` };
  }
  const sha = sha256File(abs);
  if (sha !== entry.sha256) {
    return { apply: true, reason: `基线登记的 sha256 与磁盘不一致（文件被改写）→ 豁免失效，按新写口径判红` };
  }
  const rules = entry.violations.map((v) => `${v.ruleId}×${v.count}`).join('、') || '无';
  return { apply: false, reason: `sha 冻结豁免（历史批次 ${dated}，基线登记违规：${rules}）` };
}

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
  /** 开启干净树/head 一致性复核（默认 off，避免误伤历史复核） */
  requireCleanTree?: boolean;
  /** 注入当前 HEAD（单测用）；缺省时读 git rev-parse HEAD */
  currentHead?: string | null;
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
  // r78/S59-C1：没显式给简报时，按「区块引用摘要的 generatedAt」选，而不是文件名字典序。
  const selection: LatestPatrolSelection | null = options.reportPath
    ? null
    : selectLatestPatrolReport({ repoRoot, reportsDir: join(repoRoot, 'reports', 'patrol') });
  const reportPath = options.reportPath
    ? resolve(repoRoot, options.reportPath)
    : selection && selection.kind === 'selected' && selection.reportPath
      ? resolve(repoRoot, selection.reportPath)
      : null;

  const facts: ReportCheckResult['facts'] = {
    reportPath: reportPath ? relative(repoRoot, reportPath) : null,
    summaryPath: summaryPath ? relative(repoRoot, summaryPath) : null,
    linesCompared: 0,
    factPaths: [] as readonly string[],
    claimsChecked: 0,
    selection: selection
      ? {
          kind: selection.kind,
          reportPath: selection.reportPath,
          generatedAt: selection.generatedAt,
          by: selection.by,
          explanation: selection.explanation,
          candidates: selection.candidates.map((c) => `${c.reportPath}←${c.summaryRef}@${c.generatedAt}`),
          skipped: selection.skipped.map((c) => `${c.reportPath}（${c.reason ?? 'n/a'}）`),
        }
      : null,
  };

  if (!summaryPath) {
    problems.push({ code: 'NO_SUMMARY', message: 'reports/gate-runs/ 下没有 gate-all-*.json（门禁根本没跑过）' });
    return { ok: false, problems, facts };
  }
  if (!existsSync(summaryPath)) {
    problems.push({ code: 'REPORT_SUMMARY_NOT_FOUND', message: `摘要不存在：${facts.summaryPath}` });
    return { ok: false, problems, facts };
  }
  if (!options.reportPath && selection && selection.kind === 'ambiguous') {
    problems.push({ code: 'REPORT_LATEST_AMBIGUOUS', message: selection.explanation });
    return { ok: false, problems, facts };
  }
  if (!options.reportPath && selection && selection.kind === 'none') {
    problems.push({ code: 'REPORT_LATEST_UNRESOLVED', message: selection.explanation });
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

  // 收口档要求：摘要记录的树必须干净、head 必须就是当前 HEAD。
  // 默认 off（历史复核不误伤）；gate:all 的 report-sync 链路显式开启。
  if (options.requireCleanTree) {
    const currentHead = options.currentHead ?? readCurrentHead(repoRoot);
    if (summary.dirty === true && summary.dirtyWaiver !== true) {
      problems.push({
        code: 'REPORT_SUMMARY_DIRTY_TREE',
        message: '摘要记录 dirty=true（无 dirtyWaiver 豁免）：脏树摘要不可作为收口证据',
      });
    }
    if (typeof summary.head === 'string' && currentHead.length > 0 && summary.head !== currentHead) {
      problems.push({
        code: 'REPORT_SUMMARY_HEAD_MISMATCH',
        message: `摘要 head=${summary.head.slice(0, 8)} 与当前 HEAD=${currentHead.slice(0, 8)} 不一致（门禁必须跑在待收口的树上）`,
      });
    }
  }

  const reportText = readFileSync(reportPath, 'utf8');

  // r78/S59-C2：**校验对象必须就是交付对象** —— 门禁把简报字节的 sha256 记进摘要，
  // 之后任何改稿/改名都会在这里被抓住（r77 就出过"门禁 PASS 的是 0535，交付的是改名又改稿的 0551"）。
  const reportSync = summary.reportSync;
  if (reportSync && typeof reportSync.reportPath === 'string' && reportSync.reportPath.trim().length > 0) {
    // r79 / S60-C3①：判据 = 摘要里的**仓库相对路径**（`reportPathRepo`）；绝对路径只作补充。
    // 没有该字段的历史摘要（r78 及更早）按"绝对路径 → 相对路径"推导，等价于旧行为，不误伤历史。
    const recordedRel =
      typeof reportSync.reportPathRepo === 'string' && reportSync.reportPathRepo.trim().length > 0
        ? toPosix(reportSync.reportPathRepo)
        : toPosix(relative(repoRoot, resolve(repoRoot, reportSync.reportPath)));
    const recordedAbs = resolve(repoRoot, recordedRel);
    const checkedRel = toPosix(relative(repoRoot, reportPath));
    if (!existsSync(recordedAbs)) {
      problems.push({
        code: 'REPORT_PATH_MISSING',
        message: `摘要记的简报路径不存在：${recordedRel}（被删/被改名/未落盘都算——门禁后动简报只能重跑门禁）`,
      });
    }
    if (recordedRel !== checkedRel) {
      problems.push({
        code: 'REPORT_MUTATED_AFTER_GATE',
        message: `门禁校验的是 ${recordedRel}，本次交付/校验的是 ${checkedRel}（改名也算改：门禁后动简报只能重跑门禁）`,
      });
    } else if (reportSync.reportSha256) {
      const actualSha = createHash('sha256').update(readFileSync(reportPath)).digest('hex');
      if (actualSha !== reportSync.reportSha256) {
        problems.push({
          code: 'REPORT_MUTATED_AFTER_GATE',
          message: `简报字节与门禁时不一致：摘要记 ${reportSync.reportSha256.slice(0, 12)}…，实测 ${actualSha.slice(0, 12)}…（门禁后改稿须重跑门禁）`,
        });
      }
    } else if (reportSync.status === 'ok') {
      problems.push({
        code: 'REPORT_SHA_MISSING_IN_SUMMARY',
        message: '摘要记为 ok 却没记简报 sha256 —— 无法证明交付物就是门禁校验的那份（等同红）',
      });
    }
    // 文件名里的时钟戳（若存在）必须与摘要戳一致；不带戳（如 date-only 命名）不判
    const stampMatch = /-(\d{8})-(\d{4})(?:-|\.)/.exec(basename(recordedRel));
    if (stampMatch) {
      const pathStamp = `${stampMatch[1]}-${stampMatch[2]}`;
      const summaryStamp = summary.generatedAt.slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
      if (pathStamp !== summaryStamp) {
        problems.push({
          code: 'REPORT_PATH_STAMP_MISMATCH',
          message: `简报文件名时钟戳 ${pathStamp} ≠ 摘要戳 ${summaryStamp}（改名/沿用旧名都算改，须重跑门禁）`,
        });
      }
    }
  }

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

  // r81/S62 第 7 批：禁写 token 的独立规则（命中即红，且报错文案指向正确原因）。
  // 只在「规则对这份简报生效」时报；批次豁免只作用于本节，不影响上下的其它检查项。
  const proseScope = proseRulesApplyTo(facts.reportPath ?? '', { repoRoot });
  const proseViolations = extractProseTokenViolations(region.outside);
  if (proseScope.apply) {
    for (const violation of proseViolations) {
      problems.push({
        code: 'REPORT_PROSE_FORBIDDEN_TOKEN',
        message: `正文出现禁写形态（规则 ${violation.ruleId} 命中「${violation.hit}」）：${violation.hint}｜原文：${violation.snippet}`,
      });
    }
  } else if (proseViolations.length > 0) {
    facts.proseExemption = { applied: true, reason: proseScope.reason, suppressed: proseViolations.length };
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
  const claims = extractCountClaims(maskProseTokenViolations(region.outside));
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

export interface ProseSweepEntry {
  readonly report: string;
  readonly apply: boolean;
  readonly reason: string;
  readonly violations: readonly ProseTokenViolation[];
  readonly ok: boolean;
}

export interface ProseSweepResult {
  readonly entries: readonly ProseSweepEntry[];
  readonly baselinePath: string;
  readonly baselineMissing: boolean;
  /** 基线自身的问题（登记了生效日之后的文件、sha 失配、计数与盘上复算不等、文件已删） */
  readonly integrity: readonly string[];
}

function proseViolationCounts(violations: readonly ProseTokenViolation[]): { ruleId: string; count: number }[] {
  const map = new Map<string, number>();
  for (const v of violations) map.set(v.ruleId, (map.get(v.ruleId) ?? 0) + 1);
  return [...map.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([ruleId, count]) => ({ ruleId, count }));
}

/**
 * 全简报普查（r81/S62 第 7 批）：对 reports/patrol 下每份 patrol-*.md 只跑「正文禁写 token」规则。
 *
 * 用途：回答「现网所有简报在新增规则口径下是否合规」，且**不**依赖摘要比对（历史简报引用的是旧摘要，
 * 用 checkReportAgainstSummary 逐份比对必然因「摘要不是最新」全红，那等于把普查口径废掉）。
 * 注意：这只是**附加**的一条普查，不替代 `--check`；每份简报仍要过 `--check`（区块/回溯/口径）才进流水线。
 *
 * 同时校验基线本身：登记文件必须仍存在、sha 与冻结值一致、盘上复算的违规计数与冻结计数逐值相等、
 * 且不得登记生效日之后的文件（否则就是"用基線洗新稿"）。
 */
export function sweepProseRules(opts: { readonly repoRoot?: string } = {}): ProseSweepResult {
  const repoRoot = opts.repoRoot ?? REPO_ROOT;
  const patrolDir = join(repoRoot, 'reports', 'patrol');
  const loaded = loadProseBaseline(repoRoot);
  const integrity: string[] = [];
  const byName = new Map<string, ProseTokenViolation[]>();
  const texts = new Map<string, string>();
  for (const name of readdirSync(patrolDir)) {
    if (!/^patrol-.*\.md$/u.test(name)) continue;
    const text = readFileSync(join(patrolDir, name), 'utf8');
    texts.set(name, text);
    const region = extractGateSummaryBlock(text);
    byName.set(name, extractProseTokenViolations(region ? region.outside : text));
  }

  const entries: ProseSweepEntry[] = [];
  for (const [name, violations] of byName) {
    const scope = proseRulesApplyTo(name, { repoRoot, baseline: loaded.baseline });
    entries.push({ report: name, apply: scope.apply, reason: scope.reason, violations, ok: !scope.apply || violations.length === 0 });
  }

  for (const entry of loaded.baseline.entries) {
    const dated = reportBatchDate(entry.report);
    if (!dated) {
      integrity.push(`基线登记了文件名无批次日期的 ${entry.report}（不允许）`);
      continue;
    }
    if (dated >= PROSE_RULE_EFFECTIVE_FROM) {
      integrity.push(`基线登记了生效日之后的 ${entry.report}（${dated}）→ 用基线洗新稿，不允许`);
      continue;
    }
    const abs = join(patrolDir, entry.report);
    if (!existsSync(abs)) {
      integrity.push(`基线登记的 ${entry.report} 已不存在（基线失效，须同步删除该条）`);
      continue;
    }
    const sha = sha256File(abs);
    if (sha !== entry.sha256) {
      integrity.push(`基线登记的 ${entry.report} sha256 失配（文件被改写）→ 豁免失效`);
      continue;
    }
    const recomputed = proseViolationCounts(byName.get(entry.report) ?? []);
    const frozen = [...entry.violations].sort((a, b) => a.ruleId.localeCompare(b.ruleId));
    const same =
      recomputed.length === frozen.length &&
      recomputed.every((r, i) => r.ruleId === frozen[i]!.ruleId && r.count === frozen[i]!.count);
    if (!same) {
      integrity.push(
        `基线登记的 ${entry.report} 违规计数与盘上复算不等（冻结 ${frozen.map((v) => `${v.ruleId}×${v.count}`).join('、') || '无'}｜复算 ${recomputed.map((v) => `${v.ruleId}×${v.count}`).join('、') || '无'}）`,
      );
    }
  }

  return { entries, baselinePath: loaded.path, baselineMissing: loaded.missing, integrity };
}

/**
 * 生成/刷新历史违规基线（**只收**生效日之前、且盘上确实有违规的简报；生效日当批及之后一律拒收）。
 *
 * 这是唯一的"加白"入口，且必须与文件 sha 一起冻结——改写历史简报会让豁免失效并判红。
 */
export function buildProseBaseline(repoRoot: string): { baseline: ProseBaseline; rejected: readonly string[] } {
  const patrolDir = join(repoRoot, 'reports', 'patrol');
  const entries: ProseBaselineEntry[] = [];
  const rejected: string[] = [];
  for (const name of readdirSync(patrolDir)) {
    if (!/^patrol-.*\.md$/u.test(name)) continue;
    const abs = join(patrolDir, name);
    const text = readFileSync(abs, 'utf8');
    const region = extractGateSummaryBlock(text);
    const violations = extractProseTokenViolations(region ? region.outside : text);
    if (violations.length === 0) continue;
    const dated = reportBatchDate(name);
    if (!dated || dated >= PROSE_RULE_EFFECTIVE_FROM) {
      rejected.push(`${name}（${dated ?? '无日期'}：生效日当批及以后必须改稿，不得登记基线）`);
      continue;
    }
    entries.push({ report: name, sha256: sha256File(abs), violations: proseViolationCounts(violations) });
  }
  entries.sort((a, b) => a.report.localeCompare(b.report));
  return {
    baseline: {
      effectiveFrom: PROSE_RULE_EFFECTIVE_FROM,
      note:
        'r81/S62 第 7 批：正文禁写 token 规则的历史违规基线（sha 冻结）。只允许收录生效日之前、且已提交不可改写的简报；' +
        '文件被改写即失配 → 豁免失效并判红。生效日当批及以后一律不得登记。',
      entries,
    },
    rejected,
  };
}

function main(): void {
  const argv = process.argv.slice(2);
  const reportArg = argv.find((arg) => arg.startsWith('--report='));
  const summaryArg = argv.find((arg) => arg.startsWith('--summary='));
  const factsArg = argv.find((arg) => arg.startsWith('--facts='));
  const wantLatest = argv.includes('--latest');
  const wantCheck = argv.includes('--check');
  const wantAllProse = argv.includes('--all-prose');
  const wantProseOnly = argv.includes('--prose-only');
  const wantBaselineWrite = argv.includes('--prose-baseline-write');
  const requireCleanTree = argv.includes('--require-clean-tree');

  if (wantBaselineWrite) {
    if (wantCheck || wantAllProse || wantProseOnly) {
      console.error('[gate-report] --prose-baseline-write 必须单独运行（不与校验混用）');
      process.exit(2);
    }
    const { baseline, rejected } = buildProseBaseline(REPO_ROOT);
    for (const r of rejected) console.error(`[gate-report] ✗ 拒绝登记 ${r}`);
    writeFileSync(join(REPO_ROOT, PROSE_BASELINE_PATH), `${JSON.stringify(baseline, null, 2)}\n`, 'utf8');
    console.log(
      `[gate-report] 已写基线 ${PROSE_BASELINE_PATH}：${baseline.entries.length} 份历史违规简报（sha 冻结）｜拒收 ${rejected.length} 份`,
    );
    if (rejected.length > 0) process.exit(1);
    return;
  }

  // r81/S62 第 7 批：正文禁写 token 的两种新入口（与 --check 互斥，避免"用普查冒充整份校验"）
  if (wantAllProse || wantProseOnly) {
    if (wantCheck) {
      console.error('[gate-report] --all-prose / --prose-only 不能与 --check 混用（普查 ≠ 整份校验）');
      process.exit(2);
    }
    const sweep = wantProseOnly
      ? (() => {
          if (!reportArg) {
            console.error('[gate-report] --prose-only 需要 --report=<path>');
            process.exit(2);
          }
          const one = resolve(reportArg.slice('--report='.length));
          const name = one.split(/[\\/]/).pop() ?? one;
          const text = readFileSync(one, 'utf8');
          const region = extractGateSummaryBlock(text);
          const scope = proseRulesApplyTo(name, { repoRoot: REPO_ROOT });
          const violations = extractProseTokenViolations(region ? region.outside : text);
          return {
            entries: [{ report: name, apply: scope.apply, reason: scope.reason, violations, ok: !scope.apply || violations.length === 0 }],
            baselinePath: join(REPO_ROOT, PROSE_BASELINE_PATH),
            baselineMissing: loadProseBaseline(REPO_ROOT).missing,
            integrity: [],
          } satisfies ProseSweepResult;
        })()
      : sweepProseRules({ repoRoot: REPO_ROOT });

    let failed = 0;
    let exempted = 0;
    for (const entry of sweep.entries) {
      if (entry.ok && entry.apply) continue;
      const verdict = entry.ok ? 'EXEMPT' : 'FAIL';
      if (!entry.ok) failed += 1;
      if (!entry.apply) exempted += 1;
      console.log(`[gate-report] prose ${verdict} ${entry.report}｜${entry.reason}`);
      for (const v of entry.violations) {
        console.log(`[gate-report]   ${entry.ok ? '·' : '✗'} ${v.ruleId}「${v.hit}」${v.hint}｜原文：${v.snippet}`);
      }
    }
    for (const problem of sweep.integrity) {
      failed += 1;
      console.log(`[gate-report] prose FAIL(基线) ${problem}`);
    }
    const constrained = sweep.entries.filter((e) => e.apply).length;
    console.log(
      `[gate-report] 正文禁写 token 普查：共 ${sweep.entries.length} 份｜受约束 ${constrained} 份｜sha 冻结豁免 ${exempted} 份｜违规 ${failed} 份｜基线=${relative(REPO_ROOT, sweep.baselinePath)}${sweep.baselineMissing ? '（缺失=无历史豁免）' : ''}`,
    );
    if (failed > 0) process.exit(1);
    console.log('[gate-report] PASS：受约束简报正文均无禁写 token（N/M 分片、计划/入表硬写），且基线未登记任何新批次');
    return;
  }

  if (!wantCheck) {
    console.error(
      '[gate-report] 用法：--check（可选 --latest / --report=<path> / --summary=<path> / --facts=<a,b>）｜普查：--all-prose｜单份：--prose-only --report=<path>｜生成基线：--prose-baseline-write',
    );
    process.exit(2);
  }
  void wantLatest;

  const cliFacts = (factsArg ? factsArg.slice('--facts='.length) : '').split(',').map((s) => s.trim()).filter(Boolean);
  const envFacts = (process.env.GATE_REPORT_FACTS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const result = checkReportAgainstSummary({
    reportPath: reportArg ? reportArg.slice('--report='.length) : null,
    summaryPath: summaryArg ? summaryArg.slice('--summary='.length) : null,
    factPaths: [...cliFacts, ...envFacts],
    requireCleanTree,
  });

  console.log(
    `[gate-report] 简报=${result.facts.reportPath ?? 'n/a'}｜摘要=${result.facts.summaryPath ?? 'n/a'}｜比对 ${result.facts.linesCompared} 行`,
  );
  // r78/S59-C1：判序依据必须留在输出里（谁被解析、依据是什么、谁被跳过）
  if (result.facts.selection) {
    const sel = result.facts.selection;
    console.log(`[gate-report] 简报判序：${sel.kind}｜依据=${sel.by ?? 'n/a'}｜${sel.explanation}`);
    if (sel.candidates.length > 0) {
      const shown = sel.candidates.slice(-8);
      console.log(
        `[gate-report]   候选 ${sel.candidates.length} 份（按下限列最近 ${shown.length} 份）：${shown.join('；')}`,
      );
    }
    if (sel.skipped.length > 0) {
      const shown = sel.skipped.slice(0, 6);
      console.log(
        `[gate-report]   跳过 ${sel.skipped.length} 份（无可解析区块/引用摘要缺失）：${shown.join('；')}` +
          (sel.skipped.length > shown.length ? '；…（其余省略）' : ''),
      );
    }
  }
  if (!result.ok) {
    for (const problem of result.problems) console.error(`[gate-report] FAIL ${problem.code}：${problem.message}`);
    process.exit(1);
  }
  console.log('[gate-report] PASS：简报区块与最新摘要逐字一致（数字无手抄）');
}

if (import.meta.main) main();

/** 供单测引用：problem code 全集（防漏登记） */
export const ALL_PROBLEM_CODES = [...GATE_SUMMARY_PROBLEM_CODES, ...GATE_REPORT_PROBLEM_CODES] as const;
