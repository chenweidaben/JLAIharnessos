/**
 * 健澜AI原生医院操作系统OS — 数据质量检测引擎 · checkRule 装配与归一单测
 *
 * 覆盖 `src/data-platform/dataQuality.ts` 的 `checkRule`：SQL 标识符经 `qi` 双引号包裹、
 * 各检测类型的语句装配与参数绑定、行数归一与通过行钳制、失败样本深拷贝、未知类型拒绝。
 * 执行器由测试注入 fake（仅捕获 SQL 与参数、返回固定行），不连接真实数据库、不发网络请求。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import { checkRule, type CheckType, type DqRule } from '../../../src/data-platform/dataQuality.js';
import type { DbExecutor } from '../../../src/db/pool.js';

interface FakeCall {
  sql: string;
  params: unknown[];
}

function makeFake(stat: Record<string, unknown>, sample: Record<string, unknown>[]) {
  const calls: FakeCall[] = [];
  const executor = {
    unsafe: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params: params ?? [] });
      return calls.length === 1 ? [stat] : sample;
    },
  } as unknown as DbExecutor;
  return { calls, executor };
}

function rule(checkType: CheckType, overrides: Partial<DqRule> = {}): DqRule {
  return {
    ruleCode: 'r1',
    ruleName: '探针规则',
    dimension: 'completeness',
    targetSchema: 'clinical',
    targetTable: 'visits',
    targetColumn: 'status',
    checkType,
    params: {},
    severity: 'major',
    ...overrides,
  };
}

describe('checkRule 语句装配与标识符转义', () => {
  it('not_null：表/列双引号包裹，统计与抽样两条语句均定位同一列', async () => {
    const { calls, executor } = makeFake({ total: 10, failed: 3 }, [{ row_ref: 'ct1' }]);

    const outcome = await checkRule(executor, rule('not_null'));

    expect(calls).toHaveLength(2);
    expect(calls[0].sql).toContain('"clinical"."visits"');
    expect(calls[0].sql).toContain('"status" IS NULL');
    expect(calls[1].sql).toContain('"status" IS NULL');
    expect(calls[0].params).toEqual([]);
    expect(outcome.totalRows).toBe(10);
    expect(outcome.failedRows).toBe(3);
    expect(outcome.passedRows).toBe(7);
    expect(outcome.failedSample).toEqual([{ row_ref: 'ct1' }]);
  });

  it('unique：抽样按列分组并 HAVING 计数去重', async () => {
    const { calls, executor } = makeFake({ total: 8, failed: 2 }, [{ value: 'X', occurrences: 2 }]);

    await checkRule(executor, rule('unique'));

    expect(calls[1].sql).toContain('GROUP BY "status" HAVING count(*) > 1');
  });

  it('valid_values：允许值集合经 $1 参数绑定，不拼进 SQL 文本', async () => {
    const allowed = ['outpatient', 'inpatient'];
    const { calls, executor } = makeFake({ total: 5, failed: 1 }, [{ value: 'weird' }]);

    await checkRule(
      executor,
      rule('valid_values', { params: { allowed_values: allowed } }),
    );

    expect(calls[0].sql).toContain('"status" = ANY($1)');
    expect(calls[0].params).toEqual([allowed]);
    expect(calls[1].params).toEqual([allowed]);
  });

  it('valid_regex：正则经 $1 参数绑定，语句走 !~ 不匹配判定', async () => {
    const pattern = '^[0-9]+$';
    const { calls, executor } = makeFake({ total: 4, failed: 0 }, []);

    await checkRule(executor, rule('valid_regex', { params: { pattern } }));

    expect(calls[0].sql).toContain('"status"::text !~ $1');
    expect(calls[0].params).toEqual([pattern]);
  });

  it('fk_exists：引用表与引用列同样经 qi 限定，主表以别名 t 关联', async () => {
    const params = { ref_schema: 'clinical', ref_table: 'patients', ref_column: 'id' };
    const { calls, executor } = makeFake({ total: 6, failed: 1 }, [{ value: 'p9' }]);

    await checkRule(executor, rule('fk_exists', { params }));

    expect(calls[0].sql).toContain('"clinical"."patients" r');
    expect(calls[0].sql).toContain('r."id" = t."status"');
    expect(calls[0].sql).toContain('FROM "clinical"."visits" t');
  });

  it('conditional_not_null：内置 condition 片段进入 WHERE，不绑定参数', async () => {
    const condition = "status='inpatient'";
    const { calls, executor } = makeFake({ total: 3, failed: 0 }, []);

    await checkRule(executor, rule('conditional_not_null', { params: { condition } }));

    expect(calls[0].sql).toContain(condition);
    expect(calls[0].params).toEqual([]);
  });
});

describe('checkRule 行数归一与样本隔离', () => {
  it('null / undefined 统计值归一为 0，通过行不为负', async () => {
    const { executor } = makeFake({ total: null, failed: undefined }, []);

    const outcome = await checkRule(executor, rule('not_null'));

    expect(outcome.totalRows).toBe(0);
    expect(outcome.failedRows).toBe(0);
    expect(outcome.passedRows).toBe(0);
  });

  it('失败数超过总数时通过行钳制为 0，不出现负数', async () => {
    const { executor } = makeFake({ total: 2, failed: 5 }, []);

    const outcome = await checkRule(executor, rule('not_null'));

    expect(outcome.passedRows).toBe(0);
  });

  it('失败样本逐行浅拷贝，返回对象与执行器原始行互不引用', async () => {
    const raw = [{ value: 'v1', note: 'n' }];
    const { executor } = makeFake({ total: 1, failed: 1 }, raw);

    const outcome = await checkRule(executor, rule('not_null'));

    expect(outcome.failedSample).toHaveLength(1);
    expect(outcome.failedSample[0]).not.toBe(raw[0]);
    expect(outcome.failedSample[0]).toEqual(raw[0]);
  });

  it('未知检测类型在触达执行器前抛错，执行器零调用', async () => {
    const { calls, executor } = makeFake({}, []);

    let caught: unknown;
    try {
      await checkRule(executor, rule('bogus' as CheckType));
    } catch (err) {
      caught = err;
    }
    expect(caught instanceof Error ? caught.message : String(caught)).toContain('不支持的检测类型');
    expect(calls).toEqual([]);
  });
});
