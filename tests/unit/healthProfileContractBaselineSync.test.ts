/**
 * S42-C1：契约「基线/文档随生成器同批提交」机检单测（临时 git 仓库夹具）
 *
 * 为什么用临时仓库：这条门禁的判定对象是**提交图**而不是工作树文本，
 * 只有真造几个 git 提交，才能证明「脱钩一笔必红、同批必绿」不是纸面规则。
 *
 * 覆盖（与 runbook 写死的口径一一对应）：
 *  A) 只改产物、不加生成器 → exit 1；
 *  B) 产物 + 生成器同提交 → exit 0（same-commit）；
 *  C) 产物与生成器分两提交但都在 range 内 → exit 0（batch-pair，PR 批次口径）；
 *  D) 非产物提交 → 跳过 exit 0；
 *  E) 未给范围（无 --range 且无 BASE_SHA）→ fail-closed exit 1；
 *  F) `--staged`：只暂存产物 → exit 1；暂存产物 + 生成器 → exit 0；
 *  G) 非 git 目录 → exit 1。
 *
 * 只读本地 git、只写临时目录；不连库、不出网。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { afterAll, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import {
  ARTIFACT_PATHS,
  GENERATOR_ENTRY_PATHS,
  evaluateBatch,
  generatorPaths,
} from '../../scripts/ci/healthProfileContractBaselineSync';

const REPO_ROOT = resolve(import.meta.dir, '..', '..');
const SCRIPT = join(REPO_ROOT, 'scripts', 'ci', 'healthProfileContractBaselineSync.ts');
const BUN = process.env.BUN_EXE ?? Bun.which('bun') ?? process.execPath;

const GEN_DOC = 'scripts/ci/gen-health-profile-contract-doc.ts';
const GEN_COMPAT = 'scripts/ci/healthProfileContractCompat.ts';
const GENERATED_MD = 'docs/api/health-profile-contract.generated.md';
const BASELINE_JSON = 'docs/api/health-profile-contract.baseline.json';
const CONTRACT_SRC = 'src/bff/agents/healthProfileContract.ts';

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响结论（临时目录随系统回收）
    }
  }
});

function git(cwd: string, args: string[]): { status: number; stdout: string; stderr: string } {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  return { status: result.status ?? 1, stdout: (result.stdout ?? '').trim(), stderr: (result.stderr ?? '').trim() };
}

function writeFile(root: string, relative: string, content: string): void {
  const target = join(root, relative);
  mkdirSync(join(target, '..'), { recursive: true });
  writeFileSync(target, content, 'utf8');
}

/** 造一个「像真仓」的最小夹具：生成器入口 + 它 import 的契约导出模块 */
function initFixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'jl-baseline-sync-'));
  tempDirs.push(root);
  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['config', 'user.name', 'fixture']);
  git(root, ['config', 'user.email', 'fixture@example.invalid']);
  git(root, ['config', 'commit.gpgsign', 'false']);
  writeFileSync(join(root, 'README.md'), 'fixture\n', 'utf8');
  writeFile(join(root, ''), GEN_DOC, "import { PROFILE_SNAPSHOT_KEYS } from '../../src/bff/agents/healthProfileContract.js';\nconsole.log('gen doc v1');\n");
  writeFile(join(root, ''), GEN_COMPAT, "import { buildContractSnapshot } from '../../src/bff/agents/healthProfileContract.js';\nconsole.log('compat v1');\n");
  writeFile(join(root, ''), CONTRACT_SRC, 'export const PROFILE_SNAPSHOT_KEYS = ["version"] as const;\n');
  writeFile(join(root, ''), GENERATED_MD, '# contract v1\n');
  writeFile(join(root, ''), BASELINE_JSON, '{"formatVersion":1}\n');
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'base']);
  return root;
}

function commitAll(root: string, message: string): string {
  git(root, ['add', '-A']);
  const result = git(root, ['commit', '-q', '-m', message]);
  expect(result.status).toBe(0);
  return git(root, ['rev-parse', 'HEAD']).stdout;
}

