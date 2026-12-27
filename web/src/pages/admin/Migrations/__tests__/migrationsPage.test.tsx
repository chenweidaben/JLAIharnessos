/**
 * 健澜科技 jlmedaios - 迁移状态面板页面级测试
 *
 * 覆盖口径：
 *  - 读路径：GET 只写资源路径（不带版本前缀字面量），成功后渲染指标卡；
 *  - 演练（dry-run）：点击演练按钮 → POST 携带 `{ dryRun: true }`，回传清单以可读文案展示；
 *  - 只读开关：写动作关闭时执行按钮置灰并给出说明文案，演练按钮仍可用；
 *  - 写动作开启：执行按钮可触发，Popconfirm 确认后 POST 携带 `{ dryRun: false }`；
 *  - 失败态：GET 报错展示错误 Alert，点击重试会再次发起读取。
 *
 * 测试只打内存 mock，零真实出网。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@test-utils';

/* 可变开关标记：每个用例前复位 */
const flags = vi.hoisted(() => ({ writeEnabled: true }));

vi.mock('@/api/client', () => ({
  get: vi.fn(),
  post: vi.fn(),
}));

vi.mock('@/config', () => ({
  get ADMIN_WRITE_ACTIONS_ENABLED() {
    return flags.writeEnabled;
  },
}));

import { get, post } from '@/api/client';
import MigrationsPage from '../index';

const mockedGet = vi.mocked(get);
const mockedPost = vi.mocked(post);

/* ------------------------------------------------------------------ */
/* 夹具                                                                */
/* ------------------------------------------------------------------ */

const SUMMARY = {
  total: 3,
  executed: 1,
  pending: 2,
  recent10: [
    {
      version: '001_init.sql',
      filename: '001_init.sql',
      status: 'executed' as const,
      executedAt: '2026-10-01T08:00:00.000Z',
    },
  ],
  failures: [
    { version: '003_order.sql', filename: '003_order.sql', status: 'failed' as const, error: '语法错误' },
  ],
};

const DRY_RUN = {
  dryRun: true,
  planned: [
    { version: '002_user.sql', filename: '002_user.sql' },
    { version: '003_order.sql', filename: '003_order.sql' },
  ],
  summary: SUMMARY,
  message: '演练：共 2 个迁移待执行，未对数据库做任何写入。',
};

const RUN_RESULT = {
  results: [
    {
      version: '002_user.sql',
      filename: '002_user.sql',
      success: true,
      durationMs: 3,
      ranAt: '2026-10-03T08:00:00.000Z',
    },
  ],
  summary: SUMMARY,
  message: '已处理 1 个迁移，成功 1 个，失败 0 个',
};

beforeEach(() => {
  flags.writeEnabled = true;
  mockedGet.mockReset();
  mockedPost.mockReset();
  mockedGet.mockResolvedValue(SUMMARY);
  mockedPost.mockResolvedValue(DRY_RUN);
});

function renderPage() {
  return render(<MigrationsPage />);
}

async function waitForPanel() {
  return screen.findByText('迁移总数');
}

describe('迁移面板 · 读路径与请求口径', () => {
  it('加载成功：GET 只写资源路径，不带版本前缀字面量', async () => {
    renderPage();
    await waitForPanel();

    expect(mockedGet).toHaveBeenCalledTimes(1);
    const path = mockedGet.mock.calls[0]![0] as string;
    expect(path).toBe('/admin/migrations');
    expect(path.startsWith('/api/v1/')).toBe(false);
    expect(mockedPost).not.toHaveBeenCalled();
  });
});

describe('迁移面板 · 演练（dry-run）', () => {
  it('点击演练：POST 携带 dryRun=true，待执行清单以可读文案展示', async () => {
    renderPage();
    await waitForPanel();

    const drillBtn = await screen.findByRole('button', { name: '演练（dry-run）' });
    fireEvent.click(drillBtn);

    await waitFor(() => {
      expect(mockedPost).toHaveBeenCalledWith('/admin/migrate/run', { dryRun: true });
    });

    const card = await screen.findByText('演练结果（dry-run）').then((el) => el.closest('.ant-card')!);
    expect(card).toHaveTextContent('演练：共 2 个迁移待执行，未对数据库做任何写入。');
    expect(card).toHaveTextContent('002_user.sql');
    expect(card).toHaveTextContent('003_order.sql');
  });
});

describe('迁移面板 · 写动作开关', () => {
  it('开关关闭：执行按钮置灰并给出只读说明，演练按钮仍可用', async () => {
    flags.writeEnabled = false;
    renderPage();
    await waitForPanel();

    const runBtn = await screen.findByRole('button', { name: '执行待执行迁移' });
    expect(runBtn).toBeDisabled();
    expect(screen.getByText('当前为只读模式：写动作已关闭，仅可查看状态与执行演练。')).toBeInTheDocument();

    const drillBtn = await screen.findByRole('button', { name: '演练（dry-run）' });
    expect(drillBtn).not.toBeDisabled();

    fireEvent.click(drillBtn);
    await waitFor(() => {
      expect(mockedPost).toHaveBeenCalledWith('/admin/migrate/run', { dryRun: true });
    });
    // 关闭状态下不允许发起真实写动作
    expect(mockedPost).not.toHaveBeenCalledWith('/admin/migrate/run', { dryRun: false });
  });

  it('开关开启：确认执行后 POST 携带 dryRun=false', async () => {
    mockedPost.mockResolvedValue(RUN_RESULT);
    renderPage();
    await waitForPanel();

    const runBtn = await screen.findByRole('button', { name: '执行待执行迁移' });
    expect(runBtn).not.toBeDisabled();

    fireEvent.click(runBtn);
    const confirmBtn = await screen.findByRole('button', { name: /^\s*执\s*行\s*$/ });
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(mockedPost).toHaveBeenCalledWith('/admin/migrate/run', { dryRun: false });
    });
  });
});

describe('迁移面板 · 加载失败与重试', () => {
  it('GET 失败：展示错误态，点击重试再次读取', async () => {
    let callCount = 0;
    mockedGet.mockImplementation(async () => {
      callCount += 1;
      if (callCount === 1) throw new Error('加载失败');
      return SUMMARY;
    });

    renderPage();

    const retryBtn = await screen.findByRole('button', { name: /^\s*重\s*试\s*$/ });
    expect(screen.getByText('加载失败')).toBeInTheDocument();

    fireEvent.click(retryBtn);
    await waitForPanel();

    expect(mockedGet).toHaveBeenCalledTimes(2);
  });
});
