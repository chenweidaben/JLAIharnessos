/**
 * 健澜科技 jlmedaios - S11 证据锚定缺口复核队列 / 缺口指标 API
 *
 * 与 BFF `src/bff/routes/anchorReview.ts` 的契约一一对应（蓝图 §17）：
 *  - 队列查询分页由服务端决定（total/totalPages 不由前端本地计算）；
 *  - 动作接口必须带 `version`（行级乐观锁），版本冲突 409、策略拒绝 422；
 *  - 指标与告警只读；告警扫描仅写事件总线，通知开关默认关闭。
 *
 * 注意：本模块不做本地口径重算——指标与滞留时长唯一来源是服务端，避免两套口径漂移。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { get, post } from './client';

export type AnchorPriority = 'P0' | 'P1' | 'P2';
export type AnchorStatus = 'OPEN' | 'CLAIMED' | 'REVIEWED' | 'CLOSED';
export type AnchorOutcome = 'ACCEPTED' | 'REMEDIATED' | 'ESCALATED' | 'WAIVED';
export type AnchorCloseReason = 'REMEDIATED' | 'ESCALATED' | 'DUPLICATE' | 'SUPERSEDED' | 'WAIVED';
export type AnchorQueueSort = 'backlog' | 'recent';

/** 队列行（与服务端 AnchorQueueItem 对齐，前端只消费展示所需字段） */
export interface AnchorQueueItem {
  id: string;
  fingerprint: string;
  department: string | null;
  priority: AnchorPriority;
  status: AnchorStatus;
  reasonCodes: string[];
  gapCount: number;
  occurrenceCount: number;
  firstSeenAt: string;
  lastSeenAt: string;
  claimedBy: string | null;
  claimedAt: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  reviewOutcome: AnchorOutcome | null;
  reviewNote: string | null;
  closedBy: string | null;
  closedAt: string | null;
  closeReason: AnchorCloseReason | null;
  version: number;
  updatedAt: string;
}

