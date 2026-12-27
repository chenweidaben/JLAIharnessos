/**
 * 健澜科技 jlmedaios - 标准数据导入页面级测试（统一层迁移回归锁）
 *
 * 覆盖：
 *  - 模板下载：get('/admin/import/template') 只写资源路径（保持既有链路）；
 *  - 上传导入：postRaw('/admin/import/patients', 原始 JSON 文本, { contentType: 'application/json' })，
 *    rawBody 原样透传（字符串身份不变、未被 JSON.stringify 改写）；
 *  - 错误：ApiError 信封文案上屏，页面 catch 文案保持原意。
 *
 * 测试只打 mock，零真实出网。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiMock = vi.hoisted(() => ({
  get: vi.fn(),
  postRaw: vi.fn(),
}));

vi.mock('@/api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/client')>();
  return { ...actual, get: apiMock.get, postRaw: apiMock.postRaw };
});

import { ApiError } from '@/api/client';
import ImportPage from '@/pages/admin/Import';

/** 导入受理结果（与页面 ImportResultView 对齐） */
const RESULT = {
  accepted: { patients: [], visits: [], prescriptions: [] },
  rejected: [],
  counts: { patients: 3, visits: 5, prescriptions: 2, rejectedRows: 1 },
  importedAt: '2026-12-27T09:00:00.000Z',
  note: '受理完成，物理回灌由受控导入作业执行',
};

/** 捕获 <a download>：桩掉原生 click，避免 jsdom 尝试导航 */
const anchorDownloads: string[] = [];
const originalAnchorClick = HTMLAnchorElement.prototype.click;

beforeEach(() => {
  apiMock.get.mockClear();
  apiMock.postRaw.mockClear();
  anchorDownloads.length = 0;
  HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
    anchorDownloads.push(this.download);
  };
});

afterEach(() => {
  HTMLAnchorElement.prototype.click = originalAnchorClick;
});

describe('Import 页面：下载导入模板', () => {
  it('get 只写资源路径，不拼版本前缀', async () => {
    apiMock.get.mockResolvedValue({ sections: ['patients'] });

    render(<ImportPage />);
    fireEvent.click(screen.getByRole('button', { name: '下载导入模板' }));

    await waitFor(() => expect(apiMock.get).toHaveBeenCalledTimes(1));
    expect(apiMock.get).toHaveBeenCalledWith('/admin/import/template');
    expect(apiMock.get.mock.calls[0]![0]).not.toContain('/api/v1');
    await waitFor(() =>
      expect(anchorDownloads).toContain('jlmedaios-data-import-template.json'),
    );
  });
});

describe('Import 页面：上传导入文件', () => {
  const RAW_TEXT = '{\n  "patients": [\n    { "name": "张三" }\n  ]\n}';

  /** jsdom File 未实现 text()：用带 text() 的 File-like 对象喂给 Upload，页面 file.text() 直接取原文 */
  function makeFile(raw: string): File {
    return { name: 'patients.json', text: async () => raw } as unknown as File;
  }

  function uploadImportFile(raw: string): void {
    const { container } = render(<ImportPage />);
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    expect(input).not.toBeNull();
    fireEvent.change(input, { target: { files: [makeFile(raw)] } });
  }

  it('postRaw 原样透传原始 JSON 文本，Content-Type 显式为 application/json', async () => {
    apiMock.postRaw.mockResolvedValue(RESULT);

    uploadImportFile(RAW_TEXT);

    await waitFor(() => expect(apiMock.postRaw).toHaveBeenCalledTimes(1));
    const [path, body, opts] = apiMock.postRaw.mock.calls[0]!;
    expect(path).toBe('/admin/import/patients');
    expect(path).not.toContain('/api/v1');
    // rawBody 身份不变：就是文件原文，未被 JSON.stringify 对象改写
    expect(body).toBe(RAW_TEXT);
    expect(typeof body).toBe('string');
    expect(body).not.toBe(JSON.stringify(JSON.parse(RAW_TEXT)));
    expect(opts).toEqual({ contentType: 'application/json' });

    // 受理概览按解析结果渲染（患者 3 / 就诊 5 / 处方 2 / 拒收 1）
    expect(await screen.findByText('受理完成，物理回灌由受控导入作业执行')).toBeInTheDocument();
    expect(screen.getByText('3')).toBeInTheDocument();
    expect(screen.getByText('5')).toBeInTheDocument();
  });

  it('导入失败：ApiError 信封文案上屏', async () => {
    apiMock.postRaw.mockRejectedValue(new ApiError('导入校验失败', 40000));

    uploadImportFile('{"broken":');

    expect(await screen.findByText('导入校验失败')).toBeInTheDocument();
  });
});
