/**
 * S11 复核队列看板组件测试（vitest + jsdom + RTL，api 层 mock）
 *
 * 覆盖：加载骨架 → 数据渲染、空态、错误态重试、筛选联动分页重置、
 * 认领动作调用与刷新、版本冲突（409）提示不吞错。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '@/api/client';
import type {
  AnchorAlertDeliveryView,
  AnchorAlertLedgerRow,
  AnchorAlertScanResult,
  AnchorAlertSnapshot,
  AnchorDeliveryBreakerSnapshot,
  AnchorDeliveryHealth,
  AnchorDeliveryHealthWindow,
  AnchorDeliveryTransport,
  AnchorMetricRow,
  AnchorOpsLiveSection,
  AnchorOpsLiveView,
  AnchorOpsMetrics,
  AnchorOpsSlaSection,
  AnchorQueueItem,
  AnchorQueuePage,
} from '@/api/anchorReview';

vi.mock('@/api/anchorReview', () => ({
  listAnchorQueue: vi.fn(),
  getAnchorMetricsLive: vi.fn(),
  getAnchorMetricsDelivery: vi.fn(),
  getAnchorDeptMetrics: vi.fn(),
  getAnchorAlerts: vi.fn(),
  getAnchorMetricsOps: vi.fn(),
  getAnchorAlertLedger: vi.fn(),
  claimAnchorItem: vi.fn(),
  releaseAnchorItem: vi.fn(),
  reviewAnchorItem: vi.fn(),
  closeAnchorItem: vi.fn(),
  reopenAnchorItem: vi.fn(),
  claimNextAnchorItems: vi.fn(),
  scanAnchorAlerts: vi.fn(),
  actOnAnchorAlertLedger: vi.fn(),
}));

import * as api from '@/api/anchorReview';
import AnchorReviewBoard from '../AnchorReviewBoard';

const mocked = vi.mocked(api, true);

function item(over: Partial<AnchorQueueItem> & { id: string }): AnchorQueueItem {
  return {
    fingerprint: '0123456789abcdef',
    department: '心内科',
    priority: 'P1',
    status: 'OPEN',
    reasonCodes: ['MISSING_EVIDENCE'],
    gapCount: 1,
    occurrenceCount: 2,
    firstSeenAt: '2026-12-10T02:00:00.000Z',
    lastSeenAt: '2026-12-11T02:00:00.000Z',
    claimedBy: null,
    claimedAt: null,
    reviewedBy: null,
    reviewedAt: null,
    reviewOutcome: null,
    reviewNote: null,
    closedBy: null,
    closedAt: null,
    closeReason: null,
    version: 3,
    updatedAt: '2026-12-11T02:00:00.000Z',
    ...over,
  };
}

function queuePage(items: AnchorQueueItem[], total = items.length): AnchorQueuePage {
  return { items, page: 1, pageSize: 20, total, totalPages: total === 0 ? 0 : Math.ceil(total / 20) };
}

function metricRows(): AnchorMetricRow[] {
  const base = {
    snapshotDate: '2026-12-12',
    scope: 'hospital',
    department: '-',
    openCount: 2,
    claimedCount: 1,
    reviewedCount: 0,
    closedCount: 0,
    newCount: 1,
    occurrences: 3,
    avgAgeHours: 12,
    medianAgeHours: 10,
  };
  return [
    { ...base, priority: 'P0' as const, openCount: 1, claimedCount: 1, medianAgeHours: 26 },
    { ...base, priority: 'P1' as const, openCount: 1, claimedCount: 0, medianAgeHours: 8 },
    { ...base, priority: 'P2' as const, openCount: 0, claimedCount: 0, medianAgeHours: null },
    { ...base, priority: 'ALL' as const, openCount: 2, claimedCount: 1 },
  ];
}

function alertSnapshot(over: Partial<AnchorAlertSnapshot> = {}): AnchorAlertSnapshot {
  return {
    generatedAt: '2026-12-12T00:00:00.000Z',
    slaOverdue: [],
    slaOverdueByPriority: { P0: 0, P1: 0, P2: 0 },
    p0Backlog: 0,
    backlog: 3,
    breached: false,
    ...over,
  };
}

const P0_OVERDUE = item({ id: 'a', priority: 'P0', status: 'OPEN', version: 4 });
const P1_CLOSED = item({ id: 'b', priority: 'P1', status: 'CLOSED', version: 9 });

/** 科室维度视图行（S12-C2）：科室 × P0/P1/P2/ALL */
function deptMetricRows(): AnchorMetricRow[] {
  const base = {
    snapshotDate: '2026-12-12',
    scope: 'dept',
    openCount: 0,
    claimedCount: 0,
    reviewedCount: 0,
    closedCount: 0,
    newCount: 0,
    occurrences: 0,
    avgAgeHours: null,
    medianAgeHours: null,
  };
  return [
    { ...base, department: '心内科', priority: 'P0' as const, openCount: 2, medianAgeHours: 30 },
    { ...base, department: '心内科', priority: 'P1' as const, openCount: 1 },
    { ...base, department: '心内科', priority: 'P2' as const },
    { ...base, department: '心内科', priority: 'ALL' as const, openCount: 3, medianAgeHours: 12 },
    { ...base, department: '影像科', priority: 'P0' as const },
    { ...base, department: '影像科', priority: 'P1' as const },
    { ...base, department: '影像科', priority: 'P2' as const, openCount: 1 },
    { ...base, department: '影像科', priority: 'ALL' as const, openCount: 1, medianAgeHours: 5 },
  ];
}

