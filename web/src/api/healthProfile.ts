/**
 * 健澜科技 jlmedaios - S25 健康画像只读快照 API
 *
 * 与 BFF `src/bff/routes/healthProfile.ts` + `healthProfileContract.ts` 契约一一对应：
 *  - 快照字段集严格取契约信封（12 顶层键），前端**零重算零推断**：
 *    年龄、完整性、缺失原因码全部消费服务端值；
 *  - `realDataSourceConnected` 恒为服务端下发值，前端不得假设为 true；
 *  - 本模块只读，无写接口、无动作接口。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { ApiError, ApiErrorCode, get } from './client';

/**
 * 画像读取权限码（S46-C3 起的前端**单一来源**）。
 *
 * 菜单显隐、路由守卫与页面级测试一律引用本常量，不再散落字面 —— 后端该码的单一来源是
 * `src/bff/agents/authz.ts` 的 PHI 清单，前端这份常量只是「同一个码的镜像」，不改变任何授权语义。
 */
export const PROFILE_READ_PERMISSION = 'patient_profile:read' as const;

export type ProfileDimension = 'demographics' | 'diagnoses' | 'medications' | 'labs' | 'followups' | 'risk';

export type ProfileMissingCode = 'NO_ENTRIES' | 'UNSUPPORTED_RESOURCE' | 'CONFLICTING_VALUES' | 'INVALID_FIELD';

export type DimensionCompleteness = 'present' | 'partial' | 'absent';

export interface ProfileMissing {
  dimension: ProfileDimension;
  code: ProfileMissingCode;
  detail: string;
}

export interface ProfileDemographics {
  birthDate: string;
  gender: 'male' | 'female' | 'other' | 'unknown';
  ageYears: number;
}

export interface ProfileDiagnosis {
  code: string;
  system: string | null;
  display: string | null;
  onsetDate: string | null;
  clinicalStatus: string | null;
}

export interface ProfileMedication {
  code: string;
  system: string | null;
  display: string | null;
  status: string | null;
  authoredOn: string | null;
}

export interface ProfileLab {
  code: string;
  display: string | null;
  value: number | null;
  unit: string | null;
  effectiveAt: string | null;
  conflict: boolean;
}

export interface ProfileFollowup {
  plannedAt: string | null;
  status: string | null;
  kind: 'encounter' | 'appointment';
}

export interface ProfileRisk {
  level: 'low' | 'medium' | 'high' | null;
  score: number | null;
  basis: string[];
}

export interface HealthProfileSnapshot {
  version: string;
  patientRef: string | null;
  asOf: string;
  demographics: ProfileDemographics | null;
  diagnoses: ProfileDiagnosis[];
  medications: ProfileMedication[];
  labs: ProfileLab[];
  followups: ProfileFollowup[];
  risk: ProfileRisk;
  missing: ProfileMissing[];
  completeness: Record<ProfileDimension, DimensionCompleteness>;
  redaction: { strippedFields: string[] };
}

/** 契约信封（前端只做展示与校验提示，不参与口径计算） */
export interface ProfileContractEnvelope {
  contractVersion: string;
  snapshotKeys: string[];
  dimensionFields: Record<ProfileDimension, string[]>;
  missingFields: string[];
  missingCodes: ProfileMissingCode[];
  redactionFields: string[];
  completenessValues: DimensionCompleteness[];
  /** 服务端本次实际生效的 FHIR 映射模式（默认 off，未知取值一律 off） */
  mappingMode: 'off' | 'enforce';
  /** 标签 registry 版本（与后端 `PROFILE_LABEL_REGISTRY_VERSION` 同源） */
  labelRegistryVersion: string;
  /** S40-C1：查询参数面（仅在 `/contract` 探针响应里出现；快照响应内的 `contract` 仍为 9 键信封） */
  readQuery?: {
    params: string[];
    lookbackRange: { minDays: number; maxDays: number };
    requiresAsOfForLookback: boolean;
    badRequestReasons: string[];
  };
}

