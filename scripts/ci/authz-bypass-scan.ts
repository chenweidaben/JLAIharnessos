#!/usr/bin/env bun
/**
 * CI 前置：权限旁路扫描（S19-C1）
 *
 * 用法：`bun run scripts/ci/authz-bypass-scan.ts`
 * 退出码：0 = 通过；1 = 存在违规（CI step 必须因此中止，不允许 `continue-on-error` / `if:` 跳过）。
 *
 * 判定与单测棘轮同源：全部规则、白名单与基线来自 `authzBypassPolicy.ts`，
 * 本脚本只负责「跑一次 + 打印 + 映射退出码」。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { resolve } from 'node:path';

import {
  checkRolePolicyInvariants,
  HELPER_CALL_BASELINE,
  scanAuthzBypass,
} from './authzBypassPolicy.js';
import { checkCiGateSteps } from './ciWorkflowPolicy.js';

const repoRoot = resolve(import.meta.dir, '..', '..');
const result = scanAuthzBypass(repoRoot);
const invariants = checkRolePolicyInvariants(repoRoot);
const ciStructure = checkCiGateSteps(repoRoot);

console.info(`[authz-bypass-scan] ${result.summary}`);
console.info(`[authz-bypass-scan] CI 结构棘轮：${ciStructure.ok ? 'PASS' : 'FAIL'}（前置门禁 step ${ciStructure.positions.length} 条）`);
if (!ciStructure.ok) {
  for (const p of ciStructure.problems) console.error(`  ✗ CI 结构 ${p}`);
}
if (result.hits.length > 0) {
  for (const hit of result.hits) console.error(`  ✗ 内联旁路 ${hit.file}:${hit.line}  ${hit.text}`);
}
if (result.exportViolations.length > 0) {
  for (const v of result.exportViolations) console.error(`  ✗ helper 导出面 ${v.file}:${v.line}  ${v.text}`);
}
if (!invariants.ok) {
  for (const p of invariants.problems) console.error(`  ✗ 不变量 ${p}`);
}
if (result.authzSelfBypass !== HELPER_CALL_BASELINE.authzSelfBypass) {
  console.error(`  ✗ authz.ts 内联旁路 ${result.authzSelfBypass} 处，期望 ${HELPER_CALL_BASELINE.authzSelfBypass} 处`);
}
if (result.callSites.length !== HELPER_CALL_BASELINE.callSites) {
  console.error(`  ✗ helper 调用点 ${result.callSites.length}，基线 ${HELPER_CALL_BASELINE.callSites}（新增/删除必须显式改基线并在评审说明）`);
}
if (result.callFiles !== HELPER_CALL_BASELINE.callFiles) {
  console.error(`  ✗ helper 覆盖文件 ${result.callFiles}，基线 ${HELPER_CALL_BASELINE.callFiles}`);
}
for (const lang of result.languages) {
  if (lang.ok) continue;
  for (const hit of lang.offenders) console.error(`  ✗ [${lang.language}] 内联角色判定 ${hit.file}:${hit.line}  ${hit.text}`);
  console.error(`  ✗ [${lang.language}] ${lang.summary}`);
}

if (!result.ok || !invariants.ok || !ciStructure.ok) {
  console.error('[authz-bypass-scan] FAIL');
  process.exit(1);
}
console.info('[authz-bypass-scan] PASS');
