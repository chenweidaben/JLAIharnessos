/**
 * S15-C3 集成测试库预检用例（零数据库）
 *
 * 守住三条：
 *  1) 缺对象必须**一次性报全**并给出可执行的迁移命令（不是运行中途炸）；
 *  2) 对象齐备时静默通过，且必需清单本身有防呆（非空、无重复、schema 带前缀）；
 *  3) 探针抛错（连不上库）不得被当成「缺表」吞掉，要原样向上抛。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, it } from 'bun:test';

import {
  missingObjectsHint,
  preflightTestDatabase,
  REQUIRED_TEST_DB_OBJECTS,
  TestDatabasePreflightError,
} from '../integration/_preflight';

describe('必需对象清单（防呆）', () => {
  it('清单非空、对象全带 schema 前缀、且无重复', () => {
    expect(REQUIRED_TEST_DB_OBJECTS.length).toBeGreaterThanOrEqual(4);
    const names = REQUIRED_TEST_DB_OBJECTS.map((o) => o.qualified);
    expect(new Set(names).size).toBe(names.length);
    for (const object of REQUIRED_TEST_DB_OBJECTS) {
      expect(object.qualified.startsWith('medmuse.')).toBe(true);
      expect(object.migration.endsWith('.sql')).toBe(true);
      expect(['table', 'view']).toContain(object.kind);
    }
  });
});

describe('预检编排（注入探针）', () => {
  it('对象齐备：通过且不产生任何错误', async () => {
    const probed: string[] = [];
    await preflightTestDatabase(async (qualified) => {
      probed.push(qualified);
      return true;
    }, { database: 'jl_s10_it' });
    expect(probed).toEqual(REQUIRED_TEST_DB_OBJECTS.map((o) => o.qualified));
  });

  it('缺一个对象：抛 TestDatabasePreflightError，缺失清单精确到对象与迁移文件', async () => {
    const missingName = 'medmuse.anchor_alert_ledger';
    try {
      await preflightTestDatabase(async (qualified) => qualified !== missingName, { database: 'jl_s10_it' });
      throw new Error('应当抛错但没有');
    } catch (error) {
      expect(error).toBeInstanceOf(TestDatabasePreflightError);
      const preflight = error as TestDatabasePreflightError;
      expect(preflight.code).toBe('MISSING_OBJECTS');
      expect(preflight.database).toBe('jl_s10_it');
      expect(preflight.missing.map((o) => o.qualified)).toEqual([missingName]);
      expect(preflight.message).toContain('medmuse.anchor_alert_ledger');
      expect(preflight.missing[0]?.migration).toBe('390-anchor-alert-ledger.sql');
    }
  });

  it('修复提示：逐个列出缺失对象，迁移文件去重并给出带库名的 psql 命令', () => {
    const hint = missingObjectsHint(
      [
        { qualified: 'medmuse.anchor_review_queue', migration: '388-evidence-anchor-review-queue.sql', kind: 'table' },
        { qualified: 'medmuse.anchor_review_events', migration: '388-evidence-anchor-review-queue.sql', kind: 'table' },
        { qualified: 'medmuse.anchor_alert_ledger', migration: '390-anchor-alert-ledger.sql', kind: 'table' },
      ],
      'jl_ci_it',
    );
    expect(hint).toContain('jl_ci_it');
    expect(hint).toContain('medmuse.anchor_review_queue');
    expect(hint).toContain('medmuse.anchor_review_events');
    expect(hint).toContain('medmuse.anchor_alert_ledger');
    // 388 出现在两条对象行 + 一条命令 = 3 次（命令已去重，不会重复执行同一迁移）
    expect(hint.split('388-evidence-anchor-review-queue.sql').length - 1).toBe(3);
    expect(hint).toContain('psql -h 127.0.0.1 -p 5433 -U postgres -d jl_ci_it');
    expect(hint.split('psql ').length - 1).toBe(2); // 两条迁移各一条命令
    expect(hint).toContain('不会自动建表、不会写任何数据');
  });

  it('探针抛错（库连不上）原样向上抛，不被当成缺表吞掉', async () => {
    let caught: unknown = null;
    try {
      await preflightTestDatabase(async () => {
        throw new Error('ECONNREFUSED 127.0.0.1:5433');
      }, { database: 'jl_s10_it' });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain('ECONNREFUSED');
    // 关键：不是 TestDatabasePreflightError（否则「连不上」会被误报成「缺表」）
    expect(caught).not.toBeInstanceOf(TestDatabasePreflightError);
  });

  it('必须提供库名：空库名直接失败（提示里才有可复制的命令）', async () => {
    let caught: unknown = null;
    try {
      await preflightTestDatabase(async () => true, { database: '   ' });
    } catch (error) {
      caught = error;
    }
    expect((caught as Error).message).toContain('库名');
  });

  it('缺多个对象时一次性报全（不做「先到先停」）', async () => {
    const absent = new Set(['medmuse.anchor_review_events', 'medmuse.anchor_gap_metrics_live']);
    try {
      await preflightTestDatabase(async (qualified) => !absent.has(qualified), { database: 'jl_ci_it' });
      throw new Error('应当抛错但没有');
    } catch (error) {
      expect(error).toBeInstanceOf(TestDatabasePreflightError);
      expect((error as TestDatabasePreflightError).missing.map((o) => o.qualified))
        .toEqual(['medmuse.anchor_review_events', 'medmuse.anchor_gap_metrics_live']);
    }
  });
});
