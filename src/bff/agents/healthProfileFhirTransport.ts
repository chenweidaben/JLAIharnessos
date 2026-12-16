/**
 * 健康画像域 · FHIR 网关 HTTP 传输层（S32-C1：把 S31 的桩做成**可测的实现**，但仍不选型、不启用）
 *
 * 与 S31 桩的关系：
 *  - S31 只声明了 HTTP 契约（方法/路径/查询/鉴权头占位/状态码映射），`read()` 一律抛 `SOURCE_NOT_IMPLEMENTED`；
 *  - 本模块补上真实传输：`fetch` + `AbortController`，请求/响应全程可注入（单测用 loopback mock，零真实出网）。
 *
 * 硬约束（每条都有单测守着，不是注释承诺）：
 *  1) **只允许 GET**：传输层入口只暴露 `get()`，且内部再断言 `method === 'GET'`；
 *  2) **禁止重定向**：`redirect: 'manual'`（底层**不跟随**），并且对 3xx 响应在传输层直接判错
 *     （r80/S61-C1 修正：原 `redirect: 'error'` 在 Bun 下对 3xx 直接 reject，请求到不了 3xx 判错分支，
 *     导致 `redirectRejected` 计数器从未真正增长、且被误记成 connection 类）；
 *  3) **只接受 `application/fhir+json`**：content-type 不匹配即判错（不解析「看起来像 JSON」的 HTML 错误页）；
 *  4) **`Authorization` 永不进日志/错误 detail**：错误消息只带 method + URL（已去噪）+ 状态码，不带任何请求头；
 *  5) **响应体大小上限**：流式累计字节，超限立即 cancel 并判错（不把整包读进内存再判断）；
 *  6) **分页 `next` 跟随次数上限**：默认最多 3 跳（共 4 个请求），且 next 必须与 baseUrl 同源，
 *     重复 URL 视为循环（防无限翻页与 SSRF 到任意主机）；
 *  7) **超时**：AbortController + 定时器，超时抛 `PROFILE_READ_TIMEOUT`（503），定时器必定清理。
 *
 * 本模块**不**决定「接不接 FHIR 网关」：装配仍由 `resolveHealthProfileSourcePort` 的 kind 决定，
 * 默认 `memory`；`configured=false` 时端口仍抛 `SOURCE_NOT_CONFIGURED`，一个请求都不会发。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { HealthProfileSourceError, type HealthProfileSourceErrorCode } from './healthProfileSource.js';
import {
  recordFhirTransportFailure,
  recordFhirTransportRequestStarted,
  recordFhirTransportResponse,
} from './healthProfileFhirTransportMetrics.js';

/** 允许的请求方法（唯一） */
export const FHIR_HTTP_ALLOWED_METHODS = ['GET'] as const;

/** 响应体默认上限：8 MiB（单个患者整包远超即说明取数范围错了，应缩小而不是继续读） */
export const FHIR_HTTP_MAX_BODY_BYTES = 8 * 1024 * 1024;

/** 分页 `next` 默认最大跟随跳数（3 跳 = 最多 4 个请求） */
export const FHIR_HTTP_MAX_PAGINATION_HOPS = 3;

/** 只接受的响应类型 */
export const FHIR_HTTP_ACCEPT = 'application/fhir+json';

export interface FhirHttpRequest {
  readonly method: 'GET';
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  /** 仅用于诊断的调用序号（0 = 首页），不参与任何判定 */
  readonly hopIndex: number;
}

export interface FhirHttpResponse {
  readonly status: number;
  readonly contentType: string | null;
  readonly bodyText: string;
  /** 429/503 的 `Retry-After` 解析结果（秒或 HTTP-date → 毫秒；缺失/非法为 null） */
  readonly retryAfterMs: number | null;
  /** S39-C2：HTTP `Link` 头原文（RFC 5988，仅用于分页 next；缺失为 null）。原文只在本层短暂存在，不进任何计数/日志。 */
  readonly linkHeader?: string | null;
  readonly finalUrl: string;
}

