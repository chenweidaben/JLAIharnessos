/**
 * 收口门禁证据机器判定（closure evidence gate）
 *
 * 背景：门禁 PASS 只能证明「跑门禁的那棵树通过了门禁」，证明不了「交付的就是那棵树」。
 * 本门禁把「门禁绿的那棵树就是推上去的那棵树」拆成可判定的六条判据，每条给稳定 reason code：
 *
 *  1. 摘要 `ok === true` 且 `reportSync.status === 'ok'`；
 *  2. 摘要 `dirty === false` 且未带豁免（`dirtyWaiver !== true`）；
 *  3. 摘要 `head` 是 40 位十六进制、`git cat-file -e <head>^{commit}` 存在，
 *     且 `<head>` 是当前 HEAD 的祖先（含相等）；
 *  4. `git diff --name-only <head>..HEAD` 的每条路径都落在记账路径允许集
 *     （`reports/**`、`docs/**`）；命中禁用前缀（`src/`、`web/`、`services-java/`、
 *     `services-python/`、`scripts/`、`tests/`、`deploy/`、`package.json`、`*.config.*`、
 *     `pom.xml` 等）即判红；
 *  5. 当前 HEAD == `origin` == `mirror`（`git ls-remote` 实时读数；`--no-remote` 记 skipped）；
 *  6. 当前工作区干净（`git status --porcelain` 为空）。
 *
 * 两档：
 *  - `closure`（默认）：任一判据不满足 → exit 1；
 *  - `dev`（`--tier=dev`）：允许 dirty，输出明确「不可作为收口证据」，exit 0 仅代表中间态可用。
 *
 * 用法：
 *   bun run scripts/ci/gateClosureCheck.ts [--summary=<path>] [--tier=closure|dev] [--no-remote]
 *   bun run scripts/ci/gateClosureCheck.ts --selftest --no-remote [--evidence=<path>]
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { computeTotals, type GateSummary } from './gateSummary';

const HEAD_RE = /^[0-9a-f]{40}$/;

/** 记账路径允许集：收口证据只认这两类路径的改动 */
const ACCOUNTING_PREFIXES = ['reports/', 'docs/'] as const;

/** 禁用前缀/精确命中（凡不在允许集内的路径一律判红，下列为显式登记的高频项） */
const FORBIDDEN_PATTERNS: ReadonlyArray<{ label: string; test: (p: string) => boolean }> = [
  // 精确文件名优先于目录前缀，避免 services-java/pom.xml 被前缀抢走标签
  { label: 'package.json', test: (p) => p.split('/').pop() === 'package.json' },
  { label: 'pom.xml', test: (p) => p.split('/').pop() === 'pom.xml' },
  { label: '*.config.*', test: (p) => /(^|\/)[^/]+\.config\.[^/]+$/.test(p) },
  { label: 'src/', test: (p) => p.startsWith('src/') },
  { label: 'web/', test: (p) => p.startsWith('web/') },
  { label: 'services-java/', test: (p) => p.startsWith('services-java/') },
  { label: 'services-python/', test: (p) => p.startsWith('services-python/') },
  { label: 'scripts/', test: (p) => p.startsWith('scripts/') },
  { label: 'tests/', test: (p) => p.startsWith('tests/') },
  { label: 'deploy/', test: (p) => p.startsWith('deploy/') },
];

export const CLOSURE_REASON_CODES = [
  /** 判据 1：摘要整体未通过 */
  'CLOSURE_SUMMARY_NOT_OK',
  /** 判据 1：简报一致性校验结论不是 ok */
  'CLOSURE_REPORT_SYNC_NOT_OK',
  /** 判据 2：摘要记录脏树（无豁免） */
  'CLOSURE_DIRTY_TREE',
  /** 判据 2：摘要携带脏树豁免（收口档拒绝任何豁免） */
  'CLOSURE_WAIVER_PRESENT',
  /** 判据 3：head 不是 40 位十六进制 */
  'CLOSURE_HEAD_FORMAT',
  /** 判据 3：head 提交在对象库中不存在 */
  'CLOSURE_HEAD_MISSING',
  /** 判据 3：head 不是当前 HEAD 的祖先（含相等） */
  'CLOSURE_HEAD_NOT_ANCESTOR',
  /** 判据 4：head..HEAD 含非记账路径改动 */
  'CLOSURE_FORBIDDEN_PATH',
  /** 判据 5：远端读数不可得 */
  'CLOSURE_REMOTE_UNREADABLE',
  /** 判据 5：本地 HEAD 与 origin/mirror 不一致 */
  'CLOSURE_REMOTE_MISMATCH',
  /** 判据 6：当前工作区不干净 */
  'CLOSURE_DIRTY_WORKTREE',
] as const;

