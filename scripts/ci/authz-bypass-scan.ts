#!/usr/bin/env bun
/**
 * CI 前置：权限旁路扫描（S19-C1 / S21-C3）
 *
 * 用法：
 *   `bun run scripts/ci/authz-bypass-scan.ts`                —— 全量（TS + Java + Python + CI 结构）
 *   `bun run scripts/ci/authz-bypass-scan.ts --only=python`  —— 只收紧 Python 侧（python-test 作业用）
 * 退出码：0 = 通过；1 = 存在违规（CI step 必须因此中止，不允许 `continue-on-error` / `if:` 跳过）。
 *
 * 判定与单测棘轮同源：全部规则、白名单与基线来自 `authzBypassPolicy.ts`，
 * 本脚本只负责「跑一次 + 打印 + 映射退出码」，不另写一套规则。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { resolve } from 'node:path';

import {
  checkRolePolicyInvariants,
  HELPER_CALL_BASELINE,
  PROFILE_PERMISSION_GATES,
  scanAuthzBypass,
} from './authzBypassPolicy.js';
import { checkCiGateSteps } from './ciWorkflowPolicy.js';

const repoRoot = resolve(import.meta.dir, '..', '..');

/** `--only=python[,java]`：只对指定语言生效（未指定 = 全量，含 TS 侧与 CI 结构棘轮） */
const onlyArg = process.argv.find((arg) => arg.startsWith('--only='));
const only = onlyArg
  ? new Set(onlyArg.slice('--only='.length).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean))
  : null;
const includeTs = only === null || only.has('ts');

const result = scanAuthzBypass(repoRoot);
const invariants = checkRolePolicyInvariants(repoRoot);
const ciStructure = checkCiGateSteps(repoRoot);
const languageChecks = result.languages.filter((lang) => only === null || only.has(lang.language.toLowerCase()));

let failed = false;
if (includeTs) {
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
  if (
    result.hits.length > 0
    || result.exportViolations.length > 0
    || !invariants.ok
    || !ciStructure.ok
    || result.authzSelfBypass !== HELPER_CALL_BASELINE.authzSelfBypass
    || result.callSites.length !== HELPER_CALL_BASELINE.callSites
    || result.callFiles !== HELPER_CALL_BASELINE.callFiles
  ) {
    failed = true;
  }
} else {
  console.info(`[authz-bypass-scan] --only=${[...only ?? []].join(',')}（TS 侧与 CI 结构棘轮由 unit-test 作业负责）`);
}

for (const lang of languageChecks) {
  console.info(`[authz-bypass-scan] [${lang.language}] ${lang.summary}`);
  if (lang.ok) continue;
  for (const hit of lang.offenders) console.error(`  ✗ [${lang.language}] 内联角色判定 ${hit.file}:${hit.line}  ${hit.text}`);
  console.error(`  ✗ [${lang.language}] ${lang.summary}`);
  failed = true;
}

if (only !== null && languageChecks.length === 0) {
  console.error(`  ✗ --only=${[...only].join(',')} 未匹配到任何语言目标（可选：${result.languages.map((l) => l.language.toLowerCase()).join(',')}）`);
  failed = true;
}

if (failed) {
  console.error('[authz-bypass-scan] FAIL');
  process.exit(1);
}

// S24-C2：画像权限码门禁「必须存在」检查对任何 --only 模式都生效（删掉门禁同样必须失败）
if (result.missingGates.length > 0) {
  for (const gate of result.missingGates) {
    console.error(`  ✗ [profile-gate] ${gate.name} 缺失或命中不足（${gate.file}，至少 ${gate.minHits} 处）：${gate.description}`);
  }
  console.error('[authz-bypass-scan] FAIL（profile-gate）');
  process.exit(1);
}
if (includeTs) {
  console.info(`[authz-bypass-scan] 画像门禁：${PROFILE_PERMISSION_GATES.length - result.missingGates.length}/${PROFILE_PERMISSION_GATES.length} 齐全`);
}
console.info('[authz-bypass-scan] PASS');
