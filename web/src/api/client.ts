/**
 * 健澜科技数智医院智能体
 * Copyright (c) 2026 杭州健澜科技有限公司. All Rights Reserved.
 *
 * 统一 fetch 封装：baseURL / Authorization / 统一响应信封解析 / 错误处理 / 超时控制。
 *
 * 响应信封（与 BFF src/bff/types.ts 的 ApiResponse 对齐）：
 *   { code: number, message: string, data: T, timestamp, traceId? }
 *  - code === 0  → 成功，resolve(data)
 *  - code !== 0  → 抛 ApiError（携带 code/message/traceId）
 *  - HTTP 401    → 清 Token 并跳转登录页
 *
 * 注意：本模块只负责“真实请求”，绝不内置假数据。
 * 演示模式（isDemoMode）的 Mock fallback 由上层各领域 API 模块自行短路处理。
 */
import { API_BASE_URL, API_TIMEOUT_MS } from '@/config';
import { tokenStorage } from '@/utils/auth';
import { getCsrfToken } from '@/utils/cookie';
import { normalizeApiPath } from './apiPath';

/** 统一响应信封 */
export interface ApiResponse<T = unknown> {
  code: number;
  message: string;
  data: T;
  timestamp?: string;
  traceId?: string;
}

/** 业务错误码（与后端 ErrorCode 对齐） */
export const ApiErrorCode = {
  SUCCESS: 0,
  BAD_REQUEST: 40000,
  UNAUTHORIZED: 40100,
  TOKEN_EXPIRED: 40101,
  FORBIDDEN: 40300,
  NOT_FOUND: 40400,
  RATE_LIMITED: 42900,
  INTERNAL_ERROR: 50000,
} as const;

/** 业务/网络错误统一类型 */
export class ApiError extends Error {
  code: number;
  status?: number;
  traceId?: string;

  constructor(message: string, code: number, opts?: { status?: number; traceId?: string }) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = opts?.status;
    this.traceId = opts?.traceId;
  }
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH';
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  /**
   * 原始 body 直通（字符串 / FormData / Blob / URLSearchParams / ArrayBuffer）。
   * 服务端按 `c.req.rawBody` 自行解析的端点（例如导入备份文件）用它，避免被 JSON.stringify 改写报文。
   * 与 `body` 互斥，`rawBody` 优先。
   */
  rawBody?: BodyInit | null;
  /**
   * `rawBody` 的 Content-Type。缺省时：字符串按 `application/json`，其余类型交给运行时自动带 boundary/type。
   */
  contentType?: string;
  /** 额外请求头（同名覆盖默认头，仍保留 Authorization / X-CSRF-Token 的双提交语义） */
  headers?: Record<string, string>;
  /** 超时（毫秒），默认 API_TIMEOUT_MS */
  timeoutMs?: number;
  /** 外部 AbortSignal（如组件卸载） */
  signal?: AbortSignal;
}

/** 二进制响应（文件下载）：保留响应头，供 Content-Disposition / 自定义计数头使用 */
export interface FileResponse {
  blob: Blob;
  /** 从 Content-Disposition 解析出的文件名（RFC 5987 `filename*=UTF-8''` 与 `filename="x"` 都认） */
  filename?: string;
  status: number;
  headers: Headers;
}

/** 文本响应：保留响应头与状态码 */
export interface TextResponse {
  text: string;
  status: number;
  headers: Headers;
}

/** 流式响应：调用方自行消费 body 流（大文件边下边处理，不整块进内存） */
export interface StreamResponse {
  body: ReadableStream<Uint8Array> | null;
  status: number;
  headers: Headers;
}

/**
 * 路径规范化收敛到唯一实现 `web/src/api/apiPath.ts`（fetch 层与 axios 层共用），
 * 本模块只透传导出，保持既有 `import { normalizeApiPath } from '@/api/client'` 不破。
 *
 * 历史包袱：仓内有大量页面写成 `get('/api/v1/xxx')`（r81/S62 统计 1137 文件 / 1170 处），
 * 而 `buildUrl` 会再拼一层 `API_BASE_URL`（默认 `/api/v1`），真实请求变成
 * `/api/v1/api/v1/xxx` 恒 404。`normalizeApiPath` 做一次幂等剥离，
 * 使两种写法都落到单一正确 URL，对已按新口径书写的调用方零影响。
 */
export { normalizeApiPath } from './apiPath';