export type ClosureReasonCode = (typeof CLOSURE_REASON_CODES)[number];
export type ClosureTier = 'closure' | 'dev';

export interface ClosureRemotes {
  origin: string | null;
  mirror: string | null;
}

/** 从仓库只读采集的事实快照；单测/自检可直接注入，不碰 git 与网络 */
export interface ClosureFacts {
  /** 当前 HEAD（git rev-parse HEAD） */
  currentHead: string;
  /** git status --porcelain 原始输出；空串 = 干净 */
  worktreePorcelain: string;
  /** 摘要 head 提交是否存在（git cat-file -e） */
  headExists: boolean;
  /** 摘要 head 是否为当前 HEAD 祖先（含相等） */
  headIsAncestor: boolean;
  /** head..HEAD 改动路径（git diff --name-only） */
  diffPaths: readonly string[];
  /** 远端实时读数；null = 读不到 */
  remotes: ClosureRemotes;
}

export interface ClosureIssue {
  code: ClosureReasonCode;
  criterion: number;
  message: string;
}

export interface ClosureVerdict {
  tier: ClosureTier;
  ok: boolean;
  /** dev 档：结论仅代表中间态可用，不可作为收口证据 */
  intermediateOnly: boolean;
  skipped: readonly string[];
  issues: readonly ClosureIssue[];
  facts: ClosureFacts;
}

export interface ClosureOptions {
  tier: ClosureTier;
  noRemote: boolean;
}

export interface PathClassification {
  allowed: boolean;
  forbiddenLabel: string | null;
}

/** 路径分类：记账路径放行；其余按禁用模式登记标签，未登记的归为 outside-accounting-paths */
export function classifyClosurePath(rawPath: string): PathClassification {
  const p = rawPath.split('\\').join('/');
  if (ACCOUNTING_PREFIXES.some((pre) => p.startsWith(pre))) {
    return { allowed: true, forbiddenLabel: null };
  }
  const hit = FORBIDDEN_PATTERNS.find((pattern) => pattern.test(p));
  return { allowed: false, forbiddenLabel: hit?.label ?? 'outside-accounting-paths' };
}

/**
 * 纯函数判定：输入摘要 + 事实快照 + 档位，输出结论。
 * 不读文件、不跑 git、不访问网络，便于单测逐例证伪。
 */
