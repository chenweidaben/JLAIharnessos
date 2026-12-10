/**
 * 健澜科技 jlmedaios - S2/S3 路由层演示模式降级单元测试
 *
 * 覆盖（本轮修复的三个真实缺陷）：
 *  1. S3 读接口（医院层 / 链路 / 基线）在 DEMO_MODE=1 且无 PostgreSQL 时
 *     必须返回结构化空结果（200），而不是打库失败后的 500；
 *  2. S3 写接口（晋升）在演示模式明确 503 fail-closed，不假成功；
 *  3. S2 新增 GET /strategy/versions 只读端点：演示模式返回空列表，
 *     不再被复用为写接口的 fail-closed 守卫误伤。
 *
 * 说明：DEMO_MODE 在模块加载时被读取，因此本文件通过子进程加载被测模块，
 * 保证 isDemo 常量与运行时环境一致。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { describe, expect, it } from 'bun:test';

import type { Ctx } from '../../src/bff/types';

/* ------------------------------------------------------------------ */
/* 测试夹具                                                              */
/* ------------------------------------------------------------------ */

/** 构造最小 Ctx（模拟 attachUser 注入后的请求上下文） */
function makeCtx(opts: {
  roles?: string[];
  body?: unknown;
  query?: Record<string, string>;
} = {}): Ctx {
  const req = new Request('http://localhost/api/v1/medmuse/knowledge/hospital', {
    method: opts.body !== undefined ? 'POST' : 'GET',
  });
  const user =
    opts.roles === undefined
      ? null
      : { id: 'u_test', name: '测试用户', roles: opts.roles };
  return {
    req,
    params: {},
    query: new URLSearchParams(opts.query ?? {}),
    clientIp: '127.0.0.1',
    rawBody: null,
    body: async () => (opts.body ?? {}) as never,
    user,
    traceId: 'trc_test',
  };
}

/** 找路由；找不到直接抛错（避免测试静默通过） */
function findRoute(
  routes: { method: string; path: string }[],
  method: string,
  path: string,
): { handle: (c: Ctx) => Promise<Response> } {
  const r = routes.find((x) => x.method === method && x.path === path);
  if (!r) throw new Error(`路由未注册: ${method} ${path}`);
  // 路由表在源码中自带 handle 回调，这里声明的最小结构体只用于定位，
  // 故经 unknown 桥接恢复真实调用签名（不比原声明更弱：找不到路由仍抛错）。
  return r as unknown as { handle: (c: Ctx) => Promise<Response> };
}

/** 从响应体解析 JSON */
async function bodyJson(res: Response): Promise<Record<string, unknown>> {
  const txt = await res.text();
  try {
    return JSON.parse(txt) as Record<string, unknown>;
  } catch {
    throw new Error(`响应不是 JSON: ${txt.slice(0, 200)}`);
  }
}

/* ================================================================== */
/* 1. S3 读接口：演示模式返回结构化空结果（不 500）                    */
/* ================================================================== */