function buildUrl(path: string, query?: RequestOptions['query']): string {
  const base = API_BASE_URL.replace(/\/$/, '');
  const normalized = normalizeApiPath(path);
  const url = `${base}${normalized.startsWith('/') ? '' : '/'}${normalized}`;
  if (!query) return url;
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined) qs.append(k, String(v));
  }
  const s = qs.toString();
  return s ? `${url}?${s}` : url;
}

function redirectToLogin(): void {
  if (typeof window === 'undefined') return;
  // 避免在登录页重复跳转
  if (!window.location.pathname.startsWith('/login')) {
    window.location.assign('/login');
  }
}

/**
 * 组报文：`rawBody` 优先于 `body`（前者直通，后者 JSON.stringify）。
 * 结构化 rawBody（FormData / Blob / URLSearchParams / ArrayBuffer）不设 Content-Type，交给运行时生成。
 */
function buildBody(options: RequestOptions): BodyInit | undefined {
  if (options.rawBody !== undefined) return options.rawBody ?? undefined;
  return options.body === undefined ? undefined : JSON.stringify(options.body);
}

function isOpaqueBody(body: BodyInit | null | undefined): boolean {
  return (
    typeof FormData !== 'undefined' && body instanceof FormData
  ) || (typeof Blob !== 'undefined' && body instanceof Blob)
    || (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams)
    || (typeof ArrayBuffer !== 'undefined' && body instanceof ArrayBuffer)
    || (typeof ReadableStream !== 'undefined' && body instanceof ReadableStream);
}

function buildHeaders(options: RequestOptions): Record<string, string> {
  const headers: Record<string, string> = {};
  const opaque = options.rawBody !== undefined && isOpaqueBody(options.rawBody);
  if (options.contentType) headers['Content-Type'] = options.contentType;
  else if (!opaque) headers['Content-Type'] = 'application/json';

  const token = tokenStorage.getAccessToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  // 双重提交 Cookie：状态变更请求回传 X-CSRF-Token（GET 服务端不校验，注入无副作用）
  const csrfToken = getCsrfToken();
  if (csrfToken) headers['X-CSRF-Token'] = csrfToken;

  return { ...headers, ...(options.headers ?? {}) };
}

async function performFetch(
  path: string,
  method: NonNullable<RequestOptions['method']>,
  options: RequestOptions,
  signal: AbortSignal,
): Promise<Response> {
  return fetch(buildUrl(path, options.query), {
    method,
    headers: buildHeaders(options),
    body: buildBody(options),
    signal,
  });
}

/** 超时 / 外部取消 / 网络异常统一映射到 ApiError（不改变调用方已有的错误契约） */
async function withAbort<T>(
  options: RequestOptions,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const { timeoutMs = API_TIMEOUT_MS, signal } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onExternalAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  try {
    return await run(controller.signal);
  } catch (err) {
    if (err instanceof ApiError) throw err;
    // Abort / 网络错误
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new ApiError('请求超时，请稍后重试', ApiErrorCode.INTERNAL_ERROR);
    }
    throw new ApiError('网络异常，请检查连接后重试', ApiErrorCode.INTERNAL_ERROR);
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onExternalAbort);
  }
}

/** 非 2xx：401 清令牌跳登录；其余尽量取信封 message 再抛 ApiError（与 JSON 路径同一套语义） */
async function throwIfNotOk(res: Response): Promise<void> {
  if (res.ok) return;
  let message = `请求失败（HTTP ${res.status}）`;
  let code: number = res.status;
  let traceId: string | undefined;
  try {
    const payload = (await res.clone().json()) as ApiResponse<unknown>;
    if (payload?.message) message = payload.message;
    if (typeof payload?.code === 'number') code = payload.code;
    traceId = payload?.traceId;
  } catch {
    /* 非 JSON 错误体（例如网关 HTML）保留状态码文案 */
  }
  if (res.status === 401 || code === ApiErrorCode.UNAUTHORIZED || code === ApiErrorCode.TOKEN_EXPIRED) {
    tokenStorage.clear();
    redirectToLogin();
  }
  throw new ApiError(message, code, { status: res.status, traceId });
}

/**
 * 核心请求方法：resolve 解包后的 data；失败抛 ApiError。
 */
