/**
 * 健澜AI原生医院操作系统OS - 集成测试统一入口（显式测试库 + 主库 fail-closed）
 *
 * 为什么需要它：
 *  - `bun test tests/integration` 会被仓库根 `.env` 静默喂入 `DATABASE_URL=…/jlmedaios`，
 *    一次误跑就让集成用例在**院内主库**上建数（r31 事故）；
 *  - 直接 `bun test` 也无法在「跑之前」给出清晰的失败原因，只能等用例内部报连接错误。
 *
 * 本入口在**启动子进程之前**完成校验（复用 `tests/integration/_guard.ts` 的同一套规则），
 * 校验失败立即以非零码退出，且打印可执行的修复命令；校验通过后把连接串显式注入子进程环境，
 * 子进程内的 `import './_entry'` 再做一次兜底校验（双保险，防止有人绕过本入口直接跑 bun test）。
 *
 * 用法：
 *   TEST_DATABASE_URL=postgres://postgres@127.0.0.1:5433/jl_s10_it \
 *     bun run scripts/ci/run-integration-tests.ts            # 全部集成用例
 *   … bun run scripts/ci/run-integration-tests.ts tests/integration/anchor-e2e-acceptance.test.ts
 * 单文件批次：脚本把参数原样透传给 `bun test`，因此可精确控制「独占批次」（如 E2E 含全局 TRUNCATE）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { spawnSync } from 'node:child_process';

import { closeDbForTest, getDb } from '../../src/db/pool';
import {
  requireTestDatabase,
  TestDatabaseGuardError,
} from '../../tests/integration/_guard';
import {
  missingObjectsHint,
  preflightTestDatabase,
  TestDatabasePreflightError,
} from '../../tests/integration/_preflight';

function fail(message: string, hint: string): never {
  console.error(`[integration] ✗ ${message}`);
  console.error(`[integration] 修复方式：${hint}`);
  process.exit(1);
}

let info;
try {
  info = requireTestDatabase();
} catch (error) {
  if (error instanceof TestDatabaseGuardError) {
    fail(
      `${error.code}: ${error.message}`,
      'TEST_DATABASE_URL=postgres://postgres@127.0.0.1:5433/jl_s10_it bun run scripts/ci/run-integration-tests.ts',
    );
  }
  throw error;
}

const targets = process.argv.slice(2);
const args = ['test', ...(targets.length > 0 ? targets : ['tests/integration'])];

console.log(
  `[integration] ✓ 测试库 ${info.name}（来源 ${info.source}）→ 目标 ${args.slice(1).join(' ')}`,
);

// 预检：库连得上但没迁移 → 这里一次性给出缺失清单与迁移命令，而不是让用例跑到一半炸
let preflightFailure: string | null = null;
try {
  const db = getDb();
  await preflightTestDatabase(
    async (qualified) => {
      const rows = await db`SELECT to_regclass(${qualified}) AS oid`;
      const row = rows[0] as { oid: string | null } | undefined;
      return row !== undefined && row.oid !== null;
    },
    { database: info.name },
  );
  console.log('[integration] ✓ 必需对象齐备（队列 / 事件 / 实时视图 / 台账）');
} catch (error) {
  if (error instanceof TestDatabasePreflightError) {
    preflightFailure = `${error.message}\n修复方式：\n${missingObjectsHint(error.missing, error.database)}`;
  } else {
    preflightFailure = `测试库预检连接失败：${error instanceof Error ? error.message : String(error)}`;
  }
} finally {
  await closeDbForTest();
}
if (preflightFailure !== null) {
  console.error(`[integration] ✗ ${preflightFailure}`);
  process.exit(1);
}

const child = spawnSync(process.execPath, args, {
  stdio: 'inherit',
  env: {
    ...process.env,
    // 子进程用同一份已校验连接串；TEST_DATABASE_URL 也一并注入，保证 _entry 双保险走同一分支
    DATABASE_URL: info.url,
    TEST_DATABASE_URL: info.url,
    PGSSLMODE: process.env.PGSSLMODE ?? 'disable',
  },
});

// bun 的 spawnSync 在子进程以非零码退出时也会填 error（message 为字符串 "null"），
// 因此只能用 status===null 判断「真的没起来」，否则会把「用例失败」误报成「启动失败」。
if (child.status === null) {
  console.error(
    '[integration] ✗ 未能启动 bun test：',
    child.error?.message ?? '未知原因',
    child.signal === null ? '' : `signal=${child.signal}`,
  );
  process.exit(1);
}
process.exit(child.status);