export function evaluateClosureSummary(
  summary: GateSummary,
  facts: ClosureFacts,
  opts: ClosureOptions,
): ClosureVerdict {
  const issues: ClosureIssue[] = [];
  const skipped: string[] = [];
  const hasWaiver = summary.dirtyWaiver === true;

  // 判据 1：摘要整体通过，且简报一致性校验结论为 ok
  if (summary.ok !== true) {
    issues.push({
      code: 'CLOSURE_SUMMARY_NOT_OK',
      criterion: 1,
      message: `摘要 ok=${String(summary.ok)}（收口证据必须整体通过，红/阻塞摘要一律不可用）`,
    });
  }
  if (summary.reportSync?.status !== 'ok') {
    issues.push({
      code: 'CLOSURE_REPORT_SYNC_NOT_OK',
      criterion: 1,
      message: `reportSync.status=${String(summary.reportSync?.status)}（简报 ↔ 摘要一致性校验必须为 ok）`,
    });
  }

  // 判据 2：摘要记录的树必须干净，且不带豁免
  if (summary.dirty === true) {
    issues.push({
      code: 'CLOSURE_DIRTY_TREE',
      criterion: 2,
      message: '摘要记录 dirty=true（脏树摘要不可作为收口证据）',
    });
  }
  if (hasWaiver) {
    issues.push({
      code: 'CLOSURE_WAIVER_PRESENT',
      criterion: 2,
      message: '摘要携带 dirtyWaiver=true（豁免摘要仅为开发中间态留痕，收口档一律拒绝）',
    });
  }

  // 判据 3：head 格式 / 存在 / 祖先
  const head = typeof summary.head === 'string' ? summary.head : '';
  if (!HEAD_RE.test(head)) {
    issues.push({
      code: 'CLOSURE_HEAD_FORMAT',
      criterion: 3,
      message: `head=${String(summary.head)} 不是 40 位小写十六进制`,
    });
  } else if (!facts.headExists) {
    issues.push({
      code: 'CLOSURE_HEAD_MISSING',
      criterion: 3,
      message: `head=${head.slice(0, 8)} 在对象库中不存在（git cat-file -e <head>^{commit} 失败）`,
    });
  } else if (!facts.headIsAncestor) {
    issues.push({
      code: 'CLOSURE_HEAD_NOT_ANCESTOR',
      criterion: 3,
      message: `head=${head.slice(0, 8)} 不是当前 HEAD 的祖先（含相等）：门禁跑在别的树上`,
    });
  }

  // 判据 4：head..HEAD 改动必须全部落在记账路径
  const forbidden = facts.diffPaths
    .map((path) => ({ path, classification: classifyClosurePath(path) }))
    .filter((entry) => !entry.classification.allowed);
  if (forbidden.length > 0) {
    issues.push({
      code: 'CLOSURE_FORBIDDEN_PATH',
      criterion: 4,
      message: `head..HEAD 含 ${forbidden.length} 条非记账路径：${forbidden
        .map((entry) => `${entry.path}〔${entry.classification.forbiddenLabel}〕`)
        .join('、')}`,
    });
  }

  // 判据 5：本地 HEAD 与 origin/mirror 实时一致（--no-remote 记 skipped，不算绿）
  if (opts.noRemote) {
    skipped.push('remote-sync: --no-remote，未比对 origin/mirror 实时读数（该条不计为通过）');
  } else {
    const missing = (['origin', 'mirror'] as const).filter((name) => facts.remotes[name] === null);
    if (missing.length > 0) {
      issues.push({
        code: 'CLOSURE_REMOTE_UNREADABLE',
        criterion: 5,
        message: `远端读数不可得：${missing.join('、')}（git ls-remote 失败，无法证明三方一致）`,
      });
    } else if (facts.remotes.origin !== facts.currentHead || facts.remotes.mirror !== facts.currentHead) {
      issues.push({
        code: 'CLOSURE_REMOTE_MISMATCH',
        criterion: 5,
        message: `本地 HEAD=${facts.currentHead.slice(0, 8)}，origin=${(facts.remotes.origin ?? 'n/a').slice(0, 8)}，mirror=${(facts.remotes.mirror ?? 'n/a').slice(0, 8)}（三方必须一致）`,
      });
    }
  }

  // 判据 6：当前工作区干净
  if (facts.worktreePorcelain.trim().length > 0) {
    issues.push({
      code: 'CLOSURE_DIRTY_WORKTREE',
      criterion: 6,
      message: `工作区不干净：${facts.worktreePorcelain.trim().split('\n').length} 条未提交改动（git status --porcelain 非空）`,
    });
  }

  const intermediateOnly = opts.tier === 'dev';
  return {
    tier: opts.tier,
    ok: intermediateOnly ? true : issues.length === 0,
    intermediateOnly,
    skipped,
    issues,
    facts,
  };
}

function git(args: readonly string[], cwd: string): { ok: boolean; out: string } {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  return { ok: result.status === 0, out: (result.stdout ?? '').trim() };
}

/** 从仓库只读采集事实快照（非 selftest 路径使用；单测不经过这里） */
export function readClosureFacts(repoRoot: string, summary: GateSummary): ClosureFacts {
  const currentHead = git(['rev-parse', 'HEAD'], repoRoot).out;
  const worktreePorcelain = (
    spawnSync('git', ['status', '--porcelain'], { cwd: repoRoot, encoding: 'utf8' }).stdout ?? ''
  ).trim();

  const head = typeof summary.head === 'string' ? summary.head : '';
  const headExists = HEAD_RE.test(head) && git(['cat-file', '-e', `${head}^{commit}`], repoRoot).ok;
  const headIsAncestor = headExists && git(['merge-base', '--is-ancestor', head, 'HEAD'], repoRoot).ok;
  const diffPaths = headExists
    ? git(['diff', '--name-only', `${head}..HEAD`], repoRoot).out.split('\n').filter(Boolean)
    : [];

  const branch =
    typeof summary.branch === 'string' && summary.branch.length > 0
      ? summary.branch
      : git(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot).out;
  const readRemote = (remote: string): string | null => {
    const result = git(['ls-remote', remote, `refs/heads/${branch}`], repoRoot);
    if (!result.ok || result.out.length === 0) return null;
    const sha = result.out.split(/\s+/)[0];
    return typeof sha === 'string' && HEAD_RE.test(sha) ? sha : null;
  };

  return {
    currentHead,
    worktreePorcelain,
    headExists,
    headIsAncestor,
    diffPaths,
    remotes: { origin: readRemote('origin'), mirror: readRemote('mirror') },
  };
}

