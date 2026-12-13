/**
 * S33-C3 健康画像错误码三侧贯通矩阵（后端枚举 → 端口/路由码 → 前端文案）
 *
 * 单一口径来源：
 *  1) 后端运行时枚举 `HEALTH_PROFILE_SOURCE_ERROR_CODES`（`src/bff/agents/healthProfileSource.ts`）；
 *  2) 读取期统一失败语义 `classifyProfileReadFailure`（reason / httpStatus / businessCode，运行时实算，不手抄）；
 *  3) 路由落码 `src/bff/routes/healthProfile.ts`（businessCode → ErrorCode.SERVICE_UNAVAILABLE/INTERNAL_ERROR）；
 *  4) 前端 `web/src/api/healthProfile.ts`（`ProfileFailureReason` 联合类型 + `PROFILE_FAILURE_TEXT` 文案表）。
 *
 * 棘轮：
 *  - 后端枚举全集 ⇔ 矩阵行集合（漏登记 / 幽灵行都失败）；
 *  - 每行声明必须与**运行时实算**的 reason/httpStatus/businessCode 一致；
 *  - 前端联合类型 ⇔ 文案表键集合 ⇔ 矩阵前端落点集合（前端不得出现未登记码，矩阵不得缺落点）；
 *  - 仅由 HTTP 层产生的前端码（401/403、404、无状态）必须在源码里有字面证据；
 *  - 路由把 businessCode 翻成响应码的那一行必须是可核对的字面表达式；
 *  - 新码（SOURCE_NOT_CONFIGURED 等）用户可见文案不得出现「已启用 / 已同步 / 已连接 / 已就绪」类表述。
 *
 * 用法：
 *   bun run scripts/ci/healthProfileErrorCodeMatrix.ts            # 打印矩阵并校验退出码
 *   bun run scripts/ci/healthProfileErrorCodeMatrix.ts --write    # 写 docs/api/health-profile-error-codes.generated.md
 *   bun run scripts/ci/healthProfileErrorCodeMatrix.ts --check    # 校验生成文档与当前矩阵逐字一致
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  classifyProfileReadFailure,
  HEALTH_PROFILE_SOURCE_ERROR_CODES,
  HealthProfileSourceError,
  type HealthProfileSourceErrorCode,
} from '../../src/bff/agents/healthProfileSource';

const ROOT = resolve(import.meta.dir, '../..');
const WEB_API_PATH = resolve(ROOT, 'web/src/api/healthProfile.ts');
const ROUTE_PATH = resolve(ROOT, 'src/bff/routes/healthProfile.ts');
const DOC_PATH = resolve(ROOT, 'docs/api/health-profile-error-codes.generated.md');

export type ProfileReadReason = 'TIMEOUT' | 'CONNECTION' | 'QUERY' | 'TRUNCATED' | 'CLOSE' | 'SOURCE_CLOSED';
export type BusinessCode = 'INTERNAL_ERROR' | 'SERVICE_NOT_READY';
export type FrontReason = 'PERMISSION_DENIED' | 'NO_ENTRIES' | 'SERVICE_NOT_READY' | 'TRUNCATED' | 'NETWORK' | 'UNKNOWN';
export type ErrorPhase = 'assembly' | 'read' | 'assembly+read';

export interface ErrorCodeRow {
  /** 后端错误码（与运行时枚举逐字一致） */
  readonly code: HealthProfileSourceErrorCode;
  /** 该码首次出现的阶段：装配期 / 读取期 / 两者都有 */
  readonly phase: ErrorPhase;
  /** 读取期统一失败语义（与 `classifyProfileReadFailure` 实算比对） */
  readonly reason: ProfileReadReason;
  readonly httpStatus: 500 | 503;
  readonly businessCode: BusinessCode;
  /** 前端最终展示落点（`profileFailureFromError` 判定后的 reason） */
  readonly front: FrontReason;
}

/** 仅由 HTTP 层产生、后端枚举里不存在的三个前端码（必须有源码字面证据） */
export interface HttpOnlyFrontReason {
  readonly reason: FrontReason;
  /** 触发条件的可核对字面（web 源码必须逐字包含） */
  readonly evidence: string;
  readonly note: string;
}

