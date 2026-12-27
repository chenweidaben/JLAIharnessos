/**
 * 健澜科技数智医院智能体
 * Copyright (c) 2026 杭州健澜科技有限公司. All Rights Reserved.
 *
 * 画像趋势「历史子页」挂载开关路由守卫单测。
 *
 * 口径：开关唯一来源为 `@/config` 的 TREND_HISTORY_PAGES_ENABLED；本用例遍历真实路由表
 * （react-router matchRoutes 参与匹配，而非只断言常量），锁定三种状态：
 *  - 缺省（未设环境变量）：不挂载，路由表为空，两条历史子页路径均不产生匹配；
 *  - 显式开启：两条历史子页路径进入路由表且可被匹配；
 *  - 显式关闭（取值 0）：不挂载，路由表为空，路径不产生匹配。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { matchRoutes, type RouteObject } from 'react-router-dom';

/** 重新加载模块，使 config 在当前环境变量下重新求值 */
async function loadTrendHistoryRoutes() {
  vi.resetModules();
  return import('../trendHistoryRoutes');
}

/** 相对路径补成绝对路径，供 matchRoutes 直接匹配 */
function absoluteRoutes(routes: RouteObject[]): RouteObject[] {
  return routes.map((route) => ({ ...route, path: `/${route.path}` }));
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('画像趋势历史子页挂载开关（真实路由表遍历）', () => {
  it('缺省未设环境变量：不挂载，路由表为空，两条路径均无匹配', async () => {
    vi.unstubAllEnvs();
    const mod = await loadTrendHistoryRoutes();

    expect(mod.trendHistoryPageRoutes).toEqual([]);
    for (const path of mod.TREND_HISTORY_PAGE_PATHS) {
      expect(matchRoutes(absoluteRoutes(mod.trendHistoryPageRoutes), `/${path}`)).toBeNull();
    }
  });

  it('显式开启：两条历史子页路径都进入路由表且可被匹配', async () => {
    vi.stubEnv('VITE_TREND_HISTORY_PAGES', '1');
    const mod = await loadTrendHistoryRoutes();

    expect(mod.trendHistoryPageRoutes.map((route) => route.path)).toEqual([
      ...mod.TREND_HISTORY_PAGE_PATHS,
    ]);
    for (const path of mod.TREND_HISTORY_PAGE_PATHS) {
      expect(matchRoutes(absoluteRoutes(mod.trendHistoryPageRoutes), `/${path}`)).not.toBeNull();
    }
  });

  it('显式关闭（取值 0）：不挂载，路由表为空，路径不产生匹配', async () => {
    vi.stubEnv('VITE_TREND_HISTORY_PAGES', '0');
    const mod = await loadTrendHistoryRoutes();

    expect(mod.trendHistoryPageRoutes).toEqual([]);
    for (const path of mod.TREND_HISTORY_PAGE_PATHS) {
      expect(matchRoutes(absoluteRoutes(mod.trendHistoryPageRoutes), `/${path}`)).toBeNull();
    }
  });
});