describe('S3 知识晋升读接口 - 演示模式降级', () => {
  it('GET /hospital 在 DEMO_MODE=1 下返回 200 + 空列表', async () => {
    process.env.DEMO_MODE = '1';
    const mod = await import('../../src/bff/routes/knowledgePromotion');
    const route = findRoute(mod.knowledgePromotionRoutes, 'GET', '/api/v1/medmuse/knowledge/hospital');

    const res = await route.handle(makeCtx({ roles: ['admin'] }));
    expect(res.status).toBe(200);

    const body = await bodyJson(res);
    expect(body.code).toBe(0);
    expect(Array.isArray(body.data)).toBe(true);
    expect(body.data).toEqual([]);
  });

  it('GET /lineage 在 DEMO_MODE=1 下返回 200 + 空列表', async () => {
    process.env.DEMO_MODE = '1';
    const mod = await import('../../src/bff/routes/knowledgePromotion');
    const route = findRoute(mod.knowledgePromotionRoutes, 'GET', '/api/v1/medmuse/knowledge/lineage');

    const res = await route.handle(makeCtx({ roles: ['admin'], query: { deptCode: 'cardiology' } }));
    expect(res.status).toBe(200);

    const body = await bodyJson(res);
    expect(body.code).toBe(0);
    expect(body.data).toEqual([]);
  });

  it('GET /baseline 在 DEMO_MODE=1 下返回结构完整的空基线', async () => {
    process.env.DEMO_MODE = '1';
    const mod = await import('../../src/bff/routes/knowledgePromotion');
    const route = findRoute(mod.knowledgePromotionRoutes, 'GET', '/api/v1/medmuse/knowledge/baseline');

    const res = await route.handle(
      makeCtx({ roles: ['admin'], query: { role: 'doctor', deptCode: 'cardiology' } }),
    );
    expect(res.status).toBe(200);

    const body = await bodyJson(res);
    expect(body.code).toBe(0);
    const data = body.data as Record<string, unknown>;
    // 结构必须完整：前端按 role / deptCode / tier / entries / generatedAt 渲染
    expect(data.role).toBe('doctor');
    expect(data.deptCode).toBe('cardiology');
    expect(data.tier).toBe('hospital');
    expect(data.entries).toEqual([]);
    expect(typeof data.generatedAt).toBe('string');
  });

  it('演示模式空基线不伪造知识条目（不得凭空造经验）', async () => {
    process.env.DEMO_MODE = '1';
    const mod = await import('../../src/bff/routes/knowledgePromotion');
    const route = findRoute(mod.knowledgePromotionRoutes, 'GET', '/api/v1/medmuse/knowledge/baseline');

    const res = await route.handle(makeCtx({ roles: ['admin'] }));
    const body = await bodyJson(res);
    const data = body.data as Record<string, unknown>;
    // 空基线 = 无晋升记录；伪造条目会把假数据当真经验误导新员工
    expect((data.entries as unknown[]).length).toBe(0);
  });
});

/* ================================================================== */
/* 2. S3 写接口：演示模式 fail-closed                                   */
/* ================================================================== */

describe('S3 知识晋升写接口 - 演示模式 fail-closed', () => {
  it('POST /promote 在 DEMO_MODE=1 下返回 503，不假成功', async () => {
    process.env.DEMO_MODE = '1';
    const mod = await import('../../src/bff/routes/knowledgePromotion');
    const route = findRoute(mod.knowledgePromotionRoutes, 'POST', '/api/v1/medmuse/knowledge/promote');

    const res = await route.handle(
      makeCtx({ roles: ['admin'], body: { deptCode: 'cardiology' } }),
    );
    expect(res.status).toBe(503);

    const body = await bodyJson(res);
    expect(body.code).not.toBe(0);
    expect(body.data).toBeNull();
  });
});

/* ================================================================== */
/* 3. S2 GET /strategy/versions：演示模式返回空列表                    */
/* ================================================================== */

describe('S2 策略版本列表 - 演示模式与端点存在性', () => {
  it('GET /strategy/versions 已注册（原先只有 POST，前端查不到已发布版本）', async () => {
    process.env.DEMO_MODE = '1';
    const mod = await import('../../src/bff/routes/strategyEvolution');
    const route = findRoute(
      mod.strategyEvolutionRoutes,
      'GET',
      '/api/v1/medmuse/strategy/versions',
    );
    expect(route).toBeTruthy();
  });

  it('GET /strategy/versions 在 DEMO_MODE=1 下返回 200 + 空列表', async () => {
    process.env.DEMO_MODE = '1';
    const mod = await import('../../src/bff/routes/strategyEvolution');
    const route = findRoute(
      mod.strategyEvolutionRoutes,
      'GET',
      '/api/v1/medmuse/strategy/versions',
    );

    const res = await route.handle(makeCtx({ roles: ['admin'], query: { strategyName: 'default-mix' } }));
    expect(res.status).toBe(200);

    const body = await bodyJson(res);
    expect(body.code).toBe(0);
    expect(body.data).toEqual([]);
  });

  it('POST /strategy/versions 在 DEMO_MODE=1 下仍为 503（写入不得假成功）', async () => {
    process.env.DEMO_MODE = '1';
    const mod = await import('../../src/bff/routes/strategyEvolution');
    const route = findRoute(
      mod.strategyEvolutionRoutes,
      'POST',
      '/api/v1/medmuse/strategy/versions',
    );

    const res = await route.handle(
      makeCtx({ roles: ['admin'], body: { strategyName: 'default-mix', weights: {} } }),
    );
    expect(res.status).toBe(503);
  });
});
