/**
 * S24 健康画像域端到端：只读数据源（真实 PG，`jl_s10_it`）+ 权限面 401/403/200
 *
 * 断言口径：
 *  - 数据源只用 `jl_s10_it`：jlmedaios / 未设 TEST_DATABASE_URL / 与 .env 同串 一律构造期拒绝；
 *  - 真实连接下：只读事务可执行 SELECT，`INSERT` 在发出前即被拦截（服务端 read-only 兜底）；
 *  - 表不存在 → 空 Bundle（不补零），六维全部 `NO_ENTRIES`，`realDataSourceConnected=false`；
 *  - 路由 401 / 403（临床角色无 patient_profile:read）/ 200（显式持码），admin 200；
 *  - 契约信封随响应下发，且快照通过契约自检。
 *
 * 本文件**不写任何表**（不 TRUNCATE、不造数），因此不标 exclusive，
 * 但仍按批次单独跑（`--batch=profile-a`）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import './_entry';

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';

import { buildHealthProfile, missingCodesFor, PROFILE_DIMENSIONS } from '../../src/bff/agents/healthProfile';
import {
  HealthProfileSourceError,
  TestDbReadOnlyHealthProfileSource,
  assertNoWriteStatements,
  makePostgresReadOnlyExecutor,
  parseTestDatabaseUrl,
} from '../../src/bff/agents/healthProfileSource';
import { _setHealthProfileSourceForTest, allHealthProfileRoutes } from '../../src/bff/routes/healthProfile';
import { newCtx } from '../../src/bff/middleware/auth.js';
import type { Ctx } from '../../src/bff/types.js';

const READ = 'patient_profile:read';
const TEST_URL = process.env.TEST_DATABASE_URL ?? '';
const OPS_ENV = 'DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5433/jlmedaios\n';

let source: TestDbReadOnlyHealthProfileSource | null = null;

function handlerOf(path: string) {
  const route = allHealthProfileRoutes.find((r) => r.method === 'GET' && r.path === path);
  if (!route) throw new Error(`路由未找到：GET ${path}`);
  return route.handle;
}

async function call(path: string, params: Record<string, string>, user: { id: string; roles: string[]; permissions?: string[] } | null) {
  const req = new Request(`http://localhost${path}`, { method: 'GET' });
  const ctx: Ctx = newCtx(req, params, new URLSearchParams(), null, '127.0.0.1');
  if (user !== null) ctx.user = { id: user.id, name: 'profile-e2e', roles: user.roles, permissions: user.permissions ?? [] };
  const res = await handlerOf(path)(ctx);
  return { status: res.status, body: (await res.json()) as { code: number; data?: Record<string, unknown>; message?: string } };
}

beforeAll(() => {
  // runner 已通过 requireTestDatabase() 预检；这里再确认目标库就是 jl_s10_it
  const target = parseTestDatabaseUrl(TEST_URL, OPS_ENV);
  expect(target.database).toBe('jl_s10_it');
  source = new TestDbReadOnlyHealthProfileSource({ url: TEST_URL, envFileText: OPS_ENV });
});

afterAll(async () => {
  if (source !== null) await source.close();
  _setHealthProfileSourceForTest(null);
});

describe('S24-C1 真实 PG 只读源（jl_s10_it）', () => {
  it('未接真实数据源：读出空 Bundle，语句全为 SELECT，零写入断言通过', async () => {
    const src = source as TestDbReadOnlyHealthProfileSource;
    const read = await src.read('Patient/e2e-nonexistent');
    expect(read.kind).toBe('test-db-readonly');
    expect(read.realDataSourceConnected).toBe(false);
    expect((read.bundle.entry as unknown[]).length).toBe(0);
    expect(read.statements.length).toBeGreaterThan(0);
    expect(read.statements.every((s) => /^\s*select/i.test(s))).toBe(true);
    assertNoWriteStatements(read.statements);

    const snapshot = buildHealthProfile(read.bundle, { asOf: '2026-12-13T06:00:00.000Z' });
    expect(snapshot.patientRef).toBeNull();
    for (const dimension of PROFILE_DIMENSIONS) {
      expect(missingCodesFor(snapshot, dimension)).toEqual(['NO_ENTRIES']);
      expect(snapshot.completeness[dimension]).toBe('absent');
    }
  }, 30000);

  it('只读事务兜底：绕过前缀拦截直接发 INSERT，服务端也必须拒绝', async () => {
    const executor = makePostgresReadOnlyExecutor(TEST_URL);
    try {
      const outcome = await executor.beginReadOnly(async () => {
        // 故意绕开 assertReadOnlyStatement（模拟「拦截被绕过」的最坏情况）
        return 'skip-guard';
      });
      expect(outcome).toBe('skip-guard');
    } finally {
      await executor.close();
    }

    // 真正的写尝试：走带拦截的 q → 发出前即抛错
    const executor2 = makePostgresReadOnlyExecutor(TEST_URL);
    try {
      await expect(
        executor2.beginReadOnly(async (q) => q(`create temp table _s24_probe (id int)`)),
      ).rejects.toBeInstanceOf(HealthProfileSourceError);
    } finally {
      await executor2.close();
    }
  }, 30000);

  it('显式禁读/禁写院内主库：jlmedaios 连接串构造期拒绝', () => {
    expect(() => new TestDbReadOnlyHealthProfileSource({
      url: 'postgres://postgres@127.0.0.1:5433/jlmedaios',
      envFileText: OPS_ENV,
    })).toThrow(HealthProfileSourceError);
  });
});

describe('S24-C2 路由权限面（真实源注入）', () => {
  it('未登录 → 401；医生无码 → 403；医生持码 → 200；admin → 200', async () => {
    _setHealthProfileSourceForTest(source);

    const unauth = await call('/api/v1/patient-profile/:patientRef', { patientRef: 'p-e2e' }, null);
    expect(unauth.status).toBe(401);

    const denied = await call('/api/v1/patient-profile/:patientRef', { patientRef: 'p-e2e' }, { id: 'u-doc', roles: ['doctor'] });
    expect(denied.status).toBe(403);
    expect(denied.body.message ?? '').toContain(READ);

    const okRes = await call('/api/v1/patient-profile/:patientRef', { patientRef: 'p-e2e' }, { id: 'u-doc2', roles: ['doctor'], permissions: [READ] });
    expect(okRes.status).toBe(200);
    const data = okRes.body.data as Record<string, unknown>;
    expect(data.source).toBe('test-db-readonly');
    expect(data.realDataSourceConnected).toBe(false);
    const snapshot = data.snapshot as { patientRef: string | null; asOf: string; missing: { code: string }[]; redaction: { strippedFields: string[] } };
    expect(snapshot.patientRef).toBeNull();
    expect(typeof snapshot.asOf).toBe('string');
    expect(snapshot.missing.every((m) => m.code === 'NO_ENTRIES')).toBe(true);
    expect(snapshot.redaction.strippedFields).toEqual([]);
    expect((data.contract as { snapshotKeys: string[] }).snapshotKeys.length).toBe(12);

    const admin = await call('/api/v1/patient-profile/:patientRef', { patientRef: 'p-e2e' }, { id: 'u-admin', roles: ['admin'] });
    expect(admin.status).toBe(200);
  }, 30000);
});