export interface FhirHttpTransport {
  get(request: FhirHttpRequest): Promise<FhirHttpResponse>;
}

/** 解析 `Retry-After`：支持「秒数」与「HTTP-date」两种合法形式，其余一律 null（不猜） */
export function parseRetryAfter(raw: string | null, nowMs: number = Date.now()): number | null {
  if (raw === null) return null;
  const value = raw.trim();
  if (value === '') return null;
  if (/^\d+$/.test(value)) {
    const seconds = Number(value);
    return Number.isSafeInteger(seconds) && seconds >= 0 ? seconds * 1000 : null;
  }
  const at = Date.parse(value);
  if (Number.isNaN(at)) return null;
  const delta = at - nowMs;
  return delta >= 0 ? delta : 0;
}

/** 只保留 origin+path（去掉 query/fragment 与任何凭据），错误/日志里只用这个形态 */
export function sanitizeUrlForMessage(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return '(unparsable-url)';
  }
}

/** 同源判定：分页 next 不得指向别的 origin（防被上游牵着去打内网/外网其它主机） */
export function isSameOrigin(candidate: string, base: string): boolean {
  try {
    return new URL(candidate).origin === new URL(base).origin;
  } catch {
    return false;
  }
}

/** 多个 next 的稳定原因码（写进错误消息与值班口径；不新增错误码枚举，权威映射仍是 FHIR_HTTP_STATUS_TO_CODE） */
export const FHIR_PAGINATION_MULTIPLE_NEXT_REASON = 'PAGINATION_MULTIPLE_NEXT';

/** Bundle.link 侧多个 next 的稳定原因码（bundle 内部冲突） */
export const FHIR_PAGINATION_BUNDLE_MULTIPLE_NEXT_REASON = 'PAGINATION_BUNDLE_MULTIPLE_NEXT';

export interface ParsedLinkHeader {
  /** `rel=next` 的绝对化 URL 列表（按出现顺序；相对 URL 以 currentUrl 为基） */
  readonly next: string[];
  /** 至少一个 link-value 形状非法（畸形头一律**不跟随**，按单页处理） */
  readonly malformed: boolean;
}

/**
 * RFC 5988 `Link` 头解析（S39-C2）：
 *  - 按顶层逗号切分 link-value（`<...>` 内与引号内的逗号不切）；
 *  - 每个 link-value 必须是 `<uri>; param=value; …`，`rel` 支持多 token（如 `rel="next last"`）；
 *  - 只产出 `rel=next` 的 URL，相对地址以当前页 URL 为基；
 *  - 任何形状非法 → `malformed=true`，调用方按「单页」处理（不猜、不修补）。
 * 原文只在解析期间存在，返回体只有 URL 列表与布尔。
 */
export function parseHttpLinkHeaderNext(raw: string | null | undefined, currentUrl: string): ParsedLinkHeader {
  if (raw === null || raw === undefined) return { next: [], malformed: false };
  const value = raw.trim();
  if (value === '') return { next: [], malformed: false };

  const parts: string[] = [];
  let buffer = '';
  let inAngle = false;
  let inQuote = false;
  for (const ch of value) {
    if (ch === '<' && !inQuote) inAngle = true;
    if (ch === '>' && !inQuote) inAngle = false;
    if (ch === '"' && !inAngle) inQuote = !inQuote;
    if (ch === ',' && !inAngle && !inQuote) {
      parts.push(buffer);
      buffer = '';
      continue;
    }
    buffer += ch;
  }
  if (inAngle || inQuote) return { next: [], malformed: true };
  parts.push(buffer);

  const next: string[] = [];
  for (const part of parts) {
    const trimmed = part.trim();
    if (trimmed === '') continue;
    const match = /^<([^<>]*)>((?:\s*;\s*[^;]+)*)$/.exec(trimmed);
    if (match === null) return { next: [], malformed: true };
    const uri = match[1].trim();
    if (uri === '') return { next: [], malformed: true };
    const relMatch = /;\s*rel\s*=\s*(?:"([^"]*)"|([^;]+))/i.exec(match[2]);
    if (relMatch === null) continue; // 没有 rel 的 link-value 不是分页信号
    const relTokens = (relMatch[1] ?? relMatch[2] ?? '').trim().toLowerCase().split(/\s+/);
    if (!relTokens.includes('next')) continue;
    try {
      next.push(new URL(uri, currentUrl).toString());
    } catch {
      return { next: [], malformed: true };
    }
  }
  return { next, malformed: false };
}

