/**
 * 画像契约「基线/文档随生成器同批提交」机检（CI 第 9 条 · S42-C1）
 *
 * 为什么需要这一条：
 *  - 第 7 条（`healthProfileContractCompat.ts --check`）管「已发布契约有没有被破坏」，
 *    第 29-C3 条（`gen-health-profile-contract-doc.ts --check`）管「文档渲染有没有漂移」；
 *    但两者都只看**当前工作树**，管不住「产物（baseline.json / generated.md）单独改了一笔、
 *    生成器却留在另一笔（或干脆没改）」这种脱钩入库形态 —— 于是 CI 永远绿，历史却已经错。
 *  - 本条只看**提交图**：产物文件被改 ⇒ 同批必须出现生成器（或生成器的契约导出输入源）变更。
 *
 * 判定口径（写死，可复现）：
 *  1) 检查单位 = 一组提交。`--range=A..B` 取 A..B 内所有非合并提交（`A...B` 按 merge-base 解释），
 *     默认取 `BASE_SHA..HEAD`；任一 rev 无法解析即 **fail-closed exit 1**（浅克隆请先 `git fetch --deepen`）。
 *     `--staged` 把「当前暂存区」视作**单个待提交提交**（pre-commit 可用）。
 *  2) 产物集合 P（写死）：`docs/api/health-profile-contract.generated.md`、
 *     `docs/api/health-profile-contract.baseline.json`。
 *  3) 生成器集合 G：`scripts/ci/gen-health-profile-contract-doc.ts`、`scripts/ci/healthProfileContractCompat.ts`，
 *     外加二者 `import` 的仓库内模块（从文件文本静态解析 `from '<相对路径>'`，剔除 `node:` 与包名）——
 *     即「契约导出模块」，改这些模块同样视为生成器侧变更（它们才是产物的真实输入）。
 *  4) 判定：本批内 P 有变更 ⇒ 本批内 G 必须有变更。
 *     · 同提交同现 → `same-commit`（最强形态）；
 *     · 跨提交但都在本批内 → `batch-pair`（允许：rebase/squash 前的多笔提交属同一 PR 批次）；
 *     · 只有 P 无 G → **exit 1**，逐条打印「产物变更但缺生成器同批：<artifact>（由 <sha12> 引入）」；
 *     · 只有 G 无 P → PASS，并提示「生成器变更未带产物，请确认 `--check` 两个门禁仍绿」；
 *     · 两者都没有 → PASS（`skip 无产物变更`）。
 *
 * 用法：
 *   `bun run scripts/ci/healthProfileContractBaselineSync.ts --range=A..B`
 *   `$env:BASE_SHA='<sha>'; bun run scripts/ci/healthProfileContractBaselineSync.ts`
 *   `bun run scripts/ci/healthProfileContractBaselineSync.ts --staged`
 *
 * 边界：只读 git（`rev-parse` / `rev-list` / `diff-tree` / `diff --cached --name-only`）+ 读两个生成器文本；
 * 不写盘、不连库、不出网、不改任何开关默认值。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

/** 产物集合（写死；新增产物必须同步本清单与 runbook） */
export const ARTIFACT_PATHS: readonly string[] = [
  'docs/api/health-profile-contract.generated.md',
  'docs/api/health-profile-contract.baseline.json',
];

/** 生成器入口（写死）：文档生成器 + 基线生成器 */
export const GENERATOR_ENTRY_PATHS: readonly string[] = [
  'scripts/ci/gen-health-profile-contract-doc.ts',
  'scripts/ci/healthProfileContractCompat.ts',
];

export type PairingMode = 'same-commit' | 'batch-pair' | 'none';

export interface BaselineSyncProblem {
  readonly path: string;
  readonly commit: string;
  readonly message: string;
}

export interface BaselineSyncResult {
  readonly ok: boolean;
  readonly mode: 'range' | 'staged';
  readonly range: string | null;
  readonly commits: number;
  readonly artifactPaths: string[];
  readonly generatorPaths: string[];
  readonly pairing: PairingMode;
  readonly problems: BaselineSyncProblem[];
  readonly note: string;
}

