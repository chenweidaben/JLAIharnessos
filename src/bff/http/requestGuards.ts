/**
 * 健澜AI原生医院操作系统OS - BFF 请求入口守卫（纯函数，无 I/O）
 *
 * 从 src/bff/server.ts 的 handleFetch 内联逻辑外移，便于单测锁定语义：
 *  - 请求体大小上限：原先对任意大小的请求体直接 req.text() 读入内存，无上限；
 *    现在按 Content-Length 预检 + 读取后按字节数复核，超限回 413。
 *  - /metrics 令牌校验：原先用 !== 直接比较字符串（非常量时间），且生产环境未配置
 *    METRICS_TOKEN 时端点无鉴权开放；现改为时序安全比较，生产环境缺令牌时拒绝访问。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { timingSafeEqual } from 'node:crypto';

/** 请求体默认上限 16 MiB（覆盖批量导入与表单内嵌附件场景；可经 MAX_BODY_BYTES 调整）。 */
export const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024;
export const MIN_BODY_BYTES = 1024;
export const MAX_BODY_BYTES_CAP = 1024 * 1024 * 1024;

/** 解析 MAX_BODY_BYTES；缺省或非法时回默认值，并夹取到 [1 KiB, 1 GiB]。 */
export function resolveMaxBodyBytes(env: Record<string, string | undefined>): number {
  const raw = env.MAX_BODY_BYTES;
  if (raw === undefined || raw.trim() === '') return DEFAULT_MAX_BODY_BYTES;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_MAX_BODY_BYTES;
  return Math.min(Math.max(Math.floor(n), MIN_BODY_BYTES), MAX_BODY_BYTES_CAP);
}

/**
 * 按 Content-Length 预检请求体大小。
 * 头缺失或非数字（分块传输 / 运行时已拒绝的非法头）时交由读取后的字节数复核。
 */
export function checkContentLength(contentLength: string | null, maxBytes: number): boolean {
  if (contentLength === null) return true;
  const n = Number(contentLength.trim());
  if (!Number.isFinite(n) || n < 0) return true;
  return n <= maxBytes;
}

/** 读取后按 UTF-8 字节数复核（字符串 length 是 UTF-16 码元数，不等于字节数）。 */
export function checkBodyText(bodyText: string, maxBytes: number): boolean {
  return Buffer.byteLength(bodyText, 'utf8') <= maxBytes;
}

/**
 * /metrics 访问判定。
 *  - 配置了 METRICS_TOKEN：Authorization 必须为 `Bearer <token>`，时序安全比较
 *  - 未配置：生产环境拒绝（fail-closed）；非生产环境沿用「依赖网络隔离」的放行口径
 */
export function authorizeMetrics(
  authorizationHeader: string | null,
  expectedToken: string | undefined,
  isProduction: boolean,
): boolean {
  const token = expectedToken?.trim() ?? '';
  if (token === '') return !isProduction;
  if (authorizationHeader === null) return false;
  const provided = Buffer.from(authorizationHeader, 'utf8');
  const expected = Buffer.from(`Bearer ${token}`, 'utf8');
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}

/** 规范化客户端声明的 traceId：超长或含控制字符的输入不回显，改为服务端生成。 */
export const MAX_TRACE_ID_LENGTH = 128;

export function sanitizeTraceId(incoming: string | null, fallback: () => string): string {
  if (incoming === null) return fallback();
  const trimmed = incoming.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_TRACE_ID_LENGTH) return fallback();
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return fallback();
  return trimmed;
}
