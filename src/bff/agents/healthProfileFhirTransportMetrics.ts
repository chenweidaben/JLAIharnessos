/**
 * 健康画像域 · FHIR 传输层可观测（S34-C2）
 *
 * 为什么单独一个端点：契约信封（12 键快照 / 9 键 contract）与 `profile-a` golden 已冻结，
 * 传输计数**不得**挤进既有响应；因此新增 `GET /api/v1/patient-profile/transport` 独立只读端点，
 * 与 `/metrics`、`/contract` 同权限码（`patient_profile:read`），前端无需改动。
 *
 * 三态范式（与 delivery / read 卡一致，**绝不补零**）：
 *  1) 传输层未装配（默认 memory、或 FHIR 配置非法）→ `available=false` + `transport-not-assembled` + `window=null`；
 *  2) 已装配但还没发过请求 → `available=false` + `no-transport-samples` + `window=null`；
 *  3) 有样本 → `available=true` + 真实计数（0 是实测 0，不是占位）。
 *
 * 计数口径（全部来自传输层真实路径，不接受调用方自报）：
 *  - `requests`：实际发出的 HTTP 请求数（含分页后续页）；`hops`：分页后续页数（hopIndex>0）；
 *  - `status429` / `status5xx`：上游限流与服务端错误的响应计数；
 *  - `timeouts`：AbortController 超时；`redirectRejected`：3xx 被判错；
 *  - `bodyTooLarge`：声明或流式累计超过 8MiB 上限；
 *  - `responseBytes`：成功返回的响应体累计字节；`lastErrorCode`：最近一次失败的后端错误码。
 *
 * 本模块不记录 URL、主机、令牌、请求头：只累加数字与错误码。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import type { HealthProfileSourceErrorCode } from './healthProfileSource.js';
import { mapFhirHttpStatus } from './healthProfileFhirTransport.js';
import {
  getProfileEvidenceBucketReport,
  recordProfileEvidenceBucket,
  resetProfileEvidenceBuckets,
  type ProfileEvidenceBucketReport,
} from './healthProfileEvidenceBuckets.js';
import { getDefaultProfileReadBreakerView } from './healthProfileReadBreaker.js';

/** 只有这两种「不可用」原因：未装配 / 已装配但无样本（不可用时不返回任何计数） */
export const FHIR_TRANSPORT_UNAVAILABLE_REASONS = ['transport-not-assembled', 'no-transport-samples'] as const;
export type FhirTransportUnavailableReason = (typeof FHIR_TRANSPORT_UNAVAILABLE_REASONS)[number];

export interface FhirTransportWindow {
  readonly requests: number;
  readonly hops: number;
  readonly status429: number;
  readonly status5xx: number;
  readonly timeouts: number;
  readonly redirectRejected: number;
  readonly bodyTooLarge: number;
  readonly responseBytes: number;
  readonly lastErrorCode: HealthProfileSourceErrorCode | null;
  readonly lastRequestAt: string | null;
}

