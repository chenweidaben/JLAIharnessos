/**
 * S62-C4：两个曾被点名页面的请求路径回归锁（页面级）
 *
 * 背景：`patient-profile/report-v2` 与 `patient-profile-v3/report` 历史上把完整路径
 * `/api/v1/xxx` 传给 `@/services/request` 的 `get()`，与 baseURL 拼接后变成
 * `/api/v1/api/v1/xxx`。运行时已由统一剥离兜住，但**页面字面量**仍属历史写法：
 * 同一缺陷在不同请求层下会反复复现（本仓存在 fetch 层与 axios 层两套）。
 *
 * 本用例锁定页面层口径：page 只写资源路径，版本前缀唯一来源是请求层 base。
 * 断言的是「传给请求层的路径」，不看渲染结果，因此不依赖接口数据形状。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/** 页面只用到 get；用永不 resolve 的 Promise 保持 loading 态，避免依赖返回数据形状 */
const requestMock = vi.hoisted(() => ({
  get: vi.fn((_url: string) => new Promise<never>(() => undefined)),
}));

vi.mock('@/services/request', () => ({
  get: requestMock.get,
  post: vi.fn(),
  put: vi.fn(),
  patch: vi.fn(),
  del: vi.fn(),
}));

import PatientProfileV3Page from '@/pages/patient-profile-v3/report';
import PatientProfileReportV2Page from '@/pages/patient-profile/report-v2';

beforeEach(() => {
  requestMock.get.mockClear();
});

describe('页面级：版本前缀只由请求层提供', () => {
  it('patient-profile-v3/report 只写资源路径', () => {
    render(<PatientProfileV3Page />);
    expect(requestMock.get).toHaveBeenCalledTimes(1);
    const arg = requestMock.get.mock.calls[0]![0] as string;
    expect(arg).toBe('/patient-profile-v3/report');
    expect(arg.startsWith('/api/v1/')).toBe(false);
  });

  it('patient-profile/report-v2 只写资源路径', () => {
    render(<PatientProfileReportV2Page />);
    expect(requestMock.get).toHaveBeenCalledTimes(1);
    const arg = requestMock.get.mock.calls[0]![0] as string;
    expect(arg).toBe('/patient-profile/report-v2');
    expect(arg.startsWith('/api/v1/')).toBe(false);
  });
});