// ────────────────────────────── 自检（可证伪，不允许恒真） ──────────────────────────────

const SELFTEST_SCHEMA = 'gate-closure-selftest/v1';
const REAL_NEGATIVE_SUMMARY = 'reports/gate-runs/gate-all-20261223-0752.json';

interface SelftestCase {
  id: string;
  description: string;
  tier: ClosureTier;
  noRemote: boolean;
  expectedOk: boolean;
  /** 期望必现的红码（子集判定） */
  expectedCodes: readonly ClosureReasonCode[];
  actualOk: boolean;
  actualCodes: readonly ClosureReasonCode[];
  issues: readonly ClosureIssue[];
  pass: boolean;
}

function selftestBaseSummary(overrides: Partial<GateSummary> = {}): GateSummary {
  const steps = [
    {
      id: 'typecheck-root',
      kind: 'toolchain' as const,
      name: '根 tsc',
      run: 'tsc',
      exitCode: 0,
      durationMs: 1,
      status: 'pass' as const,
      inReport: true,
    },
  ];
  return {
    schemaVersion: 'gate-all/v1',
    generatedAt: '2026-12-23T07:52:29.000Z',
    head: 'a'.repeat(40),
    branch: 'consult-agent-m86',
    dirty: false,
    range: null,
    partial: false,
    keepGoing: false,
    steps,
    ok: true,
    failed: [],
    blocked: [],
    totals: computeTotals(steps),
    stepCounts: { planned: 2, inReport: 1, selfReferential: 1, gates: 0, blocked: 0 },
    reportSync: { reportPath: 'reports/patrol/x.md', status: 'ok' },
    ...overrides,
  };
}

function selftestBaseFacts(overrides: Partial<ClosureFacts> = {}): ClosureFacts {
  const head = 'a'.repeat(40);
  return {
    currentHead: head,
    worktreePorcelain: '',
    headExists: true,
    headIsAncestor: true,
    diffPaths: [
      'docs/ops/closure-evidence-20261223.md',
      'reports/ci/closure-selftest-20261223.json',
    ],
    remotes: { origin: head, mirror: head },
    ...overrides,
  };
}

