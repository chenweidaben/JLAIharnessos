/**
 * 健澜AI原生医院操作系统OS - 集成测试库预检 CLI（本地开发与 CI 的同一入口）
 *
 * 用法：
 *   # 显式指定测试库（推荐，与 CI 一致）
 *   TEST_DATABASE_URL=postgres://postgres@127.0.0.1:5433/jl_s10_it \
 *     bun run scripts/ci/check-test-db.ts
 *
 *   # 只看帮助
 *   bun run scripts/ci/check-test-db.ts --help
 *
 * 退出码：0 = 对象齐备且迁移文件一致；1 = 缺对象/迁移漂移；2 = 连接串不合规（仓储基座拦截）。
 *
 * 设计（S16-C3）：
 *  - `collectTestDbPreflight()` 是唯一实现，CLI 与 `run-integration-tests.ts` 都调它，
 *    因此本地「先查库」和 CI「跑之前查库」不可能出现两套口径；
 *  - 检查分两步：① 必需对象存在性（缺表给出 psql 迁移命令）；② 迁移文件一致性
 *    （文件缺失 / 正文未定义该对象 → 迁移号漂移）；
 *  - 全程只读：不建表、不写数据、不改 `.env`；连接串由 `_guard` 强制「显式测试库」。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { closeDbForTest, getDb } from '../../src/db/pool';
import { requireTestDatabase, TestDatabaseGuardError } from '../../tests/integration/_guard';
import {
  checkMigrationFileConsistency,
  migrationIssuesHint,
  missingObjectsHint,
  preflightTestDatabase,
  TestDatabasePreflightError,
} from '../../tests/integration/_preflight';

/** 预检结论：`lines` 为可直接打印的中文报告 */
export interface TestDbPreflightReport {
  ok: boolean;
  lines: string[];
}

/** 仓库内迁移目录（相对本文件解析，避免受 cwd 影响） */
export const MIGRATION_INIT_DIR = join(import.meta.dir, '..', '..', 'deploy', 'postgres', 'init');

/**
 * 跑完整预检并返回可打印报告（CLI 与集成测试入口共用）。
 *
 * 注意：对象存在性探测需要连库，因此会临时创建连接并在结束时关闭；
 * 迁移文件一致性只读仓库文件，不依赖数据库。
 */
export async function collectTestDbPreflight(info: { name: string; url: string }): Promise<TestDbPreflightReport> {
  const lines: string[] = []
  let ok = true;

  // ① 对象存在性
  try {
    const db = getDb();
    try {
      await preflightTestDatabase(
        async (qualified) => {
          const rows = await db`SELECT to_regclass(${qualified}) AS oid`;
          const row = rows[0] as { oid: string | null } | undefined;
          return row !== undefined && row.oid !== null;
        },
        { database: info.name },
      );
      lines.push('✓ 必需对象齐备（队列 / 事件 / 实时视图 / 台账）');
    } finally {
      await closeDbForTest();
    }
  } catch (error) {
    ok = false;
    if (error instanceof TestDatabasePreflightError) {
      lines.push(error.message, missingObjectsHint(error.missing, error.database));
    } else {
      lines.push(`✗ 测试库预检连接失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // ② 迁移文件一致性（只读仓库文件）
  const issues = checkMigrationFileConsistency(
    { exists: (p) => existsSync(p), read: (p) => readFileSync(p, 'utf-8') },
    { initDir: MIGRATION_INIT_DIR },
  );
  if (issues.length === 0) {
    lines.push(`✓ 迁移文件一致（${MIGRATION_INIT_DIR} 覆盖全部必需对象）`);
  } else {
    ok = false;
    lines.push(migrationIssuesHint(issues, info.name));
  }

  return { ok, lines };
}

const HELP = [
  '集成测试库预检（只读）：检查必需对象是否存在、迁移文件是否与对象一致。',
  '',
  '用法：',
  '  TEST_DATABASE_URL=postgres://postgres@127.0.0.1:5433/jl_s10_it bun run scripts/ci/check-test-db.ts',
  '',
  '退出码：0 通过 / 1 缺对象或迁移漂移 / 2 连接串不合规（非显式测试库）',
].join('\n');

async function main(): Promise<void> {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log(HELP);
    process.exit(0);
  }
  let info: { name: string; url: string; source: string };
  try {
    info = requireTestDatabase();
  } catch (error) {
    if (error instanceof TestDatabaseGuardError) {
      console.error(`[check-test-db] ✗ ${error.code}: ${error.message}`);
      console.error(
        '[check-test-db] 修复方式：TEST_DATABASE_URL=postgres://postgres@127.0.0.1:5433/jl_s10_it '
        + 'bun run scripts/ci/check-test-db.ts',
      );
      process.exit(2);
    }
    throw error;
  }
  console.log(`[check-test-db] 目标库 ${info.name}（来源 ${info.source}）`);
  const report = await collectTestDbPreflight(info);
  for (const line of report.lines) console.log(`[check-test-db] ${line}`);
  console.log(report.ok ? '[check-test-db] ✓ 预检通过' : '[check-test-db] ✗ 预检未通过（见上）');
  process.exit(report.ok ? 0 : 1);
}

if (import.meta.main) {
  await main();
}
