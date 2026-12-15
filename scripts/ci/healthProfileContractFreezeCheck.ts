/**
 * 契约冻结校验（S47-C1 流水线第 contract-freeze 步）
 *
 * 把 r62–r65 每轮都用 PowerShell 手拼的三件事固化成一条命令：
 *  1) 契约文档**行数**必须是 366（多一行少一行都算口径变了）；
 *  2) 前 177 行 + 结尾换行的 SHA256 必须等于冻结指纹（防「悄悄改开头结构、行数不变」）；
 *  3) 快照基线 `tests/fixtures/health-profile-r43-baseline.json` **不得被改**（与 HEAD 逐字一致）。
 *
 * 只读、不写盘。任一不符 exit=1 并打印具体差异。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';

const REPO_ROOT = resolve(process.cwd());

export const CONTRACT_DOC_PATH = 'docs/api/health-profile-contract.generated.md';
export const BASELINE_PATH = 'tests/fixtures/health-profile-r43-baseline.json';
export const EXPECTED_LINES = 366;
export const EXPECTED_PREFIX_SHA256 =
  '256ffe67c32f20a659b00de699a52230dba440bfec2bbdbfad2661d4f3723701';
export const PREFIX_LINE_COUNT = 177;

export interface FreezeCheckResult {
  ok: boolean;
  problems: string[];
  facts: { lines: number; prefixSha256: string; baselineUnchanged: boolean };
}

function gitDiffQuiet(path: string): boolean {
  // 工作区 + 暂存区都不得有改动
  const worktree = spawnSync('git', ['diff', '--quiet', 'HEAD', '--', path], { cwd: REPO_ROOT });
  if (worktree.status !== 0) return false;
  const staged = spawnSync('git', ['diff', '--cached', '--quiet', 'HEAD', '--', path], { cwd: REPO_ROOT });
  return staged.status === 0;
}

export function checkContractFreeze(repoRoot: string = REPO_ROOT): FreezeCheckResult {
  const problems: string[] = [];
  const docText = readFileSync(join(repoRoot, CONTRACT_DOC_PATH), 'utf8');
  const normalized = docText.replace(/\r\n/g, '\n');
  const lines = normalized.endsWith('\n') ? normalized.split('\n').length - 1 : normalized.split('\n').length;

  if (lines !== EXPECTED_LINES) {
    problems.push(`契约文档行数 ${lines}，冻结值 ${EXPECTED_LINES}`);
  }

  const lineList = normalized.split('\n');
  const prefix = `${lineList.slice(0, PREFIX_LINE_COUNT).join('\n')}\n`;
  const prefixSha256 = createHash('sha256').update(prefix, 'utf8').digest('hex');
  if (prefixSha256 !== EXPECTED_PREFIX_SHA256) {
    problems.push(`前 ${PREFIX_LINE_COUNT} 行指纹 ${prefixSha256}，冻结值 ${EXPECTED_PREFIX_SHA256}`);
  }

  const baselineUnchanged = gitDiffQuiet(BASELINE_PATH);
  if (!baselineUnchanged) {
    problems.push(`快照基线 ${BASELINE_PATH} 与 HEAD 不一致（基线只许由生成器同批更新，不许手改）`);
  }

  return { ok: problems.length === 0, problems, facts: { lines, prefixSha256, baselineUnchanged } };
}

function main(): void {
  const result = checkContractFreeze();
  const { lines, prefixSha256 } = result.facts;
  console.log(
    `[contract-freeze] 行数=${lines}｜前缀指纹=${prefixSha256}｜基线未改=${result.facts.baselineUnchanged}`,
  );
  if (!result.ok) {
    for (const problem of result.problems) console.error(`[contract-freeze] FAIL：${problem}`);
    process.exit(1);
  }
  console.log('[contract-freeze] PASS（366 行 + 前 177 行指纹 + 基线未改）');
}

if (import.meta.main) main();
