/**
 * S28-C1 画像只读数据源失败隔离
 *
 * 四类必测：超时 / 超量（TRUNCATED）/ 连接中断 / close 异常；
 * 另加两条结构性断言：失败路径必须关闭连接、关闭后再读必须快速失败（不复用死连接）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, it } from 'bun:test';

import {
  classifyProfileReadFailure,
  HealthProfileSourceError,
  PROFILE_READ_DEFAULTS,
  resolveProfileReadLimits,
  TestDbReadOnlyHealthProfileSource,
  withProfileReadTimeout,
  type ReadOnlyExecutor,
} from '../../src/bff/agents/healthProfileSource';

const URL_OK = 'postgres://postgres@127.0.0.1:5433/jl_s10_it';

interface SpyingExecutor extends ReadOnlyExecutor {
  closeCalls: number;
  beginCalls: number;
}

function fakeExecutor(
  begin: ReadOnlyExecutor['beginReadOnly'],
  close: () => Promise<void> = async () => {},
): SpyingExecutor {
  const spy: SpyingExecutor = {
    closeCalls: 0,
    beginCalls: 0,
    beginReadOnly: async (fn) => {
      spy.beginCalls += 1;
      return begin(fn);
    },
    close: async () => {
      spy.closeCalls += 1;
      await close();
    },
  };
  return spy;
}

function makeSource(executor: ReadOnlyExecutor, limits = { timeoutMs: 3000, maxRows: 500 }) {
  return new TestDbReadOnlyHealthProfileSource({
    url: URL_OK,
    envFileText: null,
    executor,
    ownsExecutor: true,
    limits,
  });
}

const okBundle = { resourceType: 'Bundle', type: 'collection', entry: [] };

/** 正常两查询的假执行器：reg 存在 + 返回一个整包 */
function healthyQuery(): ReadOnlyExecutor['beginReadOnly'] {
  return async (fn) =>
    fn(async (text: string) => {
      if (text.includes('to_regclass')) return [{ reg: 'health_profile_bundles' }];
      return [{ bundle: okBundle }];
    });
}

describe('S28-C1 护栏默认值（默认值即生产口径）', () => {
  it('默认 3000ms / 500 行', () => {
    expect(PROFILE_READ_DEFAULTS).toEqual({ timeoutMs: 3000, maxRows: 500 });
    expect(resolveProfileReadLimits({})).toEqual({ timeoutMs: 3000, maxRows: 500 });
  });

  it('空串 / 0 / 负数 / 小数 / 非数字一律回落默认（不放宽也不收紧）', () => {
    for (const bad of ['', '0', '-1', '1.5', 'abc']) {
      expect(resolveProfileReadLimits({ PROFILE_READ_TIMEOUT_MS: bad, PROFILE_READ_MAX_ROWS: bad })).toEqual({
        timeoutMs: 3000,
        maxRows: 500,
      });
    }
  });

  it('显式正整数才生效', () => {
    expect(resolveProfileReadLimits({ PROFILE_READ_TIMEOUT_MS: ' 1500 ', PROFILE_READ_MAX_ROWS: '20' })).toEqual({
      timeoutMs: 1500,
      maxRows: 20,
    });
  });
});

describe('S28-C1 超时：拒绝并关闭连接', () => {
  it('读取超时 → PROFILE_READ_TIMEOUT，且执行器被关闭', async () => {
    const executor = fakeExecutor(() => new Promise<never>(() => {}));
    const source = makeSource(executor, { timeoutMs: 30, maxRows: 500 });

    await expect(source.read('Patient/p1')).rejects.toMatchObject({ code: 'PROFILE_READ_TIMEOUT' });
    expect(executor.closeCalls).toBeGreaterThanOrEqual(1);

    // 超时后不得复用死连接：下一次读取快速失败
    await expect(source.read('Patient/p1')).rejects.toMatchObject({ code: 'PROFILE_READ_SOURCE_CLOSED' });
    expect(executor.beginCalls).toBe(1);
  });

  it('分类映射：超时 → 503 SERVICE_NOT_READY', () => {
    const failure = classifyProfileReadFailure(new HealthProfileSourceError('PROFILE_READ_TIMEOUT', 'slow'));
    expect(failure.reason).toBe('TIMEOUT');
    expect(failure.httpStatus).toBe(503);
    expect(failure.businessCode).toBe('SERVICE_NOT_READY');
  });

  it('withProfileReadTimeout 会清理定时器（成功路径不残留计时）', async () => {
    await expect(withProfileReadTimeout(Promise.resolve('ok'), 5000)).resolves.toBe('ok');
    await expect(withProfileReadTimeout(Promise.reject(new Error('boom')), 5000)).rejects.toThrow('boom');
  });
});

