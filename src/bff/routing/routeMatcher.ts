/**
 * 健澜AI原生医院操作系统OS - BFF 路由匹配器（纯函数，无 I/O）
 *
 * 从 src/bff/server.ts 外移的「路由表编译 + 请求匹配」逻辑，并修正三处缺陷：
 *  1. 性能：原先每个请求对全部约 5500 条路由逐条做正则匹配；现按 HTTP 方法分桶，
 *     只扫描同方法路由（顺序不变，先注册者先匹配的语义保持一致）。
 *  2. 健壮性：模式中的字面量原先只转义 `$`，`.` 等元字符会被当作正则通配
 *     （如 /api/v1/export/qc.csv 可被 /api/v1/export/qcXcsv 命中）；现对除 `:param`
 *     外的所有字符按字面量转义。
 *  3. 正确性：路径参数原先直接 decodeURIComponent，非法百分号编码（如 %E0%A4%A）
 *     会抛 URIError 并被当成 500；现返回 bad_path，由调用方回 400。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import type { RouteDef } from '../types';

export interface CompiledRoute {
  def: RouteDef;
  regex: RegExp;
  keys: string[];
}

/** 按规范化（大写）HTTP 方法分桶的已编译路由；桶内保持注册顺序。 */
export type RouteIndex = ReadonlyMap<string, readonly CompiledRoute[]>;

export type RouteMatch =
  | { kind: 'hit'; def: RouteDef; params: Record<string, string> }
  | { kind: 'bad_path' }
  | { kind: 'miss' };

const PARAM_SEGMENT = '([^/]+)';

/**
 * 把 `/api/v1/patients/:id` 形式的路径模式编译为正则。
 * 仅 `:name`（到下一个 `/` 为止）是参数占位，其余字符一律按字面量处理。
 */
export function compilePathPattern(pattern: string): { regex: RegExp; keys: string[] } {
  const keys: string[] = [];
  let source = '^';
  for (let i = 0; i < pattern.length; ) {
    const ch = pattern[i];
    if (ch === ':') {
      let j = i + 1;
      while (j < pattern.length && pattern[j] !== '/') j += 1;
      keys.push(pattern.slice(i + 1, j));
      source += PARAM_SEGMENT;
      i = j;
      continue;
    }
    source += escapeRegExp(ch);
    i += 1;
  }
  return { regex: new RegExp(`${source}$`), keys };
}

function escapeRegExp(ch: string): string {
  return /[.*+?^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

/** 预编译全部路由并按方法分桶。桶内顺序与入参顺序一致。 */
export function buildRouteIndex(routes: readonly RouteDef[]): RouteIndex {
  const buckets = new Map<string, CompiledRoute[]>();
  for (const def of routes) {
    const method = def.method.toUpperCase();
    const { regex, keys } = compilePathPattern(def.path);
    const bucket = buckets.get(method);
    if (bucket) bucket.push({ def, regex, keys });
    else buckets.set(method, [{ def, regex, keys }]);
  }
  return buckets;
}

/**
 * 在索引中查找首个匹配路由。
 *  - 无同方法路由或均不匹配 → miss
 *  - 路径参数含非法百分号编码 → bad_path（调用方应回 400，而非 500）
 */
export function matchRoute(index: RouteIndex, method: string, pathname: string): RouteMatch {
  const bucket = index.get(method.toUpperCase());
  if (!bucket) return { kind: 'miss' };
  for (const route of bucket) {
    const m = pathname.match(route.regex);
    if (!m) continue;
    const params: Record<string, string> = {};
    for (let i = 0; i < route.keys.length; i += 1) {
      const raw = m[i + 1];
      let decoded: string;
      try {
        decoded = decodeURIComponent(raw);
      } catch {
        return { kind: 'bad_path' };
      }
      params[route.keys[i]] = decoded;
    }
    return { kind: 'hit', def: route.def, params };
  }
  return { kind: 'miss' };
}
