/**
 * 健澜科技 jlmedaios - 数据集市列表页「刷新」按钮运行态验收
 *
 * vitest + jsdom + RTL，真实 HTTP 到 127.0.0.1 自模拟 BFF（不连院内库 / 真实 BFF）。
 * 本用例覆盖 scripts/ci/dataMartRefreshRuntimeCheck.ts 在独立 Bun/Node 进程内
 * 客观降级、无法执行的 UI 更新步：
 *   渲染真实 DataMartListPage → 等待旧 rowCount 渲染 → 点击行内「刷新」按钮
 *   → 等待新 rowCount 渲染到 DOM；并对真实发出的 POST 请求逐 header 断言：
 *   方法 POST、路径 /api/v1/admin/data-mart/:name/refresh、Authorization=Bearer <token>、
 *   X-CSRF-Token 与 Cookie 双提交一致、Content-Type=application/json。
 *
 * 种子会话经 jsdom localStorage / document.cookie 预置，读取链路走真实
 * web/src/utils/storage、web/src/utils/auth、web/src/utils/cookie，测试不直接塞请求头。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { render, screen, waitFor } from '@test-utils';

const SEED = {
  accessToken: 'web-test-access-001',
  refreshToken: 'web-test-rt-001',
  expiresIn: 3600,
  csrf: 'web-test-csrf-9f2',
  martName: 'opd_daily',
  oldRowCount: 12034,
  newRowCount: 15877,
} as const;

interface CapturedRefresh {
  method?: string;
  url?: string;
  headers: Record<string, string>;
  body: string;
}

let server: Server;
const captured: CapturedRefresh = { headers: {}, body: '' };

function mockMart(rowCount: number) {
  return {
    martName: SEED.martName,
    displayName: '门诊日运营',
    category: 'outpatient',
    sourceTable: 'dws_opd_daily_mart',
    refreshFreq: 'daily',
    rowCount,
    lastRefreshed: '2026-12-27T09:30:00.000Z',
    status: 'ready',
    refreshCount: 18,
    description: '门诊日运营集市（loopback 桩数据）',
    preview: [{ label: '门诊量', value: rowCount, deltaPct: 6.3 }],
  };
}

/** 行内 rowCount 单元格文本匹配（toLocaleString 可能带千分位逗号，统一剥离比较） */
function rowCountTextMatcher(expected: number) {
  return (_: string, el: Element | null) => {
    if (!el) return false;
    const text = el.textContent?.replace(/,/g, '') ?? '';
    return el.tagName === 'STRONG' && text === String(expected);
  };
}

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      const send = (status: number, data: unknown) => {
        res.statusCode = status;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ code: 0, message: 'ok', timestamp: new Date().toISOString(), data }));
      };
      const listPath = '/api/v1/admin/data-mart';
      const detailPath = `/api/v1/admin/data-mart/${SEED.martName}`;
      const refreshPath = `/api/v1/admin/data-mart/${SEED.martName}/refresh`;

      if (req.method === 'GET' && url.pathname === listPath) {
        send(200, { marts: [mockMart(SEED.oldRowCount)], total: 1 });
        return;
      }
      if (req.method === 'GET' && url.pathname === detailPath) {
        send(200, mockMart(SEED.oldRowCount));
        return;
      }
      if (req.method === 'POST' && url.pathname === refreshPath) {
        captured.method = req.method;
        captured.url = url.pathname;
        captured.headers = Object.fromEntries(
          Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), String(v)]),
        );
        captured.body = body;
        send(200, { refresh: { refreshed: true }, mart: mockMart(SEED.newRowCount) });
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ code: 40400, message: 'not found (loopback mock)', data: null }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  // 统一层基址必须在加载 web/src/config 之前指向 loopback
  process.env.VITE_API_BASE_URL = `http://127.0.0.1:${port}/api/v1`;

  // 预置登录态与 CSRF Cookie（jsdom localStorage / document.cookie）
  window.localStorage.setItem(
    'jianlan:auth_tokens',
    JSON.stringify({
      accessToken: SEED.accessToken,
      refreshToken: SEED.refreshToken,
      expiresIn: SEED.expiresIn,
    }),
  );
  document.cookie = `csrf-token=${SEED.csrf}`;

  vi.resetModules();
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  window.localStorage.clear();
});

describe('DataMart 列表页「刷新」按钮（真实 HTTP 到 loopback）', () => {
  it('点击刷新后行内 rowCount 由旧值更新为新值，请求头满足鉴权 / CSRF 双提交契约', async () => {
    const { default: DataMartListPage } = await import('@/pages/admin/dataMart/List');
    render(<DataMartListPage />);

    // 真实 HTTP + antd 首屏渲染在并行跑测时较慢，显式放大等待窗口（默认 1s 会假红）
    const WAIT = { timeout: 20_000 } as const;

    // 刷新前：旧 rowCount 已渲染
    await screen.findByText(rowCountTextMatcher(SEED.oldRowCount), {}, WAIT);

    // 点击行内「刷新」按钮（卡片头部按钮文案为「刷新列表」，按精确文本区分）
    const buttons = screen.getAllByRole('button');
    const refreshButton = buttons.find((b) => b.textContent?.trim() === '刷新');
    expect(refreshButton).toBeTruthy();
    refreshButton?.click();

    // 刷新后：新 rowCount 渲染到 DOM（UI 更新步，独立脚本内降级的那条断言）
    await screen.findByText(rowCountTextMatcher(SEED.newRowCount), {}, WAIT);

    // 真实请求逐 header 断言
    expect(captured.method).toBe('POST');
    expect(captured.url).toBe(`/api/v1/admin/data-mart/${SEED.martName}/refresh`);
    expect(captured.headers['authorization']).toBe(`Bearer ${SEED.accessToken}`);
    expect(captured.headers['x-csrf-token']).toBe(SEED.csrf);
    expect(captured.headers['content-type']?.split(';')[0].trim()).toBe('application/json');

    // 旧值已被新值替换：表格中不再存在旧 rowCount 单元格
    await waitFor(
      () => {
        expect(screen.queryAllByText(rowCountTextMatcher(SEED.oldRowCount))).toHaveLength(0);
      },
      WAIT,
    );
  }, 60_000);
});