export const HTTP_ONLY_FRONT_REASONS: readonly HttpOnlyFrontReason[] = [
  {
    reason: 'PERMISSION_DENIED',
    evidence: 'status === 401 || status === 403 || code === ApiErrorCode.UNAUTHORIZED',
    note: '401/403、40100/40101/40300：权限不足或会话失效（BFF 422/403 之外的鉴权口）',
  },
  {
    reason: 'NO_ENTRIES',
    evidence: 'status === 404 || code === ApiErrorCode.NOT_FOUND',
    note: '404/40400：服务端明确「无该患者条目」，不以空快照兜底',
  },
  {
    reason: 'NETWORK',
    evidence: 'status === undefined',
    note: '无 HTTP 状态：请求未抵达服务端（网络异常 / 超时 / 中断）',
  },
];

/** 装配期码（不进入读取期循环，但运行时仍会被统一归类；漏登记即无法定位前端落点） */
const ASSEMBLY_CODES: ReadonlySet<HealthProfileSourceErrorCode> = new Set([
  'TEST_DATABASE_URL_MISSING',
  'INVALID_CONNECTION_STRING',
  'FORBIDDEN_DATABASE',
  'TEST_DATABASE_MUST_BE_JL_S10_IT',
  'NON_LOOPBACK_HOST',
  'ENV_IDENTICAL_TO_TEST_URL',
  'WRITE_STATEMENT_BLOCKED',
  'WRITE_STATEMENT_RECORDED',
]);

/** 读取期统一失败语义 → 前端落点（路由 503/500 + [TRUNCATED] 标记的合成结果） */
const FRONT_BY_READ_REASON: Record<ProfileReadReason, FrontReason> = {
  TIMEOUT: 'SERVICE_NOT_READY',
  CONNECTION: 'SERVICE_NOT_READY',
  CLOSE: 'SERVICE_NOT_READY',
  SOURCE_CLOSED: 'SERVICE_NOT_READY',
  TRUNCATED: 'TRUNCATED',
  QUERY: 'UNKNOWN',
};

/** 逐码实算（唯一可信来源是 classifyProfileReadFailure；本函数不手抄任何 code→reason 关系） */
export function deriveRow(code: HealthProfileSourceErrorCode): ErrorCodeRow {
  const failure = classifyProfileReadFailure(new HealthProfileSourceError(code, 'matrix-probe'));
  const reason = failure.reason as ProfileReadReason;
  const businessCode = failure.businessCode as BusinessCode;
  const httpStatus = failure.httpStatus === 503 ? 503 : 500;
  return {
    code,
    phase: ASSEMBLY_CODES.has(code) ? 'assembly' : code === 'SOURCE_NOT_CONFIGURED' ? 'assembly+read' : 'read',
    reason,
    httpStatus,
    businessCode,
    front: businessCode === 'SERVICE_NOT_READY' ? 'SERVICE_NOT_READY' : reason === 'TRUNCATED' ? 'TRUNCATED' : FRONT_BY_READ_REASON[reason],
  };
}

export function buildMatrix(): ErrorCodeRow[] {
  return HEALTH_PROFILE_SOURCE_ERROR_CODES.map((code) => deriveRow(code));
}

export interface ParsedWebContract {
  readonly reasons: string[];
  readonly textKeys: string[];
}

const UNION_BLOCK = /export type ProfileFailureReason\s*=([\s\S]*?);/;
const TEXT_BLOCK = /export const PROFILE_FAILURE_TEXT[^=]*=\s*\{([\s\S]*?)\n\};/;
const QUOTED_MEMBER = /'([A-Z][A-Z0-9_]+)'/g;
const TEXT_KEY = /^\s{2}([A-Z][A-Z0-9_]+):/gm;

export function parseWebContract(webText: string): ParsedWebContract {
  const unionMatch = UNION_BLOCK.exec(webText);
  const textMatch = TEXT_BLOCK.exec(webText);
  if (!unionMatch) throw new Error('web/src/api/healthProfile.ts 缺少 ProfileFailureReason 联合类型');
  if (!textMatch) throw new Error('web/src/api/healthProfile.ts 缺少 PROFILE_FAILURE_TEXT 文案表');
  const reasons = [...unionMatch[1].matchAll(QUOTED_MEMBER)].map((match) => match[1]);
  const textKeys = [...textMatch[1].matchAll(TEXT_KEY)].map((match) => match[1]);
  return { reasons, textKeys };
}