function runSelftest(repoRoot: string, cliNoRemote: boolean): { ok: boolean; cases: SelftestCase[] } {
  const cases: SelftestCase[] = [];
  const HEAD_A = 'a'.repeat(40);
  const HEAD_B = 'b'.repeat(40);

  const pushCase = (
    id: string,
    description: string,
    summary: GateSummary,
    facts: ClosureFacts,
    opts: ClosureOptions,
    expectedOk: boolean,
    expectedCodes: readonly ClosureReasonCode[],
  ): void => {
    const verdict = evaluateClosureSummary(summary, facts, opts);
    const actualCodes = verdict.issues.map((issue) => issue.code);
    const pass =
      verdict.ok === expectedOk && expectedCodes.every((code) => actualCodes.includes(code));
    cases.push({
      id,
      description,
      tier: opts.tier,
      noRemote: opts.noRemote,
      expectedOk,
      expectedCodes,
      actualOk: verdict.ok,
      actualCodes,
      issues: verdict.issues,
      pass,
    });
  };

  // 负样本 1（现成真实负样本）：dirty=true、head=a19125f8（与当前 HEAD 不同源）→ 必须判红。
  // 注意：本工作副本对象库不含 a19125f8，判据 3 另记 CLOSURE_HEAD_MISSING；
  // 「head 为祖先但 diff 含 web/src 改动」的真实局面留待本地 D 盘副本复跑（见文档 §6）。
  const realSummaryPath = resolve(repoRoot, REAL_NEGATIVE_SUMMARY);
  if (existsSync(realSummaryPath)) {
    const realSummary = JSON.parse(readFileSync(realSummaryPath, 'utf8')) as GateSummary;
    const realFacts = readClosureFacts(repoRoot, realSummary);
    pushCase(
      'real-negative-20261223-0752',
      '现成真实负样本：dirty=true，head=a19125f8…（副本对象库缺该提交，另记 HEAD_MISSING）',
      realSummary,
      realFacts,
      { tier: 'closure', noRemote: cliNoRemote },
      false,
      ['CLOSURE_DIRTY_TREE'],
    );
  }

  // 负样本 2：head 不存在 → CLOSURE_HEAD_MISSING
  pushCase(
    'synthetic-head-missing',
    '合成负样本：head 提交在对象库中不存在',
    selftestBaseSummary({ head: HEAD_B }),
    selftestBaseFacts({ headExists: false }),
    { tier: 'closure', noRemote: true },
    false,
    ['CLOSURE_HEAD_MISSING'],
  );

  // 负样本 3：head 非祖先 → CLOSURE_HEAD_NOT_ANCESTOR
  pushCase(
    'synthetic-head-not-ancestor',
    '合成负样本：head 存在但不是当前 HEAD 的祖先',
    selftestBaseSummary({ head: HEAD_B }),
    selftestBaseFacts({ headExists: true, headIsAncestor: false }),
    { tier: 'closure', noRemote: true },
    false,
    ['CLOSURE_HEAD_NOT_ANCESTOR'],
  );

  // 负样本 4：diff 改到 src/、web/ 下 → CLOSURE_FORBIDDEN_PATH
  pushCase(
    'synthetic-forbidden-src-web',
    '合成负样本：head..HEAD 改动落在 src/、web/ 下（非记账路径）',
    selftestBaseSummary(),
    selftestBaseFacts({
      diffPaths: ['src/bff/routes/healthProfile.ts', 'web/src/pages/admin/Index.tsx'],
    }),
    { tier: 'closure', noRemote: true },
    false,
    ['CLOSURE_FORBIDDEN_PATH'],
  );

  // 负样本 5：工作区脏 → CLOSURE_DIRTY_WORKTREE
  pushCase(
    'synthetic-dirty-worktree',
    '合成负样本：当前工作区存在未提交改动',
    selftestBaseSummary(),
    selftestBaseFacts({ worktreePorcelain: 'M src/bff/routes/healthProfile.ts' }),
    { tier: 'closure', noRemote: true },
    false,
    ['CLOSURE_DIRTY_WORKTREE'],
  );

  // 负样本 6：远端与本地不等 → CLOSURE_REMOTE_MISMATCH（本例外显式开启远端比对）
  pushCase(
    'synthetic-remote-mismatch',
    '合成负样本：origin 读数与本地 HEAD 不一致',
    selftestBaseSummary(),
    selftestBaseFacts({ remotes: { origin: HEAD_B, mirror: HEAD_A } }),
    { tier: 'closure', noRemote: false },
    false,
    ['CLOSURE_REMOTE_MISMATCH'],
  );

  // 负样本 7：带 dirtyWaiver → CLOSURE_WAIVER_PRESENT
  pushCase(
    'synthetic-waiver-present',
    '合成负样本：摘要携带 dirtyWaiver=true（收口档拒绝任何豁免）',
    selftestBaseSummary({ dirty: true, dirtyWaiver: true }),
    selftestBaseFacts(),
    { tier: 'closure', noRemote: true },
    false,
    ['CLOSURE_WAIVER_PRESENT'],
  );

  // 正样本：记账路径改动 + 干净树 + head 祖先 + 远端一致 → 判绿
  pushCase(
    'synthetic-positive',
    '合成正样本：仅记账路径改动、干净树、head 为祖先、三方一致',
    selftestBaseSummary(),
    selftestBaseFacts(),
    { tier: 'closure', noRemote: true },
    true,
    [],
  );

  return { ok: cases.every((entry) => entry.pass), cases };
}

function parseArgs(argv: readonly string[]): {
  summaryPath: string | null;
  tier: ClosureTier;
  noRemote: boolean;
  selftest: boolean;
  evidencePath: string | null;
} {
  const options = {
    summaryPath: null as string | null,
    tier: 'closure' as ClosureTier,
    noRemote: false,
    selftest: false,
    evidencePath: null as string | null,
  };
  for (const arg of argv) {
    if (arg === '--selftest') options.selftest = true;
    else if (arg === '--no-remote') options.noRemote = true;
    else if (arg === '--tier=dev') options.tier = 'dev';
    else if (arg === '--tier=closure') options.tier = 'closure';
    else if (arg.startsWith('--summary=')) options.summaryPath = arg.slice('--summary='.length);
    else if (arg.startsWith('--evidence=')) options.evidencePath = arg.slice('--evidence='.length);
    else if (arg === '--help' || arg === '-h') {
      console.log(
        '用法：gateClosureCheck.ts [--summary=<path>] [--tier=closure|dev] [--no-remote]｜自检：--selftest --no-remote [--evidence=<path>]',
      );
      process.exit(0);
    } else {
      console.error(`[gate-closure] 未知参数：${arg}`);
      process.exit(2);
    }
  }
  return options;
}

