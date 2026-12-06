/**
 * 健澜AI原生医院操作系统OS - BFF 错误处理中间件单测
 *
 * 覆盖 src/bff/middleware/error.ts `withErrorHandler` 的确定性分支：
 *  - 正常 handler 响应透传；
 *  - 未处理异常统一转 500 + 通用文案 + traceId，响应体不泄露堆栈/SQL/内部细节；
 *  - DEMO_MODE=1 下 DB 连接失败 / 表未迁移类错误降级为空数组；
 *  - DEMO_MODE 下非 DB 错误、非 DEMO 下 DB 错误仍按 500 处理。
 *
 * DEMO_MODE 在用例前后显式复位；handler 为内存注入 mock，零 IO、确定性断言。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'bun:test';

import { withErrorHandler } from '@/bff/middleware/error';
import {
  type ApiResponse,
  type Ctx,
  ErrorCode,
  type Handler,
  json,
  ok,
} from '@/bff/types';

function makeCtx(): Ctx {
  return {
    req: new Request('http://localhost:8080/api/v1/x'),
    params: {},
    query: new URLSearchParams(),
    rawBody: null,
    body: async () => ({}),
    clientIp: null,
    user: null,
    traceId: 'trc_err_test',
  } as unknown as Ctx;
}

const savedDemoMode = process.env.DEMO_MODE;

afterEach(() => {
  if (savedDemoMode === undefined) delete process.env.DEMO_MODE;
  else process.env.DEMO_MODE = savedDemoMode;
});

function wrap(handler: Handler) {
  return withErrorHandler(handler)(makeCtx());
}

async function readBody(res: Response): Promise<ApiResponse<unknown>> {
  const raw: unknown = await res.json();
  return raw as ApiResponse<unknown>;
}

describe('withErrorHandler - 正常透传与异常收敛', () => {
  it('正常 handler 响应原样透传', async () => {
    const res = await wrap(() => json(ok({ hello: 1 })));
    expect(res.status).toBe(200);
    const body = await readBody(res);
    expect(body.data).toEqual({ hello: 1 });
  });

  it('普通异常收敛为 500，响应体不含内部错误细节', async () => {
    const res = await wrap(() => {
      throw new Error('boom-secret-stack-trace / select * from secret');
    });
    expect(res.status).toBe(500);
    // json 走 clone 副本、text 走原响应，避免同一 body 被重复消费而加锁
    const body = (await res.clone().json()) as ApiResponse<unknown>;
    expect(body.code).toBe(ErrorCode.INTERNAL_ERROR);
    expect(body.message).toBe('服务器内部错误，请联系管理员');
    expect(body.traceId).toBe('trc_err_test');
    const text = await res.text();
    expect(text).not.toContain('boom-secret');
    expect(text).not.toContain('secret');
  });
});

describe('withErrorHandler - DEMO_MODE DB 不可用降级', () => {
  it('DEMO_MODE + 表未迁移（relation does not exist）降级空数组', async () => {
    process.env.DEMO_MODE = '1';
    const res = await wrap(() => {
      throw new Error('relation "patient_portal" does not exist');
    });
    expect(res.status).toBe(200);
    const body = await readBody(res);
    expect(body.code).toBe(ErrorCode.SUCCESS);
    expect(body.data).toEqual([]);
  });

  it('DEMO_MODE + DB 连接失败降级空数组', async () => {
    process.env.DEMO_MODE = '1';
    const res = await wrap(() => {
      throw new Error('Failed to connect to postgres: connect ECONNREFUSED 127.0.0.1:5432');
    });
    expect(res.status).toBe(200);
    const body = await readBody(res);
    expect(body.data).toEqual([]);
  });

  it('DEMO_MODE + 非 DB 异常仍返回 500', async () => {
    process.env.DEMO_MODE = '1';
    const res = await wrap(() => {
      throw new Error('unexpected business failure');
    });
    expect(res.status).toBe(500);
    const body = await readBody(res);
    expect(body.code).toBe(ErrorCode.INTERNAL_ERROR);
  });

  it('非 DEMO 下表未迁移错误不降级，仍返回 500', async () => {
    delete process.env.DEMO_MODE;
    const res = await wrap(() => {
      throw new Error('relation "patient_portal" does not exist');
    });
    expect(res.status).toBe(500);
    const body = await readBody(res);
    expect(body.code).toBe(ErrorCode.INTERNAL_ERROR);
  });
});