export interface PatientProfileResponse {
  source: 'memory' | 'test-db-readonly' | 'fhir-gateway';
  realDataSourceConnected: boolean;
  contract: ProfileContractEnvelope;
  snapshot: HealthProfileSnapshot;
  /** S29-C2：服务端行数统计（内存源为 null）；nearLimit 由服务端判定，前端不做阈值计算 */
  read?: { rows: number; maxRows: number; nearLimit: boolean } | null;
  /** S40-C1：仅当请求带 `lookbackDays` 时出现（服务端算好计数，前端不重算、不补零） */
  lookback?: ProfileLookbackStats | null;
}

/**
 * S40-C1：回溯窗口段（**只在与 `asOf`+`lookbackDays` 一起请求时出现**）。
 * `totalEntries = retainedEntries + droppedFuture + droppedOlder`；无时间戳条目保留并计 `retainedUndated`。
 */
export interface ProfileLookbackStats {
  enabled: boolean;
  asOf: string;
  lookbackDays: number | null;
  windowStart: string | null;
  adjusted: boolean;
  totalEntries: number;
  retainedEntries: number;
  droppedFuture: number;
  droppedOlder: number;
  retainedUndated: number;
}

/** 读路由可选查询参数（不给时服务端走原路径，不引入任何默认窗口） */
export interface PatientProfileReadQuery {
  /** 带时区的 ISO-8601 时刻；服务端拒绝未来值（400 ASOF_IN_FUTURE） */
  asOf?: string;
  /** 1..3650 的整数；必须与 `asOf` 同时给（服务端 400 LOOKBACK_DAYS_WITHOUT_ASOF） */
  lookbackDays?: number;
}

/**
 * 读取患者维度只读画像快照（服务端已做权限码与契约自检）
 *
 * r81/S62-C1 根因修复：本模块此前把 `/api/v1` 写进了 path，而 `client.buildUrl` 已统一拼
 * `API_BASE_URL`（默认 `/api/v1`）→ 真浏览器下实际请求变成 `/api/v1/api/v1/...` 恒 404，
 * 页面把 404 归成 NO_ENTRIES（"该患者暂无条目"）。现按其余 api 模块同一口径只写资源路径，
 * 版本前缀**只在 `config.API_BASE_URL` 单一来源**出现。
 */
export function getPatientProfile(
  patientRef: string,
  signal?: AbortSignal,
  query?: PatientProfileReadQuery,
): Promise<PatientProfileResponse> {
  const search = new URLSearchParams();
  if (query?.asOf !== undefined) search.set('asOf', query.asOf);
  if (query?.lookbackDays !== undefined) search.set('lookbackDays', String(query.lookbackDays));
  const suffix = search.size === 0 ? '' : `?${search.toString()}`;
  return get<PatientProfileResponse>(
    `/patient-profile/${encodeURIComponent(patientRef)}${suffix}`,
    undefined,
    signal,
  );
}

/** 契约探针（不需要患者数据；用于前端自检契约字段集是否与后端一致） */
export function getProfileContract(signal?: AbortSignal): Promise<ProfileContractEnvelope> {
  return get<ProfileContractEnvelope>('/patient-profile/contract', undefined, signal);
}

// ---------------------------------------------------------------------------
// S30-C3：读路径健康度（服务端近窗聚合，前端只展示、不重算）
// ---------------------------------------------------------------------------

/** 读结局码（与后端 `PROFILE_READ_METRICS_OUTCOMES` 逐字对齐：OK + 六类失败原因码） */
export type ProfileReadOutcome =
  | 'OK'
  | 'TIMEOUT'
  | 'CONNECTION'
  | 'QUERY'
  | 'TRUNCATED'
  | 'CLOSE'
  | 'SOURCE_CLOSED';

/** 窗口内按原因码的计数（键恒含六类，真实 0 不等于缺数） */
export type ProfileReadFailureCounts = Record<Exclude<ProfileReadOutcome, 'OK'>, number>;

export interface ProfileReadMetricsWindow {
  windowSize: number;
  reads: number;
  successes: number;
  failures: number;
  byReason: ProfileReadFailureCounts;
  /** reads=0 时为 null（服务端不编造百分比，前端不得补 0%） */
  successRate: number | null;
  lastReadAt: string | null;
  lastOutcome: ProfileReadOutcome | null;
}

export interface ProfileReadMetricsReport {
  /** false 时 window 为 null，前端必须走「尚无读取样本」分支，不得展示任何百分比 */
  available: boolean;
  reason: string;
  window: ProfileReadMetricsWindow | null;
}

