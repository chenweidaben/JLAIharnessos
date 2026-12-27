/**
 * r81/S62 第 9 批 P2-B 趋势卡片 · 三态渲染 + 两类反证 + 失败态
 *
 * 覆盖：
 *  1) present：窗口区间、覆盖数、字段账本、档位、原因码按服务端值上屏；
 *  2) absent：显示「无数据」，窗口块文本不得出现 0 读数（反证）；
 *  3) degraded：必须含原因码字面量「降级：CONNECTION」，账本不渲染成 0（反证）；
 *  4) 请求失败：错误告警上屏，不渲染成功态计数；
 *  5) 加载中：仅加载态，不提前展示账本；
 *  6) 空态（服务端 0 窗口）与「声明窗口数≠实际系列长度」如实提示；
 *  7) a11y：加载/失败/正常三态的可读语义（aria-busy / role=status / role=alert / region 标签 / 逐窗 aria-label）。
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

function makeResponse(
  series: TrendWindowView[],
  trendOver: Partial<PatientProfileTrendResponse['trend']> = {},
): PatientProfileTrendResponse {
  return {
    source: 'memory',
    realDataSourceConnected: false,
    trend: {
      version: 'v1',
      asOf: '2026-12-13T12:00:00.000Z',
      windows: series.length,
      stepDays: 30,
      series,
      ...trendOver,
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

  it('混合序列：present / absent / degraded 同屏，顺序按服务端 series，两类反证各自成立', () => {
    const present = presentWindow({ windowIndex: 0 });
    const absent = presentWindow({
      windowIndex: 1,
      status: 'absent',
      coverage: { present: 0, absent: 6, total: 6 },
      fields: { declared: 24, present: 0, attributed: 0, unattributed: 0 },
      trustLevel: null,
      reasonCodes: ['NO_FIELDS'],
    });
    const degraded = presentWindow({
      windowIndex: 2,
      status: 'degraded',
      coverage: null,
      fields: null,
      trustLevel: null,
      reasonCodes: ['EVIDENCE_READ_DEGRADED'],
      degradedReason: 'TIMEOUT',
    });
    renderCard({ ok: true, payload: makeResponse([present, absent, degraded]) });

    const blocks = [
      screen.getByTestId('profile-trend-window-0'),
      screen.getByTestId('profile-trend-window-1'),
      screen.getByTestId('profile-trend-window-2'),
    ];
    // 顺序即服务端序列顺序（前端不排序、不重排）
    expect(blocks[0]).toHaveTextContent('有数据');
    expect(blocks[1]).toHaveTextContent('无数据');
    expect(blocks[2]).toHaveTextContent('降级：TIMEOUT');
    // 两类反证在同一屏上各自成立：absent / degraded 块剥离时点后都没有 0 读数
    expect(stripIsoInstant(blocks[1].textContent ?? '')).not.toMatch(/0/);
    expect(stripIsoInstant(blocks[2].textContent ?? '')).not.toMatch(/0/);
    // present 块仍带账本（证明不是整卡退化成占位）
    expect(blocks[0]).toHaveTextContent('覆盖 6 / 6');
  });

  it('窗口参数以服务端为准：windows/stepDays 原样上屏，前端不写死默认粒度（待拍板项不落成常量）', () => {
    const payload = makeResponse([presentWindow()], { windows: 7, stepDays: 7 });
    renderCard({ ok: true, payload });

    const card = screen.getByTestId('profile-provenance-trend');
    expect(card).toHaveTextContent('窗口 7 · 步长 7 天');
    expect(card).not.toHaveTextContent('窗口 3 · 步长 30 天');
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

  it('空态：服务端返回 0 个窗口时给显式空态，不渲染窗口块、不补零、不读成「有数据」', () => {
    renderCard({ ok: true, payload: makeResponse([]) });

    const empty = screen.getByTestId('profile-trend-empty');
    expect(empty).toHaveTextContent('服务端未返回任何窗口');
    expect(empty).toHaveTextContent('不补零、不推断');
    expect(screen.queryByTestId('profile-trend-window-0')).toBeNull();
    expect(screen.queryByTestId('profile-trend-coverage')).toBeNull();
    // 反证：空态文本里不得出现任何 0 读数（计划数以外不出现数字）
    expect(stripIsoInstant(empty.textContent ?? '')).not.toMatch(/覆盖|字段/);
  });

  it('窗口数与系列长度不一致时如实提示，不补齐也不丢弃', () => {
    const payload = makeResponse([presentWindow({ windowIndex: 0 })], { windows: 3, stepDays: 30 });
    renderCard({ ok: true, payload });

    expect(screen.getByTestId('profile-trend-series-mismatch')).toHaveTextContent(
      '服务端声明 3 个窗口，实际返回 1 个',
    );
    // 只渲染服务端给的 1 个窗口，前端不补齐到 3
    expect(screen.getByTestId('profile-trend-window-0')).toBeInTheDocument();
    expect(screen.queryByTestId('profile-trend-window-1')).toBeNull();
    expect(screen.queryByTestId('profile-trend-window-2')).toBeNull();
  });

  it('a11y：加载态 aria-busy + role=status，失败态 role=alert，卡片是可命名 region，每窗有可读标签', () => {
    const { unmount } = renderCard(null, true);
    const loadingCard = screen.getByTestId('profile-provenance-trend');
    expect(loadingCard).toHaveAttribute('aria-busy', 'true');
    expect(loadingCard).toHaveAttribute('aria-label', '来源可信度趋势（服务端时间轴 · 前端不重算）');
    expect(screen.getByTestId('profile-trend-loading')).toHaveAttribute('role', 'status');
    unmount();

    const failed = renderCard({ ok: false, reason: 'PERMISSION_DENIED', message: '无权限' });
    expect(screen.getByTestId('profile-trend-load-error')).toHaveAttribute('role', 'alert');
    failed.unmount();

    renderCard({ ok: true, payload: makeResponse([presentWindow({ windowIndex: 0 })]) });
    const card = screen.getByTestId('profile-provenance-trend');
    expect(card).toHaveAttribute('role', 'region');
    expect(card).toHaveAttribute('aria-busy', 'false');
    expect(screen.getByTestId('profile-trend-window-0')).toHaveAttribute('aria-label', '窗口 1：有数据');
  });
});
