/**
 * 健澜AI原生医院操作系统OS - 集成测试数据库基座（fail-closed）
 *
 * 背景（r31 事故）：一次未显式设置 `DATABASE_URL` 的试跑被仓库根 `.env`
 * （`DATABASE_URL=…/jlmedaios`）静默接管，集成用例因此在**院内主库**上建过夹具行。
 * 单文件自觉不足以兜住这类误连，故把规则固化成基座：
 *
 *  1) **显式注入**：只接受 `TEST_DATABASE_URL` 或在进程环境里显式导出的 `DATABASE_URL`；
 *     若 `DATABASE_URL` 与仓库 `.env` 里的值逐字相同，视为「被 .env 静默接管」→ 立即抛错。
 *  2) **主库 fail-closed**：库名为 `jlmedaios`（院内主库）一律抛错，不 skip、不 TRUNCATE、
 *     不造数；CI 必须用独立测试库（如 `jl_ci_it`），本机用 `jl_s10_it`。
 *  3) **测试库命名**：库名需匹配 `_it` / `_test` / `test`（可用 `TEST_ALLOW_ANY_DATABASE=1`
 *     显式放行非常规命名，仅给一次性排障用，默认关闭）。
 *
 * 用法：集成用例首行 `import './_entry';`（`_entry` 在 import 阶段即执行校验并把校验通过的
 * 连接串写回 `process.env.DATABASE_URL`，供 `src/db/pool.ts` 惰性读取）。
 * 覆盖率由 `tests/unit/integrationGuardCoverage.test.ts` 以 ratchet 形式守住：新增集成文件
 * 若漏引守卫，单测门禁直接失败。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';

/** 院内主库库名：任何集成用例都不允许连它 */
export const MAIN_DATABASE_NAMES: readonly string[] = ['jlmedaios'];

/** 仓库根 `.env`（bun 会自动加载；这里要识别「隐式接管」） */
const DOT_ENV_PATH = path.join(process.cwd(), '.env');

/** 守卫拒绝时的错误类型（便于上层按类型断言，不靠文案） */
export class TestDatabaseGuardError extends Error {
  readonly code: 'MISSING' | 'IMPLICIT_DOTENV' | 'MAIN_DATABASE' | 'NOT_TEST_DB';

  constructor(code: TestDatabaseGuardError['code'], message: string) {
    super(message);
    this.name = 'TestDatabaseGuardError';
    this.code = code;
  }
}

export interface TestDatabaseInfo {
  /** 校验通过的连接串（已写回 process.env.DATABASE_URL） */
  url: string;
  /** 库名（URL path 段） */
  name: string;
  /** 来源：显式 TEST_DATABASE_URL / 显式 DATABASE_URL */
  source: 'TEST_DATABASE_URL' | 'DATABASE_URL';
}

/** 从连接串取库名；非法连接串返回 null（不猜默认库） */
export function databaseNameOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    const name = parsed.pathname.replace(/^\//, '').trim();
    return name === '' ? null : decodeURIComponent(name);
  } catch {
    return null;
  }
}

/** 读取仓库根 `.env` 里的 DATABASE_URL（不存在/不可读返回 null） */
export function dotEnvDatabaseUrl(): string | null {
  try {
    const raw = readFileSync(DOT_ENV_PATH, 'utf8');
    const match = /^\s*DATABASE_URL\s*=\s*(.+)$/m.exec(raw);
    return match ? match[1].trim().replace(/^["']|["']$/g, '') : null;
  } catch {
    return null;
  }
}

/** 是否指向院内主库 */
export function isMainDatabaseUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  const name = databaseNameOf(url);
  return name !== null && MAIN_DATABASE_NAMES.includes(name);
}

/** 测试库命名口径：库名命中 `_it` / `_test` / `test` */
export function looksLikeTestDatabase(name: string): boolean {
  return /(^|[_-])(it|test)$/i.test(name) || /test/i.test(name);
}

/**
 * 解析并校验测试库连接串（纯函数，不写 process.env，便于单测）。
 *
 * @throws TestDatabaseGuardError 缺失 / 被 .env 接管 / 指向主库 / 命名不像测试库
 */
export function resolveTestDatabaseUrl(
  env: NodeJS.ProcessEnv = process.env,
  dotEnvUrl: string | null = dotEnvDatabaseUrl(),
): TestDatabaseInfo {
  const explicit = (env.TEST_DATABASE_URL ?? '').trim();
  const fallback = (env.DATABASE_URL ?? '').trim();

  const url = explicit !== '' ? explicit : fallback;
  if (url === '') {
    throw new TestDatabaseGuardError(
      'MISSING',
      '集成测试必须显式注入测试库连接串：请设置 TEST_DATABASE_URL（推荐）或显式导出 DATABASE_URL。'
      + '仓库根 .env 的 DATABASE_URL 不参与集成测试（避免误连院内主库），可用 '
      + '`node scripts/ci/run-integration-tests.mjs` 统一入口运行。',
    );
  }

  const source: TestDatabaseInfo['source'] = explicit !== '' ? 'TEST_DATABASE_URL' : 'DATABASE_URL';

  // 显式 TEST_DATABASE_URL 优先；只有回落到 DATABASE_URL 时才检查「是否被 .env 静默接管」
  if (source === 'DATABASE_URL' && dotEnvUrl !== null && url === dotEnvUrl) {
    throw new TestDatabaseGuardError(
      'IMPLICIT_DOTENV',
      `检测到 DATABASE_URL 与仓库 .env 的值相同（${url}），判定为「被 .env 静默接管」而非显式注入。`
      + '请改用 TEST_DATABASE_URL 或显式导出 DATABASE_URL（例如 jl_s10_it）。',
    );
  }

  const name = databaseNameOf(url);
  if (name === null) {
    throw new TestDatabaseGuardError('NOT_TEST_DB', `连接串缺少库名：${url}`);
  }
  if (MAIN_DATABASE_NAMES.includes(name)) {
    throw new TestDatabaseGuardError(
      'MAIN_DATABASE',
      `拒绝在院内主库（${name}）上运行集成测试：本基座不允许 skip/TRUNCATE/造数掩盖误连，`
      + '请把 TEST_DATABASE_URL 指向独立测试库（本机 jl_s10_it / CI jl_ci_it）。',
    );
  }
  if (!looksLikeTestDatabase(name) && (env.TEST_ALLOW_ANY_DATABASE ?? '') !== '1') {
    throw new TestDatabaseGuardError(
      'NOT_TEST_DB',
      `库名 ${name} 不像测试库（需匹配 _it / _test / test）；确需临时排障请显式设置 TEST_ALLOW_ANY_DATABASE=1。`,
    );
  }

  return { url, name, source };
}

/**
 * 集成测试入口校验：失败即抛错（import 阶段就终止，绝不静默 skip），
 * 成功则把连接串写回 `process.env.DATABASE_URL` 供 `src/db/pool.ts` 惰性读取。
 */
export function requireTestDatabase(env: NodeJS.ProcessEnv = process.env): TestDatabaseInfo {
  const info = resolveTestDatabaseUrl(env, dotEnvDatabaseUrl());
  env.DATABASE_URL = info.url;
  return info;
}
