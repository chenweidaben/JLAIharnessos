/**
 * 集成测试数据库基座（`tests/integration/_guard.ts`）正反用例
 *
 * 纯函数口径：全部用构造的 env 对象驱动，不读真实环境、不连库，
 * 因此可以在根单测门禁（`scripts/ci/run-unit-tests.mjs`）里无依赖运行。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, it } from 'bun:test';

import {
  databaseNameOf,
  dotEnvDatabaseUrl,
  isMainDatabaseUrl,
  looksLikeTestDatabase,
  requireTestDatabase,
  resolveTestDatabaseUrl,
} from '../integration/_guard.js';

describe('集成测试基座：连接串解析与 fail-closed 规则', () => {
  const DOTENV_MAIN = 'postgres://postgres@127.0.0.1:5433/jlmedaios';
  const TEST_URL = 'postgres://postgres@127.0.0.1:5433/jl_s10_it';

  it('显式 TEST_DATABASE_URL 优先，并通过校验', () => {
    const info = resolveTestDatabaseUrl(
      { TEST_DATABASE_URL: TEST_URL, DATABASE_URL: DOTENV_MAIN },
      DOTENV_MAIN,
    );
    expect(info.name).toBe('jl_s10_it');
    expect(info.source).toBe('TEST_DATABASE_URL');
    expect(info.url).toBe(TEST_URL);
  });

  it('TEST_DATABASE_URL 优先于 DATABASE_URL：即使 DATABASE_URL 指向主库也被忽略', () => {
    const info = resolveTestDatabaseUrl(
      { TEST_DATABASE_URL: TEST_URL, DATABASE_URL: DOTENV_MAIN },
      DOTENV_MAIN,
    );
    expect(info.url).toBe(TEST_URL);
  });

  it('既无 TEST_DATABASE_URL 也无 DATABASE_URL：MISSING 抛错（不 skip、不回落默认库）', () => {
    let code = '';
    try {
      resolveTestDatabaseUrl({}, null);
    } catch (error) {
      code = (error as { code?: string }).code ?? 'unknown';
    }
    expect(code).toBe('MISSING');
  });

  it('DATABASE_URL 与仓库 .env 逐字相同：判定为隐式接管 → IMPLICIT_DOTENV', () => {
    let code = '';
    try {
      resolveTestDatabaseUrl({ DATABASE_URL: DOTENV_MAIN }, DOTENV_MAIN);
    } catch (error) {
      code = (error as { code?: string }).code ?? 'unknown';
    }
    expect(code).toBe('IMPLICIT_DOTENV');
  });

  it('显式导出的 DATABASE_URL（与 .env 不同）且为测试库：通过', () => {
    const info = resolveTestDatabaseUrl({ DATABASE_URL: TEST_URL }, DOTENV_MAIN);
    expect(info.source).toBe('DATABASE_URL');
    expect(info.name).toBe('jl_s10_it');
  });

  it('库名 jlmedaios（院内主库）：一律拒绝 → MAIN_DATABASE', () => {
    let code = '';
    try {
      // 即便显式给出（且与 .env 不同值），主库仍必须被拦下
      resolveTestDatabaseUrl({ TEST_DATABASE_URL: 'postgres://postgres@10.0.0.9:5432/jlmedaios' }, DOTENV_MAIN);
    } catch (error) {
      code = (error as { code?: string }).code ?? 'unknown';
    }
    expect(code).toBe('MAIN_DATABASE');
  });

  it('库名不像测试库（dev 库）：NOT_TEST_DB 拒绝，例外开关可放行', () => {
    let code = '';
    try {
      resolveTestDatabaseUrl({ TEST_DATABASE_URL: 'postgres://postgres@127.0.0.1:5433/jlmedaios_work' }, DOTENV_MAIN);
    } catch (error) {
      code = (error as { code?: string }).code ?? 'unknown';
    }
    expect(code).toBe('NOT_TEST_DB');

    const relaxed = resolveTestDatabaseUrl(
      { TEST_DATABASE_URL: 'postgres://postgres@127.0.0.1:5433/jlmedaios_work', TEST_ALLOW_ANY_DATABASE: '1' },
      DOTENV_MAIN,
    );
    expect(relaxed.name).toBe('jlmedaios_work');
  });

  it('校验通过后把连接串写回 DATABASE_URL（供 src/db/pool.ts 惰性读取）', () => {
    const env: NodeJS.ProcessEnv = { TEST_DATABASE_URL: TEST_URL, DATABASE_URL: DOTENV_MAIN };
    const info = requireTestDatabase(env);
    expect(info.name).toBe('jl_s10_it');
    expect(env.DATABASE_URL).toBe(TEST_URL);
  });

  it('连接串缺库名 / 非法：NOT_TEST_DB，不猜默认库', () => {
    let code = '';
    try {
      resolveTestDatabaseUrl({ TEST_DATABASE_URL: 'not-a-url' }, DOTENV_MAIN);
    } catch (error) {
      code = (error as { code?: string }).code ?? 'unknown';
    }
    expect(code).toBe('NOT_TEST_DB');
  });

  it('辅助判定：databaseNameOf / isMainDatabaseUrl / looksLikeTestDatabase', () => {
    expect(databaseNameOf('postgres://u:p@h:5432/jl_s10_it?sslmode=disable')).toBe('jl_s10_it');
    expect(databaseNameOf('not-a-url')).toBeNull();
    expect(isMainDatabaseUrl('postgres://u:p@h:5432/jlmedaios')).toBe(true);
    expect(isMainDatabaseUrl('postgres://u:p@h:5432/jl_s10_it')).toBe(false);
    expect(isMainDatabaseUrl(null)).toBe(false);
    expect(looksLikeTestDatabase('jl_s10_it')).toBe(true);
    expect(looksLikeTestDatabase('jl_ci_it')).toBe(true);
    expect(looksLikeTestDatabase('jlmedaios_test')).toBe(true);
    expect(looksLikeTestDatabase('jlmedaios')).toBe(false);
    expect(looksLikeTestDatabase('jlmedaios_work')).toBe(false);
  });

  it('dotEnvDatabaseUrl：可解析 .env 行（仓库根存在 .env 时读到主库串）', () => {
    const fromRepo = dotEnvDatabaseUrl();
    // 仓库根 .env 是用户本地文件，可能被替换；这里只断言「能读出字符串且被基座识别为主库」
    if (fromRepo !== null) {
      expect(typeof fromRepo).toBe('string');
      expect(isMainDatabaseUrl(fromRepo)).toBe(true);
    }
  });
});