function runSync(root: string, args: string[], env: Record<string, string> = {}): { status: number; out: string; err: string } {
  const fullEnv: Record<string, string> = {
    ...process.env as Record<string, string>,
    ...env,
  };
  delete fullEnv.BASE_SHA;
  delete fullEnv.CI;
  for (const [key, value] of Object.entries(env)) fullEnv[key] = value;
  const result = spawnSync(BUN, ['run', SCRIPT, ...args], { cwd: root, encoding: 'utf8', env: fullEnv });
  return {
    status: result.status ?? 1,
    out: (result.stdout ?? '').trim(),
    err: (result.stderr ?? '').trim(),
  };
}

/** Windows 上每个夹具要 init+多次 commit+diff-tree，默认 5s 不够（全量并发跑时必超时）；只放宽本案夹具，不碰仓库门禁 */
const GIT_FIXTURE_TIMEOUT_MS = 30000;

describe('S42-C1 契约产物随生成器同批提交（提交图机检）', () => {
  it('集合口径：产物 2 个、生成器入口 2 个，且生成器输入源由 import 静态解析得出', () => {
    expect(ARTIFACT_PATHS).toEqual([GENERATED_MD, BASELINE_JSON]);
    expect(GENERATOR_ENTRY_PATHS).toEqual([GEN_DOC, GEN_COMPAT]);
    const inputs = generatorPaths(REPO_ROOT);
    expect(inputs).toContain(GEN_DOC);
    expect(inputs).toContain(GEN_COMPAT);
    // 真实仓库里两个生成器都 import 了 healthProfileContract.ts（契约导出模块）
    expect(inputs).toContain('src/bff/agents/healthProfileContract.ts');
  });

  it('纯判定：产物只改、生成器没动 → 违规（path 与引入提交都要给全）', () => {
    const result = evaluateBatch({
      mode: 'range',
      range: 'a..b',
      commits: [{ sha: 'abcdef1234567890', paths: [GENERATED_MD] }],
      artifacts: ARTIFACT_PATHS,
      generators: [GEN_DOC, GEN_COMPAT],
    });
    expect(result.ok).toBe(false);
    expect(result.problems[0]?.path).toBe(GENERATED_MD);
    expect(result.problems[0]?.message).toContain('产物变更但缺生成器同批');
  });

  it('A) 只改产物不加生成器 → exit 1（真实临时仓库反证）', () => {
    const root = initFixture();
    writeFile(join(root, ''), GENERATED_MD, '# contract v2 手改\n');
    commitAll(root, 'docs: 手改产物');
    const run = runSync(root, ['--range=HEAD~1..HEAD']);
    expect(run.status).toBe(1);
    expect(run.err).toContain('产物变更但缺生成器同批');
    expect(run.err).toContain(GENERATED_MD);
  }, GIT_FIXTURE_TIMEOUT_MS);

  it('B) 产物 + 生成器同提交 → exit 0（same-commit）', () => {
    const root = initFixture();
    writeFile(join(root, ''), GENERATED_MD, '# contract v2 由生成器产出\n');
    writeFile(join(root, ''), GEN_DOC, "import { PROFILE_SNAPSHOT_KEYS } from '../../src/bff/agents/healthProfileContract.js';\nconsole.log('gen doc v2');\n");
    commitAll(root, 'feat: 生成器与产物同批');
    const run = runSync(root, ['--range=HEAD~1..HEAD']);
    expect(run.status).toBe(0);
    expect(run.out).toContain('配对=same-commit');
  }, GIT_FIXTURE_TIMEOUT_MS);

  it('C) 产物与生成器分两提交、但都在 range 内 → exit 0（batch-pair，口径已写死）', () => {
    const root = initFixture();
    writeFile(join(root, ''), BASELINE_JSON, '{"formatVersion":1,"baselineVersion":2}\n');
    commitAll(root, 'docs: 先落基线');
    writeFile(join(root, ''), GEN_COMPAT, "import { buildContractSnapshot } from '../../src/bff/agents/healthProfileContract.js';\nconsole.log('compat v2');\n");
    commitAll(root, 'feat: 再改基线生成器');
    const run = runSync(root, ['--range=HEAD~2..HEAD']);
    expect(run.status).toBe(0);
    expect(run.out).toContain('配对=batch-pair');
    // 把「产物那一笔」单独拎出来当范围：只剩产物、生成器在范围外 → 必须红，
    // 证明 batch 豁免只对「同批」生效，不是全局免检。
    const single = runSync(root, ['--range=HEAD~2..HEAD~1']);
    expect(single.status).toBe(1);
    expect(single.err).toContain('产物变更但缺生成器同批');
  }, GIT_FIXTURE_TIMEOUT_MS);

  it('D) 非产物提交 → 跳过 exit 0', () => {
    const root = initFixture();
    writeFile(join(root, ''), 'src/bff/agents/unrelated.ts', 'export const x = 1;\n');
    commitAll(root, 'chore: 无关文件');
    const run = runSync(root, ['--range=HEAD~1..HEAD']);
    expect(run.status).toBe(0);
    expect(run.out).toContain('skip 无产物变更');
  }, GIT_FIXTURE_TIMEOUT_MS);

  it('E) 未给范围（无 --range 且无 BASE_SHA）→ fail-closed exit 1', () => {
    const root = initFixture();
    writeFile(join(root, ''), GENERATED_MD, '# contract v2\n');
    commitAll(root, 'docs: 手改产物');
    const run = runSync(root, []);
    expect(run.status).toBe(1);
    expect(run.err).toContain('fail-closed');
  }, GIT_FIXTURE_TIMEOUT_MS);

  it('F) --staged：只暂存产物 → exit 1；暂存产物+生成器 → exit 0', () => {
    const root = initFixture();
    writeFile(join(root, ''), GENERATED_MD, '# contract v2 staged\n');
    git(root, ['add', '--', GENERATED_MD]);
    const onlyArtifact = runSync(root, ['--staged']);
    expect(onlyArtifact.status).toBe(1);
    expect(onlyArtifact.err).toContain('产物变更但缺生成器同批');

    writeFile(join(root, ''), GEN_DOC, "import { PROFILE_SNAPSHOT_KEYS } from '../../src/bff/agents/healthProfileContract.js';\nconsole.log('gen doc v2');\n");
    git(root, ['add', '--', GEN_DOC]);
    const paired = runSync(root, ['--staged']);
    expect(paired.status).toBe(0);
    expect(paired.out).toContain('配对=same-commit');
  }, GIT_FIXTURE_TIMEOUT_MS);

  it('G) 非 git 目录 → exit 1（不得静默绿）', () => {
    const root = mkdtempSync(join(tmpdir(), 'jl-baseline-sync-nogit-'));
    tempDirs.push(root);
    // 夹具自证「真的不在任何仓里」：git 会向上发现祖先 .git，若 %TEMP% 之上残留了空仓（历史调试遗留），
    // 本例会退化成「范围左端解析失败」而非「不是 git 仓库」。用 GIT_CEILING_DIRECTORIES 封顶，
    // 断言不变（仍要求 fail-closed exit 1 + 该原因），只是不让宿主环境把夹具性质改掉。
    const run = runSync(root, ['--range=HEAD~1..HEAD'], { GIT_CEILING_DIRECTORIES: dirname(root) });
    const probe = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: root,
      encoding: 'utf8',
      env: { ...(process.env as Record<string, string>), GIT_CEILING_DIRECTORIES: dirname(root) },
    });
    expect(`${probe.stdout}`.trim()).not.toBe('true');
    expect(run.status).toBe(1);
    expect(run.err).toContain('不是 git 仓库');
  });
});
