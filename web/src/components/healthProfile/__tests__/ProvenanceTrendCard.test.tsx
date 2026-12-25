/**
 * r81/S62 第 9 批 P2-B 趋势卡片 · 三态渲染 + 两类反证 + 失败态
 *
 * 覆盖：
 *  1) present：窗口区间、覆盖数、字段账本、档位、原因码按服务端值上屏；
 *  2) absent：显示「无数据」，窗口块文本不得出现 0 读数（反证）；
 *  3) degraded：必须含原因码字面量「降级：CONNECTION」，账本不渲染成 0（反证）；
 *  4) 请求失败：错误告警上屏，不渲染成功态计数；
 *  5) 加载中：仅加载态，不提前展示账本。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';

import type { PatientProfileTrendResponse, TrendWindowView } from '@/api/healthProfile';
import ProvenanceTrendCard, { type ProfileTrendCardResult } from '../ProvenanceTrendCard';

function presentWindow(over: Partial<TrendWindowView> = {}): TrendWindowView {
  return {
    windowIndex: 0,
    startAt: '2026-12-13T00:00:00.000Z',
    endAt: '2026-12-13T12:00:00.000Z',
    status: 'present',
    coverage: { present: 6, absent: 0, total: 6 },
    fields: { declared: 24, present: 23, attributed: 22, unattributed: 1 },
    trustLevel: 'confirmed',
    reasonCodes: ['ALL_FIELDS_ATTRIBUTED'],
    degradedReason: null,
    ...over,
  };
}

function makeResponse(series: TrendWindowView[]): PatientProfileTrendResponse {
  return {
    source: 'memory',
    realDataSourceConnected: false,
    trend: {
      version: 'v1',
      asOf: '2026-12-13T12:00:00.000Z',
      windows: series.length,
      stepDays: 30,
      series,
    },
  };
}

function renderCard(result: ProfileTrendCardResult, loading = false) {
  return render(<ProvenanceTrendCard result={result} loading={loading} />);
}

/**
 * 反证辅助：剥离 ISO 时点（`2026-12-13T00:00:00.000Z` 这类窗口时点不属于「读数」），
 * 只在剩余文本里检查是否出现 0 计数。
 */
function stripIsoInstant(text: string): string {
  return text.replace(/\d{4}-\d{2}-\d{2}T[\d:.Z+-]+/g, '');
}

describe('P2-B 趋势卡片', () => {
  it('present：窗口区间 / 覆盖 / 字段账本 / 档位 / 原因码按服务端值展示', () => {
    renderCard({ ok: true, payload: makeResponse([presentWindow()]) });

    expect(screen.getByTestId('profile-provenance-trend')).toBeInTheDocument();
    expect(screen.getByTestId('profile-trend-window-0')).toHaveTextContent(
      '2026-12-13T00:00:00.000Z ~ 2026-12-13T12:00:00.000Z',
    );
    expect(screen.getByTestId('profile-trend-coverage')).toHaveTextContent('覆盖 6 / 6');
    expect(screen.getByTestId('profile-trend-fields')).toHaveTextContent(
      '字段 23 · 归因 22 · 未归因 1',
    );
    expect(screen.getByTestId('profile-trend-trust')).toHaveTextContent('confirmed');
    expect(screen.getByTestId('profile-trend-reason-codes')).toHaveTextContent(
      'ALL_FIELDS_ATTRIBUTED',
    );
  });

  it('absent：显示「无数据」，窗口块文本不出现 0 读数，不渲染 present 账本位', () => {
    const absent = presentWindow({
      status: 'absent',
      coverage: { present: 0, absent: 6, total: 6 },
      fields: { declared: 24, present: 0, attributed: 0, unattributed: 0 },
      trustLevel: null,
      reasonCodes: ['NO_FIELDS'],
      degradedReason: null,
    });
    renderCard({ ok: true, payload: makeResponse([absent]) });

    const block = screen.getByTestId('profile-trend-window-0');
    expect(block).toHaveTextContent('无数据');
    // 反证：absent 窗口块剥离时点后不得出现 0 读数
    expect(stripIsoInstant(block.textContent ?? '')).not.toMatch(/0/);
    expect(screen.queryByTestId('profile-trend-coverage')).toBeNull();
    expect(screen.queryByTestId('profile-trend-fields')).toBeNull();
    expect(screen.queryByTestId('profile-trend-trust')).toBeNull();
  });

  it('degraded：必须含原因码字面量「降级：CONNECTION」，账本不渲染成 0', () => {
    const degraded = presentWindow({
      status: 'degraded',
      coverage: null,
      fields: null,
      trustLevel: null,
      reasonCodes: ['EVIDENCE_READ_DEGRADED'],
      degradedReason: 'CONNECTION',
    });
    renderCard({ ok: true, payload: makeResponse([degraded]) });

    const block = screen.getByTestId('profile-trend-window-0');
    expect(block).toHaveTextContent('降级：CONNECTION');
    // 反证：degraded 窗口块剥离时点后不得出现 0 读数
    expect(stripIsoInstant(block.textContent ?? '')).not.toMatch(/0/);
    expect(screen.queryByTestId('profile-trend-coverage')).toBeNull();
    expect(screen.queryByTestId('profile-trend-fields')).toBeNull();
  });

  it('请求失败：错误告警上屏，不渲染成功态窗口计数', () => {
    renderCard({ ok: false, reason: 'NETWORK', message: '网络异常或请求超时' });

    expect(screen.getByTestId('profile-trend-load-error')).toBeInTheDocument();
    expect(screen.queryByTestId('profile-trend-window-0')).toBeNull();
    expect(screen.queryByTestId('profile-trend-coverage')).toBeNull();
  });

  it('加载中：仅加载态，不提前展示账本', () => {
    renderCard(null, true);
    expect(screen.getByTestId('profile-trend-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('profile-trend-coverage')).toBeNull();
  });
});