/** 读健康度端点（权限同 `patient_profile:read`） */
export function getProfileReadMetrics(signal?: AbortSignal): Promise<ProfileReadMetricsReport> {
  return get<ProfileReadMetricsReport>('/patient-profile/metrics', undefined, signal);
}

export type ProfileMetricsLoadResult = { ok: true; report: ProfileReadMetricsReport } | ProfileFailure;

/**
 * 读健康度的唯一加载入口：失败按画像同一套失败语义归类（503 → SERVICE_NOT_READY）。
 * 调用方**不得**在失败时渲染任何计数或百分比的占位零值。
 */
export async function loadProfileReadMetrics(signal?: AbortSignal): Promise<ProfileMetricsLoadResult> {
  try {
    return { ok: true, report: await getProfileReadMetrics(signal) };
  } catch (err) {
    return profileFailureFromError(err);
  }
}

// ---------------------------------------------------------------------------
// S35-C1：数据源 descriptor / FHIR 传输可观测（运维可见性，前端只展示、不重算）
// ---------------------------------------------------------------------------

/** 数据源类别（与后端 `ProfileSourceKind` + `'fhir-gateway'` + `'unknown'` 逐字对齐） */
export type ProfileSourceKindView = 'memory' | 'test-db-readonly' | 'fhir-gateway' | 'unknown';

/** 传输方式（与后端 `HealthProfileTransport` 逐字对齐） */
export type ProfileSourceTransportView = 'none' | 'pg-readonly' | 'http-fhir';

/** 认证方式（与后端 `HealthProfileAuthMode` 逐字对齐） */
export type ProfileSourceAuthModeView = 'none' | 'bearer-token';

/**
 * `GET /patient-profile/source` 的只读视图。
 * `baseOrigin` 由服务端裁成 `protocol//host:port`（无 userinfo/查询/片段/路径）；
 * `tokenPresent` 只报「有没有」，本类型里没有、也不允许出现令牌原文任何位置。
 */
export interface ProfileSourceDescriptorView {
  kind: ProfileSourceKindView;
  transport: ProfileSourceTransportView;
  authMode: ProfileSourceAuthModeView;
  configured: boolean;
  servingReads: boolean;
  timeoutMs: number;
  maxRows: number;
  limitsEnforced: boolean;
  writePolicy: 'read-only';
  baseOrigin: string | null;
  tokenPresent: boolean;
  /** 配置不可用时的稳定机器码（不含任何配置原文） */
  reasonCode: string | null;
}

/** 传输层不可用原因（与后端 `FHIR_TRANSPORT_UNAVAILABLE_REASONS` 逐字对齐） */
export type ProfileFhirTransportUnavailableReason = 'transport-not-assembled' | 'no-transport-samples';

/** 传输计数窗口：所有数字都是传输层真实累加值，前端原样展示、不求和、不补零 */
export interface ProfileFhirTransportWindow {
  requests: number;
  hops: number;
  status429: number;
  status5xx: number;
  timeouts: number;
  redirectRejected: number;
  bodyTooLarge: number;
  responseBytes: number;
  lastErrorCode: string | null;
  lastRequestAt: string | null;
}

/** `GET /patient-profile/transport` 的报告（不可用时 window 恒为 null） */
export interface ProfileFhirTransportReport {
  available: boolean;
  reason: ProfileFhirTransportUnavailableReason | null;
  window: ProfileFhirTransportWindow | null;
  /** S37-C2：熔断当前是否打开（含半开探测期） */
  breakerOpen: boolean;
  /** S37-C2：熔断打开时刻（ISO）；未打开/已闭合为 null */
  breakerOpenedAt: string | null;
  /** S38-C2：熔断累计打开次数（进程内内存态；off 时恒 0） */
  breakerOpenCount: number;
  /** S38-C2：半开探测成功并闭合的累计次数（off 时恒 0） */
  breakerHalfOpenSuccess: number;
  /**
   * S39-C1：最近一次失败响应里 OperationOutcome 的结构化证据（白名单 code 或 `UNPARSEABLE`/`UNKNOWN_ISSUE_CODE`）；
   * 无失败体为 null。**只作补充证据**，错误码仍以 `lastErrorCode` 为准。
   */
  lastOperationOutcomeCode: string | null;
  /**
   * S40-C2：证据码有界分桶（服务端算好；只含真实观测过的码，键数上限 32、溢出并 `OTHER`）。
   * **无样本时为 null**：本卡片据此整段不渲染，绝不补 0 或显示「0 次」。
   */
  evidenceBuckets?: ProfileEvidenceBucketView | null;
}