interface GitOutcome {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

function git(repoRoot: string, args: readonly string[]): GitOutcome {
  const result = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8' });
  return {
    status: result.status === null ? 1 : result.status,
    stdout: (result.stdout ?? '').trim(),
    stderr: (result.stderr ?? '').trim(),
  };
}

function toPosix(value: string): string {
  return value.replace(/\\/g, '/');
}

function shortSha(sha: string): string {
  return sha.slice(0, 12);
}

/**
 * 从生成器文本里静态解析 `from '<相对路径>'`，折算成仓库相对路径（`src/bff/**.ts`）。
 * 只做文本解析、不 require：解析不到就少一条，绝不因此报错（避免把门禁变成「依赖已装才绿」）。
 */
export function parseGeneratorInputPaths(repoRoot: string): string[] {
  const inputs: string[] = [];
  for (const entry of GENERATOR_ENTRY_PATHS) {
    const file = join(repoRoot, entry);
    if (!existsSync(file)) continue;
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/(?:from|require\()\s*'([^']+)'/g)) {
      const spec = match[1] as string;
      if (spec.startsWith('node:')) continue;
      if (!spec.startsWith('./') && !spec.startsWith('../')) continue;
      const resolved = toPosix(relative(repoRoot, resolve(repoRoot, join('scripts/ci', spec))));
      if (!resolved.startsWith('src/') && !resolved.startsWith('scripts/')) continue;
      // `x.ts` / `x.js` / `x` 三种写法统一成 `.ts` 基名，便于与 git 变更路径对齐
      const normalized = resolved.replace(/\.(js|mjs|cjs|tsx?)$/, '.ts');
      if (!inputs.includes(normalized)) inputs.push(normalized);
    }
  }
  return inputs;
}

/** 生成器侧路径（入口 + 静态解析出的输入源） */
export function generatorPaths(repoRoot: string): string[] {
  return [...GENERATOR_ENTRY_PATHS, ...parseGeneratorInputPaths(repoRoot)];
}

function changedPathsOfCommit(repoRoot: string, sha: string): string[] {
  // --root 让初始提交也能列出文件；--no-renames 避免改名把「删+增」折叠成一条
  const out = git(repoRoot, ['diff-tree', '--no-commit-id', '--name-only', '-r', '--no-renames', '--root', sha]);
  if (out.status !== 0) return [];
  return out.stdout
    .split('\n')
    .map((line) => toPosix(line.trim()))
    .filter((line) => line !== '');
}

function resolveCommit(repoRoot: string, rev: string): string | null {
  const out = git(repoRoot, ['rev-parse', '--verify', `${rev}^{commit}`]);
  if (out.status !== 0) return null;
  return out.stdout.split('\n')[0]?.trim() ?? null;
}

function isGitRepo(repoRoot: string): boolean {
  return git(repoRoot, ['rev-parse', '--is-inside-work-tree']).stdout === 'true';
}

interface BatchInput {
  readonly mode: 'range' | 'staged';
  readonly range: string | null;
  /** 每个提交：sha + 变更路径 */
  readonly commits: { sha: string; paths: string[] }[];
}

function loadRangeBatch(repoRoot: string, rangeArg: string | undefined): BatchInput | string {
  const spec = rangeArg ?? (process.env.BASE_SHA ? `${process.env.BASE_SHA}..HEAD` : '');
  if (spec === '') {
    return '未提供检查范围：请用 --range=A..B，或设置 BASE_SHA（默认 BASE_SHA..HEAD）。缺范围即 fail-closed。';
  }
  const tripleDot = spec.includes('...');
  const parts = spec.split(tripleDot ? '...' : '..');
  if (parts.length !== 2 || parts[0] === '' || parts[1] === '') {
    return `检查范围格式非法：${spec}（应为 A..B 或 A...B）`;
  }
  const [leftRaw, rightRaw] = parts as [string, string];
  const left = resolveCommit(repoRoot, leftRaw);
  if (left === null) {
    return `无法解析范围左端 ${leftRaw}（浅克隆请先 git fetch --deepen / --unshallow）`;
  }
  const right = resolveCommit(repoRoot, rightRaw);
  if (right === null) {
    return `无法解析范围右端 ${rightRaw}`;
  }
  const base = tripleDot ? resolveCommit(repoRoot, `${left}...${right}`) : left;
  if (base === null) {
    return `无法解析 ${left}...${right} 的 merge-base（历史不完整？）`;
  }
  const out = git(repoRoot, ['rev-list', '--no-merges', `${base}..${right}`]);
  if (out.status !== 0) return `git rev-list 失败：${out.stderr}`;
  const shas = out.stdout.split('\n').map((line) => line.trim()).filter((line) => line !== '');
  return {
    mode: 'range',
    range: tripleDot ? `${shortSha(left)}...${shortSha(right)}` : `${shortSha(left)}..${shortSha(right)}`,
    commits: shas.map((sha) => ({ sha, paths: changedPathsOfCommit(repoRoot, sha) })),
  };
}

function loadStagedBatch(repoRoot: string): BatchInput | string {
  const out = git(repoRoot, ['diff', '--cached', '--name-only', '--no-renames']);
  if (out.status !== 0) return `git diff --cached 失败：${out.stderr}`;
  const paths = out.stdout
    .split('\n')
    .map((line) => toPosix(line.trim()))
    .filter((line) => line !== '');
  const head = resolveCommit(repoRoot, 'HEAD');
  return {
    mode: 'staged',
    range: null,
    commits: [{ sha: head === null ? '(no-head)' : `staged@${shortSha(head)}`, paths }],
  };
}

