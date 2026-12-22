/**
 * 健澜科技数智医院智能体
 * Copyright (c) 2026 杭州健澜科技有限公司. All Rights Reserved.
 *
 * API 路径规范化 —— 版本前缀（/api/v1）幂等剥离的**唯一实现**。
 *
 * 为什么必须单一来源：仓内存在两套请求层，都各自拼 base URL
 *   1) fetch 层：`web/src/api/client.ts` 的 `buildUrl()`
 *   2) axios 层：`web/src/services/request.ts` 的 request 拦截器
 * 而历史页面大量写成 `get('/api/v1/xxx')`（r81/S62 统计 1137 文件 / 1170 处），
 * 两层都会再拼一次 base（默认 `/api/v1`），真实请求变成 `/api/v1/api/v1/xxx` → 恒 404。
 *
 * 若两层各写一套剥离规则，规则必然漂移（历史上 fetch 层用 slice、axios 层用正则），
 * 于是同一 URL 在两套请求层下行为不同，缺陷会从一层「修好」另一层「复现」。
 * 因此这里收敛为**一个纯函数 + 一个常量**，两层同时引用；新增请求层也必须引用本模块。
 *
 * 语义契约（单测逐条锁定，见 `web/src/api/__tests__/apiPath.test.ts`）：
 *  - `'/api/v1'`            → `'/'`（只有前缀时落根）
 *  - `'/api/v1/x'`          → `'/x'`（只剥离完整段）
 *  - `'/api/v10/x'`         → 不变（v10 是另一个版本，不得误伤）
 *  - `'/api/v1x/x'`         → 不变
 *  - `'/api/v2/x'`          → 不变
 *  - `'http(s)://...'`      → 不变（绝对地址不受 base 影响）
 *  - `'/patient/x'`         → 不变（新口径：只写资源路径）
 *  - 幂等：对结果再调用一次不变
 */

/** 历史版本前缀字面量，与 `config.API_BASE_URL` 的默认值同源 */
export const LEGACY_VERSION_PREFIX = '/api/v1';

/**
 * 把调用方传入的 path 规范成「相对于 API base 的资源路径」。
 *
 * 纯函数：无 IO、无环境依赖，两端（浏览器 / 单测）行为一致。
 */
export function normalizeApiPath(path: string): string {
  if (typeof path !== 'string' || path.length === 0) return path;
  // 绝对地址（含协议相对 //host）不参与剥离：它们不经过 base 拼接语义
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path) || path.startsWith('//')) return path;
  if (path === LEGACY_VERSION_PREFIX) return '/';
  if (path.startsWith(`${LEGACY_VERSION_PREFIX}/`)) {
    return path.slice(LEGACY_VERSION_PREFIX.length);
  }
  return path;
}
