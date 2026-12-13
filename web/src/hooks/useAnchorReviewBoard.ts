/**
 * 健澜科技 jlmedaios - S11 复核队列看板数据 Hook
 *
 * 职责：拉取「队列分页 + 实时指标 + 告警快照」，串行动作（认领/释放/复核/关闭/重开/批量取件/
 * 告警扫描）并在成功后刷新。口径全部来自服务端，本 Hook 不做本地重算。
 *
 * 状态契约（组件必须显式消费）：loading（首屏骨架）/ refreshing（翻页与筛选的轻量提示）/
 * error（可重试）/ empty（空态由组件按 rows.length===0 判定）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { ApiError } from '@/api/client';
import {
  type AnchorAlertAction,
  type AnchorAlertDeliveryView,
  type AnchorAlertLedgerRow,
  type AnchorAlertSnapshot,
  type AnchorCloseReason,
  type AnchorDeliveryHealth,
  type AnchorMetricRow,
  type AnchorOpsLiveSection,
  type AnchorOpsSlaSection,
  type AnchorOutcome,
  type AnchorPriority,
  type AnchorQueueItem,
  type AnchorQueuePage,
  type AnchorQueueSort,
  type AnchorStatus,
  actOnAnchorAlertLedger,
  claimAnchorItem,
  claimNextAnchorItems,
  closeAnchorItem,
  getAnchorAlertLedger,
  getAnchorDeptMetrics,
  getAnchorMetricsOps,
  listAnchorQueue,
  releaseAnchorItem,
  reopenAnchorItem,
  reviewAnchorItem,
  scanAnchorAlerts,
} from '@/api/anchorReview';

/** 筛选条件（受控） */
export interface AnchorBoardFilters {
  status?: AnchorStatus;
  priority?: AnchorPriority;
  /** 科室精确匹配；空串 = 全院 */
  department: string;
  slaOverdue: boolean;
  sort: AnchorQueueSort;
}

export const DEFAULT_FILTERS: AnchorBoardFilters = {
  department: '',
  slaOverdue: false,
  sort: 'backlog',
};

/** 动作结果（组件据此给出成功/失败提示，不吞错） */
export interface AnchorActionResult {
  ok: boolean;
  message?: string;
  /** 409：版本冲突，需刷新后重试 */
  conflict?: boolean;
}

interface BoardData {
  page: AnchorQueuePage | null;
  metrics: AnchorMetricRow[];
  /** S20-C2 `/metrics/ops` live 段（缺数时 available=false / view=null，区块降级，不补零） */
  live: AnchorOpsLiveSection;
  /** S18-C1 值班健康度（服务端聚合；聚合端点内缺数为 available=false / window=null，面板降级展示，不补零） */
  deliveryHealth: AnchorDeliveryHealth | null;
  /** S12-C2 科室维度（科室 × 四桶），供看板下钻 */
  deptMetrics: AnchorMetricRow[];
  deptDepartments: string[];
  alerts: AnchorAlertSnapshot | null;
  /** S20-C2 `/metrics/ops` sla 段（缺数时 available=false / snapshot=null，区块降级，不补零） */
  sla: AnchorOpsSlaSection;
  /** S12-C3 告警留痕台账（独立表，缺表时 null） */
  ledger: AnchorAlertLedgerRow[] | null;
  ledgerTotal: number;
  /** 台账表未迁移（服务端 503）：看板其余部分照常可用，仅台账区提示迁移 */
  ledgerUnavailable: boolean;
}

/** 把异常转成用户可读提示（不回显堆栈） */
function describeError(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return '未知错误';
}

