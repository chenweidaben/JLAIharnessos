/**
 * scripts/ci/healthProfileRunbookPolicy.ts — 画像域运维手册「开关登记」双向棘轮（S30-C2）
 *
 * 为什么需要：
 *  - runbook 里的开关名一旦写错（拼写、旧名），值班按错名字改环境变量，比没有文档更危险；
 *  - 代码里新增开关而不登记 runbook，值班根本不知道有这个东西。
 *
 * 双向断言（缺一不可）：
 *  1) `docs/ops/health-profile-runbook.md` 的「开关与环境变量矩阵」里出现的每个名字，
 *     必须是画像域代码里**真实被读取**的环境变量（拼错即红）；
 *  2) 画像域代码里出现的每个环境变量，必须都在矩阵里登记（新增开关不登记即红）。
 *
 * 环境变量集合**从代码扫描得出**，不在此处手抄：扫描 `PROFILE_ENV_SOURCES` 里的
 * `env.NAME` / `process.env.NAME` 出现点。这样新增开关无需改本文件也不会漏网。
 *
 * S32-C3 追加：「切换数据源前必须过的 6 项」节同属本棘轮 —— 删节、缺项、私自增项、重复项都失败。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const RUNBOOK_PATH = 'docs/ops/health-profile-runbook.md';

/** 画像域「开关唯一出口」所在文件（新增开关只应出现在这些文件里） */
export const PROFILE_ENV_SOURCES = [
  'src/bff/agents/healthProfileSource.ts',
  // S31-C1：FHIR 网关桩的两个开关（FHIR_GATEWAY_BASE_URL / FHIR_GATEWAY_TOKEN）只在此文件读取
  'src/bff/agents/healthProfileSourcePort.ts',
  'src/bff/agents/healthProfileEnforce.ts',
  'src/bff/agents/profileAccessLog.ts',
  'src/bff/agents/profileReadMetrics.ts',
  'src/bff/routes/healthProfile.ts',
] as const;

/** 矩阵节的标题前缀（runbook 里必须逐字出现） */
export const ENV_MATRIX_SECTION = '## 开关与环境变量矩阵';

/** 矩阵行格式：| `ENV_NAME` | 默认值 | 生效条件 | 影响 | */
const MATRIX_ROW = /^\| `([A-Z][A-Z0-9_]+)` \|/;

/**
 * 数据源切换 checklist 节（S32-C3）：切换 `HEALTH_PROFILE_SOURCE`（或装配 FHIR 网关）前必须逐项过。
 * 双向棘轮：节缺失或 6 项缺任一项 → 失败；多出未登记项 → 失败（防止清单被随手改写/稀释）。
 */
export const SWITCH_CHECKLIST_SECTION = '## 切换数据源前必须过的 6 项';

/** 6 项的规范名（runbook 里以 `1. **名称**：…` 形式出现，逐字一致） */
export const SWITCH_CHECKLIST_ITEMS = [
  '构造期 fail-closed 复核',
  '只读双重证明',
  '超时与行数上限',
  '探针零外发',
  '错误分类映射',
  '回滚到 memory 一行装配',
] as const;

/** 抽取某个节里编号项的名称（`1. **xxx**：…`），遇到下一个 `## ` 标题即停 */
export function parseNumberedItems(text: string, section: string): string[] {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => line.startsWith(section));
  if (start < 0) return [];
  const items: string[] = [];
  const itemRow = /^\d+\. \*\*(.+?)\*\*/;
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.startsWith('## ')) break;
    const match = itemRow.exec(line);
    if (match !== null) items.push(match[1]);
  }
  return items;
}

/** 抽取 checklist 节里编号项的名称（`1. **xxx**：…`） */
export function parseSwitchChecklistItems(text: string): string[] {
  return parseNumberedItems(text, SWITCH_CHECKLIST_SECTION);
}

/**
 * 运维端点值班处置节（S35-C2）：`/source` 与 `/transport` 的「看什么、找谁、禁止什么」。
 * 双向棘轮：节缺失、5 项缺任一项、私自增项、重复项都失败（与 switch checklist 同一套判定口径）。
 */
export const OPS_ENDPOINT_TRIAGE_SECTION = '## `/source` 与 `/transport` 值班处置';

export const OPS_ENDPOINT_TRIAGE_ITEMS = [
  '`/source` 先看 `kind` 与 `configured`',
  '`/source` 的 reason 码表逐条对照',
  '`/transport` 先分清三态',
  '`/transport` 有样本时看哪几个数',
  '禁止把 `baseOrigin` 或令牌状态发到外部群',
] as const;