export interface FhirTransportReport {
  readonly available: boolean;
  readonly reason: FhirTransportUnavailableReason | null;
  readonly window: FhirTransportWindow | null;
  /** S37-C2：读路径熔断当前是否打开（含半开探测期）；与 `window` 三态解耦，恒可读 */
  readonly breakerOpen: boolean;
  /** 熔断打开时刻（ISO）；未打开/已闭合/未启用为 null */
  readonly breakerOpenedAt: string | null;
  /** S38-C2：熔断累计打开次数（进程内内存态；off 时恒 0） */
  readonly breakerOpenCount: number;
  /** S38-C2：半开探测成功并闭合的累计次数（off 时恒 0） */
  readonly breakerHalfOpenSuccess: number;
  /**
   * S39-C1：最近一次失败响应里 `OperationOutcome` 的结构化证据（白名单 code，或 `UNKNOWN_ISSUE_CODE`/`UNPARSEABLE`）；
   * 没有失败体可解析时为 null。**不改 `lastErrorCode` 语义**：错误码仍由 `FHIR_HTTP_STATUS_TO_CODE` 唯一决定。
   */
  readonly lastOperationOutcomeCode: string | null;
  /**
   * S40-C2：证据码有界分桶（`OperationOutcome` 证据码 + 分页拒绝码，键数上限 32，超出并入 `OTHER`）。
   * **无任何样本时为 null**（不返回 `{}`、不补零）；进程内存态，重启清零。
   * 落点决策：追加 `/transport` 末尾单键，不开独立端点（理由见 `healthProfileEvidenceBuckets.ts` 头注释）。
   * r80 / S61-C2：桶里现在有**两条并存的口径**（形状不变，仍是 `{codes,keyCount,otherCount}`）——
   *  ① 上游声称码（`recordFhirTransportOperationOutcome`，如 503 常见的 `processing`）；
   *  ② 本地分类映射码（`FHIR_TRANSPORT_FAILURE_TO_ISSUE_CODE`，`transient`/`timeout`/`exception`/`too-long`/`throttled`）。
   * 前者是"上游怎么说的"，后者是"本地实测是什么类"，**互不覆盖**：否则上游一句 `processing` 就把病因盖住。
   */
  readonly evidenceBuckets: ProfileEvidenceBucketReport | null;
}

/**
 * report 顶层键（S36-C3：契约文档同源清单，顺序即响应键序；S37-C2/S38-C2/S39-C1 **只**在末尾追加；
 * S40-C2 第 9 键 `evidenceBuckets` 同样只追加，前 8 键类型与顺序不动）。
 * 双向守护：清单与接口键互相穷举，任一侧加键不加清单即编译失败。
 */
export const FHIR_TRANSPORT_REPORT_KEYS = [
  'available',
  'reason',
  'window',
  'breakerOpen',
  'breakerOpenedAt',
  'breakerOpenCount',
  'breakerHalfOpenSuccess',
  'lastOperationOutcomeCode',
  'evidenceBuckets',
] as const;
export type FhirTransportReportKey = (typeof FHIR_TRANSPORT_REPORT_KEYS)[number];

const _FHIR_TRANSPORT_REPORT_KEY_GUARD: Record<keyof FhirTransportReport, FhirTransportReportKey> = {
  available: 'available',
  reason: 'reason',
  window: 'window',
  breakerOpen: 'breakerOpen',
  breakerOpenedAt: 'breakerOpenedAt',
  breakerOpenCount: 'breakerOpenCount',
  breakerHalfOpenSuccess: 'breakerHalfOpenSuccess',
  lastOperationOutcomeCode: 'lastOperationOutcomeCode',
  evidenceBuckets: 'evidenceBuckets',
};
void _FHIR_TRANSPORT_REPORT_KEY_GUARD;

const _FHIR_TRANSPORT_REPORT_KEY_REVERSE: Record<FhirTransportReportKey, keyof FhirTransportReport> = {
  available: 'available',
  reason: 'reason',
  window: 'window',
  breakerOpen: 'breakerOpen',
  breakerOpenedAt: 'breakerOpenedAt',
  breakerOpenCount: 'breakerOpenCount',
  breakerHalfOpenSuccess: 'breakerHalfOpenSuccess',
  lastOperationOutcomeCode: 'lastOperationOutcomeCode',
  evidenceBuckets: 'evidenceBuckets',
};
void _FHIR_TRANSPORT_REPORT_KEY_REVERSE;

/** window 键（10 个，顺序即响应键序；0 是实测 0，不补零）。 */
export const FHIR_TRANSPORT_WINDOW_KEYS = [
  'requests',
  'hops',
  'status429',
  'status5xx',
  'timeouts',
  'redirectRejected',
  'bodyTooLarge',
  'responseBytes',
  'lastErrorCode',
  'lastRequestAt',
] as const;
export type FhirTransportWindowKey = (typeof FHIR_TRANSPORT_WINDOW_KEYS)[number];

