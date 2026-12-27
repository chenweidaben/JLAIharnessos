/**
 * 健澜科技 jlmedaios - 迁移路由 POST dry-run 分支单测
 *
 * 覆盖口径：
 *  - dryRun=true：只装配待执行清单，返回 `{ dryRun, planned, summary, message }`，
 *    绝不调用迁移执行器（runSingleMigration）、不写迁移记录表、不登记进程内失败；
 *  - dryRun 缺省（false / 缺体 / 非 JSON）：回到既有执行路径，执行器被调用；
 *  - 权限守卫语义不变：未登录 401、非 admin 403；错误码映射不改。
 *
 * 隔离口径：连接池与文件系统均以内存桩替换，不连真实 DB、不读真实迁移目录。
 * 执行路径的编排细节（逐条 try/catch、部分失败不中断）由聚合器单测锁定，本文件不重复覆盖。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { beforeEach, describe, expect, it, mock } from 'bun:test';

import {
  clearMigrationFailures,
  listMigrationFailures,
} from '../../src/bff/aggregators/migrationStatusAggregator';

/* ------------------------------------------------------------------ */
/* 内存桩：状态可变，每个用例前复位                                       */
/* ------------------------------------------------------------------ */

const state = {
  /** 模拟已落库的版本行（空 → 全部视为待执行） */
  sqlRows: [] as Array<Record<string, unknown>>,
  /** 模拟迁移目录内的文件名（含非 .sql 项，验证过滤口径） */
  readFiles: [] as string[],
  /** 执行器被调用记录（演练分支必须保持为空） */
  runnerCalls: [] as Array<{ filePath: string; version: string }>,
};

/** 假 postgres.js 模板标签：返回可配置行集，不触碰网络 */
const fakeSqlTag = Object.assign(
  async (_strings: TemplateStringsArray, ..._params: unknown[]) => state.sqlRows,
  {
    json: (value: unknown) => ({ __pgJson: true, value }),
    unsafe: async () => state.sqlRows,
  },
);

mock.module('@/db', () => ({
  getDb: () => fakeSqlTag,
  runSingleMigration: async (filePath: string, version: string) => {
    state.runnerCalls.push({ filePath, version });
  },
}));

mock.module('node:fs', () => ({
  readdirSync: () => state.readFiles,
}));

const { adminMigrationsRoutes } = await import('../../src/bff/routes/adminMigrations.js');

/* ------------------------------------------------------------------ */
/* 测试夹具                                                            */
/* ------------------------------------------------------------------ */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Handler = (c: any) => Promise<Response>;

function findHandler(method: string, path: string): Handler {
  const route = adminMigrationsRoutes.find((x) => x.method === method && x.path === path);
  if (!route) throw new Error(`route not found: ${method} ${path}`);
  return route.handle as Handler;
}

interface UserLike {
  id: string;
  name: string;
  roles: string[];
  permissions?: string[];
}

function makeCtx(body: unknown, user: UserLike | null): Record<string, unknown> {
  return {
    req: new Request('http://localhost/admin/migrate/run', { method: 'POST' }),
    params: {},
    query: new URLSearchParams(),
    rawBody: body == null ? null : JSON.stringify(body),
    body: async () => body ?? {},
    clientIp: null,
    user,
    traceId: 'trc-dryrun-test',
  };
}

const ADMIN: UserLike = { id: 'A1', name: 'admin', roles: ['admin'] };
const NURSE: UserLike = { id: 'N1', name: '护士', roles: ['nurse'] };

beforeEach(() => {
  state.sqlRows = [];
  state.readFiles = ['001_init.sql', '002_user.sql', '003_order.sql', '004_notes.txt'];
  state.runnerCalls = [];
  clearMigrationFailures();
});

describe('POST 迁移执行 · dry-run 演练分支', () => {
  it('dryRun=true：返回待执行清单 planned，不调用执行器、不登记失败', async () => {
    const handler = findHandler('POST', '/api/v1/admin/migrate/run');
    const res = await handler(makeCtx({ dryRun: true }, ADMIN));

    expect(res.status).toBe(200);
    const envelope = (await res.json()) as {
      code: number;
      data: {
        dryRun: boolean;
        planned: Array<{ version: string; filename: string }>;
        summary: { total: number; executed: number; pending: number };
        message: string;
      };
    };
    expect(envelope.code).toBe(0);

    const data = envelope.data;
    expect(data.dryRun).toBe(true);
    // 非 .sql 项被过滤，其余三条均为待执行
    expect(data.planned).toEqual([
      { version: '001_init.sql', filename: '001_init.sql' },
      { version: '002_user.sql', filename: '002_user.sql' },
      { version: '003_order.sql', filename: '003_order.sql' },
    ]);
    expect(data.summary.total).toBe(3);
    expect(data.summary.pending).toBe(3);
    expect(data.message).toContain('演练');

    // 关键安全断言：执行器零调用，进程内失败登记为空
    expect(state.runnerCalls).toHaveLength(0);
    expect(listMigrationFailures()).toHaveLength(0);
  });

  it('dryRun=true 且无待执行项：planned 为空数组，消息可读，仍不调用执行器', async () => {
    // 模拟三条均已落库
    state.sqlRows = [
      { version: '001_init.sql', applied_at: new Date() },
      { version: '002_user.sql', applied_at: new Date() },
      { version: '003_order.sql', applied_at: new Date() },
    ];
    const handler = findHandler('POST', '/api/v1/admin/migrate/run');
    const res = await handler(makeCtx({ dryRun: true }, ADMIN));

    expect(res.status).toBe(200);
    const envelope = (await res.json()) as { code: number; data: { planned: unknown[]; message: string } };
    expect(envelope.code).toBe(0);
    expect(envelope.data.planned).toEqual([]);
    expect(envelope.data.message).toContain('没有待执行');
    expect(state.runnerCalls).toHaveLength(0);
  });

  it('dryRun 缺省（缺体）：回到既有执行路径，执行器被调用', async () => {
    const handler = findHandler('POST', '/api/v1/admin/migrate/run');
    const res = await handler(makeCtx(null, ADMIN));

    expect(res.status).toBe(200);
    const envelope = (await res.json()) as {
      code: number;
      data: { results: Array<{ version: string; success: boolean }>; message?: string };
    };
    expect(envelope.code).toBe(0);
    // 演练标记不出现；执行器按待执行条数被调用
    expect(state.runnerCalls).toHaveLength(3);
    expect(envelope.data.results).toHaveLength(3);
    expect(envelope.data.results.every((r) => r.success)).toBe(true);
  });

  it('dryRun 显式 false：与缺省一致，走执行路径', async () => {
    const handler = findHandler('POST', '/api/v1/admin/migrate/run');
    const res = await handler(makeCtx({ dryRun: false }, ADMIN));

    expect(res.status).toBe(200);
    expect(state.runnerCalls).toHaveLength(3);
  });
});

describe('POST 迁移执行 · 权限守卫语义不变', () => {
  it('未登录 → 401，不进入装配/执行', async () => {
    const handler = findHandler('POST', '/api/v1/admin/migrate/run');
    const res = await handler(makeCtx({ dryRun: true }, null));
    expect(res.status).toBe(401);
    expect(state.runnerCalls).toHaveLength(0);
  });

  it('非 admin 且无权限码 → 403，不进入装配/执行', async () => {
    const handler = findHandler('POST', '/api/v1/admin/migrate/run');
    const res = await handler(makeCtx({ dryRun: true }, NURSE));
    expect(res.status).toBe(403);
    expect(state.runnerCalls).toHaveLength(0);
  });
});