/** 分页响应（服务端分页口径） */
export interface AnchorQueuePage {
  items: AnchorQueueItem[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

/** 队列查询入参（undefined / 空串表示不筛选） */
export interface AnchorQueueQuery {
  page?: number;
  pageSize?: number;
  status?: AnchorStatus;
  priority?: AnchorPriority;
  department?: string;
  slaOverdue?: boolean;
  sort?: AnchorQueueSort;
}

/** 实时指标行（服务端四桶：P0/P1/P2/ALL） */
export interface AnchorMetricRow {
  snapshotDate: string;
  scope: string;
  department: string;
  priority: AnchorPriority | 'ALL';
  openCount: number;
  claimedCount: number;
  reviewedCount: number;
  closedCount: number;
  newCount: number;
  occurrences: number;
  avgAgeHours: number | null;
  medianAgeHours: number | null;
}

/** SLA 超期条目 */
export interface AnchorSlaOverdueEntry {
  id: string;
  priority: AnchorPriority;
  status: AnchorStatus;
  department: string | null;
  firstSeenAt: string;
  slaHours: number;
  ageHours: number;
  overdueHours: number;
}

/** 告警快照 */
export interface AnchorAlertSnapshot {
  generatedAt: string;
  slaOverdue: AnchorSlaOverdueEntry[];
  slaOverdueByPriority: Record<AnchorPriority, number>;
  p0Backlog: number;
  backlog: number;
  breached: boolean;
  truncated?: boolean;
}

/** S16-C1 投递出口可观测：适配器最近一次请求的脱敏留痕（不含 token / 正文） */
export interface AnchorDeliveryLastRequest {
  url: string;
  bodyBytes: number;
  at: string;
}

export interface AnchorDeliveryTransport {
  /** 实际发起次数（含失败）；熔断期间不增长，可据此证明「零请求」 */
  calls: number;
  lastRequest: AnchorDeliveryLastRequest | null;
}

/** 连续失败熔断视图（服务端快照，前端只展示不重算） */
export interface AnchorDeliveryBreakerSnapshot {
  threshold: number;
  cooldownMs: number;
  consecutiveFailures: number;
  tripped: boolean;
  trippedAt: string | null;
  /** 扫描时刻的剩余冷却（毫秒）；未跳闸为 0 */
  cooldownRemainingMs: number;
  alertsEmitted: number;
  lastFailureAt: string | null;
  lastSuccessAt: string | null;
}

export type AnchorDeliveryMode = 'off' | 'dry-run' | 'webhook';
export type AnchorDeliveryFallback = 'target-not-ready' | 'circuit-open' | null;

/** 一次扫描的投递出口视图（原样来自 `/alerts/scan`，前端不自行推算状态） */
export interface AnchorAlertDeliveryView {
  mode: AnchorDeliveryMode;
  channel: string;
  attempted: number;
  delivered: number;
  deduped: number;
  failed: number;
  transport: AnchorDeliveryTransport | null;
  breaker: AnchorDeliveryBreakerSnapshot;
  fallback: AnchorDeliveryFallback;
  breakerAlerted: boolean;
  skippedByBreaker: number;
}

/** 告警扫描结果（多出事件 id、通知条数、文案与 S12-C3 台账留痕） */
export interface AnchorAlertScanResult extends AnchorAlertSnapshot {
  message: { title: string; text: string };
  eventIds: string[];
  notified: number;
  /** 本次留痕使用的去重窗口（小时） */
  windowHours?: number;
  /** 本次写入/更新的台账行 id（幂等键命中同一行时不变） */
  ledgerIds?: string[];
  ledgerCount?: number;
  /** S16-C1 投递出口可观测（服务端返回；老响应可能缺省） */
  delivery?: AnchorAlertDeliveryView;
}

/** S18-C1 值班健康度：近窗聚合（服务端按轮求和，前端只展示） */
export interface AnchorDeliveryHealthWindow {
  windowSize: number;
  scans: number;
  attempted: number;
  delivered: number;
  deduped: number;
  failed: number;
  skippedByBreaker: number;
  fallbackTargetNotReady: number;
  fallbackCircuitOpen: number;
  breakerAlerted: number;
  /** S19-C3：跳闸事件数（与一次性告警 1:1，服务端聚合） */
  tripEvents: number;
  /** S19-C3：降级轮数（回落 off 的轮数，服务端聚合） */
  degradedScans: number;
  /** S19-C3：近窗成功率（attempted=0 时为 null，前端不得补成 0%/100%） */
  successRate: number | null;
  lastScanAt: string | null;
  lastMode: AnchorDeliveryMode | null;
}

/** S18-C1 值班健康度视图（`/metrics/delivery` / `/metrics/live` 的 delivery 段原样返回） */
export interface AnchorDeliveryHealth {
  available: boolean;
  reason: 'no-scans-yet' | null;
  mode: AnchorDeliveryMode | null;
  breaker: AnchorDeliveryBreakerSnapshot;
  window: AnchorDeliveryHealthWindow | null;
}

/** S12-C3 告警台账行（独立表，不写审计链） */
export type AnchorAlertKind = 'SLA_OVERDUE' | 'P0_BACKLOG';
export type AnchorAlertLedgerStatus = 'OPEN' | 'ACKED' | 'ESCALATED' | 'RESOLVED';
export type AnchorAlertAction = 'ACK' | 'ESCALATE' | 'RESOLVE';

export interface AnchorAlertLedgerRow {
  id: string;
  kind: AnchorAlertKind;
  priority: AnchorPriority | 'ALL';
  department: string;
  windowStart: string;
  windowHours: number;
  triggerCount: number;
  sampleIds: string[];
  firstDetectedAt: string;
  lastDetectedAt: string;
  status: AnchorAlertLedgerStatus;
  escalationLevel: number;
  detections: number;
  ackedBy: string | null;
  ackedAt: string | null;
  resolvedBy: string | null;
  resolvedAt: string | null;
  note: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

/** 队列详情（含事件回放） */
export interface AnchorQueueEvent {
  seq: string;
  event: string;
  fromStatus: AnchorStatus | null;
  toStatus: AnchorStatus;
  actorId: string;
  note: string | null;
  at: string;
}

export interface AnchorQueueDetail {
  item: AnchorQueueItem;
  events: AnchorQueueEvent[];
}

const BASE = '/api/v1/anchor-review';

/** 组装查询参数：undefined / 空串一律不传，避免服务端把空串当非法值拒绝 */
function toQuery(query: AnchorQueueQuery): Record<string, string> {
  const out: Record<string, string> = {};
  if (query.page !== undefined) out.page = String(query.page);
  if (query.pageSize !== undefined) out.pageSize = String(query.pageSize);
  if (query.status) out.status = query.status;
  if (query.priority) out.priority = query.priority;
  if (query.department) out.department = query.department;
  if (query.slaOverdue) out.slaOverdue = 'true';
  if (query.sort) out.sort = query.sort;
  return out;
}

/** 分页查询队列 */
export function listAnchorQueue(query: AnchorQueueQuery = {}, signal?: AbortSignal): Promise<AnchorQueuePage> {
  return get<AnchorQueuePage>(`${BASE}/queue`, toQuery(query), signal);
}

/** 单条详情 + 事件回放 */
export function getAnchorQueueDetail(id: string, signal?: AbortSignal): Promise<AnchorQueueDetail> {
  return get<AnchorQueueDetail>(`${BASE}/queue/${encodeURIComponent(id)}`, undefined, signal);
}

/** 认领（OPEN → CLAIMED） */
export function claimAnchorItem(id: string, version: number, note?: string): Promise<AnchorQueueItem> {
  return post<AnchorQueueItem>(`${BASE}/queue/${encodeURIComponent(id)}/claim`, { version, note });
}

/** 释放（CLAIMED → OPEN） */
export function releaseAnchorItem(id: string, version: number, note?: string): Promise<AnchorQueueItem> {
  return post<AnchorQueueItem>(`${BASE}/queue/${encodeURIComponent(id)}/release`, { version, note });
}

/** 复核（CLAIMED → REVIEWED，note 必填） */
export function reviewAnchorItem(
  id: string,
  payload: { version: number; outcome: AnchorOutcome; note: string },
): Promise<AnchorQueueItem> {
  return post<AnchorQueueItem>(`${BASE}/queue/${encodeURIComponent(id)}/review`, payload);
}

/** 关闭（REVIEWED → CLOSED；关闭原因需与复核结论一致） */
export function closeAnchorItem(
  id: string,
  payload: { version: number; closeReason: AnchorCloseReason; note?: string },
): Promise<AnchorQueueItem> {
  return post<AnchorQueueItem>(`${BASE}/queue/${encodeURIComponent(id)}/close`, payload);
}

/** 重开（REVIEWED → OPEN，note 必填） */
export function reopenAnchorItem(id: string, version: number, note: string): Promise<AnchorQueueItem> {
  return post<AnchorQueueItem>(`${BASE}/queue/${encodeURIComponent(id)}/reopen`, { version, note });
}

/** 批量取件（科室作用域可选，limit ≤ 50） */
export function claimNextAnchorItems(
  payload: { limit?: number; department?: string } = {},
): Promise<{ items: AnchorQueueItem[]; claimed: number }> {
  return post<{ items: AnchorQueueItem[]; claimed: number }>(`${BASE}/queue/claim-next`, payload);
}

/**
 * 值班健康度（S18-C1）：熔断态 + 剩余冷却 + 近窗投递计数，全部服务端聚合。
 *
 * 注意：专用端点在进程启动后尚未扫描时返回 **503 / 50300**（C 态，不返回假零）；
 * 值班单页改由 `/metrics/ops` 聚合端点的 delivery 段消费，缺数为 B 态
 * （available=false / window=null），两种态不可混用。
 */
export function getAnchorMetricsDelivery(signal?: AbortSignal): Promise<AnchorDeliveryHealth> {
  return get<AnchorDeliveryHealth>(`${BASE}/metrics/delivery`, undefined, signal);
}

/** 实时四桶指标（全院） */
export function getAnchorMetricsLive(signal?: AbortSignal): Promise<{ rows: AnchorMetricRow[]; delivery?: AnchorDeliveryHealth }> {
  return get<{ rows: AnchorMetricRow[]; delivery?: AnchorDeliveryHealth }>(`${BASE}/metrics/live`, undefined, signal);
}

/**
 * S20-C2 值班单页聚合视图（`/metrics/ops`）：live / delivery / sla 三段与
 * `/metrics/live`、`/metrics/delivery`、`/alerts` 同源同一份计算。
 *
 * 任一段缺数按三态语义就地降级（`available=false` + payload=null），聚合端点恒 200；
 * 前端只格式化、不重算：不补零、不推算成功率 / 滞留 / SLA。
 */

/** live 段视图（与 `/metrics/live` 数据段同构） */
export interface AnchorOpsLiveView {
  scope: 'hospital' | 'dept';
  rows: AnchorMetricRow[];
  priorities?: string[];
  departments?: string[];
  delivery: AnchorDeliveryHealth;
}

/** live 段（缺数：`available=false` / `view=null`，该区块不展示任何计数） */
export interface AnchorOpsLiveSection {
  available: boolean;
  reason: string | null;
  view: AnchorOpsLiveView | null;
}

/** sla 段 SLA 阈值（服务端从 `anchorGapMetrics.SLA_HOURS` 直接投影，前端不硬编码、不换算单位） */
export interface AnchorSlaThresholds {
  P0: number;
  P1: number;
  P2: number;
}

/** sla 段（缺数：`available=false` / `snapshot=null`，该区块不展示任何计数；`thresholds` 为配置，恒在） */
export interface AnchorOpsSlaSection {
  available: boolean;
  reason: string | null;
  snapshot: AnchorAlertSnapshot | null;
  thresholds: AnchorSlaThresholds;
}

/** `/metrics/ops` 聚合响应体 */
export interface AnchorOpsMetrics {
  generatedAt: string;
  live: AnchorOpsLiveSection;
  delivery: AnchorDeliveryHealth;
  sla: AnchorOpsSlaSection;
}

/** 值班单页聚合端点（只读；三段同源口径，前端只展示、不重算） */
export function getAnchorMetricsOps(signal?: AbortSignal): Promise<AnchorOpsMetrics> {
  return get<AnchorOpsMetrics>(`${BASE}/metrics/ops`, undefined, signal);
}

/**
 * 科室维度实时指标（S12-C2）：科室 × 四桶，可按科室下钻。
 * 口径由服务端视图提供，前端不重算滞留在与 SLA。
 */
export function getAnchorDeptMetrics(
  options: { department?: string; limit?: number } = {},
  signal?: AbortSignal,
): Promise<{ scope: 'dept'; departments: string[]; rows: AnchorMetricRow[] }> {
  const query: Record<string, string> = { scope: 'dept' };
  if (options.department) query.department = options.department;
  if (options.limit !== undefined) query.limit = String(options.limit);
  return get<{ scope: 'dept'; departments: string[]; rows: AnchorMetricRow[] }>(`${BASE}/metrics/live`, query, signal);
}

/** 日快照区间 */
export function getAnchorMetricsDaily(
  from: string,
  to?: string,
  signal?: AbortSignal,
): Promise<{ from: string; to: string; rows: AnchorMetricRow[] }> {
  const query: Record<string, string> = { from };
  if (to) query.to = to;
  return get<{ from: string; to: string; rows: AnchorMetricRow[] }>(`${BASE}/metrics/daily`, query, signal);
}

/** 当前 SLA 超期 / P0 积压快照（只读） */
export function getAnchorAlerts(signal?: AbortSignal): Promise<AnchorAlertSnapshot> {
  return get<AnchorAlertSnapshot>(`${BASE}/alerts`, undefined, signal);
}

/** 扫描并写事件总线（通知开关默认关闭，未开启不外发） */
export function scanAnchorAlerts(): Promise<AnchorAlertScanResult> {
  return post<AnchorAlertScanResult>(`${BASE}/alerts/scan`, {});
}

/**
 * S12-C3 台账检索（只读）：status/kind/department 精确过滤，窗口时间倒序。
 * 台账表未迁移时服务端返回 503，前端按错误提示引导执行 390 迁移。
 */
export function getAnchorAlertLedger(
  options: { status?: AnchorAlertLedgerStatus; kind?: AnchorAlertKind; department?: string; limit?: number } = {},
  signal?: AbortSignal,
): Promise<{ rows: AnchorAlertLedgerRow[]; total: number }> {
  const query: Record<string, string> = {};
  if (options.status) query.status = options.status;
  if (options.kind) query.kind = options.kind;
  if (options.department) query.department = options.department;
  if (options.limit !== undefined) query.limit = String(options.limit);
  return get<{ rows: AnchorAlertLedgerRow[]; total: number }>(`${BASE}/alerts/ledger`, query, signal);
}

/** 台账动作（ACK 确认 / ESCALATE 升级 / RESOLVE 关闭）：必须带 version，409 表示版本已变 */
export function actOnAnchorAlertLedger(
  id: string,
  payload: { version: number; action: AnchorAlertAction; note?: string },
): Promise<AnchorAlertLedgerRow> {
  return post<AnchorAlertLedgerRow>(`${BASE}/alerts/ledger/${encodeURIComponent(id)}/act`, payload);
}