function deptMetricsResponse(rows: AnchorMetricRow[] = deptMetricRows()): { scope: 'dept'; departments: string[]; rows: AnchorMetricRow[] } {
  return { scope: 'dept', departments: Array.from(new Set(rows.map((r) => r.department))), rows };
}

function ledgerRow(over: Partial<AnchorAlertLedgerRow> & { id: string }): AnchorAlertLedgerRow {
  return {
    kind: 'SLA_OVERDUE',
    priority: 'P0',
    department: '心内科',
    windowStart: '2026-12-12T00:00:00.000Z',
    windowHours: 24,
    triggerCount: 3,
    sampleIds: ['a'],
    firstDetectedAt: '2026-12-12T00:10:00.000Z',
    lastDetectedAt: '2026-12-12T01:10:00.000Z',
    status: 'OPEN',
    escalationLevel: 0,
    detections: 2,
    ackedBy: null,
    ackedAt: null,
    resolvedBy: null,
    resolvedAt: null,
    note: null,
    version: 2,
    createdAt: '2026-12-12T00:10:00.000Z',
    updatedAt: '2026-12-12T01:10:00.000Z',
    ...over,
  };
}

function ledgerResponse(rows: AnchorAlertLedgerRow[] = []): { rows: AnchorAlertLedgerRow[]; total: number } {
  return { rows, total: rows.length };
}

/** S17-C1 熔断快照（默认：未跳闸、无历史失败/成功） */
function breakerSnapshot(over: Partial<AnchorDeliveryBreakerSnapshot> = {}): AnchorDeliveryBreakerSnapshot {
  return {
    threshold: 3,
    cooldownMs: 300_000,
    consecutiveFailures: 0,
    tripped: false,
    trippedAt: null,
    cooldownRemainingMs: 0,
    alertsEmitted: 0,
    lastFailureAt: null,
    lastSuccessAt: null,
    ...over,
  };
}

function transportOf(calls: number, url: string): AnchorDeliveryTransport {
  return {
    calls,
    lastRequest: { url, bodyBytes: 512, at: '2026-12-13T05:00:00.000Z' },
  };
}

/** S17-C1 投递视图默认值（用例按状态覆盖字段） */
function deliveryOf(over: Partial<AnchorAlertDeliveryView> = {}): AnchorAlertDeliveryView {
  return {
    mode: 'webhook',
    channel: 'webhook',
    attempted: 0,
    delivered: 0,
    deduped: 0,
    failed: 0,
    transport: null,
    breaker: breakerSnapshot(),
    fallback: null,
    breakerAlerted: false,
    skippedByBreaker: 0,
    ...over,
  };
}

function scanResult(delivery: AnchorAlertDeliveryView): AnchorAlertScanResult {
  return {
    ...alertSnapshot(),
    message: { title: '证据锚定缺口告警', text: 'P0 超期 1 条' },
    eventIds: ['e1'],
    notified: 0,
    delivery,
  };
}

/** S18-C1 近窗聚合默认值（用例按需覆盖） */
function healthWindow(over: Partial<AnchorDeliveryHealthWindow> = {}): AnchorDeliveryHealthWindow {
  return {
    windowSize: 50,
    scans: 5,
    attempted: 6,
    delivered: 2,
    deduped: 1,
    failed: 3,
    skippedByBreaker: 1,
    fallbackTargetNotReady: 0,
    fallbackCircuitOpen: 1,
    breakerAlerted: 1,
    // S19-C3 趋势维度
    tripEvents: 1,
    degradedScans: 1,
    successRate: 2 / 6,
    lastScanAt: '2026-12-13T05:20:00.000Z',
    lastMode: 'webhook',
    ...over,
  };
}

function healthOf(over: Partial<AnchorDeliveryHealth> = {}): AnchorDeliveryHealth {
  return {
    available: true,
    reason: null,
    mode: 'webhook',
    breaker: breakerSnapshot(),
    window: healthWindow(),
    ...over,
  };
}

/** S20-C2 `/metrics/ops` 聚合响应构造器（基线三段齐全；用例按需把某一段置为 unavailable） */
function opsResponse(over: {
  live?: Partial<AnchorOpsLiveSection>;
  delivery?: AnchorDeliveryHealth;
  sla?: Partial<AnchorOpsSlaSection>;
} = {}): AnchorOpsMetrics {
  const liveView: AnchorOpsLiveView = {
    scope: 'hospital',
    rows: metricRows(),
    priorities: ['P0', 'P1', 'P2', 'ALL'],
    delivery: healthOf(),
  };
  return {
    generatedAt: '2026-12-13T06:00:00.000Z',
    live: { available: true, reason: null, view: liveView, ...over.live },
    delivery: over.delivery ?? healthOf(),
    sla: {
      available: true,
      reason: null,
      snapshot: alertSnapshot({
        slaOverdue: [
          {
            id: 'a',
            priority: 'P0',
            status: 'OPEN',
            department: '心内科',
            firstSeenAt: '2026-12-10T02:00:00.000Z',
            slaHours: 24,
            ageHours: 46,
            overdueHours: 22,
          },
        ],
        slaOverdueByPriority: { P0: 1, P1: 0, P2: 0 },
        p0Backlog: 1,
        breached: true,
      }),
      thresholds: { P0: 24, P1: 72, P2: 168 },
      ...over.sla,
    },
  };
}

