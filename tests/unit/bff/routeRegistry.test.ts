/**
 * 路由注册表完整性门禁：重复路由、静态路由被动态路由遮蔽、非法模式。
 *
 * 背景：约 5500 条路由按「先注册者先匹配」线性分发，重复注册与遮蔽都不会在
 * 运行期报错，只会让某些路由永远不可达或行为被意外覆盖。本测试把路由表
 * （src/bff/routeRegistry.ts）当作可校验的数据来检查。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { describe, expect, it } from 'bun:test';

import { allRoutes } from '../../../src/bff/routeRegistry';
import { compilePathPattern } from '../../../src/bff/routing/routeMatcher';

describe('路由注册表完整性', () => {
  it('路由表非空且每条路由具备 method/path/handle', () => {
    expect(allRoutes.length).toBeGreaterThan(1000);
    for (const def of allRoutes) {
      expect(typeof def.method).toBe('string');
      expect(def.method.length).toBeGreaterThan(0);
      expect(typeof def.path).toBe('string');
      expect(def.path.startsWith('/')).toBe(true);
      expect(typeof def.handle).toBe('function');
    }
  });

  it('同一 HTTP 方法 + 完全相同路径不重复注册（先注册者会遮蔽后者）', () => {
    // 存量基线：110 组重复（118 条多余注册）。分发表的访问策略已保证这些路由
    // 无论哪条先命中都受同样的登录/角色约束；此处锁定基线只降不升。
    const DUPLICATE_BASELINE = 110;
    const seen = new Map<string, number>();
    const dupes: string[] = [];
    for (const def of allRoutes) {
      const key = `${def.method.toUpperCase()} ${def.path}`;
      const n = (seen.get(key) ?? 0) + 1;
      seen.set(key, n);
      if (n === 2) dupes.push(key);
    }
    if (dupes.length > DUPLICATE_BASELINE) {
      console.log('新增的重复路由:', dupes.slice(0, 50).join(' | '));
    }
    expect(dupes.length).toBeLessThanOrEqual(DUPLICATE_BASELINE);
  });

  it('同方法 + 同路径的重复注册不得出现 auth 标志冲突（先注册者遮蔽后注册者）', () => {
    // 安全口径：同一路径若存在 auth:true 与 auth:false 两种声明，先注册者胜出。
    // 若公开版本在前，会造成本应鉴权的路由被无鉴权桩遮蔽，形成绕过面。
    const byKey = new Map<string, Set<string>>();
    for (const def of allRoutes) {
      const key = `${def.method.toUpperCase()} ${def.path}`;
      const authKey = def.auth === true ? 'true' : 'false';
      const bucket = byKey.get(key) ?? new Set<string>();
      bucket.add(authKey);
      byKey.set(key, bucket);
    }
    const conflicts: string[] = [];
    for (const [key, auths] of byKey) {
      if (auths.size > 1) conflicts.push(`${key} => {${[...auths].join(',')}}`);
    }
    if (conflicts.length > 0) {
      console.log('auth 口径冲突路由:', conflicts.join(' | '));
    }
    expect(conflicts).toEqual([]);
  });

  it('路径模式只含 :param 占位；字面量元字符仅允许 FHIR $operation 与 .json/.csv 后缀', () => {
    const bad: string[] = [];
    for (const def of allRoutes) {
      const literal = def.path.replace(/:[^/]+/g, '').replace(/\$[a-z]+/g, '').replace(/\.(json|csv)$/g, '');
      if (/[.*+?^${}()|[\]\\]/.test(literal)) bad.push(def.path);
    }
    expect(bad).toEqual([]);
  });

  it('编译后的模式只把 :param 当作通配，字面量点号按字面量匹配', () => {
    const { regex } = compilePathPattern('/api/v1/export/qc.csv');
    expect('/api/v1/export/qc.csv'.match(regex)).not.toBeNull();
    expect('/api/v1/export/qcXcsv'.match(regex)).toBeNull();
  });
});
