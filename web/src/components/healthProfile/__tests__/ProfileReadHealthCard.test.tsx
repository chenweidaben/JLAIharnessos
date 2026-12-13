/**
 * S30-C3 画像读取健康度卡片 · 三分支 + 反向断言（永不显示假零/假成功率）
 *
 * 覆盖：
 *  1) available=true：结局码分布与窗口原样展示，成功率按服务端值格式化；
 *  2) available=false + no-reads-yet：显示「尚无读取样本」，**不出现任何百分号与 0 次**；
 *  3) 端点 503：显示「服务未就绪」，同样不出现假零；
 *  4) 反向断言：reads>0 但 successRate=null 时不补 0%；过载窗口（50/50）也按服务端值展示。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';

import type { ProfileReadMetricsReport } from '@/api/healthProfile';
import ProfileReadHealthCard, { type ProfileReadHealthCardProps } from '../ProfileReadHealthCard';

function makeReport(overrides: Partial<ProfileReadMetricsReport> = {}): ProfileReadMetricsReport {
  return {
    available: true,
    reason: 'ok',
    window: {
      windowSize: 50,
      reads: 5,
      successes: 2,
      failures: 3,
      byReason: { TIMEOUT: 1, CONNECTION: 0, QUERY: 0, TRUNCATED: 1, CLOSE: 0, SOURCE_CLOSED: 1 },
      successRate: 0.4,
      lastReadAt: '2026-12-13T12:00:00.000Z',
      lastOutcome: 'TRUNCATED',
    },
    ...overrides,
  };
}

function renderCard(result: ProfileReadHealthCardProps['result'], loading = false) {
  return render(<ProfileReadHealthCard result={result} loading={loading} />);
}

function textOf(container: HTMLElement): string {
  return container.textContent ?? '';
}

describe('S30-C3 画像读取健康度卡片', () => {
  it('available=true：窗口 / 结局码分布 / 成功率按服务端值展示', () => {
    const { container } = renderCard({ ok: true, report: makeReport() });

    expect(screen.getByTestId('profile-read-health')).toBeInTheDocument();
    expect(screen.getByTestId('profile-read-health-window')).toHaveTextContent('近窗读取：5 次（容量 50）');
    expect(screen.getByTestId('profile-read-health-counts')).toHaveTextContent('成功 2 / 失败 3');
    expect(screen.getByTestId('profile-read-health-rate')).toHaveTextContent('40.0%');

    const byReason = screen.getByTestId('profile-read-health-by-reason');
    expect(byReason).toHaveTextContent('超时 1');
    expect(byReason).toHaveTextContent('超限（拒绝截断） 1');
    expect(byReason).toHaveTextContent('数据源已关闭 1');
    expect(byReason).toHaveTextContent('连接失败 0');

    expect(screen.getByTestId('profile-read-health-last-outcome')).toHaveTextContent('超限（拒绝截断）');
    expect(textOf(container)).toContain('最近一次读取：');
  });

  it('available=false + no-reads-yet：「尚无读取样本」，且不出现任何百分比 / 假零', () => {
    const { container } = renderCard(
      { ok: true, report: { available: false, reason: 'no-reads-yet', window: null } },
      false,
    );

    expect(screen.getByTestId('profile-read-health-no-samples')).toHaveTextContent('尚无读取样本');
    expect(textOf(container)).toContain('不补 0%/100%');
    expect(textOf(container)).not.toContain('0.0%');
    expect(textOf(container)).not.toContain('100.0%');
    // 无样本时不得渲染任何计数区块
    expect(screen.queryByTestId('profile-read-health-window')).toBeNull();
    expect(screen.queryByTestId('profile-read-health-counts')).toBeNull();
    expect(screen.queryByTestId('profile-read-health-by-reason')).toBeNull();
  });

  it('端点 503：「画像服务未就绪」，不渲染计数与百分比', () => {
    const { container } = renderCard({
      ok: false,
      reason: 'SERVICE_NOT_READY',
      message: '画像读取失败[PROFILE_READ_TIMEOUT]：读取超过 3000ms 未返回',
    });

    expect(screen.getByTestId('profile-read-health-not-ready')).toHaveTextContent('画像服务未就绪');
    expect(textOf(container)).toContain('服务端原始信息：');
    expect(screen.queryByTestId('profile-read-health-window')).toBeNull();
    expect(textOf(container)).not.toContain('0%');
  });

  it('反向断言：reads>0 但 successRate=null 时展示「不补百分比」而不是 0%', () => {
    const report = makeReport({
      window: {
        windowSize: 50,
        reads: 3,
        successes: 3,
        failures: 0,
        byReason: { TIMEOUT: 0, CONNECTION: 0, QUERY: 0, TRUNCATED: 0, CLOSE: 0, SOURCE_CLOSED: 0 },
        successRate: null,
        lastReadAt: null,
        lastOutcome: 'OK',
      },
    });
    const { container } = renderCard({ ok: true, report });

    expect(screen.getByTestId('profile-read-health-rate')).toHaveTextContent('不补百分比');
    expect(textOf(container)).not.toContain('%');
    expect(screen.getByTestId('profile-read-health-window')).toHaveTextContent('3 次');
  });

  it('满窗口（50/50）与全失败（successRate=0）均按服务端值展示，不前端重算', () => {
    const report = makeReport({
      window: {
        windowSize: 50,
        reads: 50,
        successes: 0,
        failures: 50,
        byReason: { TIMEOUT: 50, CONNECTION: 0, QUERY: 0, TRUNCATED: 0, CLOSE: 0, SOURCE_CLOSED: 0 },
        successRate: 0,
        lastReadAt: '2026-12-13T12:00:00.000Z',
        lastOutcome: 'TIMEOUT',
      },
    });
    const { container } = renderCard({ ok: true, report });

    expect(screen.getByTestId('profile-read-health-window')).toHaveTextContent('50 次（容量 50）');
    expect(screen.getByTestId('profile-read-health-counts')).toHaveTextContent('成功 0 / 失败 50');
    // 服务端明确给 0（有样本），展示 0.0%；与「无样本」区分
    expect(screen.getByTestId('profile-read-health-rate')).toHaveTextContent('0.0%');
    expect(textOf(container)).toContain('超时 50');
  });

  it('加载中：只显示加载态，不提前展示任何计数', () => {
    const { container } = renderCard(null, true);
    expect(screen.getByTestId('profile-read-health')).toBeInTheDocument();
    expect(textOf(container)).toContain('正在读取读路径健康度');
    expect(screen.queryByTestId('profile-read-health-window')).toBeNull();
  });
});