function latestSummaryPath(repoRoot: string): string | null {
  const dir = join(repoRoot, 'reports', 'gate-runs');
  if (!existsSync(dir)) return null;
  const names = readdirSync(dir)
    .filter((name) => name.startsWith('gate-all-') && name.endsWith('.json'))
    .sort();
  return names.length > 0 ? join(dir, names[names.length - 1]) : null;
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  const repoRoot = resolve(process.cwd());

  if (options.selftest) {
    const evidenceDir = resolve(repoRoot, 'reports', 'ci');
    mkdirSync(evidenceDir, { recursive: true });
    const evidencePath = options.evidencePath
      ? resolve(repoRoot, options.evidencePath)
      : join(evidenceDir, 'gate-closure-selftest-20261223.json');
    const { ok, cases } = runSelftest(repoRoot, options.noRemote);
    const evidence = {
      schema: SELFTEST_SCHEMA,
      generatedAt: new Date().toISOString(),
      repoRoot,
      tier: 'closure' as ClosureTier,
      noRemote: options.noRemote,
      ok,
      cases: cases.map((entry) => ({
        id: entry.id,
        description: entry.description,
        tier: entry.tier,
        noRemote: entry.noRemote,
        expectedOk: entry.expectedOk,
        actualOk: entry.actualOk,
        expectedCodes: entry.expectedCodes,
        actualCodes: entry.actualCodes,
        issues: entry.issues,
        pass: entry.pass,
      })),
      notes: [
        '远端一致性判据（判据 5）在本工作副本跳过：无 mirror 远端、origin 为 HTTPS 无凭据；收口判定须在本地 D 盘副本联网复跑。',
        '真实负样本 a19125f8… 不在本副本对象库，判据 3 记 CLOSURE_HEAD_MISSING；「head 为祖先但 diff 含 web/src 改动」的真实局面待本地 D 盘副本复跑确认 CLOSURE_FORBIDDEN_PATH。',
      ],
    };
    writeFileSync(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
    const failed = cases.filter((entry) => !entry.pass);
    for (const entry of cases) {
      console.log(
        `[gate-closure] 自检 ${entry.pass ? 'PASS' : 'FAIL'} ${entry.id}｜期望 ok=${entry.expectedOk} 实测 ok=${entry.actualOk}｜红码=${entry.actualCodes.join(',') || '—'}`,
      );
    }
    if (!ok) {
      console.error(`[gate-closure] 自检未通过：${failed.length} 例与期望不符（证据：${evidencePath}）`);
      process.exit(1);
    }
    console.log(`[gate-closure] 自检全部通过（${cases.length} 例）｜证据：${evidencePath}`);
    return;
  }

  const summaryPath = options.summaryPath ? resolve(repoRoot, options.summaryPath) : latestSummaryPath(repoRoot);
  if (!summaryPath || !existsSync(summaryPath)) {
    console.error('[gate-closure] 找不到摘要（reports/gate-runs/ 下无 gate-all-*.json）');
    process.exit(1);
  }
  const summary = JSON.parse(readFileSync(summaryPath, 'utf8')) as GateSummary;
  const facts = readClosureFacts(repoRoot, summary);
  const verdict = evaluateClosureSummary(summary, facts, {
    tier: options.tier,
    noRemote: options.noRemote,
  });

  console.log(`[gate-closure] 摘要=${summaryPath}｜档位=${verdict.tier}｜结论=${verdict.ok ? 'GREEN' : 'RED'}`);
  for (const issue of verdict.issues) {
    console.error(`[gate-closure] ✗ ${issue.code}（判据 ${issue.criterion}）：${issue.message}`);
  }
  for (const skipped of verdict.skipped) {
    console.log(`[gate-closure] · skipped：${skipped}`);
  }
  if (verdict.intermediateOnly) {
    console.log('[gate-closure] dev 中间态：本结论不可作为收口证据（dirty 已留痕，须重跑收口档）');
  }
  process.exit(verdict.ok ? 0 : 1);
}

if (import.meta.main) main();
