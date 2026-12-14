/**
 * 健康画像域 · FHIR `OperationOutcome` 结构化解析（S39-C1：**只作证据，不改权威映射**）
 *
 * 为什么做：上游 4xx/5xx 的错误体里，`OperationOutcome.issue[].code` 是机器可读的失败原因（invalid / not-found /
 * forbidden…），对值班定位有价值；但同一个 issue 的 `diagnostic` / `details.text` / `expression` 里
 * **经常直接写患者姓名、`patientRef`、甚至请求头片段**（FHIR 服务端习惯把出错请求回显在诊断文本里）。
 * 所以这里只做一件事：把 `code` + `severity` 抽成枚举级证据，原文一个字符都不进内存中的结果、日志、错误消息或响应体。
 *
 * 三条硬约束：
 *  1) **权威映射不变**：`FHIR_HTTP_STATUS_TO_CODE` 仍是唯一的错误码来源；本模块的结论只写入
 *     `/transport.lastOperationOutcomeCode`（证据字段），**不改 `lastErrorCode`**、不改任何错误类/错误码；
 *  2) **只取白名单值**：`issue[].code` 必须命中 FHIR issue-type 白名单，`severity` 必须命中四值枚举；
 *     未知 code → `UNKNOWN_ISSUE_CODE`，读不懂/非 JSON/非 OperationOutcome/无 issue → `UNPARSEABLE`；
 *  3) **体积与既有判据同源**：沿用传输层 8MiB 上限（`FHIR_HTTP_MAX_BODY_BYTES`），超限直接判 `UNPARSEABLE`。
 *
 * 输出对象只含枚举字符串与数字，不含任何来自请求体的自由文本 —— 这一点由单测「泄漏反证」守住。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { FHIR_HTTP_MAX_BODY_BYTES } from './healthProfileFhirTransport.js';

/** FHIR R4 issue-type 白名单（`OperationOutcome.issue[].code` 的合法取值） */
export const OPERATION_OUTCOME_ISSUE_CODES = [
  'invalid',
  'structure',
  'required',
  'value',
  'invariant',
  'security',
  'login',
  'unknown',
  'expired',
  'forbidden',
  'suppressed',
  'processing',
  'not-supported',
  'duplicate',
  'multiple-matches',
  'not-found',
  'deleted',
  'too-long',
  'code-invalid',
  'extension',
  'too-costly',
  'business-rule',
  'conflict',
  'transient',
  'lock-error',
  'no-store',
  'exception',
  'timeout',
  'incomplete',
  'throttled',
  'informational',
] as const;
export type OperationOutcomeIssueCode = (typeof OPERATION_OUTCOME_ISSUE_CODES)[number];

/** `issue[].severity` 的四值枚举 */
export const OPERATION_OUTCOME_SEVERITIES = ['fatal', 'error', 'warning', 'information'] as const;
export type OperationOutcomeSeverity = (typeof OPERATION_OUTCOME_SEVERITIES)[number];

/**
 * 解析结论的三态（不是错误码，是「证据能不能用」）：
 *  - `PARSED`：拿到了白名单内的 issue code（`issueCode` 必有值）；
 *  - `UNKNOWN_ISSUE_CODE`：是 OperationOutcome，但首个 issue 的 code 不在白名单（`unknownIssueCodes` 记录个数）；
 *  - `UNPARSEABLE`：超限 / 非 JSON / 非 OperationOutcome / 没有任何 issue。
 */
export const OPERATION_OUTCOME_VERDICTS = ['PARSED', 'UNKNOWN_ISSUE_CODE', 'UNPARSEABLE'] as const;
export type OperationOutcomeVerdict = (typeof OPERATION_OUTCOME_VERDICTS)[number];