const _FHIR_TRANSPORT_WINDOW_KEY_GUARD: Record<keyof FhirTransportWindow, FhirTransportWindowKey> = {
  requests: 'requests',
  hops: 'hops',
  status429: 'status429',
  status5xx: 'status5xx',
  timeouts: 'timeouts',
  redirectRejected: 'redirectRejected',
  bodyTooLarge: 'bodyTooLarge',
  responseBytes: 'responseBytes',
  lastErrorCode: 'lastErrorCode',
  lastRequestAt: 'lastRequestAt',
};
void _FHIR_TRANSPORT_WINDOW_KEY_GUARD;

const _FHIR_TRANSPORT_WINDOW_KEY_REVERSE: Record<FhirTransportWindowKey, keyof FhirTransportWindow> = {
  requests: 'requests',
  hops: 'hops',
  status429: 'status429',
  status5xx: 'status5xx',
  timeouts: 'timeouts',
  redirectRejected: 'redirectRejected',
  bodyTooLarge: 'bodyTooLarge',
  responseBytes: 'responseBytes',
  lastErrorCode: 'lastErrorCode',
  lastRequestAt: 'lastRequestAt',
};
void _FHIR_TRANSPORT_WINDOW_KEY_REVERSE;

interface MutableWindow {
  requests: number;
  hops: number;
  status429: number;
  status5xx: number;
  timeouts: number;
  redirectRejected: number;
  bodyTooLarge: number;
  responseBytes: number;
  lastErrorCode: HealthProfileSourceErrorCode | null;
  lastRequestAt: string | null;
}

function emptyWindow(): MutableWindow {
  return {
    requests: 0,
    hops: 0,
    status429: 0,
    status5xx: 0,
    timeouts: 0,
    redirectRejected: 0,
    bodyTooLarge: 0,
    responseBytes: 0,
    lastErrorCode: null,
    lastRequestAt: null,
  };
}

let assembled = false;
let window = emptyWindow();
/** S39-C1：最近一次 OperationOutcome 证据码（进程内存态；只存枚举级短串，绝不存原文） */
let lastOperationOutcomeCode: string | null = null;

/** 测试/装配工厂用：清空并回到「未装配」态（证据桶同一时机清零，避免跨用例串桶） */
export function resetFhirTransportMetrics(): void {
  assembled = false;
  window = emptyWindow();
  lastOperationOutcomeCode = null;
  resetProfileEvidenceBuckets();
}

/** 端口工厂成功装配 `fhir-gateway` 且配置合法时调用（唯一入口） */
export function markFhirTransportAssembled(): void {
  assembled = true;
}

export function isFhirTransportAssembled(): boolean {
  return assembled;
}

export function recordFhirTransportRequestStarted(hopIndex: number, at: string = new Date().toISOString()): void {
  window.requests += 1;
  if (hopIndex > 0) window.hops += 1;
  window.lastRequestAt = at;
}

export function recordFhirTransportResponse(status: number, bytes: number): void {
  window.responseBytes += bytes;
  if (status === 429) {
    window.status429 += 1;
    window.lastErrorCode = mapFhirHttpStatus(status);
    // r80/S61-C2：限流是**本地可判的类**（不是上游自称），映射成 FHIR 语义码 `throttled`
    recordProfileEvidenceBucket(FHIR_TRANSPORT_FAILURE_TO_ISSUE_CODE['rate-limited']);
  } else if (status >= 500 && status < 600) {
    window.status5xx += 1;
    window.lastErrorCode = mapFhirHttpStatus(status);
    // 5xx → `transient`（可重试的上游服务端错误），与上游自己写的 `processing` 并存、互不覆盖
    recordProfileEvidenceBucket(FHIR_TRANSPORT_FAILURE_TO_ISSUE_CODE['server-error']);
  }
}

export type FhirTransportFailureKind = 'timeout' | 'redirect-rejected' | 'body-too-large' | 'connection';

