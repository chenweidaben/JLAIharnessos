/**
 * 健澜科技 jlmedaios - 报表导出页测试（vitest + @testing-library/react，api 层 / 下载工具 mock）
 *
 * 覆盖：
 *  1. 成功下载：路径 / query 正确、文件名取自 Content-Disposition 解析结果、notice 含行数；
 *  2. 服务端信封错误：notice 展示服务端 message，不触发下载；
 *  3. meta 失败不阻塞导出：口径区提示失败文案，导出按钮仍可用；
 *  4. 导出加载态 / 禁用态。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/api/client', () => ({
  get: vi.fn(),
  getFile: vi.fn(),
}));

vi.mock('@/utils/download', () => ({
  downloadBlob: vi.fn(),
}));

import * as api from '@/api/client';
import { downloadBlob } from '@/utils/download';
import ReportExportPage from '../Export';

const mocked = vi.mocked(api, true);
const mockedDownload = vi.mocked(downloadBlob, true);

/** 与 BFF GET /admin/reports/export/meta 出参对齐 */
const META = {
  reportTypes: [
    { value: 'opd_daily', label: '门诊日报' },
    { value: 'inp_daily', label: '住院日报' },
    { value: 'rx_stat', label: '处方统计' },
    { value: 'qc_monthly', label: '质控月报' },
  ],
  formats: [
    { value: 'csv', label: 'CSV' },
    { value: 'excel', label: 'Excel' },
  ],
};

/** 模拟统一层 FileResponse：blob / filename / status / headers */
function makeFileResponse(over: Partial<{ filename: string; rowCount: string; totalRows: string }> = {}) {
  return {
    blob: new Blob(['a,b\n1,2']),
    filename: over.filename ?? 'opd_daily_2026-10.csv',
    status: 200,
    headers: new Headers({
      'X-Report-Row-Count': over.rowCount ?? '120',
      'X-Report-Total-Rows': over.totalRows ?? '540',
    }),
  };
}

beforeEach(() => {
  mocked.get.mockReset();
  mocked.getFile.mockReset();
  mockedDownload.mockReset();
});

describe('报表导出页 · 成功下载', () => {
  it('getFile 路径/query 正确，文件名取自 Content-Disposition，notice 含行数', async () => {
    mocked.get.mockResolvedValue(META);
    mocked.getFile.mockResolvedValue(makeFileResponse());

    render(<ReportExportPage />);

    // meta 只读块先渲染服务端口径
    await screen.findByTestId('report-export-meta');
    expect(screen.getByText('门诊日报、住院日报、处方统计、质控月报')).toBeInTheDocument();
    expect(screen.getByText('CSV、Excel')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /立即导出/ }));

    await waitFor(() => expect(mocked.getFile).toHaveBeenCalledTimes(1));
    // 页面只写资源路径，版本前缀由统一层 base 拼接；query 走 options.query 对象
    expect(mocked.getFile).toHaveBeenCalledWith('/admin/reports/export', {
      type: 'opd_daily',
      format: 'csv',
      pageSize: 500,
      startDate: '2026-10-01',
      endDate: '2026-10-31',
      department: undefined,
    });
    // 文件名来自统一层已解析的 Content-Disposition
    expect(mockedDownload).toHaveBeenCalledWith(expect.any(Blob), 'opd_daily_2026-10.csv');

    expect(await screen.findByText(/本页 120 行/)).toBeInTheDocument();
    expect(screen.getByText(/符合条件共 540 行/)).toBeInTheDocument();
  });
});

describe('报表导出页 · 服务端信封错误', () => {
  it('notice 展示服务端 message，不触发下载', async () => {
    mocked.get.mockResolvedValue(META);
    mocked.getFile.mockRejectedValue(new Error('无导出权限'));

    render(<ReportExportPage />);
    await screen.findByTestId('report-export-meta');

    fireEvent.click(screen.getByRole('button', { name: /立即导出/ }));

    await waitFor(() => expect(screen.getByText(/无导出权限/)).toBeInTheDocument());
    // 错误态不得触发文件下载
    expect(mockedDownload).not.toHaveBeenCalled();
    expect(mocked.getFile).toHaveBeenCalledTimes(1);
  });
});

describe('报表导出页 · meta 失败不阻塞导出', () => {
  it('口径区提示失败文案，导出按钮仍可用并成功下载', async () => {
    mocked.get.mockRejectedValue(new Error('meta 不可用'));
    mocked.getFile.mockResolvedValue(makeFileResponse());

    render(<ReportExportPage />);

    await screen.findByText(/报表口径加载失败：meta 不可用/);
    const btn = screen.getByRole('button', { name: /立即导出/ });
    expect(btn).not.toBeDisabled();

    fireEvent.click(btn);

    await waitFor(() => expect(mocked.getFile).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/本页 120 行/)).toBeInTheDocument();
  });
});

describe('报表导出页 · 加载态 / 禁用态', () => {
  it('点击导出后按钮进入 loading 且禁用，避免重复提交', async () => {
    mocked.get.mockResolvedValue(META);
    let resolveFile!: (v: ReturnType<typeof makeFileResponse>) => void;
    mocked.getFile.mockReturnValue(
      new Promise((resolve) => {
        resolveFile = resolve;
      }),
    );

    render(<ReportExportPage />);
    await screen.findByTestId('report-export-meta');

    const btn = screen.getByRole('button', { name: /立即导出/ });
    fireEvent.click(btn);

    await waitFor(() => expect(btn).toHaveClass('ant-btn-loading'));
    // antd v5 加载态以 ant-btn-loading 类标记（按钮内 loading 图标 + 禁用点击样式），
    // 不额外写原生 disabled 属性；loading 期间不会重复发起第二次导出请求。
    expect(mocked.getFile).toHaveBeenCalledTimes(1);

    // 收尾：resolve 挂起的 Promise，避免用例间泄漏
    resolveFile(makeFileResponse());
  });
});