/** 结构化证据（**只含枚举与计数**：没有 diagnostic / details.text / expression，也没有任何请求体原文） */
export interface OperationOutcomeSummary {
  readonly verdict: OperationOutcomeVerdict;
  /** 首个 issue 的白名单 code；非 `PARSED` 时为 null */
  readonly issueCode: OperationOutcomeIssueCode | null;
  /** 首个 issue 的 severity；缺失或不合法为 null（不影响 verdict） */
  readonly severity: OperationOutcomeSeverity | null;
  /** issue 数组长度（不合法形状按 0 计） */
  readonly issueCount: number;
  /** 除首个 issue 外，其余 issue 中 code 不在白名单的个数 */
  readonly unknownIssueCodes: number;
}

const MAX_SUMMARY_BYTES = FHIR_HTTP_MAX_BODY_BYTES;
const utf8 = new TextEncoder();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function unparseable(): OperationOutcomeSummary {
  return { verdict: 'UNPARSEABLE', issueCode: null, severity: null, issueCount: 0, unknownIssueCodes: 0 };
}

function severityOf(value: unknown): OperationOutcomeSeverity | null {
  return typeof value === 'string' && (OPERATION_OUTCOME_SEVERITIES as readonly string[]).includes(value)
    ? (value as OperationOutcomeSeverity)
    : null;
}

/**
 * 纯函数：错误体文本 → 结构化证据。
 *
 * 只看 `resourceType`、`issue`（数组长度）、`issue[0].code`、`issue[0].severity`，以及其余 issue 的 `code` **是否为白名单成员**
 * （只做成员判断，不保存任何值）。**绝不**读取/返回 `diagnostic`、`details`、`expression` 或任何自由文本字段。
 */
export function parseOperationOutcome(bodyText: string, maxBytes: number = MAX_SUMMARY_BYTES): OperationOutcomeSummary {
  if (typeof bodyText !== 'string' || bodyText === '') return unparseable();
  if (utf8.encode(bodyText).length > maxBytes) return unparseable();
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return unparseable();
  }
  if (!isRecord(parsed) || parsed.resourceType !== 'OperationOutcome') return unparseable();
  const rawIssues: unknown = parsed.issue;
  const issues: unknown[] = Array.isArray(rawIssues) ? (rawIssues as unknown[]) : [];
  if (issues.length === 0) return unparseable();

  // 只做白名单成员判断：不把未知 code 的原文带出去
  const isWhitelisted = (value: unknown): boolean =>
    typeof value === 'string' && (OPERATION_OUTCOME_ISSUE_CODES as readonly string[]).includes(value);

  const first = issues[0];
  if (!isRecord(first)) return unparseable();
  const severity = severityOf(first.severity);
  let unknownIssueCodes = 0;
  for (let i = 1; i < issues.length; i += 1) {
    const issue = issues[i];
    if (isRecord(issue) && !isWhitelisted(issue.code)) unknownIssueCodes += 1;
  }

  if (!isWhitelisted(first.code)) {
    return { verdict: 'UNKNOWN_ISSUE_CODE', issueCode: null, severity, issueCount: issues.length, unknownIssueCodes };
  }
  return {
    verdict: 'PARSED',
    issueCode: first.code as OperationOutcomeIssueCode,
    severity,
    issueCount: issues.length,
    unknownIssueCodes,
  };
}

/**
 * 供 `/transport` 的 `lastOperationOutcomeCode` 使用的单值口径：
 *  - `PARSED` → 白名单 code（如 `not-found`）；
 *  - 其它 → verdict 本身（`UNKNOWN_ISSUE_CODE` / `UNPARSEABLE`）。
 * 语义固定：**它不参与错误码判定**，同一个响应里 `lastErrorCode` 仍由 `FHIR_HTTP_STATUS_TO_CODE` 决定。
 */
export function operationOutcomeEvidenceCode(summary: OperationOutcomeSummary): string {
  return summary.verdict === 'PARSED' && summary.issueCode !== null ? summary.issueCode : summary.verdict;
}

/** 允许出现在 `/transport.lastOperationOutcomeCode` 的取值集合（契约文档与前端共用） */
export const OPERATION_OUTCOME_EVIDENCE_CODES = [
  ...OPERATION_OUTCOME_ISSUE_CODES,
  'UNKNOWN_ISSUE_CODE',
  'UNPARSEABLE',
] as const;