/**
 * r80 / S61-C2：**本地失败分类 → FHIR 语义码**（显式映射表，不是"靠默认"）
 *
 * 为什么必须显式：r79 实测 `c-breaker-state` 的三次失败在 `/transport.evidenceBuckets.codes` 里
 * 全塌成 `processing` —— 那个码是**上游错误体自己声称的**（很多 FHIR 服务端 503 一律回
 * `OperationOutcome.issue[].code='processing'`），于是「上游说 processing」把「本地实测是连接失败」
 * 盖住了，值班看监控看不出病因。这里把本地分类显式映射成 FHIR issue-type 白名单里的语义码，
 * 与上游声称码**并存**于同一分桶（形状不变：仍是 `{codes,keyCount,otherCount}`）：
 *  - 本地分类键（下表右列）：`timeout` / `transient` / `exception` / `too-long` / `throttled`；
 *  - 上游声称键（`recordFhirTransportOperationOutcome`）：`processing` / `forbidden` / … 或 `UNPARSEABLE`。
 *
 * 两条并列口径（写死不猜）：
 *  - `window.lastErrorCode` 仍是**权威错误码**（六类 `HealthProfileSourceErrorCode`），由
 *    `FHIR_HTTP_STATUS_TO_CODE` 唯一决定，不因本表改变；
 *  - `lastOperationOutcomeCode` 仍是**上游证据**（最近一次失败响应的 `OperationOutcome` 码），
 *    本表不改它的语义；病因请同时看分桶里的分类键 + `window` 计数器 + `/metrics.window.byReason`。
 */
export const FHIR_TRANSPORT_FAILURE_TO_ISSUE_CODE: Readonly<Record<FhirTransportFailureKind | 'rate-limited' | 'server-error', string>> = {
  timeout: 'timeout',
  'redirect-rejected': 'exception',
  'body-too-large': 'too-long',
  connection: 'transient',
  'rate-limited': 'throttled',
  'server-error': 'transient',
};

export function recordFhirTransportFailure(kind: FhirTransportFailureKind, errorCode: HealthProfileSourceErrorCode): void {
  if (kind === 'timeout') window.timeouts += 1;
  else if (kind === 'redirect-rejected') window.redirectRejected += 1;
  else if (kind === 'body-too-large') window.bodyTooLarge += 1;
  window.lastErrorCode = errorCode;
  // r80/S61-C2：本地分类映射进分桶（与上游声称码并存），让「病因」在监控面可见
  recordProfileEvidenceBucket(FHIR_TRANSPORT_FAILURE_TO_ISSUE_CODE[kind]);
}

/** 记录一次 OperationOutcome 证据码（唯一入口；调用方只能是传输/端口层，不接受外部自报） */
export function recordFhirTransportOperationOutcome(code: string): void {
  lastOperationOutcomeCode = code;
  // S40-C2：同一次观测同时计入有界分桶（单值展示 + 分布统计，两者互不推算）
  recordProfileEvidenceBucket(code);
}

export function getFhirTransportReport(): FhirTransportReport {
  const breaker = getDefaultProfileReadBreakerView();
  const withBreaker = (
    report: Omit<
      FhirTransportReport,
      | 'breakerOpen'
      | 'breakerOpenedAt'
      | 'breakerOpenCount'
      | 'breakerHalfOpenSuccess'
      | 'lastOperationOutcomeCode'
      | 'evidenceBuckets'
    >,
  ): FhirTransportReport => ({
    ...report,
    breakerOpen: breaker.breakerOpen,
    breakerOpenedAt: breaker.breakerOpenedAt,
    breakerOpenCount: breaker.breakerOpenCount,
    breakerHalfOpenSuccess: breaker.breakerHalfOpenSuccess,
    lastOperationOutcomeCode,
    evidenceBuckets: getProfileEvidenceBucketReport(),
  });
  if (!assembled) return withBreaker({ available: false, reason: 'transport-not-assembled', window: null });
  if (window.requests === 0) return withBreaker({ available: false, reason: 'no-transport-samples', window: null });
  return withBreaker({ available: true, reason: null, window: { ...window } });
}
