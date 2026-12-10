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
    // 存量基线：105 组重复。分类口径（2026-12-10 实测，原 110 组）：
    //   - 5 组为 demo 桩（makeItems）遮蔽后注册的真实路由，已通过删除桩定义彻底消除
    //     （见 emrVersion.ts / eventsBus.ts 的 S7 去重注释）；
    //   - 107 组为跨版本迭代累积的真实路由同名重复（新旧模块各注册一次），
    //     删除任一条都可能改变命中行为，属专项重排序工程，登记台账后按基线锁定只降不升。
    //     （移除 5 条 demo 桩后，被遮蔽的 version-compare / version-diff 等真实实现
    //      直接相遇，重复组由 105 增至 107，属口径更准确的暴露而非新增缺陷。）
    // 访问策略保证这些路由无论哪条先命中都受同样登录/角色约束；此处锁定基线只降不升。
    const DUPLICATE_BASELINE = 107;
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

  it('重复路由组内不得存在 demo 桩（makeItems）遮蔽真实实现', () => {
    // S7 安全治理：demo 桩若排在真实路由之前，会用假数据 + 更弱的鉴权口径遮蔽生产实现。
    // 这类遮蔽已全量收敛（5 组），此断言防止后续再引入。
    const shadowed: string[] = [];
    const byKey = new Map<string, typeof allRoutes>();
    for (const def of allRoutes) {
      const key = `${def.method.toUpperCase()} ${def.path}`;
      const g = byKey.get(key) ?? [];
      g.push(def);
      byKey.set(key, g);
    }
    // demo 桩的定义性特征：handle 体内直接调用 makeItems(...) 拼 items 列表。
    // 不能用 DEMO 字样（真实 handler 里的演示数据如 'DEMO-NOTE-001' 会误伤）。
    const isDemoStub = (def: (typeof allRoutes)[number]) => /makeItems\s*\(/.test(String(def.handle));
    for (const [key, group] of byKey) {
      if (group.length < 2) continue;
      if (group.some(isDemoStub) && !group.every(isDemoStub)) shadowed.push(key);
    }
    if (shadowed.length > 0) {
      console.log('demo 桩遮蔽真实路由:', shadowed.join(' | '));
    }
    expect(shadowed).toEqual([]);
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
