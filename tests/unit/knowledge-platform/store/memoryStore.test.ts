/**
 * 健澜AI原生医院操作系统OS — 纯内存 KV 存储单测
 *
 * 覆盖 `src/knowledge-platform/store/FileStore.ts` 导出的 `MemoryStore`：
 * get / set / keys / delete 在内存 Map 上的幂等行为；JsonFileStore 涉及本地文件 IO，
 * 本轮不纳入。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import { MemoryStore } from '@/knowledge-platform/store/FileStore.js';

interface Sample {
  a: number;
  b: string;
}

describe('MemoryStore 纯内存键值存储', () => {
  it('空存储 keys 返回空数组，未命中读取返回 undefined', async () => {
    const store = new MemoryStore();
    expect(await store.keys()).toEqual([]);
    expect(await store.get<Sample>('nope')).toBeUndefined();
  });

  it('set 后可按键读回，keys 包含该键', async () => {
    const store = new MemoryStore();
    await store.set<Sample>('k1', { a: 1, b: 'x' });

    expect(await store.get<Sample>('k1')).toEqual({ a: 1, b: 'x' });
    expect(await store.keys()).toEqual(['k1']);
  });

  it('delete 后读取返回 undefined，keys 不再包含该键', async () => {
    const store = new MemoryStore();
    await store.set('k1', { a: 1 });
    await store.set('k2', { a: 2 });

    await store.delete('k1');
    expect(await store.get('k1')).toBeUndefined();
    expect(await store.keys()).toEqual(['k2']);
  });

  it('重复 set 同一键覆盖旧值', async () => {
    const store = new MemoryStore();
    await store.set('k1', 1);
    await store.set('k1', 2);
    expect(await store.get<number>('k1')).toBe(2);
    expect(await store.keys()).toEqual(['k1']);
  });
});
