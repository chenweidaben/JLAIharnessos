/**
 * 路由匹配器单测：模式编译、字面量转义、方法分桶顺序、非法路径编码。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { describe, expect, it } from 'bun:test';

import { type RouteDef } from '../../../src/bff/types';
import { buildRouteIndex, compilePathPattern, matchRoute } from '../../../src/bff/routing/routeMatcher';

function route(method: string, path: string, tag = path): RouteDef {
  return { method, path, handle: () => new Response(tag) };
}

describe('compilePathPattern', () => {
  it('静态路径精确匹配，前后缀均不匹配', () => {
    const { regex } = compilePathPattern('/api/v1/health');
    expect(regex.test('/api/v1/health')).toBe(true);
    expect(regex.test('/api/v1/healthz')).toBe(false);
    expect(regex.test('/x/api/v1/health')).toBe(false);
  });

  it(':param 匹配单段并提取参数名', () => {
    const { regex, keys } = compilePathPattern('/api/v1/patients/:id/orders/:orderId');
    expect(keys).toEqual(['id', 'orderId']);
    const m = '/api/v1/patients/P001/orders/O9'.match(regex);
    expect(m?.slice(1)).toEqual(['P001', 'O9']);
    expect(regex.test('/api/v1/patients/P001/orders')).toBe(false);
    expect(regex.test('/api/v1/patients/P001/orders/O9/extra')).toBe(false);
  });

  it('字面量中的正则元字符按字面量匹配', () => {
    const csv = compilePathPattern('/api/v1/export/qc.csv');
    expect(csv.regex.test('/api/v1/export/qc.csv')).toBe(true);
    expect(csv.regex.test('/api/v1/export/qcXcsv')).toBe(false);
    const fhir = compilePathPattern('/api/v1/fhir/Patient/$validate');
    expect(fhir.regex.test('/api/v1/fhir/Patient/$validate')).toBe(true);
    expect(fhir.regex.test('/api/v1/fhir/Patient/xvalidate')).toBe(false);
    const plus = compilePathPattern('/api/v1/a+b');
    expect(plus.regex.test('/api/v1/a+b')).toBe(true);
    expect(plus.regex.test('/api/v1/aab')).toBe(false);
  });

  it('参数段不允许为空，也不跨段', () => {
    const { regex } = compilePathPattern('/api/v1/emr/:noteId');
    expect(regex.test('/api/v1/emr/')).toBe(false);
    expect(regex.test('/api/v1/emr/a/b')).toBe(false);
  });
});

describe('buildRouteIndex + matchRoute', () => {
  const routes = [
    route('GET', '/api/v1/items/static', 'static-late'),
    route('POST', '/api/v1/items', 'create'),
    route('get', '/api/v1/items/:id', 'dynamic'),
    route('GET', '/api/v1/items/static', 'static-first-wins'),
  ];
  const index = buildRouteIndex(routes);

  it('方法大小写归一，不同方法互不干扰', () => {
    expect(index.has('GET')).toBe(true);
    expect(index.has('POST')).toBe(true);
    expect(matchRoute(index, 'POST', '/api/v1/items/static')).toEqual({ kind: 'miss' });
  });

  it('同方法保持注册顺序：先注册者先匹配', () => {
    const hit = matchRoute(index, 'GET', '/api/v1/items/static');
    expect(hit.kind).toBe('hit');
    // 同一路径注册两次，命中的是先注册的那条
    expect(hit.kind === 'hit' ? hit.def : null).toBe(routes[0]);
  });

  it('命中动态路由时解码路径参数', () => {
    const hit = matchRoute(index, 'GET', '/api/v1/items/%E5%BC%A0%E4%B8%89');
    expect(hit).toEqual({ kind: 'hit', def: routes[2], params: { id: '张三' } });
  });

  it('非法百分号编码返回 bad_path 而非抛出异常', () => {
    expect(matchRoute(index, 'GET', '/api/v1/items/%E0%A4%A')).toEqual({ kind: 'bad_path' });
    expect(matchRoute(index, 'GET', '/api/v1/items/%ZZ')).toEqual({ kind: 'bad_path' });
  });

  it('静态路径段含非法编码但不涉及参数时不受影响', () => {
    // 非参数段的非法编码不会进入解码流程，按不匹配处理
    expect(matchRoute(index, 'GET', '/api/v1/ite%ZZms/1')).toEqual({ kind: 'miss' });
  });
});
