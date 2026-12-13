/**
 * scripts/ci/healthProfileLabelLiteralScan.ts — 后端标签「同源」反向扫描（S31-C3）
 *
 * 与前端棘轮（`tests/unit/profileLabelContract.test.ts` 断言面板组件内零标签键字面量）对称，
 * 这里守后端：**除 registry 文件外**，`src/bff` 下任何文件都不得出现 v1 标签键字面量，
 * 也不得手工拼版本段（`:v1`）——服务端一切标签输出都必须经 `buildProfileLabelRegistryExport()` 派生。
 *
 * 三条断言：
 *   1) 字面量扫描：`dimension:slug:vN` 形式字符串 = 0（registry 文件除外）；
 *   2) 版本段扫描：`:v1` / `:v1\`` 手工拼接 = 0（防止「先拼 slug 再拼版本」绕过 1)）；
 *   3) 出口唯一：契约文档生成器（服务端产物）必须引用 `buildProfileLabelRegistryExport(`。
 *
 * 用法：`bun run scripts/ci/healthProfileLabelLiteralScan.ts`（PASS 退出 0，FAIL 退出 1）
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

/** registry 自身（唯一允许出现标签键字面量的文件） */
export const REGISTRY_FILE = 'src/bff/agents/healthProfileLabels.ts';
/** 后端扫描根 */
export const BACKEND_ROOT = 'src/bff';
/** 服务端文档产物生成器（必须经派生出口输出标签） */
export const DOC_GENERATOR_FILE = 'scripts/ci/gen-health-profile-contract-doc.ts';

export const LABEL_KEY_LITERAL_RE = /'((?:demographics|diagnoses|medications|labs|followups|risk):[a-z0-9_-]+:v[0-9]+)'/g;
export const VERSION_FRAGMENT_RE = /:v[0-9]+(?=[`'"])/g;

export interface ScanProblem {
  readonly file: string;
  readonly kind: 'label-literal' | 'version-fragment' | 'missing-export';
  readonly detail: string;
}

export interface ScanResult {
  readonly ok: boolean;
  readonly scannedFiles: number;
  readonly problems: readonly ScanProblem[];
}

/** 单文件文本判定（纯函数，便于反证） */
export function scanBackendText(file: string, text: string): ScanProblem[] {
  const problems: ScanProblem[] = [];
  for (const match of text.matchAll(LABEL_KEY_LITERAL_RE)) {
    const line = text.slice(0, match.index ?? 0).split('\n').length;
    problems.push({ file, kind: 'label-literal', detail: `第 ${line} 行：${match[0]}` });
  }
  for (const match of text.matchAll(VERSION_FRAGMENT_RE)) {
    const line = text.slice(0, match.index ?? 0).split('\n').length;
    problems.push({ file, kind: 'version-fragment', detail: `第 ${line} 行：${match[0]}` });
  }
  return problems;
}

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listTsFiles(full));
      continue;
    }
    if (entry.isFile() && entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

/** 全量扫描（registry 文件与测试文件跳过；`__tests__` 也在 bff 下，一并扫） */
export function runLabelLiteralScan(repoRoot: string): ScanResult {
  const backendDir = join(repoRoot, BACKEND_ROOT);
  const problems: ScanProblem[] = [];
  let scanned = 0;

  for (const file of listTsFiles(backendDir)) {
    const rel = relative(repoRoot, file).split('\\').join('/');
    if (rel === REGISTRY_FILE) continue;
    scanned += 1;
    problems.push(...scanBackendText(rel, readFileSync(file, 'utf8')));
  }

  const generator = readFileSync(join(repoRoot, DOC_GENERATOR_FILE), 'utf8');
  if (!generator.includes('buildProfileLabelRegistryExport(')) {
    problems.push({
      file: DOC_GENERATOR_FILE,
      kind: 'missing-export',
      detail: '文档生成器未使用 registry 派生出口（可能又抄了一份标签清单）',
    });
  }

  return { ok: problems.length === 0, scannedFiles: scanned, problems };
}

function main(): number {
  const repoRoot = join(import.meta.dir, '..', '..');
  const result = runLabelLiteralScan(repoRoot);
  if (result.ok) {
    console.log(`[label-scan] PASS 扫描 ${result.scannedFiles} 个后端文件：标签字面量 0、版本拼接 0、派生出口已引用`);
    return 0;
  }
  console.error(`[label-scan] FAIL ${result.problems.length} 处`);
  for (const problem of result.problems) console.error(`  - [${problem.kind}] ${problem.file} ${problem.detail}`);
  return 1;
}

if (import.meta.main) {
  process.exitCode = main();
}

