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
import type { AnchorAlertSnapshot, AnchorMetricRow, AnchorQueueItem, AnchorQueuePage } from '@/api/anchorReview';

vi.mock('@/api/anchorReview', () => ({
  listAnchorQueue: vi.fn(),
  getAnchorMetricsLive: vi.fn(),
  getAnchorDeptMetrics: vi.fn(),
  getAnchorAlerts: vi.fn(),
  claimAnchorItem: vi.fn(),
  releaseAnchorItem: vi.fn(),
  reviewAnchorItem: vi.fn(),
  closeAnchorItem: vi.fn(),
  reopenAnchorItem: vi.fn(),
  claimNextAnchorItems: vi.fn(),
  scanAnchorAlerts: vi.fn(),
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

function primeHappyPath(items: AnchorQueueItem[] = [P0_OVERDUE], total = items.length): void {
  mocked.listAnchorQueue.mockResolvedValue(queuePage(items, total));
  mocked.getAnchorMetricsLive.mockResolvedValue({ rows: metricRows() });
  mocked.getAnchorDeptMetrics.mockResolvedValue(deptMetricsResponse());
  mocked.getAnchorAlerts.mockResolvedValue(
    alertSnapshot({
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
  );
}

beforeEach(() => {
  vi.clearAllMocks();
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
    mocked.getAnchorMetricsLive.mockResolvedValue({ rows: metricRows() });
    mocked.getAnchorAlerts.mockResolvedValue(alertSnapshot());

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
    mocked.getAnchorMetricsLive.mockResolvedValue({ rows: [] });
    mocked.getAnchorDeptMetrics.mockResolvedValue(deptMetricsResponse([]));
    mocked.getAnchorAlerts.mockResolvedValue(alertSnapshot());

    render(<AnchorReviewBoard />);
    expect(await screen.findByText('暂无科室维度数据：队列尚无带科室归属的缺口')).toBeInTheDocument();
  });
});