function primeHappyPath(items: AnchorQueueItem[] = [P0_OVERDUE], total = items.length): void {
  mocked.listAnchorQueue.mockResolvedValue(queuePage(items, total));
  mocked.getAnchorMetricsOps.mockResolvedValue(opsResponse());
  mocked.getAnchorDeptMetrics.mockResolvedValue(deptMetricsResponse());
}

beforeEach(() => {
  vi.clearAllMocks();
  // 默认台账为空（可用）：单个用例再按需覆盖为空表/缺表降级/有行
  mocked.getAnchorAlertLedger.mockResolvedValue(ledgerResponse());
  // 默认 delivery 段为 B 态：聚合端点内 available=false / window=null（尚未执行 /alerts/scan）
  mocked.getAnchorMetricsOps.mockResolvedValue(
    opsResponse({ delivery: healthOf({ available: false, reason: 'no-scans-yet', mode: null, window: null }) }),
  );
});

describe('AnchorReviewBoard', () => {
  it('首屏加载骨架，随后渲染指标卡、队列行与 SLA 超期标记', async () => {
    primeHappyPath();
    render(<AnchorReviewBoard />);

    expect(screen.getByText('证据锚定缺口复核看板')).toBeInTheDocument();
    await waitFor(() => expect(mocked.listAnchorQueue).toHaveBeenCalledTimes(1));

    expect(await screen.findByText('0123456789abcdef')).toBeInTheDocument();
    expect(screen.getAllByText('SLA 超期 1').length).toBeGreaterThan(0);
    expect(screen.getByText('SLA 超期')).toBeInTheDocument();
    expect(screen.getByText('MISSING_EVIDENCE')).toBeInTheDocument();
    // 已关闭条目没有可执行动作
    expect(screen.queryByText('已封闭')).not.toBeInTheDocument();
  });

  it('空态：无缺口时给出可操作的空态文案', async () => {
    primeHappyPath([], 0);
    render(<AnchorReviewBoard />);
    expect(await screen.findByText('暂无待复核缺口：证据命中正常，或缺口尚未入队')).toBeInTheDocument();
    expect(screen.queryByText(/共 0 条/)).toBeNull();
  });

  it('错误态：加载失败显示原因并可原地重试', async () => {
    mocked.listAnchorQueue.mockRejectedValueOnce(new ApiError('数据库连接失败', 50000));
    mocked.getAnchorMetricsOps.mockResolvedValue(opsResponse());

    render(<AnchorReviewBoard />);
    expect(await screen.findByText('看板数据加载失败')).toBeInTheDocument();
    expect(screen.getByText('数据库连接失败')).toBeInTheDocument();

    primeHappyPath();
    fireEvent.click(screen.getByRole('button', { name: /重\s*试/ }));
    expect(await screen.findByText('0123456789abcdef')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText('看板数据加载失败')).not.toBeInTheDocument());
  });

  it('筛选联动：输入科室回到第 1 页并按科室查询', async () => {
    primeHappyPath();
    render(<AnchorReviewBoard />);
    await screen.findByText('0123456789abcdef');

    const input = screen.getByPlaceholderText('责任科室（精确匹配）');
    fireEvent.change(input, { target: { value: '心内科' } });

    await waitFor(() => {
      const last = mocked.listAnchorQueue.mock.calls.at(-1)?.[0];
      expect(last?.department).toBe('心内科');
      expect(last?.page).toBe(1);
    });
  });

  it('认领动作：带版本调用并成功后刷新队列', async () => {
    primeHappyPath([P0_OVERDUE]);
    mocked.claimAnchorItem.mockResolvedValue({ ...P0_OVERDUE, status: 'CLAIMED', version: 5 });

    render(<AnchorReviewBoard />);
    await screen.findByText('0123456789abcdef');
    const callsBefore = mocked.listAnchorQueue.mock.calls.length;

    fireEvent.click(screen.getByRole('button', { name: /认\s*领/ }));
    await waitFor(() => expect(mocked.claimAnchorItem).toHaveBeenCalledWith('a', 4));
    await waitFor(() => expect(mocked.listAnchorQueue.mock.calls.length).toBe(callsBefore + 1));
  });

  it('版本冲突（409）：提示刷新而不静默吞错', async () => {
    primeHappyPath([P0_OVERDUE]);
    mocked.claimAnchorItem.mockRejectedValue(new ApiError('版本冲突：请刷新后重试', 40900, { status: 409 }));

    render(<AnchorReviewBoard />);
    await screen.findByText('0123456789abcdef');
    fireEvent.click(screen.getByRole('button', { name: /认\s*领/ }));

    expect(await screen.findByText(/已被他人处理（版本冲突）/)).toBeInTheDocument();
  });

  it('已关闭条目不出现在动作列（防止对终态重复操作）', async () => {
    primeHappyPath([P1_CLOSED]);
    render(<AnchorReviewBoard />);
    await screen.findByText('已封闭');
    expect(screen.queryByRole('button', { name: /认\s*领/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '批量取件 5 条' })).toBeInTheDocument();
  });

  it('S12-C2 科室维度表：按积压降序展示科室 × 四桶，无科室数据时给出空态', async () => {
    primeHappyPath();
    render(<AnchorReviewBoard />);
    await screen.findByText('0123456789abcdef');

    await waitFor(() => expect(mocked.getAnchorDeptMetrics).toHaveBeenCalled());
    expect(screen.getByText('科室维度（科室 × 四桶 × 滞留）')).toBeInTheDocument();
    // 心内科 ALL 积压 3 > 影像科 1 → 排在前面
    const rows = screen.getAllByRole('row');
    const text = rows.map((row) => row.textContent ?? '');
    const xnkIndex = text.findIndex((t) => t.includes('心内科') && t.includes('查看该科室'));
    const yxkIndex = text.findIndex((t) => t.includes('影像科') && t.includes('查看该科室'));
    expect(xnkIndex).toBeGreaterThanOrEqual(0);
    expect(yxkIndex).toBeGreaterThanOrEqual(0);
    expect(xnkIndex).toBeLessThan(yxkIndex);
  });

  it('S12-C2 科室下钻：点击科室即加筛选并回第 1 页，指标卡切到该科室口径', async () => {
    primeHappyPath();
    render(<AnchorReviewBoard />);
    await screen.findByText('0123456789abcdef');

    const drillButtons = await screen.findAllByRole('button', { name: /查看该科室/ });
    fireEvent.click(drillButtons[0]);

    await waitFor(() => {
      const last = mocked.listAnchorQueue.mock.calls.at(-1)?.[0];
      expect(last?.department).toBe('心内科');
      expect(last?.page).toBe(1);
    });
    // 指标卡改为该科室视图：P0 积压 2（科室视图）且 SLA 超期按科室过滤后仍为 1
    expect(await screen.findByText(/心内科 · P0/)).toBeInTheDocument();
    expect(screen.getByText('心内科 · 合计 · 未关闭积压')).toBeInTheDocument();
  });

  it('S12-C2 科室维度空态：无带科室归属的缺口时表内给空态而不是造零行', async () => {
    mocked.listAnchorQueue.mockResolvedValue(queuePage([], 0));
    mocked.getAnchorMetricsOps.mockResolvedValue(
      opsResponse({
        live: { available: true, reason: null, view: { scope: 'hospital', rows: [], priorities: [], delivery: healthOf() } },
        sla: { available: true, reason: null, snapshot: alertSnapshot() },
      }),
    );
    mocked.getAnchorDeptMetrics.mockResolvedValue(deptMetricsResponse([]));

    render(<AnchorReviewBoard />);
    expect(await screen.findByText('暂无科室维度数据：队列尚无带科室归属的缺口')).toBeInTheDocument();
  });

  it('S12-C3 台账表：展示窗口/峰值/探测次数/状态，已关闭行不再给动作', async () => {
    mocked.getAnchorAlertLedger.mockResolvedValue(
      ledgerResponse([
        ledgerRow({ id: 'l1' }),
        ledgerRow({ id: 'l2', kind: 'P0_BACKLOG', priority: 'P0', status: 'ESCALATED', escalationLevel: 2 }),
        ledgerRow({ id: 'l3', status: 'RESOLVED', resolvedBy: 'u', resolvedAt: '2026-12-12T02:00:00.000Z' }),
      ]),
    );
    primeHappyPath();
    render(<AnchorReviewBoard />);
    await screen.findByText('0123456789abcdef');

    expect(screen.getByText('告警留痕台账（独立表 · 幂等窗口 · 不写审计链）')).toBeInTheDocument();
    // 三类状态标签都在
    expect(screen.getByText('待处置')).toBeInTheDocument();
    expect(screen.getByText('已升级')).toBeInTheDocument();
    expect(screen.getByText('已关闭')).toBeInTheDocument();
    expect(screen.getByText('升级 L2')).toBeInTheDocument();
    // 已关闭行不给动作，改为终态文案
    expect(screen.getByText('已关闭（下一窗口重扫可重开）')).toBeInTheDocument();
    // 两行可处置：确认/关闭各 2 个（ACKED 未占用确认位）
    expect(screen.getAllByRole('button', { name: /确\s*认/ })).toHaveLength(2);
    expect(screen.getAllByRole('button', { name: /关\s*闭/ })).toHaveLength(2);
  });

  it('S12-C3 台账动作：带 version 调用并按选择动作传参，成功后刷新', async () => {
    mocked.getAnchorAlertLedger.mockResolvedValue(ledgerResponse([ledgerRow({ id: 'l1', version: 2 })]));
    mocked.actOnAnchorAlertLedger.mockResolvedValue(ledgerRow({ id: 'l1', status: 'ESCALATED', escalationLevel: 1, version: 3 }));
    primeHappyPath();
    render(<AnchorReviewBoard />);
    await screen.findByText('0123456789abcdef');

    const callsBefore = mocked.getAnchorAlertLedger.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: /升\s*级/ }));
    await waitFor(() =>
      expect(mocked.actOnAnchorAlertLedger).toHaveBeenCalledWith('l1', { version: 2, action: 'ESCALATE', note: undefined }),
    );
    await waitFor(() => expect(mocked.getAnchorAlertLedger.mock.calls.length).toBe(callsBefore + 1));
    expect(await screen.findByText(/台账已升级/)).toBeInTheDocument();
  });

  it('S12-C3 台账版本冲突（409）：提示刷新而不吞错', async () => {
    mocked.getAnchorAlertLedger.mockResolvedValue(ledgerResponse([ledgerRow({ id: 'l1', version: 2 })]));
    mocked.actOnAnchorAlertLedger.mockRejectedValue(new ApiError('版本已变更', 40900, { status: 409 }));
    primeHappyPath();
    render(<AnchorReviewBoard />);
    await screen.findByText('0123456789abcdef');

    fireEvent.click(screen.getByRole('button', { name: /关\s*闭/ }));
    expect(await screen.findByText(/已被他人处理（版本冲突）/)).toBeInTheDocument();
  });

  it('S12-C3 台账缺表降级：只提示迁移，看板其余部分照常可用', async () => {
    mocked.getAnchorAlertLedger.mockRejectedValue(new ApiError('告警台账表未迁移', 50300, { status: 503 }));
    primeHappyPath();
    render(<AnchorReviewBoard />);
    await screen.findByText('0123456789abcdef');

    expect(await screen.findByText('台账表未迁移，告警扫描不会留痕')).toBeInTheDocument();
    expect(screen.getByText(/390-anchor-alert-ledger\.sql/)).toBeInTheDocument();
    // 队列与指标没有被台账错误拖垮
    expect(screen.getByText('MISSING_EVIDENCE')).toBeInTheDocument();
    expect(screen.queryByText('看板数据加载失败')).not.toBeInTheDocument();
  });

  it('S17-C1 熔断态：展示自动回落 off、服务端剩余冷却与跳过条数', async () => {
    primeHappyPath();
    mocked.scanAnchorAlerts.mockResolvedValue(
      scanResult({
        ...deliveryOf({
          breaker: breakerSnapshot({
            consecutiveFailures: 3,
            tripped: true,
            trippedAt: '2026-12-13T04:58:00.000Z',
            cooldownRemainingMs: 240_000,
            alertsEmitted: 1,
            lastFailureAt: '2026-12-13T04:58:00.000Z',
          }),
          transport: transportOf(3, 'http://127.0.0.1:18080/hook?token=***'),
          fallback: 'circuit-open',
          skippedByBreaker: 2,
        }),
      }),
    );

    render(<AnchorReviewBoard />);
    await screen.findByText('0123456789abcdef');
    expect(screen.getByText(/尚未执行扫描/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /扫描 SLA \/ P0 告警/ }));

    expect(await screen.findByText('通道熔断：已自动回落 off')).toBeInTheDocument();
    const panel = screen.getByText('告警投递出口可观测（服务端返回 · 前端不重算）').closest('.ant-card');
    const text = panel?.textContent ?? '';
    // 剩余冷却直接取自服务端快照（240000ms → 4 分钟），前端不做倒计时推算
    expect(text).toContain('剩余冷却（服务端返回）：4 分钟');
    expect(text).toContain('因熔断跳过：2 条');
    expect(text).toContain('未发起任何请求（请求计数 3 次');
    expect(text).toContain('http://127.0.0.1:18080/hook?token=***');
  });

  it('S17-C1 半开恢复：服务端计数清零后展示已恢复与最近一次成功', async () => {
    primeHappyPath();
    mocked.scanAnchorAlerts.mockResolvedValue(
      scanResult({
        ...deliveryOf({
          attempted: 1,
          delivered: 1,
          breaker: breakerSnapshot({
            lastFailureAt: '2026-12-13T04:40:00.000Z',
            lastSuccessAt: '2026-12-13T05:10:00.000Z',
            alertsEmitted: 1,
          }),
          transport: transportOf(4, 'http://127.0.0.1:18080/hook?token=***'),
        }),
      }),
    );

    render(<AnchorReviewBoard />);
    await screen.findByText('0123456789abcdef');
    fireEvent.click(screen.getByRole('button', { name: /扫描 SLA \/ P0 告警/ }));

    expect(await screen.findByText('投递已恢复：服务端失败计数已清零')).toBeInTheDocument();
    const panel = screen.getByText('告警投递出口可观测（服务端返回 · 前端不重算）').closest('.ant-card');
    const text = panel?.textContent ?? '';
    expect(text).toContain('最近一次成功 2026-12-13T05:10:00.000Z');
    expect(text).toContain('未跳闸（连续失败 0/3）');
    expect(text).toContain('剩余冷却（服务端返回）：0');
    expect(text).toContain('累计 4 次');
  });

  it('S17-C1 off 回落：出口未就绪时明确「未触达出口」且不外发', async () => {
    primeHappyPath();
    mocked.scanAnchorAlerts.mockResolvedValue(
      scanResult({
        ...deliveryOf({
          mode: 'off',
          channel: 'none',
          attempted: 2,
          transport: null,
          fallback: 'target-not-ready',
        }),
      }),
    );

    render(<AnchorReviewBoard />);
    await screen.findByText('0123456789abcdef');
    fireEvent.click(screen.getByRole('button', { name: /扫描 SLA \/ P0 告警/ }));

    expect(await screen.findByText('出口未就绪：已回落 off')).toBeInTheDocument();
    const panel = screen.getByText('告警投递出口可观测（服务端返回 · 前端不重算）').closest('.ant-card');
    const text = panel?.textContent ?? '';
    expect(text).toContain('off（默认关闭 · 零外发）');
    expect(text).toContain('未触达出口（本轮无 HTTP 请求）');
    expect(text).toContain('本轮 2 条全部未外发');
  });

  it('S18-C1 值班健康度缺数：聚合端点内 B 态走降级文案，不展示任何计数', async () => {
    primeHappyPath();
    // delivery 段为 B 态：available=false / reason=no-scans-yet / window=null（与专用端点 503/50300 不同）
    mocked.getAnchorMetricsOps.mockResolvedValue(
      opsResponse({ delivery: healthOf({ available: false, reason: 'no-scans-yet', mode: null, window: null }) }),
    );
    render(<AnchorReviewBoard />);
    await screen.findByText('0123456789abcdef');

    expect(await screen.findByText('进程启动后尚未执行 /alerts/scan，暂无可信近窗数据')).toBeInTheDocument();
    const panel = screen.getByText('值班健康度（近窗聚合 · 服务端返回 · 前端不重算）').closest('.ant-card');
    const text = panel?.textContent ?? '';
    // 降级时不得出现任何「近 N 轮：投放 x」这类计数（绝不补零、不补 0%/100%）
    expect(text).not.toContain('近 5 轮');
    expect(text).not.toContain('投放 0');
    expect(text).toContain('不补 0%/100%');
  });

  it('S18-C1 值班健康度熔断态：展示服务端熔断快照与近窗计数', async () => {
    primeHappyPath();
    mocked.getAnchorMetricsOps.mockResolvedValue(
      opsResponse({
        delivery: healthOf({
          breaker: breakerSnapshot({
            consecutiveFailures: 3,
            tripped: true,
            trippedAt: '2026-12-13T05:16:00.000Z',
            cooldownRemainingMs: 240_000,
            alertsEmitted: 1,
            lastFailureAt: '2026-12-13T05:15:00.000Z',
          }),
        }),
      }),
    );

    render(<AnchorReviewBoard />);
    await screen.findByText('0123456789abcdef');

    expect(await screen.findByText(/通道熔断中：连续失败 3\/3，剩余冷却 4 分钟/)).toBeInTheDocument();
    const panel = screen.getByText('值班健康度（近窗聚合 · 服务端返回 · 前端不重算）').closest('.ant-card');
    const text = panel?.textContent ?? '';
    expect(text).toContain('近 5 轮：投放 6 / 成功 2 / 去重 1 / 失败 3 / 因熔断跳过 1');
    // S19-C3 趋势维度：成功率取服务端返回值直接格式化（2/6 → 33.3%），跳闸/告警/降级不重算
    expect(text).toContain('近窗成功率：33.3%');
    expect(text).toContain('跳闸：1 次 / 一次性告警发出 1 次');
    expect(text).toContain('降级轮数：1 轮（回落 off：出口未就绪 0 / 熔断打开 1）');
    expect(text).toContain('最近失败：2026/12/13 13:15:00');
    // 剩余冷却直接取自服务端快照（240000ms → 4 分钟）
    expect(text).toContain('剩余冷却 4 分钟');
  });

  it('S19-C3 成功率缺数：服务端返回 null 时只显式说明无尝试，不补 0%/100%', async () => {
    primeHappyPath();
    mocked.getAnchorMetricsOps.mockResolvedValue(
      opsResponse({
        delivery: healthOf({
          mode: 'off',
          window: healthWindow({ attempted: 0, delivered: 0, deduped: 0, failed: 0, skippedByBreaker: 0, successRate: null, breakerAlerted: 0, tripEvents: 0, degradedScans: 0, fallbackCircuitOpen: 0 }),
        }),
      }),
    );

    render(<AnchorReviewBoard />);
    await screen.findByText('0123456789abcdef');

    const panel = (
      await screen.findByText('值班健康度（近窗聚合 · 服务端返回 · 前端不重算）')
    ).closest('.ant-card');
    const text = panel?.textContent ?? '';
    expect(text).toContain('本轮无投放尝试（服务端返回 null，不补百分比）');
    expect(text).not.toContain('近窗成功率：0.0%');
    expect(text).not.toContain('近窗成功率：100.0%');
    expect(text).toContain('跳闸：0 次 / 一次性告警发出 0 次');
    expect(text).toContain('降级轮数：0 轮');
  });

  it('S20-C2 live 段缺数：实时指标区块降级，SLA 与值班健康度区块照常渲染，不补 0', async () => {
    mocked.listAnchorQueue.mockResolvedValue(queuePage([P0_OVERDUE]));
    mocked.getAnchorDeptMetrics.mockResolvedValue(deptMetricsResponse());
    mocked.getAnchorMetricsOps.mockResolvedValue(
      opsResponse({ live: { available: false, reason: 'metrics-unavailable', view: null } }),
    );

    render(<AnchorReviewBoard />);
    await screen.findByText('0123456789abcdef');

    expect(await screen.findByText('实时指标暂不可用')).toBeInTheDocument();
    expect(screen.getByText('服务端原因：metrics-unavailable')).toBeInTheDocument();
    // SLA 区块照常渲染，数值来自服务端快照
    const slaCard = screen.getByText('SLA 快照（超期 / P0 积压 · 服务端返回 · 前端不重算）').closest('.ant-card');
    expect(slaCard?.textContent).toContain('未关闭积压：3 条（其中 P0 1 条）');
    expect(slaCard?.textContent).toContain('SLA 超期：P0 1 / P1 0 / P2 0（共 1 条）');
    // 值班健康度区块照常（基线 delivery 可用），近窗计数取服务端字段
    const deliveryCard = screen.getByText('值班健康度（近窗聚合 · 服务端返回 · 前端不重算）').closest('.ant-card');
    expect(deliveryCard?.textContent).toContain('近 5 轮：投放 6');
    expect(screen.queryByText('看板数据加载失败')).not.toBeInTheDocument();
  });

  it('S20-C2 sla 段缺数：SLA 快照区块降级，队列与实时指标照常，不补 0', async () => {
    mocked.listAnchorQueue.mockResolvedValue(queuePage([P0_OVERDUE]));
    mocked.getAnchorDeptMetrics.mockResolvedValue(deptMetricsResponse());
    mocked.getAnchorMetricsOps.mockResolvedValue(
      opsResponse({ sla: { available: false, reason: 'sla-unavailable', snapshot: null } }),
    );

    render(<AnchorReviewBoard />);
    await screen.findByText('0123456789abcdef');

    expect(await screen.findByText('SLA 快照暂不可用')).toBeInTheDocument();
    expect(screen.getByText('服务端原因：sla-unavailable')).toBeInTheDocument();
    // 队列行仍渲染；无 SLA 超期标记（快照为空，不补 0）
    expect(screen.queryByText('SLA 超期')).not.toBeInTheDocument();
    // 实时指标卡片仍在（live 段可用）
    expect(screen.getByText('合计 · 未关闭积压')).toBeInTheDocument();
    expect(screen.queryByText('看板数据加载失败')).not.toBeInTheDocument();
  });

  it('S20-C2 两段缺数：live 与 delivery 降级时 SLA 区块仍正常渲染', async () => {
    mocked.listAnchorQueue.mockResolvedValue(queuePage([P0_OVERDUE]));
    mocked.getAnchorDeptMetrics.mockResolvedValue(deptMetricsResponse());
    mocked.getAnchorMetricsOps.mockResolvedValue(
      opsResponse({
        live: { available: false, reason: 'metrics-unavailable', view: null },
        delivery: healthOf({ available: false, reason: 'no-scans-yet', mode: null, window: null }),
      }),
    );

    render(<AnchorReviewBoard />);
    await screen.findByText('0123456789abcdef');

    expect(await screen.findByText('实时指标暂不可用')).toBeInTheDocument();
    expect(screen.getByText('进程启动后尚未执行 /alerts/scan，暂无可信近窗数据')).toBeInTheDocument();
    // SLA 区块未受两段缺数影响，数值仍取自服务端快照
    const slaCard = screen.getByText('SLA 快照（超期 / P0 积压 · 服务端返回 · 前端不重算）').closest('.ant-card');
    expect(slaCard?.textContent).toContain('未关闭积压：3 条（其中 P0 1 条）');
    expect(slaCard?.textContent).toContain('SLA 超期：P0 1 / P1 0 / P2 0（共 1 条）');
    expect(screen.queryByText('看板数据加载失败')).not.toBeInTheDocument();
  });

  it('S20-C2 三段全缺：三个区块各自降级，整页不空白、不报错', async () => {
    mocked.listAnchorQueue.mockResolvedValue(queuePage([P0_OVERDUE]));
    mocked.getAnchorDeptMetrics.mockResolvedValue(deptMetricsResponse());
    mocked.getAnchorMetricsOps.mockResolvedValue({
      generatedAt: '2026-12-13T06:00:00.000Z',
      live: { available: false, reason: 'metrics-unavailable', view: null },
      delivery: healthOf({ available: false, reason: 'no-scans-yet', mode: null, window: null }),
      sla: { available: false, reason: 'sla-unavailable', snapshot: null, thresholds: { P0: 24, P1: 72, P2: 168 } },
    });

    render(<AnchorReviewBoard />);
    await screen.findByText('0123456789abcdef');

    expect(await screen.findByText('实时指标暂不可用')).toBeInTheDocument();
    expect(screen.getByText('进程启动后尚未执行 /alerts/scan，暂无可信近窗数据')).toBeInTheDocument();
    expect(screen.getByText('SLA 快照暂不可用')).toBeInTheDocument();
    // 页面骨架与队列仍在，整页未报错
    expect(screen.getByText('证据锚定缺口复核看板')).toBeInTheDocument();
    expect(screen.queryByText('看板数据加载失败')).not.toBeInTheDocument();
  });

  it('S20-C2 正向基线：三段齐全时实时指标 / SLA 快照 / 值班健康度同时渲染，数值取自服务端返回', async () => {
    primeHappyPath();
    render(<AnchorReviewBoard />);
    await screen.findByText('0123456789abcdef');

    // 实时指标卡：积压与滞留取服务端行（P0 2 / P1 1 / P2 0 / 合计 3）
    expect(screen.getByText('P0 · 未关闭积压')).toBeInTheDocument();
    expect(screen.getByText('合计 · 未关闭积压')).toBeInTheDocument();

    // SLA 快照：数值来自服务端 snapshot
    const slaCard = screen.getByText('SLA 快照（超期 / P0 积压 · 服务端返回 · 前端不重算）').closest('.ant-card');
    const slaText = slaCard?.textContent ?? '';
    expect(slaText).toContain('未关闭积压：3 条（其中 P0 1 条）');
    expect(slaText).toContain('SLA 超期：P0 1 / P1 0 / P2 0（共 1 条）');

    // 值班健康度：近窗计数与成功率取服务端字段（2/6 → 33.3%）
    const deliveryCard = screen.getByText('值班健康度（近窗聚合 · 服务端返回 · 前端不重算）').closest('.ant-card');
    const deliveryText = deliveryCard?.textContent ?? '';
    expect(deliveryText).toContain('近 5 轮：投放 6 / 成功 2 / 去重 1 / 失败 3 / 因熔断跳过 1');
    expect(deliveryText).toContain('近窗成功率：33.3%');

    // 队列 SLA 超期标记来自服务端快照
    expect(screen.getByText('SLA 超期')).toBeInTheDocument();
  });

  it('S22-C2 sla 段降级：阈值文案仍按服务端 thresholds 渲染，不展示任何计数', async () => {
    mocked.listAnchorQueue.mockResolvedValue(queuePage([P0_OVERDUE]));
    mocked.getAnchorDeptMetrics.mockResolvedValue(deptMetricsResponse());
    mocked.getAnchorMetricsOps.mockResolvedValue(
      opsResponse({
        sla: { available: false, reason: 'sla-unavailable', snapshot: null, thresholds: { P0: 24, P1: 72, P2: 168 } },
      }),
    );

    render(<AnchorReviewBoard />);
    await screen.findByText('0123456789abcdef');

    expect(await screen.findByText('SLA 快照暂不可用')).toBeInTheDocument();
    // thresholds 是配置、恒在：降级时仍展示服务端阈值，前端不硬编码
    const slaCard = screen.getByText('SLA 快照（超期 / P0 积压 · 服务端返回 · 前端不重算）').closest('.ant-card');
    const slaText = slaCard?.textContent ?? '';
    expect(slaText).toContain('SLA 阈值（服务端下发）：P0 24h · P1 72h · P2 168h');
    // 快照为空：不展示任何积压 / 超期计数，也不补 0
    expect(slaText).not.toContain('未关闭积压：');
    expect(slaText).not.toContain('SLA 超期：P0');
    expect(screen.queryByText('SLA 超期')).not.toBeInTheDocument();
  });

  it('S22-C2 thresholds 非默认值：页面显示服务端下发值，证明前端未硬编码 24/72/168', async () => {
    mocked.listAnchorQueue.mockResolvedValue(queuePage([P0_OVERDUE]));
    mocked.getAnchorDeptMetrics.mockResolvedValue(deptMetricsResponse());
    mocked.getAnchorMetricsOps.mockResolvedValue(
      opsResponse({ sla: { thresholds: { P0: 12, P1: 48, P2: 120 } } }),
    );

    render(<AnchorReviewBoard />);
    await screen.findByText('0123456789abcdef');

    // SLA 区块阈值直接取服务端 thresholds（12/48/120），不得回落到默认 24/72/168
    const slaCard = screen.getByText('SLA 快照（超期 / P0 积压 · 服务端返回 · 前端不重算）').closest('.ant-card');
    const slaText = slaCard?.textContent ?? '';
    expect(slaText).toContain('P0 12h · P1 48h · P2 120h');
    expect(slaText).not.toContain('P0 24h');
    // 指标卡脚注同样取服务端阈值，不前端自算超期条数
    expect(
      screen.getAllByText(/阈值见 SLA 快照：P0 12h \/ P1 48h \/ P2 120h（服务端下发）/).length,
    ).toBeGreaterThan(0);
  });
});