export interface MatrixCheckInput {
  readonly matrix: readonly ErrorCodeRow[];
  readonly backendCodes: readonly string[];
  readonly web: ParsedWebContract;
  readonly webText: string;
  readonly routeText: string;
}

/** 用户可见文案里不允许出现的「假绿灯」表述（新码尤其：未配置不得写成已启用） */
export const FORBIDDEN_FRONT_PHRASES = ['已启用', '已同步', '已连接', '已就绪', '已接通'] as const;

/** 路由把 businessCode 翻成响应码的那一行（可核对字面，防止两处口径漂移） */
export const ROUTE_CODE_WIRING =
  "failure.businessCode === 'SERVICE_NOT_READY' ? ErrorCode.SERVICE_UNAVAILABLE : ErrorCode.INTERNAL_ERROR";

export function checkErrorCodeMatrix(input: MatrixCheckInput): string[] {
  const problems: string[] = [];
  const codeSet = new Set(input.backendCodes);
  const rowCodes = new Set(input.matrix.map((row) => row.code));

  for (const code of input.backendCodes) {
    if (!rowCodes.has(code as HealthProfileSourceErrorCode)) problems.push(`后端枚举码未登记到矩阵：${code}`);
  }
  for (const row of input.matrix) {
    if (!codeSet.has(row.code)) problems.push(`矩阵出现未登记（幽灵）码：${row.code}`);
    // 声明必须与运行时实算一致
    const derived = deriveRow(row.code);
    if (
      derived.reason !== row.reason ||
      derived.httpStatus !== row.httpStatus ||
      derived.businessCode !== row.businessCode ||
      derived.front !== row.front ||
      derived.phase !== row.phase
    ) {
      problems.push(
        `矩阵声明与运行时实算不一致：${row.code}（声明 ${row.phase}/${row.reason}/${row.httpStatus}/${row.businessCode}/${row.front}，实算 ${derived.phase}/${derived.reason}/${derived.httpStatus}/${derived.businessCode}/${derived.front}）`,
      );
    }
  }

  // 前端：联合类型 ⇔ 文案表键 ⇔ 矩阵落点 ∪ HTTP 层独有码
  if (input.web.reasons.length === 0) problems.push('前端 ProfileFailureReason 解析为空');
  const duplicates = input.web.reasons.filter((reason, index) => input.web.reasons.indexOf(reason) !== index);
  if (duplicates.length > 0) problems.push(`前端失败原因重复登记：${duplicates.join('、')}`);
  const reasonSet = new Set(input.web.reasons);
  const keySet = new Set(input.web.textKeys);
  for (const reason of input.web.reasons) {
    if (!keySet.has(reason)) problems.push(`前端失败原因缺文案：${reason}（PROFILE_FAILURE_TEXT 未覆盖）`);
  }
  for (const key of input.web.textKeys) {
    if (!reasonSet.has(key)) problems.push(`前端文案表出现未登记原因：${key}（不在 ProfileFailureReason 联合类型内）`);
  }

  const frontTargets = new Set<FrontReason>(input.matrix.map((row) => row.front));
  for (const httpOnly of HTTP_ONLY_FRONT_REASONS) frontTargets.add(httpOnly.reason);
  for (const reason of input.web.reasons) {
    if (!frontTargets.has(reason as FrontReason)) {
      problems.push(`前端原因无后端来源登记：${reason}（矩阵与 HTTP 层独有码都未声明）`);
    }
  }
  for (const target of frontTargets) {
    if (!reasonSet.has(target)) problems.push(`矩阵前端落点在前端不存在：${target}（前端缺该 reason 或拼写漂移）`);
  }

  // HTTP 层独有码：源码字面证据（防「以为有分支其实没有」）
  for (const httpOnly of HTTP_ONLY_FRONT_REASONS) {
    if (!input.webText.includes(httpOnly.evidence)) {
      problems.push(`前端缺少 HTTP 层独有码的分支证据（${httpOnly.reason}）：${httpOnly.evidence}`);
    }
  }

  // 路由落码单一来源
  if (!input.routeText.includes(ROUTE_CODE_WIRING)) {
    problems.push('路由缺少 businessCode → 响应码的单一来源表达式（可能两处口径漂移）');
  }

  // 文案不得出现假绿灯
  const textValues = [...input.webText.matchAll(/^\s{2}[A-Z][A-Z0-9_]+:\s*'([^']*)',?$/gm)].map((m) => m[1]);
  for (const value of textValues) {
    for (const phrase of FORBIDDEN_FRONT_PHRASES) {
      if (value.includes(phrase)) problems.push(`前端文案出现假绿灯表述「${phrase}」：${value.slice(0, 24)}…`);
    }
  }

  return problems;
}

