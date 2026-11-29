/**
 * 健澜AI原生医院操作系统OS - BFF 幂等请求指纹哈希纯函数单测
 *
 * 覆盖 src/bff/middleware/idempotency.ts 的 computeRequestHash：
 * 对「方法 + 路径 + 原始请求体」拼接后做 SHA-256 十六进制摘要。
 * 确定性断言：相同输入同摘要、各维度变化产生不同摘要、null body 等同空串、
 * 摘要与独立 node:crypto 计算结果逐字一致。不触达仓储/DB。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';

import { describe, expect, it } from 'bun:test';

import { computeRequestHash } from '@/bff/middleware/idempotency';

function expected(method: string, path: string, rawBody: string | null): string {
  const payload = `${method}\n${path}\n${rawBody ?? ''}`;
  return createHash('sha256').update(payload).digest('hex');
}

describe('computeRequestHash - 请求指纹 SHA-256', () => {
  it('相同输入产出相同 64 位十六进制摘要', async () => {
    const a = await computeRequestHash('POST', '/api/v1/orders', '{"order":"X3"}');
    const b = await computeRequestHash('POST', '/api/v1/orders', '{"order":"X3"}');
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });

  it('摘要与独立 node:crypto 计算逐字一致', async () => {
    const hash = await computeRequestHash('POST', '/api/v1/idemp-test', '{"order":"X3"}');
    expect(hash).toBe(expected('POST', '/api/v1/idemp-test', '{"order":"X3"}'));
  });

  it('方法/路径/请求体任一不同，摘要不同', async () => {
    const base = await computeRequestHash('POST', '/api/v1/orders', '{"a":1}');
    expect(await computeRequestHash('PUT', '/api/v1/orders', '{"a":1}')).not.toBe(base);
    expect(await computeRequestHash('POST', '/api/v1/other', '{"a":1}')).not.toBe(base);
    expect(await computeRequestHash('POST', '/api/v1/orders', '{"a":2}')).not.toBe(base);
  });

  it('null body 与空串产出相同摘要', async () => {
    const withNull = await computeRequestHash('GET', '/api/v1/ping', null);
    const withEmpty = await computeRequestHash('GET', '/api/v1/ping', '');
    expect(withNull).toBe(withEmpty);
    expect(withNull).toBe(expected('GET', '/api/v1/ping', null));
  });
});