export async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { method = 'GET' } = options;

  const res = await withAbort(options, (s) => performFetch(path, method, options, s));

  // 尝试解析 JSON（即使非 2xx 也可能带信封错误信息）
  let payload: ApiResponse<T> | null = null;
  try {
    payload = (await res.json()) as ApiResponse<T>;
  } catch {
    payload = null;
  }

  // HTTP 401：未登录 / token 失效
  if (res.status === 401) {
    tokenStorage.clear();
    redirectToLogin();
    throw new ApiError(payload?.message || '未登录或登录已过期', ApiErrorCode.UNAUTHORIZED, {
      status: 401,
      traceId: payload?.traceId,
    });
  }

  // 信封缺失：视为网关错误
  if (!payload || typeof payload.code === 'undefined') {
    throw new ApiError(`服务响应异常（HTTP ${res.status}）`, res.status, { status: res.status });
  }

  if (payload.code === ApiErrorCode.SUCCESS) {
    return payload.data;
  }

  // 业务码层面的未认证
  if (payload.code === ApiErrorCode.UNAUTHORIZED || payload.code === ApiErrorCode.TOKEN_EXPIRED) {
    tokenStorage.clear();
    redirectToLogin();
  }

  throw new ApiError(payload.message || `请求失败（code=${payload.code}）`, payload.code, {
    status: res.status,
    traceId: payload.traceId,
  });
}

/** 从 Content-Disposition 取文件名：先认 RFC 5987 `filename*=UTF-8''x`，再认 `filename="x"` / `filename=x` */
export function filenameFromContentDisposition(cd: string | null | undefined): string | undefined {
  if (!cd) return undefined;
  const star = /filename\*\s*=\s*([^;]+)/i.exec(cd);
  if (star) {
    const raw = star[1].trim().replace(/^UTF-8''/i, '').replace(/^"|"$/g, '');
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  const plain = /filename\s*=\s*("([^"]*)"|([^;]+))/i.exec(cd);
  const value = plain?.[2] ?? plain?.[3];
  return value ? value.trim() : undefined;
}

/**
 * 文件/二进制响应：保留 `status` 与 `headers`（Content-Disposition、自定义计数头等），
 * 非 2xx 按 JSON 信封解析错误再抛 ApiError，不把错误页当文件交给调用方。
 */
export function requestFile(path: string, options: RequestOptions = {}): Promise<FileResponse> {
  return withAbort(options, async (signal) => {
    const res = await performFetch(path, options.method ?? 'GET', options, signal);
    await throwIfNotOk(res);
    const blob = await res.blob();
    return {
      blob,
      filename: filenameFromContentDisposition(res.headers.get('Content-Disposition')),
      status: res.status,
      headers: res.headers,
    };
  });
}

/** 文本响应（保留状态码与响应头） */
export function requestText(path: string, options: RequestOptions = {}): Promise<TextResponse> {
  return withAbort(options, async (signal) => {
    const res = await performFetch(path, options.method ?? 'GET', options, signal);
    await throwIfNotOk(res);
    return { text: await res.text(), status: res.status, headers: res.headers };
  });
}

/** 流式响应：把 body 交给调用方自行消费（不经 blob 整块进内存） */
export function requestStream(path: string, options: RequestOptions = {}): Promise<StreamResponse> {
  return withAbort(options, async (signal) => {
    const res = await performFetch(path, options.method ?? 'GET', options, signal);
    await throwIfNotOk(res);
    return { body: res.body, status: res.status, headers: res.headers };
  });
}

export function get<T>(path: string, query?: RequestOptions['query'], signal?: AbortSignal) {
  return request<T>(path, { method: 'GET', query, signal });
}

export function post<T>(path: string, body?: unknown, signal?: AbortSignal) {
  return request<T>(path, { method: 'POST', body, signal });
}

export function put<T>(path: string, body?: unknown, signal?: AbortSignal) {
  return request<T>(path, { method: 'PUT', body, signal });
}

export function del<T>(path: string, signal?: AbortSignal) {
  return request<T>(path, { method: 'DELETE', signal });
}

/** 原始 body 直通 + JSON 信封结果（服务端按 rawBody 自行解析的端点专用） */
export function postRaw<T>(
  path: string,
  rawBody: BodyInit | null,
  options: Omit<RequestOptions, 'method' | 'body' | 'rawBody'> = {},
) {
  return request<T>(path, { ...options, method: 'POST', rawBody });
}

/** 文件下载快捷方式 */
export function getFile(path: string, query?: RequestOptions['query'], signal?: AbortSignal) {
  return requestFile(path, { method: 'GET', query, signal });
}