export interface FetchTransportOptions {
  /** 注入 fetch（单测指向 loopback mock / 探针）；默认全局 fetch */
  readonly fetchImpl?: typeof fetch;
  readonly maxBodyBytes?: number;
}

/**
 * 基于 `fetch` 的传输实现。
 * 注意：`Authorization` 只作为请求头出现，**从不**拼进错误消息、也不返回给调用方。
 */
export function createFetchFhirTransport(options: FetchTransportOptions = {}): FhirHttpTransport {
  const fetchImpl = options.fetchImpl ?? fetch;
  const maxBodyBytes = options.maxBodyBytes ?? FHIR_HTTP_MAX_BODY_BYTES;

  return {
    async get(request: FhirHttpRequest): Promise<FhirHttpResponse> {
      if (request.method !== 'GET') {
        // 类型上已限定为 GET；这里再兜一层，防止 any 绕过
        throw new HealthProfileSourceError('PROFILE_READ_QUERY', 'FHIR 传输层只允许 GET');
      }
      recordFhirTransportRequestStarted(request.hopIndex);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), request.timeoutMs);
      try {
        const response = await fetchImpl(request.url, {
          method: 'GET',
          headers: { ...request.headers },
          // r80/S61-C1：`redirect:'manual'` —— **不跟随**且让 3xx 以**响应**形式（status/type）回到这里，
          // 由下面的 3xx 分支确定性判错并计 `redirectRejected`。
          // 为什么不用 `redirect:'error'`：Bun 原生 fetch 在 `redirect:'error'` 下对 3xx 直接
          // **reject**（`UnexpectedRedirect`），请求根本到不了下面的分支，于是 `redirectRejected`
          // 计数器在全窗口里从未涨过（r80 实测红），并被上层误记成 connection 类。
          redirect: 'manual',
          signal: controller.signal,
        });

        const contentTypeHeader = response.headers.get('content-type');
        const retryAfterRaw = response.headers.get('retry-after');
        const linkHeaderRaw = response.headers.get('link');

        // 3xx：无论底层放行与否（manual 模式必然放行）一律判错，绝不跟随
        if (response.status >= 300 && response.status < 400) {
          throw new HealthProfileSourceError(
            'PROFILE_READ_QUERY',
            `FHIR 网关返回重定向（HTTP ${response.status}）：${sanitizeUrlForMessage(request.url)}（已禁止跟随）`,
          );
        }

        const { text: bodyText, bytes } = await readBodyWithCap(response, maxBodyBytes, request.url);
        recordFhirTransportResponse(response.status, bytes);

        return {
          status: response.status,
          contentType: contentTypeHeader === null ? null : contentTypeHeader.split(';')[0].trim().toLowerCase(),
          bodyText,
          retryAfterMs: parseRetryAfter(retryAfterRaw),
          linkHeader: linkHeaderRaw,
          finalUrl: response.url === '' ? request.url : response.url,
        };
      } catch (error) {
        if (error instanceof HealthProfileSourceError) {
          if (error.code === 'PROFILE_READ_LIMIT_EXCEEDED') recordFhirTransportFailure('body-too-large', error.code);
          else if (error.code === 'PROFILE_READ_QUERY' && error.message.includes('重定向')) {
            recordFhirTransportFailure('redirect-rejected', error.code);
          } else if (error.code === 'PROFILE_READ_CONNECTION') {
            // r80/S61-C1：响应体被截断（声明长度 > 实收字节）在 `readBodyWithCap()` 里判为连接类，
            // 这里必须记账，否则该场景只抛错不计数，`/transport` 上看不出发生过失败。
            recordFhirTransportFailure('connection', error.code);
          }
          throw error;
        }
        if (controller.signal.aborted) {
          recordFhirTransportFailure('timeout', 'PROFILE_READ_TIMEOUT');
          throw new HealthProfileSourceError(
            'PROFILE_READ_TIMEOUT',
            `FHIR 网关请求超过 ${request.timeoutMs}ms 未返回：GET ${sanitizeUrlForMessage(request.url)}`,
          );
        }
        // 传输层异常一律收敛成连接类错误；消息只保留 URL（不含任何请求头）
        recordFhirTransportFailure('connection', 'PROFILE_READ_CONNECTION');
        throw new HealthProfileSourceError(
          'PROFILE_READ_CONNECTION',
          `FHIR 网关请求失败：GET ${sanitizeUrlForMessage(request.url)}（${describeError(error)}）`,
        );
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.name === '' ? 'unknown-error' : error.name;
  return 'non-error-throw';
}

/** 流式读取并累计字节；超上限立即 cancel，不把整包读进内存（返回 decode 文本与真实字节数供计数） */
async function readBodyWithCap(response: Response, maxBytes: number, url: string): Promise<{ text: string; bytes: number }> {
  const declared = response.headers.get('content-length');
  if (declared !== null && Number(declared) > maxBytes) {
    throw new HealthProfileSourceError(
      'PROFILE_READ_LIMIT_EXCEEDED',
      `FHIR 网关响应体声明 ${declared} 字节，超过上限 ${maxBytes}：${sanitizeUrlForMessage(url)}`,
    );
  }
  if (response.body === null) return { text: '', bytes: 0 };

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new HealthProfileSourceError(
          'PROFILE_READ_LIMIT_EXCEEDED',
          `FHIR 网关响应体超过上限 ${maxBytes} 字节，已中止读取：${sanitizeUrlForMessage(url)}`,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  // r80/S61-C1：**截断守卫** —— 声明了 content-length 却没收够字节，说明源端在中途把连接关了。
  // 不装这个守卫，Bun 会把「已收到的部分」当完整响应交出来（实测 chunked 情况下还会把半个包读成"读完"），
  // 那是最危险的一类静默错：响应体被切成半个 Bundle 仍当成功解析。
  // 只对未压缩响应做（有 content-encoding 时长度本就不等），非法声明值一律跳过。
  const declaredCount = declared === null ? null : Number(declared);
  if (
    declaredCount !== null
    && Number.isFinite(declaredCount)
    && declaredCount > 0
    && total < declaredCount
    && response.headers.get('content-encoding') === null
  ) {
    throw new HealthProfileSourceError(
      'PROFILE_READ_CONNECTION',
      `FHIR 网关响应体被截断（声明 ${declaredCount} 字节、实收 ${total} 字节，连接中途关闭）：${sanitizeUrlForMessage(url)}`,
    );
  }

  return { text: new TextDecoder('utf-8').decode(merged), bytes: total };
}

/** 状态码 → 错误码（S32-C1 补齐 409；429 由调用方带 Retry-After 说明） */
export const FHIR_HTTP_STATUS_TO_CODE: Readonly<Record<number, HealthProfileSourceErrorCode>> = {
  400: 'PROFILE_READ_QUERY',
  401: 'SOURCE_NOT_CONFIGURED',
  403: 'SOURCE_NOT_CONFIGURED',
  404: 'PROFILE_READ_QUERY',
  409: 'PROFILE_READ_QUERY',
  408: 'PROFILE_READ_TIMEOUT',
  429: 'PROFILE_READ_CONNECTION',
  500: 'PROFILE_READ_CONNECTION',
  502: 'PROFILE_READ_CONNECTION',
  503: 'PROFILE_READ_CONNECTION',
  504: 'PROFILE_READ_CONNECTION',
};

export function mapFhirHttpStatus(status: number): HealthProfileSourceErrorCode {
  return FHIR_HTTP_STATUS_TO_CODE[status] ?? 'PROFILE_READ_QUERY';
}

