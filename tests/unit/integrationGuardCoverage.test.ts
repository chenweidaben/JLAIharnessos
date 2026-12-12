/**
 * 集成测试基座覆盖率 ratchet
 *
 * r31 事故（未显式注入 DATABASE_URL → 被仓库根 .env 接管 → 集成用例在院内主库 jlmedaios 造数）
 * 的根因不是某一个文件写错了守卫，而是「守卫靠单文件自觉」。本用例把这条约束变成**可门禁的
 * 结构断言**：`tests/integration/*.test.ts` 每一个文件都必须在 import 阶段引入共享基座
 * `./_entry`（它会校验显式测试库、拒绝主库）。
 *
 * 因此新增集成用例若漏引守卫，根单测门禁直接失败——不需要人肉 review 去数。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'bun:test';

const INTEGRATION_DIR = path.join(import.meta.dir, '..', 'integration');
const ENTRY_IMPORT = /^import\s+'\.\/_entry';$/m;

describe('集成测试基座覆盖率', () => {
  const files = readdirSync(INTEGRATION_DIR).filter((name) => name.endsWith('.test.ts'));

  it('集成用例文件数量不应为 0（防止目录改名导致本门禁空转通过）', () => {
    expect(files.length).toBeGreaterThan(0);
  });

  it('每个集成用例都以 `import \'./_entry\'` 接入共享守卫', () => {
    const missing: string[] = [];
    for (const name of files) {
      const source = readFileSync(path.join(INTEGRATION_DIR, name), 'utf8');
      if (!ENTRY_IMPORT.test(source)) missing.push(name);
    }
    expect(missing).toEqual([]);
  });

  it('集成用例不得再用 skipIf 掩盖「没有数据库」', () => {
    const offenders: string[] = [];
    for (const name of files) {
      const source = readFileSync(path.join(INTEGRATION_DIR, name), 'utf8');
      if (/describe\.skipIf\(\s*!\s*HAS_DB/.test(source) || /skipIf\(\s*!\s*process\.env\.DATABASE_URL/.test(source)) {
        offenders.push(name);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('守卫模块本身不被当成集成用例执行（文件名不以 .test.ts 结尾）', () => {
    expect(files).not.toContain('_guard.test.ts');
    expect(files).not.toContain('_entry.test.ts');
    expect(files).not.toContain('_preflight.test.ts');
  });

  it('统一运行器必须接线「连接串守卫 + 同一份预检实现」（S15-C3 起，S16-C3 收敛到 CLI 单一实现）', () => {
    const runner = readFileSync(
      path.join(import.meta.dir, '..', '..', 'scripts', 'ci', 'run-integration-tests.ts'),
      'utf8',
    );
    expect(runner).toContain("from '../../tests/integration/_guard'");
    expect(runner).toContain("from './check-test-db'");
    expect(runner).toContain('collectTestDbPreflight(');
    // 预检失败必须非零退出，不允许 skip 后再跑用例
    expect(runner).toContain('process.exit(1)');
    // 不允许运行器自己再内联一份预检（否则本地/CI 会出现两套口径）
    expect(runner).not.toContain('preflightTestDatabase(');
  });

  it('预检 CLI 必须是本地与 CI 的同一入口，且只读（不建表、不写数据）', () => {
    const cli = readFileSync(
      path.join(import.meta.dir, '..', '..', 'scripts', 'ci', 'check-test-db.ts'),
      'utf8',
    );
    expect(cli).toContain("from '../../tests/integration/_guard'");
    expect(cli).toContain('preflightTestDatabase(');
    expect(cli).toContain('checkMigrationFileConsistency(');
    expect(cli).toContain('import.meta.main');
    // 只读口径：禁止在预检里出现建表/写数据语句
    expect(cli).not.toMatch(/CREATE\s+(TABLE|VIEW)/i);
    expect(cli).not.toMatch(/INSERT\s+INTO/i);
    expect(cli).not.toMatch(/DELETE\s+FROM/i);
    expect(cli).not.toContain('dotenv');
  });

  it('预检对象清单非空且覆盖台账（防止清单被清空后门禁空转）', () => {
    const preflight = readFileSync(path.join(INTEGRATION_DIR, '_preflight.ts'), 'utf8');
    expect(preflight).toContain('medmuse.anchor_review_queue');
    expect(preflight).toContain('medmuse.anchor_alert_ledger');
  });
});