export interface AnchorBoardState {
  rows: AnchorQueueItem[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  metrics: AnchorMetricRow[];
  /** S20-C2 `/metrics/ops` live 段（缺数时 available=false / view=null，区块降级，不补零） */
  live: AnchorOpsLiveSection;
  /** S18-C1 值班健康度（服务端聚合；聚合端点内缺数为 available=false / window=null，面板降级展示，不补零） */
  deliveryHealth: AnchorDeliveryHealth | null;
  /** 科室维度指标（按科室下钻时与全院卡片同时可见） */
  deptMetrics: AnchorMetricRow[];
  /** 科室维度可选科室（服务端返回，前端不猜） */
  deptDepartments: string[];
  alerts: AnchorAlertSnapshot | null;
  /** S20-C2 `/metrics/ops` sla 段（缺数时 available=false / snapshot=null，区块降级，不补零） */
  sla: AnchorOpsSlaSection;
  /** S12-C3 台账行（窗口倒序；缺表时 null） */
  ledger: AnchorAlertLedgerRow[] | null;
  ledgerTotal: number;
  ledgerUnavailable: boolean;
  /** S16-C1 最近一次扫描的投递出口视图（服务端原样返回；未扫描为 null） */
  lastDelivery: AnchorAlertDeliveryView | null;
  /** 最近一次扫描响应的本地接收时间（仅用于标注时刻，不参与状态判定） */
  scanAlertReceivedAt: string | null;
  filters: AnchorBoardFilters;
  loading: boolean;
  refreshing: boolean;
  error: string | null;
  /** 正在执行的动作键（组件据此禁用按钮，防重复提交） */
  pendingAction: string | null;
  setFilters: (patch: Partial<AnchorBoardFilters>) => void;
  setPage: (page: number) => void;
  setPageSize: (size: number) => void;
  refresh: () => void;
  claim: (item: AnchorQueueItem) => Promise<AnchorActionResult>;
  release: (item: AnchorQueueItem) => Promise<AnchorActionResult>;
  review: (item: AnchorQueueItem, outcome: AnchorOutcome, note: string) => Promise<AnchorActionResult>;
  close: (item: AnchorQueueItem, closeReason: AnchorCloseReason, note?: string) => Promise<AnchorActionResult>;
  reopen: (item: AnchorQueueItem, note: string) => Promise<AnchorActionResult>;
  claimNext: (limit?: number) => Promise<AnchorActionResult>;
  scanAlerts: () => Promise<AnchorActionResult>;
  /** S12-C3 台账动作（ACK / ESCALATE / RESOLVE），成功后刷新台账与告警 */
  actOnLedger: (row: AnchorAlertLedgerRow, action: AnchorAlertAction, note?: string) => Promise<AnchorActionResult>;
}

const DEFAULT_PAGE_SIZE = 20;

export function useAnchorReviewBoard(): AnchorBoardState {
  const [filters, setFiltersState] = useState<AnchorBoardFilters>(DEFAULT_FILTERS);
  const [page, setPageState] = useState(1);
  const [pageSize, setPageSizeState] = useState(DEFAULT_PAGE_SIZE);
  const [data, setData] = useState<BoardData>({
    page: null,
    metrics: [],
    live: { available: false, reason: null, view: null },
    deliveryHealth: null,
    deptMetrics: [],
    deptDepartments: [],
    alerts: null,
    // 占位阈值仅用于加载期类型完备；上屏后由服务端 `thresholds` 覆盖，前端不写死 24/72/168
    sla: { available: false, reason: null, snapshot: null, thresholds: { P0: 0, P1: 0, P2: 0 } },
    ledger: null,
    ledgerTotal: 0,
    ledgerUnavailable: false,
  });
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  /** S16-C1 扫描返回的投递出口视图（只在扫描成功时更新，不参与列表刷新） */
  const [lastScanDelivery, setLastScanDelivery] = useState<{
    view: AnchorAlertDeliveryView | null;
    receivedAt: string;
  } | null>(null);
  /** 序号守卫：只采纳最后一次请求的结果，避免快速翻页时旧响应覆盖新页面 */
  const requestSeq = useRef(0);

  const load = useCallback(
    async (opts: { silent?: boolean } = {}) => {
      const seq = requestSeq.current + 1;
      requestSeq.current = seq;
      if (opts.silent) setRefreshing(true);
      else setLoading(true);
      setError(null);
      try {
        const [queuePage, ops, deptResp, ledgerResp] = await Promise.all([
          listAnchorQueue({
            page,
            pageSize,
            status: filters.status,
            priority: filters.priority,
            department: filters.department.trim() || undefined,
            slaOverdue: filters.slaOverdue,
            sort: filters.sort,
          }),
          // S20-C2：值班单页统一消费聚合端点（live / delivery / sla 三段同源口径）；
          // 任一段缺数由服务端就地降级（available=false + payload=null），前端不补零、不重算。
          getAnchorMetricsOps(),
          getAnchorDeptMetrics({ limit: 240 }),
          // 台账缺表（未执行 390）时按不可用降级，不拖垮整个看板
          getAnchorAlertLedger({ limit: 20 }).catch(() => null),
        ]);
        if (requestSeq.current !== seq) return;
        setData({
          page: queuePage,
          metrics: ops.live.view?.rows ?? [],
          live: ops.live,
          deliveryHealth: ops.delivery,
          deptMetrics: deptResp.rows,
          deptDepartments: deptResp.departments,
          alerts: ops.sla.snapshot,
          sla: ops.sla,
          ledger: ledgerResp ? ledgerResp.rows : null,
          ledgerTotal: ledgerResp ? ledgerResp.total : 0,
          ledgerUnavailable: ledgerResp === null,
        });
      } catch (e) {
        if (requestSeq.current !== seq) return;
        setError(describeError(e));
      } finally {
        if (requestSeq.current === seq) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [page, pageSize, filters],
  );

  useEffect(() => {
    void load();
  }, [load]);

  const setFilters = useCallback((patch: Partial<AnchorBoardFilters>) => {
    setFiltersState((prev) => ({ ...prev, ...patch }));
    // 筛选变化必须回到第 1 页，否则会停在越界页看到空表
    setPageState(1);
  }, []);

  const setPage = useCallback((next: number) => {
    setPageState(next < 1 ? 1 : next);
  }, []);

  const setPageSize = useCallback((size: number) => {
    setPageSizeState(size);
    setPageState(1);
  }, []);

  const refresh = useCallback(() => {
    void load({ silent: true });
  }, [load]);

  const runAction = useCallback(
    async (key: string, fn: () => Promise<unknown>): Promise<AnchorActionResult> => {
      setPendingAction(key);
      try {
        await fn();
        await load({ silent: true });
        return { ok: true };
      } catch (e) {
        const conflict = e instanceof ApiError && e.code === 40900;
        return { ok: false, message: describeError(e), conflict };
      } finally {
        setPendingAction(null);
      }
    },
    [load],
  );

  const claim = useCallback(
    (item: AnchorQueueItem) => runAction(`claim:${item.id}`, () => claimAnchorItem(item.id, item.version)),
    [runAction],
  );

  const release = useCallback(
    (item: AnchorQueueItem) => runAction(`release:${item.id}`, () => releaseAnchorItem(item.id, item.version)),
    [runAction],
  );

  const review = useCallback(
    (item: AnchorQueueItem, outcome: AnchorOutcome, note: string) =>
      runAction(`review:${item.id}`, () => reviewAnchorItem(item.id, { version: item.version, outcome, note })),
    [runAction],
  );

  const close = useCallback(
    (item: AnchorQueueItem, closeReason: AnchorCloseReason, note?: string) =>
      runAction(`close:${item.id}`, () => closeAnchorItem(item.id, { version: item.version, closeReason, note })),
    [runAction],
  );

  const reopen = useCallback(
    (item: AnchorQueueItem, note: string) =>
      runAction(`reopen:${item.id}`, () => reopenAnchorItem(item.id, item.version, note)),
    [runAction],
  );

  const claimNext = useCallback(
    (limit = 5) =>
      runAction('claim-next', () =>
        claimNextAnchorItems({ limit, department: filters.department.trim() || undefined }),
      ),
    [runAction, filters.department],
  );

  const scanAlerts = useCallback(
    () =>
      runAction('scan-alerts', async () => {
        const result = await scanAnchorAlerts();
        // 只保留服务端返回值：熔断/回落/传输留痕均由后端判定，前端不重算
        setLastScanDelivery({ view: result.delivery ?? null, receivedAt: new Date().toISOString() });
        return result;
      }),
    [runAction],
  );

  const actOnLedger = useCallback(
    (row: AnchorAlertLedgerRow, action: AnchorAlertAction, note?: string) =>
      runAction(`ledger:${action}:${row.id}`, () =>
        actOnAnchorAlertLedger(row.id, { version: row.version, action, note }),
      ),
    [runAction],
  );

  return useMemo(
    () => ({
      rows: data.page?.items ?? [],
      total: data.page?.total ?? 0,
      page,
      pageSize,
      totalPages: data.page?.totalPages ?? 0,
      metrics: data.metrics,
      live: data.live,
      deliveryHealth: data.deliveryHealth,
      deptMetrics: data.deptMetrics,
      deptDepartments: data.deptDepartments,
      alerts: data.alerts,
      sla: data.sla,
      ledger: data.ledger,
      ledgerTotal: data.ledgerTotal,
      ledgerUnavailable: data.ledgerUnavailable,
      lastDelivery: lastScanDelivery ? lastScanDelivery.view : null,
      scanAlertReceivedAt: lastScanDelivery ? lastScanDelivery.receivedAt : null,
      filters,
      loading,
      refreshing,
      error,
      pendingAction,
      setFilters,
      setPage,
      setPageSize,
      refresh,
      claim,
      release,
      review,
      close,
      reopen,
      claimNext,
      scanAlerts,
      actOnLedger,
    }),
    [
      data,
      page,
      pageSize,
      filters,
      loading,
      refreshing,
      error,
      pendingAction,
      setFilters,
      setPage,
      setPageSize,
      refresh,
      claim,
      release,
      review,
      close,
      reopen,
      claimNext,
      scanAlerts,
      actOnLedger,
      lastScanDelivery,
    ],
  );
}

