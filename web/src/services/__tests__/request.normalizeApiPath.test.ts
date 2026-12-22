/**
 * S62-C4：axios 请求层（`@/services/request`）版本前缀回归锁
 *
 * 该层曾自写正则剥离（与 fetch 层 slice 实现重复），两套规则可能漂移。
 * 本用例在 axios adapter 层取证：直接断言拦截器跑完后浏览器/运行时会发出的最终 URL，
 * 而不是断言源码字符串；同时覆盖本轮被点名的两个页面字面量（历史写法与新写法各一份）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import instance, { get } from '@/services/request';
import { env } from '@/utils/config';

/** baseURL 的唯一来源；测试环境可能被 VITE_API_BASE_URL 覆盖成绝对地址 */
const BASE = env.apiBaseUrl.replace(/\/$/, '');

let capturedUrls: string[] = [];

/** axios adapter 回显：只记录最终 URL，返回成功信封 */
function installEchoAdapter(): void {
  instance.defaults.adapter = async (config) => {
    const url = config.url ?? '';
    // 绝对地址不被 base 拼接；相对地址按 axios 语义拼接 baseURL
    capturedUrls.push(/^https?:\/\//i.test(url) ? url : `${config.baseURL ?? ''}${url}`);
    return {
      data: { code: 0, message: 'ok', data: {} },
      status: 200,
      statusText: 'OK',
      headers: {},
      config,
    };
  };
}

beforeEach(() => {
  capturedUrls = [];
  installEchoAdapter();
});

afterEach(() => {
  instance.defaults.adapter = undefined;
});

async function captureUrl(call: () => Promise<unknown>): Promise<string> {
  capturedUrls = [];
  await call().catch(() => undefined);
  expect(capturedUrls).toHaveLength(1);
  return capturedUrls[0]!;
}

describe('axios 层：历史写法（path 自带 /api/v1）只拼一层前缀', () => {
  const cases = [
    ['/api/v1/patient-profile/report-v2', '/patient-profile/report-v2'],
    ['/api/v1/patient-profile-v3/report', '/patient-profile-v3/report'],
    ['/api/v1/academic-exchange', '/academic-exchange'],
    ['/api/v1/admin/muse-usage?adminId=a1', '/admin/muse-usage?adminId=a1'],
  ] as const;

  for (const [input, expected] of cases) {
    it(`${input} → ${BASE}${expected}`, async () => {
      const url = await captureUrl(() => get(input));
      expect(url).toBe(`${BASE}${expected}`);
      expect(url).not.toContain(`${BASE}${BASE}`);
    });
  }
});

describe('axios 层：新口径（只写资源路径）零影响', () => {
  it('两个页面的新写法各自只拼一层前缀', async () => {
    const a = await captureUrl(() => get('/patient-profile/report-v2'));
    const b = await captureUrl(() => get('/patient-profile-v3/report'));
    expect(a).toBe(`${BASE}/patient-profile/report-v2`);
    expect(b).toBe(`${BASE}/patient-profile-v3/report`);
  });

  it('/api/v10 与 /api/v1x 不被误伤', async () => {
    const a = await captureUrl(() => get('/api/v10/x'));
    const b = await captureUrl(() => get('/api/v1x/x'));
    expect(a).toBe(`${BASE}/api/v10/x`);
    expect(b).toBe(`${BASE}/api/v1x/x`);
  });

  it('绝对地址不被 base 拼接也不被剥离', async () => {
    const url = await captureUrl(() => get('https://fhir.example.com/Patient/1'));
    expect(url).toBe('https://fhir.example.com/Patient/1');
  });
});

describe('axios 层：剥离幂等（重试会用同一 config 再发一次）', () => {
  it('同一 config 二次请求 URL 不变', async () => {
    const first = await captureUrl(() => get('/api/v1/patient-profile/report-v2'));
    const second = await captureUrl(() => get('/patient-profile/report-v2'));
    expect(first).toBe(second);
  });
});
