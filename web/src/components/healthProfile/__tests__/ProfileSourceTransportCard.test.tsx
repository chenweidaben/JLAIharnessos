/**
 * S35-C1 数据源与传输健康卡 · 两段字段 + 三态分离 + 反向断言
 *
 * 覆盖：
 *  1) 有样本：左段 descriptor 七项 + 右段十个计数**逐个原样**渲染（不做合计）；
 *  2) 未装配：文案「传输层未装配」，**不出现任何计数块与时间窗**，也不出现「0 次」假零；
 *  3) 暂无样本：文案「暂无传输样本」，同样零计数、零时间窗；
 *  4) 反向断言：`tokenPresent=false` 时无「已配置」徽标、文本不出现 `tokenPresent` / `Bearer`；
 *  5) 反向断言：`baseOrigin` 含 userinfo 时**不展示该值**（不成为凭据出口）；
 *  6) 端点失败（503）→ 服务未就绪，不渲染任何计数；尚未加载 → 不渲染任何配置状态与计数；
 *  7) 反向断言：requests=3 / hops=1 时不得出现「请求 4 次」（前端不许求和）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';

import type {
  ProfileFhirTransportReport,
  ProfileSourceDescriptorView,
  ProfileSourceLoadResult,
  ProfileTransportLoadResult,
} from '@/api/healthProfile';
import ProfileSourceTransportCard, { isRenderableBaseOrigin } from '../ProfileSourceTransportCard';

type CardProps = Parameters<typeof ProfileSourceTransportCard>[0];

function makeSource(overrides: Partial<ProfileSourceDescriptorView> = {}): ProfileSourceDescriptorView {
  return {
    kind: 'memory',
    transport: 'none',
    authMode: 'none',
    configured: true,
    servingReads: true,
    timeoutMs: 3000,
    maxRows: 500,
    limitsEnforced: false,
    writePolicy: 'read-only',
    baseOrigin: null,
    tokenPresent: false,
    reasonCode: null,
    ...overrides,
  };
}

function makeTransport(overrides: Partial<ProfileFhirTransportReport> = {}): ProfileFhirTransportReport {
  return {
    available: true,
    reason: null,
    window: {
      requests: 3,
      hops: 1,
      status429: 0,
      status5xx: 0,
      timeouts: 1,
      redirectRejected: 0,
      bodyTooLarge: 0,
      responseBytes: 530,
      lastErrorCode: 'PROFILE_READ_TIMEOUT',
      lastRequestAt: '2026-12-14T05:00:00.000Z',
    },
    breakerOpen: false,
    breakerOpenedAt: null,
    breakerOpenCount: 0,
    breakerHalfOpenSuccess: 0,
    lastOperationOutcomeCode: null,
    ...overrides,
  };
}

const OK_SOURCE: ProfileSourceLoadResult = { ok: true, report: makeSource() };

function renderCard(props: Partial<CardProps> = {}) {
  const merged = {
    source: OK_SOURCE,
    transport: { ok: true, report: makeTransport() } as ProfileTransportLoadResult,
    loading: false,
    ...props,
  };
  return render(<ProfileSourceTransportCard {...merged} />);
}

function textOf(container: HTMLElement): string {
  return container.textContent ?? '';
}

describe('S35-C1 数据源与传输健康卡', () => {
  it('有样本：左段 descriptor 字段与右段十个计数逐个原样展示（不合计）', () => {
    const { container } = renderCard();

    expect(screen.getByTestId('profile-source-transport')).toBeInTheDocument();
    // 左段
    expect(screen.getByTestId('profile-source-kind')).toHaveTextContent('内存演示源（零 IO）');
    expect(screen.getByTestId('profile-source-configured')).toHaveTextContent('已配置');
    expect(screen.getByTestId('profile-source-serving')).toHaveTextContent('正在承载读流量');
    expect(screen.getByTestId('profile-source-write-policy')).toHaveTextContent('只读');
    expect(screen.getByTestId('profile-source-limits')).toHaveTextContent('未应用');
    expect(screen.getByTestId('profile-source-base-origin')).toHaveTextContent('无连接串');
    expect(screen.getByTestId('profile-source-reason-code')).toHaveTextContent('无异常');
    expect(screen.getByTestId('profile-source-token-absent')).toHaveTextContent('未配置');
    // 右段：十个字段逐字
    expect(screen.getByTestId('profile-transport-state')).toHaveTextContent('有样本');
    expect(screen.getByTestId('profile-transport-requests')).toHaveTextContent('请求 3 次');
    expect(screen.getByTestId('profile-transport-hops')).toHaveTextContent('分页跳数 1');
    expect(screen.getByTestId('profile-transport-429')).toHaveTextContent('限流(429) 0');
    expect(screen.getByTestId('profile-transport-5xx')).toHaveTextContent('服务端错误(5xx) 0');
    expect(screen.getByTestId('profile-transport-timeouts')).toHaveTextContent('超时 1');
    expect(screen.getByTestId('profile-transport-redirect')).toHaveTextContent('重定向拒绝 0');
    expect(screen.getByTestId('profile-transport-body-too-large')).toHaveTextContent('体积超限 0');
    expect(screen.getByTestId('profile-transport-bytes')).toHaveTextContent('响应字节 530');
    expect(screen.getByTestId('profile-transport-last-error')).toHaveTextContent('PROFILE_READ_TIMEOUT');
    expect(screen.getByTestId('profile-transport-last-request')).toHaveTextContent(/\d{2}:\d{2}:\d{2}/);
    // 反向：requests=3 + hops=1 不得被前端加成「请求 4 次」
    expect(textOf(container)).not.toContain('请求 4 次');
    // S38-C2：off / 未发生时熔断累计两行**整行不渲染**，不出现 0 假值
    expect(screen.queryByTestId('profile-transport-breaker-counts')).toBeNull();
    expect(screen.queryByTestId('profile-transport-breaker-open-count')).toBeNull();
    expect(screen.queryByTestId('profile-transport-breaker-half-open-success')).toBeNull();
  });

  it('S38-C2 熔断累计：打开 1 次 + 半开成功 1 次时各追加一行原样展示（服务端返回，不换算）', () => {
    renderCard({
      transport: {
        ok: true,
        report: makeTransport({ breakerOpen: false, breakerOpenedAt: null, breakerOpenCount: 1, breakerHalfOpenSuccess: 1 }),
      },
    });

    expect(screen.getByTestId('profile-transport-breaker-counts')).toBeInTheDocument();
    expect(screen.getByTestId('profile-transport-breaker-open-count')).toHaveTextContent('熔断累计打开 1 次');
    expect(screen.getByTestId('profile-transport-breaker-half-open-success')).toHaveTextContent('半开探测成功 1 次');
  });

  it('S38-C2 熔断累计：仅打开未半开成功时只渲染打开那一行，半开行不出现 0', () => {
    const { container } = renderCard({
      transport: { ok: true, report: makeTransport({ breakerOpen: true, breakerOpenedAt: '2026-12-14T05:01:00.000Z', breakerOpenCount: 2 }) },
    });

    expect(screen.getByTestId('profile-transport-breaker-open-count')).toHaveTextContent('熔断累计打开 2 次');
    expect(screen.queryByTestId('profile-transport-breaker-half-open-success')).toBeNull();
    expect(textOf(container)).not.toContain('半开探测成功 0');
  });

  it('S38-C2 熔断累计：无样本态（window=null）仍不渲染计数块，累计值不越权补位', () => {
    renderCard({
      transport: { ok: true, report: makeTransport({ available: false, reason: 'no-transport-samples', window: null, breakerOpenCount: 1 }) },
    });

    expect(screen.queryByTestId('profile-transport-breaker-counts')).toBeNull();
    expect(screen.queryByTestId('profile-transport-breaker-open-count')).toBeNull();
  });

  it('未装配：只给「传输层未装配」，不渲染任何计数块 / 时间窗 / 0 次假零', () => {
    const { container } = renderCard({
      transport: { ok: true, report: makeTransport({ available: false, reason: 'transport-not-assembled', window: null }) },
    });

    const alert = screen.getByTestId('profile-transport-unavailable');
    expect(alert).toHaveTextContent('传输层未装配');
    expect(alert).toHaveAttribute('data-reason', 'transport-not-assembled');
    expect(screen.queryByTestId('profile-transport-counts')).toBeNull();
    expect(screen.queryByTestId('profile-transport-requests')).toBeNull();
    expect(screen.queryByTestId('profile-transport-last-request')).toBeNull();
    expect(screen.queryByTestId('profile-transport-state')).toBeNull();
    expect(textOf(container)).not.toContain('0 次');
    expect(textOf(container)).not.toContain('响应字节');
  });

  it('暂无样本：只给「暂无传输样本」，同样零计数、零时间窗', () => {
    const { container } = renderCard({
      transport: { ok: true, report: makeTransport({ available: false, reason: 'no-transport-samples', window: null }) },
    });

    expect(screen.getByTestId('profile-transport-unavailable')).toHaveTextContent('暂无传输样本');
    expect(screen.queryByTestId('profile-transport-counts')).toBeNull();
    expect(screen.queryByTestId('profile-transport-last-request')).toBeNull();
    expect(textOf(container)).not.toContain('0 次');
  });

  it('反向断言：tokenPresent=false 时无「已配置」徽标，且文本不出现 tokenPresent / Bearer', () => {
    const { container } = renderCard({ source: { ok: true, report: makeSource({ tokenPresent: false }) } });

    expect(screen.getByTestId('profile-source-token-absent')).toHaveTextContent('未配置');
    expect(screen.queryByTestId('profile-source-token-configured')).toBeNull();
    const text = textOf(container);
    expect(text).not.toContain('tokenPresent');
    expect(text).not.toContain('Bearer');
    expect(text).not.toContain('Authorization');
  });

  it('fhir-gateway 未装配：servingReads=false + 原因码展示，令牌只呈现「已配置」布尔', () => {
    const { container } = renderCard({
      source: {
        ok: true,
        report: makeSource({
          kind: 'fhir-gateway',
          transport: 'http-fhir',
          authMode: 'bearer-token',
          configured: false,
          servingReads: false,
          baseOrigin: null,
          tokenPresent: true,
          reasonCode: 'token-too-short-min-16',
        }),
      },
    });

    expect(screen.getByTestId('profile-source-kind')).toHaveTextContent('FHIR 网关');
    expect(screen.getByTestId('profile-source-configured')).toHaveTextContent('未配置');
    expect(screen.getByTestId('profile-source-serving')).toHaveTextContent('未承载读流量');
    expect(screen.getByTestId('profile-source-reason-code')).toHaveTextContent('token-too-short-min-16');
    expect(screen.getByTestId('profile-source-token-configured')).toHaveTextContent('已配置');
    // 即使令牌已配置，UI 里也不出现任何令牌原文形态
    expect(textOf(container)).not.toContain('drill-token');
    expect(textOf(container)).not.toContain('Bearer');
  });

  it('反向断言：baseOrigin 含 userinfo / 查询串时一律不展示该值（非凭据出口）', () => {
    const hostile = renderCard({
      source: { ok: true, report: makeSource({ kind: 'test-db-readonly', baseOrigin: 'postgres://user:pwd@10.0.0.5:5432' }) },
    });
    expect(screen.getByTestId('profile-source-base-origin-unrenderable')).toBeInTheDocument();
    expect(screen.queryByTestId('profile-source-base-origin-value')).toBeNull();
    expect(textOf(hostile.container)).not.toContain('pwd');
    expect(textOf(hostile.container)).not.toContain('user:pwd@');

    const queryish = renderCard({
      source: { ok: true, report: makeSource({ kind: 'test-db-readonly', baseOrigin: 'postgres://10.0.0.5:5432/?sslmode=require' }) },
    });
    expect(queryish.container.textContent ?? '').not.toContain('sslmode');

    // 形态守卫自证：只有 `协议//host:port` 才可展示
    expect(isRenderableBaseOrigin('postgres://10.0.0.5:5432')).toBe(true);
    expect(isRenderableBaseOrigin('https://gateway.internal')).toBe(true);
    expect(isRenderableBaseOrigin('postgres://user:pwd@10.0.0.5:5432')).toBe(false);
    expect(isRenderableBaseOrigin('postgres://10.0.0.5:5432/r4/path')).toBe(false);
    expect(isRenderableBaseOrigin(null)).toBe(false);
  });

  it('端点失败（503）：显示服务未就绪，不渲染计数与配置状态', () => {
    const failed: ProfileSourceLoadResult = { ok: false, reason: 'SERVICE_NOT_READY', message: '服务未就绪' };
    const { container } = renderCard({ source: failed });

    expect(screen.getByTestId('profile-source-failed')).toHaveTextContent('画像服务未就绪');
    expect(screen.queryByTestId('profile-source-kind')).toBeNull();
    expect(textOf(container)).not.toContain('0 次');
  });

  it('尚未加载 / 加载中：两段都不渲染任何计数与配置状态', () => {
    const { container } = renderCard({ source: null, transport: null, loading: false });

    expect(screen.getByTestId('profile-source-pending')).toBeInTheDocument();
    expect(screen.getByTestId('profile-transport-pending')).toBeInTheDocument();
    expect(screen.queryByTestId('profile-transport-counts')).toBeNull();
    expect(screen.queryByTestId('profile-source-kind')).toBeNull();
    expect(container.textContent ?? '').toContain('尚未加载');
  });
});

describe('S40-C2/C3 证据码只读联动（有值才展示，绝不补假值）', () => {
  it('有值：最近失败证据码 + 分桶逐码计数原样展示（前端不重算、不合计）', () => {
    const { container } = renderCard({
      transport: {
        ok: true,
        report: makeTransport({
          lastOperationOutcomeCode: 'forbidden',
          evidenceBuckets: { codes: { forbidden: 2, 'not-found': 1, OTHER: 3 }, keyCount: 3, otherCount: 3 },
        }),
      },
    });

    expect(screen.getByTestId('profile-transport-evidence')).toBeInTheDocument();
    expect(screen.getByTestId('profile-transport-last-evidence-code')).toHaveTextContent('forbidden');
    // 逐码逐项原样：3 个键 = 3 条，计数与键名与入参逐字一致
    const entries = screen.getAllByTestId('profile-transport-evidence-entry');
    expect(entries.map((node) => node.getAttribute('data-code'))).toEqual(['forbidden', 'not-found', 'OTHER']);
    expect(entries.map((node) => (node.textContent ?? '').replace(/\s+/g, ' ').trim())).toEqual([
      'forbidden 2 次',
      'not-found 1 次',
      'OTHER 3 次',
    ]);
    // 反向：不得出现任何求和假值（2+1+3=6 只是服务端 otherCount，不得被拼成总量文案）
    expect(textOf(container)).not.toContain('共 6');
    expect(textOf(container)).not.toContain('合计');
  });

  it('空桶（null）且无最近证据 → 整段不渲染，无「0 次」「无证据」占位', () => {
    const { container } = renderCard({
      transport: { ok: true, report: makeTransport({ lastOperationOutcomeCode: null, evidenceBuckets: null }) },
    });

    expect(screen.queryByTestId('profile-transport-evidence')).toBeNull();
    expect(screen.queryByTestId('profile-transport-last-evidence')).toBeNull();
    expect(screen.queryByTestId('profile-transport-evidence-buckets')).toBeNull();
    expect(textOf(container)).not.toContain('0 次');
    expect(textOf(container)).not.toContain('最近失败证据码');
    expect(textOf(container)).not.toContain('证据码分布');
  });

  it('桶存在但计数全为 0（异常载荷）→ 条目被过滤，整段不渲染，不出现「0 次」', () => {
    const { container } = renderCard({
      transport: {
        ok: true,
        report: makeTransport({
          lastOperationOutcomeCode: null,
          evidenceBuckets: { codes: { forbidden: 0, OTHER: 0 }, keyCount: 2, otherCount: 0 },
        }),
      },
    });

    expect(screen.queryByTestId('profile-transport-evidence')).toBeNull();
    expect(screen.queryAllByTestId('profile-transport-evidence-entry')).toHaveLength(0);
    expect(textOf(container)).not.toContain('0 次');
  });

  it('无样本态（window=null）：即使报告携证据码也不渲染证据段（三态段完全不出）', () => {
    for (const reason of ['transport-not-assembled', 'no-transport-samples'] as const) {
      const { container, unmount } = renderCard({
        transport: {
          ok: true,
          report: makeTransport({
            available: false,
            reason,
            window: null,
            lastOperationOutcomeCode: 'forbidden',
            evidenceBuckets: { codes: { forbidden: 1 }, keyCount: 1, otherCount: 0 },
          }),
        },
      });
      expect(container.querySelector('[data-testid="profile-transport-evidence"]')).toBeNull();
      expect(textOf(container)).not.toContain('最近失败证据码');
      unmount();
    }
  });

  it('只有最近证据码、无分桶（上游未升级）→ 只渲染单码行，分布段不出现', () => {
    renderCard({
      transport: { ok: true, report: makeTransport({ lastOperationOutcomeCode: 'UNPARSEABLE', evidenceBuckets: null }) },
    });

    expect(screen.getByTestId('profile-transport-last-evidence-code')).toHaveTextContent('UNPARSEABLE');
    expect(screen.queryByTestId('profile-transport-evidence-buckets')).toBeNull();
  });

  it('敏感字面断言：证据段文本不含令牌/请求头/诊断原文等字样', () => {
    const { container } = renderCard({
      transport: {
        ok: true,
        report: makeTransport({
          lastOperationOutcomeCode: 'throttled',
          evidenceBuckets: { codes: { throttled: 4, OTHER: 1 }, keyCount: 2, otherCount: 1 },
        }),
      },
    });

    const text = textOf(container);
    for (const forbidden of ['TOKEN', 'Bearer', 'Authorization', 'diagnostic', '诊断原文：']) {
      expect(text.includes(forbidden)).toBe(false);
    }
    // 正面口径仍在：白名单枚举 + 不补 0
    expect(text).toContain('服务端白名单枚举，不含诊断原文');
  });
});
