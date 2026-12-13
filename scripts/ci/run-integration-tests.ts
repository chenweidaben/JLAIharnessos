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
 *   … bun run scripts/ci/run-integration-tests.ts --batch=anchor-a          # 具名批次（S22-C1）
 *   … bun run scripts/ci/run-integration-tests.ts --list-batches           # 列清单
 *   … bun run scripts/ci/run-integration-tests.ts tests/integration/anchor-e2e-acceptance.test.ts
 * 具名批次来自 `scripts/ci/integrationBatches.ts` 的单一清单；显式文件仍原样透传，
 * 因此可精确控制「独占批次」（如 E2E 含全局 TRUNCATE）。未知批次名直接非零退出。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { spawnSync } from 'node:child_process';

import { requireTestDatabase, TestDatabaseGuardError } from '../../tests/integration/_guard';
import { collectTestDbPreflight } from './check-test-db';
import {
  IntegrationBatchError,
  formatBatchList,
  resolveTargets,
  type ResolvedTargets,
} from './integrationBatches';

function fail(message: string, hint: string): never {
  console.error(`[integration] ✗ ${message}`);
  console.error(`[integration] 修复方式：${hint}`);
  process.exit(1);
}

const rawArgs = process.argv.slice(2);

// --list-batches / --help 不需要连库，先处理
if (rawArgs.includes('--list-batches')) {
  console.log('[integration] 具名批次清单（scripts/ci/integrationBatches.ts）：');
  console.log(formatBatchList());
  process.exit(0);
}

// 拆分三类参数：批次开关 / bun 自身选项（原样透传）/ 测试文件目标
const batchFlags: string[] = [];
const passthrough: string[] = [];
const targetArgs: string[] = [];
for (let i = 0; i < rawArgs.length; i += 1) {
  const arg = rawArgs[i];
  if (arg.startsWith('--batch=')) {
    batchFlags.push(arg);
    continue;
  }
  // `--timeout 20000` 这种「开关 + 取值」成对形式原样透传，不能当成测试文件
  if (arg === '--timeout' && i + 1 < rawArgs.length) {
    passthrough.push(arg, rawArgs[i + 1]);
    i += 1;
    continue;
  }
  if (arg.startsWith('--timeout=')) {
    passthrough.push(arg);
    continue;
  }
  targetArgs.push(arg);
}

let resolved: ResolvedTargets;
try {
  resolved = resolveTargets([...batchFlags, ...targetArgs]);
} catch (error) {
  if (error instanceof IntegrationBatchError) {
    fail(error.message, 'bun run scripts/ci/run-integration-tests.ts --list-batches');
  }
  throw error;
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

const args = ['test', ...passthrough, ...resolved.targets];
const origin = resolved.kind === 'batch' ? `批次 ${resolved.batch}${resolved.exclusive ? '（独占）' : ''}` : resolved.kind;
console.log(
  `[integration] ✓ 测试库 ${info.name}（来源 ${info.source}）→ 来源 ${origin}，目标 ${resolved.targets.join(' ')}`,
);
if (resolved.exclusive) {
  console.log('[integration] ⚠ 该批次含全局 TRUNCATE，必须单独运行（不要与其它批次并发）');
}

// 预检（与本地 `check-test-db.ts` 同一实现）：库连不上 / 没迁移 / 迁移文件漂移
// 都在启动 bun test 之前一次性报清，而不是让用例跑到一半炸。
const report = await collectTestDbPreflight(info);
for (const line of report.lines) console.log(`[integration] ${line}`);
if (!report.ok) {
  console.error('[integration] ✗ 预检未通过，已中止（未启动 bun test）');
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
