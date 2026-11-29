/**
 * 健澜AI原生医院操作系统OS - BFF TTL 内存缓存（utils/queryCache）单测
 *
 * 覆盖 createCache 工厂的确定性分支：参数校验抛错、命中 / 未命中、覆盖写入、
 * clear 清空、实例隔离、负缓存（null / 空结构）可读、TTL=0 写入即过期。
 * 不等待真实时间流逝，过期时间窗口内的命中行为不在本文件断言。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import { createCache } from '../../../src/bff/utils/queryCache';

describe('createCache - 参数校验', () => {
  it('负 TTL 抛 RangeError', () => {
    expect(() => createCache(-1)).toThrow(RangeError);
  });

  it('NaN 与非有限数抛 RangeError', () => {
    expect(() => createCache(Number.NaN)).toThrow(RangeError);
    expect(() => createCache(Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => createCache(Number.NEGATIVE_INFINITY)).toThrow(RangeError);
  });
});

describe('createCache - 读写与清空', () => {
  it('写入后在 TTL 窗口内命中，未命中返回 undefined', () => {
    const cache = createCache<string>(30_000);
    expect(cache.get('missing')).toBeUndefined();
    cache.set('k1', 'v1');
    expect(cache.get('k1')).toBe('v1');
  });

  it('同键覆盖写入以最新值为准', () => {
    const cache = createCache<number>(30_000);
    cache.set('n', 1);
    cache.set('n', 2);
    expect(cache.get('n')).toBe(2);
  });

  it('clear 后全部条目失效', () => {
    const cache = createCache<string>(30_000);
    cache.set('a', '1');
    cache.set('b', '2');
    cache.clear();
    expect(cache.get('a')).toBeUndefined();
    expect(cache.get('b')).toBeUndefined();
  });

  it('两个实例私有存储互不影响', () => {
    const first = createCache<string>(30_000);
    const second = createCache<string>(30_000);
    first.set('shared', 'first');
    expect(second.get('shared')).toBeUndefined();
    second.set('shared', 'second');
    expect(first.get('shared')).toBe('first');
  });

  it('负缓存结果（null / 空数组）同样可缓存读取', () => {
    const cache = createCache<unknown>(30_000);
    cache.set('null-val', null);
    cache.set('empty', []);
    expect(cache.get('null-val')).toBeNull();
    expect(cache.get('empty')).toEqual([]);
  });

  it('TTL=0 写入即过期，读取恒 miss', () => {
    const cache = createCache<string>(0);
    cache.set('ephemeral', 'x');
    expect(cache.get('ephemeral')).toBeUndefined();
  });
});