/** S40-C2：证据码分桶视图（`codes` 计数 ≥1；前缀/语义全部由服务端决定，前端只格式化） */
export interface ProfileEvidenceBucketView {
  codes: Record<string, number>;
  keyCount: number;
  otherCount: number;
}

export type ProfileSourceLoadResult = { ok: true; report: ProfileSourceDescriptorView } | ProfileFailure;
export type ProfileTransportLoadResult = { ok: true; report: ProfileFhirTransportReport } | ProfileFailure;

/** 数据源 descriptor 端点（权限同 `patient_profile:read`） */
export function getProfileSourceDescriptor(signal?: AbortSignal): Promise<ProfileSourceDescriptorView> {
  return get<ProfileSourceDescriptorView>('/patient-profile/source', undefined, signal);
}

/** FHIR 传输可观测端点（权限同 `patient_profile:read`） */
export function getProfileFhirTransport(signal?: AbortSignal): Promise<ProfileFhirTransportReport> {
  return get<ProfileFhirTransportReport>('/patient-profile/transport', undefined, signal);
}

/** 数据源 descriptor 的唯一加载入口：失败按画像同一套失败语义归类，调用方不得渲染假零。 */
export async function loadProfileSourceDescriptor(signal?: AbortSignal): Promise<ProfileSourceLoadResult> {
  try {
    return { ok: true, report: await getProfileSourceDescriptor(signal) };
  } catch (err) {
    return profileFailureFromError(err);
  }
}

/** 传输可观测的唯一加载入口：失败同上，不得把不可用渲染成 0 计数。 */
export async function loadProfileFhirTransport(signal?: AbortSignal): Promise<ProfileTransportLoadResult> {
  try {
    return { ok: true, report: await getProfileFhirTransport(signal) };
  } catch (err) {
    return profileFailureFromError(err);
  }
}

// ---------------------------------------------------------------------------
// r81/S62 第 9 批 P2-B：来源可信度趋势 / 时间轴（追加只读面，前端只展示、不重算）
// ---------------------------------------------------------------------------

/** 窗口状态（与 BFF `TrendWindowStatus` 逐字对齐） */
export type TrendWindowStatus = 'present' | 'absent' | 'degraded';

/** 可信度档位（与 BFF `TrustLevel` 逐字对齐；degraded 窗口为 null） */
export type TrendTrustLevel = 'confirmed' | 'partial' | 'unattributed' | 'degraded';

/** 覆盖度账本（degraded 窗口为 null；absent 账本由服务端如实带出，前端不补零） */
export interface TrendWindowCoverage {
  readonly present: number;
  readonly absent: number;
  readonly total: number;
}

/** 字段归因账本（同上） */
export interface TrendWindowFields {
  readonly declared: number;
  readonly present: number;
  readonly attributed: number;
  readonly unattributed: number;
}

/** 单窗口趋势视图（零 PHI：无患者标识、无字段取值） */
export interface TrendWindowView {
  readonly windowIndex: number;
  readonly startAt: string;
  readonly endAt: string;
  readonly status: TrendWindowStatus;
  readonly coverage: TrendWindowCoverage | null;
  readonly fields: TrendWindowFields | null;
  readonly trustLevel: TrendTrustLevel | null;
  readonly reasonCodes: readonly string[];
  /** 读取失败时的上游原因码；正常窗口为 null。前端原样上屏，不做中文替换 */
  readonly degradedReason: string | null;
}

/** 趋势报告（版本 / 时点 / 窗口计划 + 逐窗视图） */
export interface TrendReport {
  readonly version: 'v1';
  readonly asOf: string;
  readonly windows: number;
  readonly stepDays: number;
  readonly series: readonly TrendWindowView[];
}

/** `GET /patient-profile/provenance-trend` 响应信封（与主读路径同源结构） */
export interface PatientProfileTrendResponse {
  readonly source: string;
  readonly realDataSourceConnected: boolean;
  readonly trend: TrendReport;
}