/** 运维端点处置节的双向校验（纯函数，便于反证） */
export function checkOpsEndpointTriageText(text: string): string[] {
  const problems: string[] = [];
  if (!text.includes(OPS_ENDPOINT_TRIAGE_SECTION)) {
    return [`runbook 缺少「${OPS_ENDPOINT_TRIAGE_SECTION}」节（/source 与 /transport 值班处置必须成节，删节即视为守护失效）`];
  }
  const items = parseNumberedItems(text, OPS_ENDPOINT_TRIAGE_SECTION);
  if (items.length === 0) problems.push(`「${OPS_ENDPOINT_TRIAGE_SECTION}」节没有任何编号项`);
  for (const expected of OPS_ENDPOINT_TRIAGE_ITEMS) {
    if (!items.includes(expected)) problems.push(`运维端点处置缺少项：${expected}`);
  }
  for (const item of items) {
    if (!(OPS_ENDPOINT_TRIAGE_ITEMS as readonly string[]).includes(item)) {
      problems.push(`运维端点处置出现未登记项：${item}（口径变更必须同步改 OPS_ENDPOINT_TRIAGE_ITEMS 与测试）`);
    }
  }
  if (new Set(items).size !== items.length) problems.push('运维端点处置存在重复项');
  return problems;
}

/** checklist 双向校验（纯函数，便于反证） */
export function checkSwitchChecklistText(text: string): string[] {
  const problems: string[] = [];
  const items = parseSwitchChecklistItems(text);
  if (!text.includes(SWITCH_CHECKLIST_SECTION)) {
    return [`runbook 缺少「${SWITCH_CHECKLIST_SECTION}」节（切换数据源前必须过 6 项，删节即视为守护失效）`];
  }
  if (items.length === 0) problems.push(`「${SWITCH_CHECKLIST_SECTION}」节没有任何编号项`);
  for (const expected of SWITCH_CHECKLIST_ITEMS) {
    if (!items.includes(expected)) problems.push(`切换 checklist 缺少项：${expected}`);
  }
  for (const item of items) {
    if (!(SWITCH_CHECKLIST_ITEMS as readonly string[]).includes(item)) {
      problems.push(`切换 checklist 出现未登记项：${item}（6 项口径变更必须同步改 SWITCH_CHECKLIST_ITEMS 与测试）`);
    }
  }
  if (new Set(items).size !== items.length) problems.push('切换 checklist 存在重复项');
  return problems;
}

/** 从一段代码文本里收集被读取的环境变量名 */
export function collectEnvNamesFromSource(text: string): string[] {
  const names = new Set<string>();
  const re = /\benv\.([A-Z][A-Z0-9_]+)/g;
  let match = re.exec(text);
  while (match !== null) {
    names.add(match[1]);
    match = re.exec(text);
  }
  return [...names].sort();
}

/** 从仓库源码扫描画像域环境变量全集 */
export function collectProfileEnvNames(repoRoot: string): string[] {
  const names = new Set<string>();
  for (const rel of PROFILE_ENV_SOURCES) {
    const text = readFileSync(join(repoRoot, rel), 'utf8');
    for (const name of collectEnvNamesFromSource(text)) names.add(name);
  }
  return [...names].sort();
}

/** 从 runbook 文本里抽取矩阵节登记的环境变量名 */
export function parseRunbookEnvNames(text: string): string[] {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => line.startsWith(ENV_MATRIX_SECTION));
  if (start < 0) return [];
  const names: string[] = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.startsWith('## ')) break;
    const match = MATRIX_ROW.exec(line);
    if (match !== null) names.push(match[1]);
  }
  return names.sort();
}

export interface RunbookCheckResult {
  ok: boolean;
  problems: string[];
  /** 代码里真实存在的环境变量全集（便于单测与简报逐字比对） */
  codeEnvNames: string[];
  /** runbook 里登记的名字 */
  documentedEnvNames: string[];
}

/** 纯函数校验（便于反证用例传入伪文本） */
export function checkRunbookText(text: string, repoRoot: string): RunbookCheckResult {
  const codeEnvNames = collectProfileEnvNames(repoRoot);
  const documentedEnvNames = parseRunbookEnvNames(text);
  const problems: string[] = [];

  if (documentedEnvNames.length === 0) {
    problems.push(`runbook 缺少「${ENV_MATRIX_SECTION}」或该节没有任何登记行`);
  }
  for (const name of documentedEnvNames) {
    if (!codeEnvNames.includes(name)) problems.push(`runbook 登记了代码中不存在的开关：${name}（拼写错误或已下线未清理）`);
  }
  for (const name of codeEnvNames) {
    if (!documentedEnvNames.includes(name)) problems.push(`代码里的开关未登记到 runbook：${name}（新增开关必须同步值班手册）`);
  }
  if (new Set(documentedEnvNames).size !== documentedEnvNames.length) {
    problems.push('runbook 矩阵存在重复登记行');
  }

  // S32-C3：切换数据源前的 6 项 checklist 也纳入同一棘轮（删节 / 缺项 / 增项都失败）
  problems.push(...checkSwitchChecklistText(text));

  // S35-C2：/source 与 /transport 值班处置节同属本棘轮（删节 / 缺项 / 增项 / 重复都失败）
  problems.push(...checkOpsEndpointTriageText(text));

  return { ok: problems.length === 0, problems, codeEnvNames, documentedEnvNames };
}

/** 读仓库内 runbook 做校验（CLI / 单测入口） */
export function checkRunbook(repoRoot: string): RunbookCheckResult {
  return checkRunbookText(readFileSync(join(repoRoot, RUNBOOK_PATH), 'utf8'), repoRoot);
}