/** 逐项对应表（Markdown；`--write` 落盘，`--check` 逐字比对） */
export function renderMarkdown(matrix: readonly ErrorCodeRow[]): string {
  const lines: string[] = [
    '# 健康画像错误码三侧贯通对应表（自动生成，禁止手改）',
    '',
    '> 生成命令：`bun run scripts/ci/healthProfileErrorCodeMatrix.ts --write`；校验：`--check`。',
    '> 后端枚举取自 `HEALTH_PROFILE_SOURCE_ERROR_CODES`，失败语义取自运行时 `classifyProfileReadFailure` 实算。',
    '',
    '| 后端错误码 | 出现阶段 | 读取期 reason | HTTP | 业务码 | 前端落点 |',
    '| --- | --- | --- | --- | --- | --- |',
  ];
  for (const row of matrix) {
    lines.push(`| \`${row.code}\` | ${row.phase} | ${row.reason} | ${row.httpStatus} | ${row.businessCode} | ${row.front} |`);
  }
  lines.push('', '仅由 HTTP 层产生的前端码（不在后端枚举内，分支字面已棘轮）：', '');
  lines.push('| 前端原因 | 触发条件（源码字面） | 说明 |', '| --- | --- | --- |');
  for (const httpOnly of HTTP_ONLY_FRONT_REASONS) {
    lines.push(`| ${httpOnly.reason} | \`${httpOnly.evidence}\` | ${httpOnly.note} |`);
  }
  lines.push('');
  return lines.join('\n');
}

function readText(path: string): string {
  return readFileSync(path, 'utf8');
}

export function collectAndCheck(): { matrix: ErrorCodeRow[]; problems: string[] } {
  const matrix = buildMatrix();
  const webText = readText(WEB_API_PATH);
  const problems = checkErrorCodeMatrix({
    matrix,
    backendCodes: HEALTH_PROFILE_SOURCE_ERROR_CODES,
    web: parseWebContract(webText),
    webText,
    routeText: readText(ROUTE_PATH),
  });
  return { matrix, problems };
}

function main(argv: string[]): void {
  const { matrix, problems } = collectAndCheck();
  if (problems.length > 0) {
    console.error(problems.join('\n'));
    process.exitCode = 1;
    return;
  }
  const rendered = renderMarkdown(matrix);
  if (argv.includes('--write')) {
    writeFileSync(DOC_PATH, rendered, 'utf8');
    console.log(`已写入 ${DOC_PATH}（${matrix.length} 行 + ${HTTP_ONLY_FRONT_REASONS.length} 行 HTTP 层独有码）`);
    return;
  }
  if (argv.includes('--check')) {
    const current = readText(DOC_PATH);
    if (current !== rendered) {
      console.error('docs/api/health-profile-error-codes.generated.md 与当前矩阵不一致，请跑 --write 重新生成');
      process.exitCode = 1;
      return;
    }
    console.log(`错误码对应表 --check PASS（${matrix.length} + ${HTTP_ONLY_FRONT_REASONS.length} 行）`);
    return;
  }
  for (const row of matrix) {
    console.log(`${row.code.padEnd(32)} ${row.phase.padEnd(12)} ${row.reason.padEnd(13)} ${String(row.httpStatus)} ${row.businessCode.padEnd(18)} ${row.front}`);
  }
  console.log(`\n共 ${matrix.length} 个后端码 + ${HTTP_ONLY_FRONT_REASONS.length} 个 HTTP 层独有前端码；校验 PASS`);
}

if (import.meta.main) main(process.argv.slice(2));
