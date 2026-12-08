/**
 * scripts/ci/eslint-gate.mjs — ESLint 基线棘轮门禁（按文件 × 规则计数，只降不升）
 *
 * 用法：
 *   node scripts/ci/eslint-gate.mjs                 # 校验：新增/恶化即失败
 *   node scripts/ci/eslint-gate.mjs --update       # 把当前实际计数写回基线（消减后收紧）
 *   node scripts/ci/eslint-gate.mjs --report       # 只打印超出与改善明细，不改退出码
 *
 * 取代原先「全仓错误总数 <= 1291」的单数字基线。单数字基线有两个漏洞：
 *   1. 在 A 文件新增 10 个错误、同时在 B 文件修掉 10 个，总数不变却放行了劣化；
 *   2. 新文件带着错误进入仓库，只要别处有消减就能被抵消。
 * 本门禁以 scripts/ci/eslint-baseline.json 中「文件 → 规则 → 计数」为准：
 *   - 基线外的文件出现任何 error → 失败（新代码必须零错误）
 *   - 基线内文件某规则的 error 数超过基线 → 失败
 *   - 低于基线视为改善，可用 --update 写回，使基线单调收紧
 *
 * 退出码：0 通过；1 存在劣化；2 运行错误。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司。Apache-2.0。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ESLint } from 'eslint';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BASELINE_FILE = path.join(REPO_ROOT, 'scripts/ci/eslint-baseline.json');
const LINT_TARGETS = ['src'];

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function loadBaseline() {
  const raw = JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8'));
  const map = new Map();
  let total = 0;
  for (const [file, rules] of Object.entries(raw)) {
    const perRule = new Map();
    for (const [rule, count] of Object.entries(rules)) {
      perRule.set(rule, count);
      total += count;
    }
    map.set(toPosix(file), perRule);
  }
  return { map, total };
}

/** 把 ESLint 结果折叠为 文件 → 规则 → error 数（只统计 severity=2）。 */
function foldResults(results) {
  const map = new Map();
  let total = 0;
  for (const r of results) {
    const perRule = new Map();
    for (const m of r.messages) {
      if (m.severity !== 2) continue;
      perRule.set(m.ruleId, (perRule.get(m.ruleId) ?? 0) + 1);
      total += 1;
    }
    if (perRule.size > 0) map.set(toPosix(path.relative(REPO_ROOT, r.filePath)), perRule);
  }
  return { map, total };
}

function serialize(actual) {
  const out = {};
  for (const file of [...actual.keys()].sort()) {
    const rules = {};
    for (const rule of [...actual.get(file).keys()].sort()) rules[rule] = actual.get(file).get(rule);
    out[file] = rules;
  }
  return `${JSON.stringify(out, null, 2)}\n`;
}

async function main() {
  const argv = new Set(process.argv.slice(2));
  for (const a of argv) {
    if (!['--update', '--report'].includes(a)) {
      console.error(`[eslint-gate] 未知参数 ${a}`);
      process.exit(2);
    }
  }
  const update = argv.has('--update');
  const reportOnly = argv.has('--report');

  const baseline = loadBaseline();
  const eslint = new ESLint({ cwd: REPO_ROOT, errorOnUnmatchedPattern: false });
  const results = await eslint.lintFiles(LINT_TARGETS);
  const actual = foldResults(results);

  const regressions = [];
  const improvements = [];
  for (const [file, rules] of actual.map) {
    const base = baseline.map.get(file);
    for (const [rule, count] of rules) {
      const allowed = base?.get(rule) ?? 0;
      if (count > allowed) regressions.push({ file, rule, allowed, actual: count, isNewFile: !base });
    }
  }
  for (const [file, rules] of baseline.map) {
    const act = actual.map.get(file);
    for (const [rule, allowed] of rules) {
      const count = act?.get(rule) ?? 0;
      if (count < allowed) improvements.push({ file, rule, allowed, actual: count });
    }
  }

  console.log(`[eslint-gate] 基线 ${baseline.total} 个 error / ${baseline.map.size} 个文件；当前 ${actual.total} 个 error / ${actual.map.size} 个文件`);

  if (regressions.length > 0) {
    console.error(`[eslint-gate] FAIL 发现 ${regressions.length} 处劣化（新增文件必须零错误，存量文件只允许减少）：`);
    for (const r of regressions.slice(0, 80)) {
      console.error(`  ${r.file}  ${r.rule}  基线 ${r.allowed} → 当前 ${r.actual}${r.isNewFile ? '（基线外文件）' : ''}`);
    }
    if (regressions.length > 80) console.error(`  ... 另有 ${regressions.length - 80} 处未展示`);
  }
  if (improvements.length > 0) {
    const saved = improvements.reduce((s, i) => s + (i.allowed - i.actual), 0);
    console.log(`[eslint-gate] 改善 ${improvements.length} 处（共减少 ${saved} 个 error），可执行 --update 收紧基线`);
  }

  if (update) {
    fs.writeFileSync(BASELINE_FILE, serialize(actual));
    console.log(`[eslint-gate] 基线已写回：${actual.total} 个 error / ${actual.map.size} 个文件`);
    if (regressions.length > 0) {
      console.warn(`[eslint-gate] 警告：本次写回吸收了 ${regressions.length} 处劣化，请确认这是有意为之。`);
    }
    process.exit(0);
  }

  if (reportOnly) process.exit(0);
  process.exit(regressions.length > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('[eslint-gate] 运行失败:', err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(2);
});
