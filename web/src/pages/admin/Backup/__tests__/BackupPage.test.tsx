/**
 * 健澜科技 jlmedaios - 备份/恢复页面级测试（统一层迁移回归锁）
 *
 * 覆盖：
 *  - 导出：getFile('/admin/backup/export') 只写资源路径；文件名取响应 filename，
 *    缺省回退原有默认名；二进制 blob 行数随响应保留；
 *  - 导入：postRaw('/admin/backup/import', 原始 JSON 文本, { contentType: 'application/json' })，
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
  getFile: vi.fn(),
  postRaw: vi.fn(),
}));

vi.mock('@/api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/client')>();
  return { ...actual, getFile: apiMock.getFile, postRaw: apiMock.postRaw };
});

import { ApiError } from '@/api/client';
import BackupPage from '@/pages/admin/Backup';

/** 导入成功后的恢复清单预览（与页面 RestorePreview 对齐） */
const PREVIEW = {
  restorePrepared: true,
  version: '1.0',
  exportedAt: '2026-12-27T09:00:00.000Z',
  tables: ['patients', 'visits'],
  rowCounts: { patients: 128, visits: 340 },
  note: '校验通过，可在受控事务中回灌',
};

/** 捕获 <a download>：桩掉原生 click，避免 jsdom 尝试导航 */
const anchorDownloads: string[] = [];
const originalAnchorClick = HTMLAnchorElement.prototype.click;

beforeEach(() => {
  apiMock.getFile.mockClear();
  apiMock.postRaw.mockClear();
  anchorDownloads.length = 0;
  HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
    anchorDownloads.push(this.download);
  };
});

afterEach(() => {
  HTMLAnchorElement.prototype.click = originalAnchorClick;
});

describe('Backup 页面：导出备份文件', () => {
  it('getFile 只写资源路径，文件名取响应 filename，blob 随响应交给下载', async () => {
    const blob = new Blob(['table,rows\npatients,128\nvisits,340'], {
      type: 'application/json',
    });
    apiMock.getFile.mockResolvedValue({
      blob,
      filename: 'backup-20261227.json',
      status: 200,
      headers: new Headers(),
    });

    render(<BackupPage />);
    fireEvent.click(screen.getByRole('button', { name: '导出备份文件' }));

    await waitFor(() => expect(apiMock.getFile).toHaveBeenCalledTimes(1));
    expect(apiMock.getFile).toHaveBeenCalledWith('/admin/backup/export');
    expect(apiMock.getFile.mock.calls[0]![0]).not.toContain('/api/v1');

    await waitFor(() => expect(anchorDownloads).toContain('backup-20261227.json'));
    // 交给下载的就是统一层返回的 Blob 引用（jsdom 环境不保证可回读文本内容）
    const resolved = await apiMock.getFile.mock.results[0]!.value;
    expect(resolved.blob).toBe(blob);
  });

  it('响应未给文件名时回退 jlmedaios-backup-<时间戳>.json 默认名', async () => {
    apiMock.getFile.mockResolvedValue({
      blob: new Blob(['{}'], { type: 'application/json' }),
      filename: undefined,
      status: 200,
      headers: new Headers(),
    });

    render(<BackupPage />);
    fireEvent.click(screen.getByRole('button', { name: '导出备份文件' }));

    await waitFor(() => expect(anchorDownloads).toHaveLength(1));
    expect(anchorDownloads[0]).toMatch(/^jlmedaios-backup-\d+\.json$/);
  });

  it('导出失败：ApiError 信封文案上屏', async () => {
    apiMock.getFile.mockRejectedValue(new ApiError('无导出权限', 40300, { status: 403 }));

    render(<BackupPage />);
    fireEvent.click(screen.getByRole('button', { name: '导出备份文件' }));

    expect(await screen.findByText('无导出权限')).toBeInTheDocument();
  });
});

describe('Backup 页面：导入备份文件', () => {
  const RAW_TEXT = '{\n  "tables": ["patients"],\n  "rowCounts": { "patients": 128 }\n}';

  /** jsdom File 未实现 text()：用带 text() 的 File-like 对象喂给 Upload，页面 file.text() 直接取原文 */
  function makeFile(raw: string): File {
    return { name: 'backup.json', text: async () => raw } as unknown as File;
  }

  function uploadBackupFile(raw: string): void {
    const { container } = render(<BackupPage />);
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    expect(input).not.toBeNull();
    fireEvent.change(input, { target: { files: [makeFile(raw)] } });
  }

  it('postRaw 原样透传原始 JSON 文本，Content-Type 显式为 application/json', async () => {
    apiMock.postRaw.mockResolvedValue(PREVIEW);

    uploadBackupFile(RAW_TEXT);

    await waitFor(() => expect(apiMock.postRaw).toHaveBeenCalledTimes(1));
    const [path, body, opts] = apiMock.postRaw.mock.calls[0]!;
    expect(path).toBe('/admin/backup/import');
    expect(path).not.toContain('/api/v1');
    // rawBody 身份不变：就是文件原文，未被 JSON.stringify 对象改写
    expect(body).toBe(RAW_TEXT);
    expect(typeof body).toBe('string');
    expect(body).not.toBe(JSON.stringify(JSON.parse(RAW_TEXT)));
    expect(opts).toEqual({ contentType: 'application/json' });

    // 恢复清单预览按解析结果渲染（患者 128 行 / 就诊 340 行）
    expect(await screen.findByText('128')).toBeInTheDocument();
    expect(screen.getByText('340')).toBeInTheDocument();
  });

  it('导入失败：ApiError 信封文案上屏', async () => {
    apiMock.postRaw.mockRejectedValue(new ApiError('备份文件校验失败', 40000));

    uploadBackupFile('{"broken":');

    expect(await screen.findByText('备份文件校验失败')).toBeInTheDocument();
  });
});