/** 趋势查询参数：服务端不补默认，四项必须显式给出 */
export interface ProfileTrendQuery {
  readonly patientRef: string;
  readonly asOf: string;
  readonly windows: number;
  readonly stepDays: number;
}

/** 趋势端点（权限同 `patient_profile:read`；只读，无写动作） */
export function getProfileProvenanceTrend(
  query: ProfileTrendQuery,
  signal?: AbortSignal,
): Promise<PatientProfileTrendResponse> {
  return get<PatientProfileTrendResponse>(
    '/patient-profile/provenance-trend',
    {
      patientRef: query.patientRef,
      asOf: query.asOf,
      windows: query.windows,
      stepDays: query.stepDays,
    },
    signal,
  );
}

export type ProfileTrendLoadResult = { ok: true; payload: PatientProfileTrendResponse } | ProfileFailure;

/** 趋势唯一加载入口：失败按画像同一套失败语义归类；调用方不得在失败时渲染假零。 */
export async function loadProfileProvenanceTrend(
  query: ProfileTrendQuery,
  signal?: AbortSignal,
): Promise<ProfileTrendLoadResult> {
  try {
    return { ok: true, payload: await getProfileProvenanceTrend(query, signal) };
  } catch (err) {
    return profileFailureFromError(err);
  }
}

// ---------------------------------------------------------------------------
// S26-C1：错误语义映射（禁空对象兜底）
// ---------------------------------------------------------------------------

/**
 * 失败语义。**任何失败都必须显式落到下列原因之一**，
 * 不允许把错误吞成 `{}`、空快照或 `realDataSourceConnected=true` 的假正常态。
 */
export type ProfileFailureReason =
  | 'PERMISSION_DENIED' // 401/403、40100/40101/40300：权限不足或会话失效
  | 'NO_ENTRIES' // 404 / 40400：服务端明确「无该患者条目」
  | 'SERVICE_NOT_READY' // 503 / 50300：服务未就绪，不降级展示
  | 'TRUNCATED' // 500 + message 带 [TRUNCATED]：服务端拒绝返回不完整结果（超出单次读取上限）
  | 'NETWORK' // 无 HTTP 状态（网络异常 / 超时 / 中断）
  | 'UNKNOWN';

export interface ProfileFailure {
  ok: false;
  reason: ProfileFailureReason;
  message: string;
  status?: number;
  traceId?: string;
}

export type ProfileLoadResult = { ok: true; payload: PatientProfileResponse } | ProfileFailure;

/** 服务端原始信息在**用户可见位置**的最大展示长度（超出截断，避免整段内部日志上屏） */
export const PROFILE_SERVER_MESSAGE_DISPLAY_MAX = 120;

/**
 * r81/S62-C1：服务端原始信息的**展示层脱敏**（唯一入口，三处调用同一实现）。
 *
 * 依据用户口径「错误态文案可读、不显示内部码原文」：
 *  - 去掉内部错误码（`PROFILE_READ_TIMEOUT` 等 `PROFILE_READ_*` 常量）；
 *  - 去掉方括号内的内部标签（`[TIMEOUT]` / `[BREAKER_OPEN]` / `[step-up-confirm]` 这类网关/内部模式标）；
 *  - 去掉内部地址（`http://…`，含 loopback 网关地址与端口）；
 *  - 去掉内部耗时（`1200ms`）；
 *  - 折叠空白并限长。脱敏只作用于**展示**：`failure.message` 原文与 traceId 仍保留在内存对象里，
 *    供「携带 traceId 反馈运维」定位，不参与判定、不改变任何 reason 归因。
 */