/** 纯判定：给定一批提交（sha + 变更路径）与产物/生成器路径集合，返回结果 */
export function evaluateBatch(input: {
  mode: 'range' | 'staged';
  range: string | null;
  commits: readonly { sha: string; paths: readonly string[] }[];
  artifacts: readonly string[];
  generators: readonly string[];
}): BaselineSyncResult {
  const artifactHits: { path: string; sha: string }[] = [];
  const generatorHits: { path: string; sha: string }[] = [];
  const commitsWithArtifacts = new Set<string>();
  const commitsWithGenerators = new Set<string>();

  for (const commit of input.commits) {
    for (const path of commit.paths) {
      if (input.artifacts.includes(path)) {
        artifactHits.push({ path, sha: commit.sha });
        commitsWithArtifacts.add(commit.sha);
      }
      if (input.generators.includes(path)) {
        generatorHits.push({ path, sha: commit.sha });
        commitsWithGenerators.add(commit.sha);
      }
    }
  }

  const problems: BaselineSyncProblem[] = [];
  let pairing: PairingMode = 'none';
  let note = '';

  if (artifactHits.length === 0) {
    note = generatorHits.length === 0 ? 'skip 无产物变更' : '仅有生成器变更、无产物变更';
  } else if (commitsWithGenerators.size === 0) {
    for (const hit of artifactHits) {
      problems.push({
        path: hit.path,
        commit: hit.sha,
        message: `产物变更但缺生成器同批：${hit.path}（由 ${shortSha(hit.sha)} 引入）；同批未见生成器变更（${GENERATOR_ENTRY_PATHS.join(' / ')} 或其契约导出输入源）`,
      });
    }
    pairing = 'none';
    note = '产物与生成器脱钩';
  } else {
    const sameCommit = [...commitsWithArtifacts].some((sha) => commitsWithGenerators.has(sha));
    pairing = sameCommit ? 'same-commit' : 'batch-pair';
    note =
      pairing === 'same-commit'
        ? '产物与生成器同提交'
        : '产物与生成器跨提交但同批（range 内视为同一 PR 批次）';
  }

  return {
    ok: problems.length === 0,
    mode: input.mode,
    range: input.range,
    commits: input.commits.length,
    artifactPaths: artifactHits.map((hit) => `${hit.path}@${shortSha(hit.sha)}`),
    generatorPaths: generatorHits.map((hit) => `${hit.path}@${shortSha(hit.sha)}`),
    pairing,
    problems,
    note,
  };
}

export function checkBaselineSync(repoRoot: string, options: { range?: string; staged?: boolean }): BaselineSyncResult | string {
  if (!isGitRepo(repoRoot)) {
    return `不是 git 仓库或工作树不可读：${repoRoot}（本条门禁依赖提交图，必须 fail-closed）`;
  }
  const batch = options.staged === true ? loadStagedBatch(repoRoot) : loadRangeBatch(repoRoot, options.range);
  if (typeof batch === 'string') return batch;
  return evaluateBatch({
    mode: batch.mode,
    range: batch.range,
    commits: batch.commits,
    artifacts: ARTIFACT_PATHS,
    generators: generatorPaths(repoRoot),
  });
}

function main(argv: readonly string[]): number {
  const repoRoot = process.cwd();
  const staged = argv.includes('--staged');
  const rangeArg = argv.find((arg) => arg.startsWith('--range='))?.slice('--range='.length);
  const unknown = argv.filter(
    (arg) => arg !== '--staged' && !arg.startsWith('--range=') && arg !== '--check' && arg !== '--help',
  );
  if (argv.includes('--help')) {
    console.log(
      '用法：--range=A..B（或设置 BASE_SHA，默认 BASE_SHA..HEAD）；--staged（检查暂存区，视作单个待提交提交）',
    );
    return 0;
  }
  if (unknown.length > 0) {
    console.error(`[baseline-sync] 未知参数：${unknown.join(' ')}`);
    return 1;
  }

  const result = checkBaselineSync(repoRoot, { range: rangeArg, staged });
  if (typeof result === 'string') {
    console.error(`[baseline-sync] FAIL ${result}`);
    return 1;
  }

  for (const problem of result.problems) {
    console.error(`[baseline-sync] ${problem.message}`);
  }

  if (!result.ok) {
    console.error(
      `[baseline-sync] FAIL 产物变更与生成器脱钩（${result.problems.length} 条）；基线/文档必须与生成器同批提交`,
    );
    return 1;
  }

  const where = result.mode === 'staged' ? 'staged' : `range ${result.range ?? '(default)'}`;
  console.log(
    `[baseline-sync] PASS ${where}：提交 ${result.commits} 个；产物变更 ${result.artifactPaths.length}；生成器变更 ${result.generatorPaths.length}；配对=${result.pairing}（${result.note}）`,
  );
  if (result.generatorPaths.length > 0 && result.artifactPaths.length === 0) {
    console.log('[baseline-sync] 提示：仅生成器变更，请确认两个 --check 门禁（文档 / 基线兼容）仍为绿');
  }
  return 0;
}

if (import.meta.main) {
  process.exit(main(process.argv.slice(2)));
}
