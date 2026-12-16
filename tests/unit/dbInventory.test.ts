/**
 * r78 / S59-C3 · C4：库清单台账机检（幽灵条目）+ 零写证据口径（去 n_tup_ins）
 *
 * 两条都是"台账/口径与实测不一致"的同一类问题：
 *  - 白名单里写着库里没有的库（幽灵条目）：要么登记创建入口，要么删掉；
 *  - 零写证据拿 `pg_stat_user_tables.n_tup_ins` 当长期判据：统计会重置，跨轮引用必是假证据。
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  classifyDbInventory,
  INTERNAL_DATABASES,
  RESERVED_DATABASES,
} from '../../scripts/audit/db-inventory';

const REPO_ROOT = resolve(import.meta.dir, '../..');

const BASE_ACTUAL = ['jl_s10_it', 'jlmedaios', 'postgres', 'template0', 'template1'];

describe('C3 库清单台账：实测 vs 台账', () => {
  test('实测只有 jlmedaios/jl_s10_it（+内部库）→ DB_INVENTORY_OK，预留名全部有创建入口', () => {
    const result = classifyDbInventory({ actual: BASE_ACTUAL });
    expect(result.code).toBe('DB_INVENTORY_OK');
    expect(result.present).toEqual(['jl_s10_it', 'jlmedaios']);
    expect(result.declaredPresent).toEqual(['jl_s10_it', 'jlmedaios']);
    expect(result.undeclared).toEqual([]);
    expect(result.ghosts).toEqual([]);
    expect(result.declaredAbsent.map((r) => r.name).sort()).toEqual(['jl_ci_it', 'jl_s10_it_shadow', 'jl_test']);
    for (const reserved of result.declaredAbsent) {
      expect(reserved.creationEntry.length).toBeGreaterThan(0);
    }
  });

  test('内部库不算"没登记的库"（postgres/template0/template1）', () => {
    const result = classifyDbInventory({ actual: ['jlmedaios', ...INTERNAL_DATABASES] });
    expect(result.undeclared).toEqual([]);
    expect(result.present).toEqual(['jlmedaios']);
  });

  test('库里冒出没人登记的库 → DB_INVENTORY_UNDECLARED', () => {
    const result = classifyDbInventory({ actual: [...BASE_ACTUAL, 'jl_rogue_db'] });
    expect(result.code).toBe('DB_INVENTORY_UNDECLARED');
    expect(result.undeclared).toEqual(['jl_rogue_db']);
  });

  test('白名单写着、库里没有、又没创建入口 → DB_INVENTORY_GHOST_WHITELIST（这就是幽灵条目）', () => {
    const result = classifyDbInventory({
      actual: BASE_ACTUAL,
      allowed: ['jl_s10_it', 'jl_unknown_x'],
      reserved: RESERVED_DATABASES,
    });
    expect(result.code).toBe('DB_INVENTORY_GHOST_WHITELIST');
    expect(result.ghosts).toEqual(['jl_unknown_x']);
  });

  test('白名单里的缺失名若已在预留表登记 → 不是幽灵', () => {
    const result = classifyDbInventory({
      actual: ['jlmedaios', 'jl_s10_it'],
      allowed: ['jl_s10_it', 'jl_test'],
      reserved: RESERVED_DATABASES,
    });
    expect(result.ghosts).toEqual([]);
    expect(result.code).toBe('DB_INVENTORY_OK');
  });
});

describe('C3 runbook 与台账同源（文档纪律：允许名 vs 存在清单）', () => {
  test('runbook 登记了全部预留名，并写明创建入口', () => {
    const text = readFileSync(resolve(REPO_ROOT, 'docs/ops/env-unblock-runbook.md'), 'utf8');
    for (const reserved of RESERVED_DATABASES) {
      expect(text).toContain(reserved.name);
    }
    expect(text).toContain('创建入口');
    expect(text).toContain('允许命名集');
    expect(text).toContain('不代表库已建');
  });
});

describe('C4 零写证据口径：不许再用 n_tup_ins', () => {
  test('健康画像 runbook 不再把 `n_tup_ins=810` 当旁证，并写明它不能当长期证据', () => {
    const text = readFileSync(resolve(REPO_ROOT, 'docs/ops/health-profile-runbook.md'), 'utf8');
    expect(text).not.toContain('n_tup_ins=810');
    expect(text).toContain('不能当长期零写证据');
    expect(text).toContain('max(occurred_at)');
  });

  test('envIsolation.ts 注释里不再出现数值型 n_tup_ins 旁证', () => {
    const text = readFileSync(resolve(REPO_ROOT, 'scripts/ci/envIsolation.ts'), 'utf8');
    expect(/n_tup_ins\s*=/u.test(text)).toBe(false);
  });

  test('unblock runbook 写明"只认 rowCount + max(seq) + max(occurred_at)"', () => {
    const text = readFileSync(resolve(REPO_ROOT, 'docs/ops/env-unblock-runbook.md'), 'utf8');
    expect(text).toContain('max(seq)');
    expect(text).toContain('max(occurred_at)');
    expect(text).toContain('n_tup_ins');
  });
});