export function sanitizeProfileServerMessage(raw: string): string {
  const text = String(raw ?? '')
    .replace(/https?:\/\/[^\s，。；、）]+/g, '（内部地址已隐藏）')
    .replace(/\bPROFILE_READ_[A-Z_]+\b/g, '（内部错误码已隐藏）')
    .replace(/\[\s*[A-Za-z0-9_.:-]+\s*\]/g, '')
    .replace(/\b\d+(?:\.\d+)?\s*ms\b/gi, '（内部耗时已隐藏）')
    .replace(/[（(]\s*[）)]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (text === '' || /^[：:，,。.、；;—-]*$/.test(text)) return '';
  return text.length > PROFILE_SERVER_MESSAGE_DISPLAY_MAX
    ? `${text.slice(0, PROFILE_SERVER_MESSAGE_DISPLAY_MAX)}…`
    : text;
}

/** 原因 → 面向用户的固定文案（医疗安全口径：说明「不做什么」，不只写「失败」） */
export const PROFILE_FAILURE_TEXT: Record<ProfileFailureReason, string> = {
  PERMISSION_DENIED: '权限不足或会话已失效（patient_profile:read 未授予）：无权查看该患者画像，请确认权限后重试。',
  NO_ENTRIES: '该患者暂无可用画像条目（NO_ENTRIES）：服务端未返回任何条目，前端不以空对象兜底渲染。',
  SERVICE_NOT_READY: '画像服务暂未就绪（503/50300）：请稍后重试，不降级展示缓存或历史数据。',
  TRUNCATED: '结果被截断（超出单次读取上限）：服务端拒绝返回不完整数据，请缩小患者或时间范围后重试；当前不展示任何数据，请勿当作完整画像使用。',
  NETWORK: '网络异常或请求超时：未能取得画像数据，请检查连接后重试。',
  UNKNOWN: '画像加载失败（未归类错误）：不做推测性展示，请携 traceId 反馈运维定位。',
};

/**
 * 异常 → 失败语义。判定顺序固定：HTTP 状态优先，其次业务码，最后无状态归网络类。
 * 401 归入 PERMISSION_DENIED 族（`client` 已自动清理令牌并跳登录，这里只做展示归因）。
 */
export function profileFailureFromError(err: unknown): ProfileFailure {
  const messageOf = (fallback: ProfileFailureReason): string =>
    err instanceof Error && err.message.trim() !== '' ? err.message : PROFILE_FAILURE_TEXT[fallback];

  if (err instanceof ApiError) {
    const { status, code, traceId } = err;
    if (status === 401 || status === 403 || code === ApiErrorCode.UNAUTHORIZED
      || code === ApiErrorCode.TOKEN_EXPIRED || code === ApiErrorCode.FORBIDDEN) {
      return { ok: false, reason: 'PERMISSION_DENIED', message: messageOf('PERMISSION_DENIED'), status, traceId };
    }
    if (status === 404 || code === ApiErrorCode.NOT_FOUND) {
      return { ok: false, reason: 'NO_ENTRIES', message: messageOf('NO_ENTRIES'), status, traceId };
    }
    if (status === 503 || code === 50300) {
      return { ok: false, reason: 'SERVICE_NOT_READY', message: messageOf('SERVICE_NOT_READY'), status, traceId };
    }
    // S29-C2：服务端明确「超限拒绝返回截断结果」时，单独成类，避免混进 UNKNOWN 被当成普通 500
    if (/\[TRUNCATED\]/.test(err.message)) {
      return { ok: false, reason: 'TRUNCATED', message: messageOf('TRUNCATED'), status, traceId };
    }
    // 无 HTTP 状态 ⇒ 请求未抵达服务端（网络异常 / 超时 / 中断）
    if (status === undefined) {
      return { ok: false, reason: 'NETWORK', message: messageOf('NETWORK'), traceId };
    }
    return { ok: false, reason: 'UNKNOWN', message: messageOf('UNKNOWN'), status, traceId };
  }
  return { ok: false, reason: 'NETWORK', message: messageOf('NETWORK') };
}

/**
 * 画像读取的**唯一**调用入口：成功返回服务端 payload，失败返回结构化原因。
 * 调用方不得从失败结果里读 `snapshot`（类型层面已隔离）。
 *
 * 第三参 `query` 为可选读路由参数（`asOf` / `lookbackDays`）；不传时与既有行为字节级一致，
 * 不引入任何默认窗口。页面层负责本地校验与透传，本函数不改写、不补默认。
 */
export async function loadPatientProfile(
  patientRef: string,
  signal?: AbortSignal,
  query?: PatientProfileReadQuery,
): Promise<ProfileLoadResult> {
  try {
    return { ok: true, payload: await getPatientProfile(patientRef, signal, query) };
  } catch (err) {
    return profileFailureFromError(err);
  }
}