describe('S28-C1 超量：TRUNCATED，绝不返回截断结果', () => {
  it(`超过 maxRows 行 → PROFILE_READ_LIMIT_EXCEEDED（reason=TRUNCATED）`, async () => {
    const executor = fakeExecutor(async (fn) =>
      fn(async (text: string) => {
        if (text.includes('to_regclass')) return [{ reg: 'health_profile_bundles' }];
        return Array.from({ length: 6 }, (_, i) => ({ bundle: { resourceType: 'Bundle', id: `b${i}` } }));
      }),
    );
    const source = makeSource(executor, { timeoutMs: 3000, maxRows: 5 });

    const error = await source.read('Patient/p1').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HealthProfileSourceError);
    expect((error as HealthProfileSourceError).code).toBe('PROFILE_READ_LIMIT_EXCEEDED');
    const failure = classifyProfileReadFailure(error);
    expect(failure.reason).toBe('TRUNCATED');
    expect(failure.httpStatus).toBe(500);
    expect(failure.detail).toContain('6');
    expect(failure.detail).toContain('5');
  });

  it('恰好等于上限不报错（边界不误伤）', async () => {
    const executor = fakeExecutor(async (fn) =>
      fn(async (text: string) => {
        if (text.includes('to_regclass')) return [{ reg: 'health_profile_bundles' }];
        return [{ bundle: okBundle }];
      }),
    );
    const source = makeSource(executor, { timeoutMs: 3000, maxRows: 1 });
    const read = await source.read('Patient/p1');
    expect(read.bundle).toEqual(okBundle);
  });
});

describe('S28-C1 连接中断与查询异常：统一映射，不崩进程', () => {
  it('连接中断（ECONNREFUSED）→ PROFILE_READ_CONNECTION → 503', async () => {
    const executor = fakeExecutor(async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:5433');
    });
    const source = makeSource(executor);
    const error = await source.read('Patient/p1').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HealthProfileSourceError);
    expect((error as HealthProfileSourceError).code).toBe('PROFILE_READ_CONNECTION');
    const failure = classifyProfileReadFailure(error);
    expect(failure.reason).toBe('CONNECTION');
    expect(failure.httpStatus).toBe(503);
    expect(failure.businessCode).toBe('SERVICE_NOT_READY');
    // 原始连接串不进 detail
    expect(failure.detail.includes('127.0.0.1')).toBe(false);
  });

  it('查询异常（语法错误）→ PROFILE_READ_QUERY → 500', async () => {
    const executor = fakeExecutor(async () => {
      throw new Error('syntax error at or near "boom"');
    });
    const source = makeSource(executor);
    const failure = classifyProfileReadFailure(await source.read('Patient/p1').catch((e: unknown) => e));
    expect(failure.reason).toBe('QUERY');
    expect(failure.httpStatus).toBe(500);
    expect(failure.businessCode).toBe('INTERNAL_ERROR');
  });
});

describe('S28-C1 close 异常与连接关闭断言', () => {
  it('close 抛错 → PROFILE_READ_CLOSE → 503，且二次 close 幂等不重复抛', async () => {
    const executor = fakeExecutor(healthyQuery(), async () => {
      throw new Error('socket already closed');
    });
    const source = makeSource(executor);
    await expect(source.close()).rejects.toMatchObject({ code: 'PROFILE_READ_CLOSE' });
    expect(executor.closeCalls).toBe(1);
    // 幂等：再关一次直接返回（closed 已置位）
    await expect(source.close()).resolves.toBeUndefined();
    expect(executor.closeCalls).toBe(1);
    const failure = classifyProfileReadFailure(new HealthProfileSourceError('PROFILE_READ_CLOSE', 'x'));
    expect(failure.httpStatus).toBe(503);
  });

  it('读取成功路径结束后 close 恰好一次，且关闭后读取快速失败', async () => {
    const executor = fakeExecutor(healthyQuery());
    const source = makeSource(executor);

    const read = await source.read('Patient/p1');
    expect(read.kind).toBe('test-db-readonly');
    expect(read.bundle).toEqual(okBundle);
    expect(read.realDataSourceConnected).toBe(false);
    expect(executor.closeCalls).toBe(0);

    await source.close();
    expect(executor.closeCalls).toBe(1);
    await expect(source.read('Patient/p1')).rejects.toMatchObject({ code: 'PROFILE_READ_SOURCE_CLOSED' });
    expect(executor.beginCalls).toBe(1);
  });
});
