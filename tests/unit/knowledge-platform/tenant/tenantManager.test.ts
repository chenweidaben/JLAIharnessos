/**
 * 健澜AI原生医院操作系统OS — 多租户空间纯内存单测
 *
 * 覆盖 `src/knowledge-platform/tenant/TenantManager.ts`：四级空间（public/hospital/
 * department/personal）在内存 Map 上的登记、祖先链回溯与可见范围聚合；不连库、不读文件。
 * 租户 id 由 `shortId` 生成（含时钟/随机数），断言只依赖结构、顺序与集合归属，不依赖具体 id 值。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import { TenantManager } from '@/knowledge-platform/tenant/TenantManager.js';

describe('TenantManager 多租户空间', () => {
  it('构造即内置公共空间 public，列表与查询均可命中', () => {
    const tm = new TenantManager();
    expect(tm.list()).toHaveLength(1);
    expect(tm.list()[0].id).toBe('public');
    const pub = tm.get('public');
    expect(pub?.scope).toBe('public');
  });

  it('create 登记医院空间，按 id 读回且列表递增', () => {
    const tm = new TenantManager();
    const hosp = tm.create('第一医院', 'hospital');

    expect(hosp.scope).toBe('hospital');
    expect(hosp.name).toBe('第一医院');
    expect(hosp.id).toBeTruthy();
    expect(tm.get(hosp.id)?.scope).toBe('hospital');
    expect(tm.list()).toHaveLength(2);
  });

  it('挂载不存在的上级租户时抛错', () => {
    const tm = new TenantManager();
    expect(() => tm.create('内科', 'department', 'missing-parent')).toThrow('上级租户不存在');
  });

  it('科室到医院的祖先链按自身到父级顺序返回', () => {
    const tm = new TenantManager();
    const hosp = tm.create('第一医院', 'hospital');
    const dept = tm.create('内科', 'department', hosp.id);

    expect(tm.ancestorChain(dept.id)).toEqual([dept.id, hosp.id]);
  });

  it('可见范围在祖先链前前置公共空间；public 自身不重复前置', () => {
    const tm = new TenantManager();
    const hosp = tm.create('第一医院', 'hospital');
    const dept = tm.create('内科', 'department', hosp.id);

    expect(tm.visibleScopes(dept.id)).toEqual(['public', dept.id, hosp.id]);
    expect(tm.visibleScopes('public')).toEqual(['public']);
  });

  it('未知租户的祖先链返回空数组', () => {
    const tm = new TenantManager();
    expect(tm.ancestorChain('nope')).toEqual([]);
  });
});
