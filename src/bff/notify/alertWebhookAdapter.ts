/**
 * 健澜AI原生医院操作系统OS - 告警投递「Webhook 出口」适配器（默认关闭，本机不外发）
 *
 * 定位（S15-C1）：`AlertDeliveryAdapter` 契约的第二个实现，用来证明「告警有真实可插拔出口」，
 * 而不是只能 dry-run 打印。约束逐条落在代码里，不靠配置自觉：
 *  1) **默认关闭**：`ANCHOR_ALERT_DELIVERY` 未设置时是 `off`（见 `anchorAlertDelivery.ts`）；
 *  2) **只允许回环地址**：`resolveWebhookTarget` 默认拒绝一切非 loopback 主机（院内/外网地址），
 *     要放行必须显式 `ANCHOR_ALERT_WEBHOOK_ALLOW_EXTERNAL=1`（仅限正式部署时由运维打开）；
 *     因此「本机误配真实地址」在**构造阶段**就抛错，不会等到运行时才发出请求；
 *  3) **不发凭据到日志**：`redactUrl` 抹掉 userinfo 与全部查询参数值，token 只进请求头；
 *  4) **单次超时 + 异常不外抛**：适配器自身用 AbortController 兜底，编排器再包一层 timeout；
 *  5) 幂等/重试/抑制/失败不锁窗由 `AlertDeliveryDispatcher` 统一负责，本适配器只做「一次 HTTP 投递」。
 *
 * 测试口径：契约用例只注入 `fetchImpl` 桩或起本机回环 mock 服务，**不对任何真实地址发请求**；
 * 另有「全局 fetch 探针」用例证明被测路径零外发。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import type {
  AlertDeliveryAdapter,
  AlertDeliveryAttemptResult,
  AlertDeliveryEnvelope,
} from './alertDelivery.js';

/** 出口目标解析结果（ok=false 时给出可判定的原因码，便于门禁断言与排障） */
export type WebhookTargetCheck =
  | { ok: true; url: string; hostname: string }
  | { ok: false; code: 'MISSING_URL' | 'INVALID_URL' | 'INVALID_PROTOCOL' | 'NON_LOOPBACK'; message: string };

/** 允许的主机白名单：只认回环（本机演练 / 本地 mock 服务） */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]', '0.0.0.0']);

export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase();
  return LOOPBACK_HOSTS.has(host);
}

/**
 * 校验 webhook 出口地址（纯函数）。
 *
 * 默认只放行 http(s) + 回环主机；`allowNonLoopback` 必须由调用方显式给出（读环境变量），
 * 这样「配置里写了一个真实院内 webhook」不会静默生效。
 */
export function resolveWebhookTarget(
  rawUrl: string | null | undefined,
  options: { allowNonLoopback?: boolean } = {},
): WebhookTargetCheck {
  const url = (rawUrl ?? '').trim();
  if (url === '') {
    return {
      ok: false,
      code: 'MISSING_URL',
      message: '未配置 ANCHOR_ALERT_WEBHOOK_URL，webhook 出口不可用（保持不外发）',
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, code: 'INVALID_URL', message: `webhook 地址不合法：${redactUrl(url)}` };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL',
      message: `webhook 只支持 http/https，当前协议 ${parsed.protocol}（${redactUrl(url)}）`,
    };
  }
  if (!isLoopbackHost(parsed.hostname) && options.allowNonLoopback !== true) {
    return {
      ok: false,
      code: 'NON_LOOPBACK',
      message:
        `拒绝向非回环地址投递（${redactUrl(url)}）：本机出口默认只允许 127.0.0.1 / localhost / ::1，`
        + '确需连接真实渠道请显式设置 ANCHOR_ALERT_WEBHOOK_ALLOW_EXTERNAL=1（正式部署由运维开启）。',
    };
  }
  return { ok: true, url, hostname: parsed.hostname };
}

/** 从环境变量解析出口目标；`ANCHOR_ALERT_WEBHOOK_ALLOW_EXTERNAL` 仅接受 `1` */
export function webhookTargetFromEnv(env: NodeJS.ProcessEnv = process.env): WebhookTargetCheck {
  return resolveWebhookTarget(env.ANCHOR_ALERT_WEBHOOK_URL ?? null, {
    allowNonLoopback: (env.ANCHOR_ALERT_WEBHOOK_ALLOW_EXTERNAL ?? '') === '1',
  });
}

/** 抹掉 userinfo 与全部查询参数值（保留键名便于排障，绝不回显 token / 签名） */
export function redactUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.username = '';
    parsed.password = '';
    parsed.searchParams.forEach((_value, key) => {
      parsed.searchParams.set(key, '***');
    });
    return parsed.toString();
  } catch {
    return '<unparsable-url>';
  }
}

/** 出口构造被拒绝（配置指向真实地址 / 缺地址 / 协议不对） */
export class WebhookTargetError extends Error {
  readonly code: Exclude<WebhookTargetCheck, { ok: true }>['code'];

  constructor(code: WebhookTargetError['code'], message: string) {
    super(message);
    this.name = 'WebhookTargetError';
    this.code = code;
  }
}

/** 最小 fetch 契约（不依赖 DOM 类型，测试可直接注入桩） */
export interface WebhookHttpResponse {
  ok: boolean;
  status: number;
  text(): Promise<string>;
}

export interface WebhookFetchInit {
  method: 'POST';
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
}

export type WebhookFetch = (url: string, init: WebhookFetchInit) => Promise<WebhookHttpResponse>;

/** 适配器构造参数 */
export interface WebhookAdapterOptions {
  /** 目标地址（建议直接来自 `webhookTargetFromEnv().url`） */
  url: string;
  /** 注入的 fetch 桩（默认取全局 fetch；测试必须注入，避免真发请求） */
  fetchImpl?: WebhookFetch;
  /** 单次请求超时（毫秒，默认 1500，小于编排器默认 2000） */
  timeoutMs?: number;
  /** Bearer token（仅进请求头，绝不打印） */
  token?: string | null;
  /** 额外请求头（如渠道自带的签名头；同样不打印） */
  headers?: Record<string, string>;
  /** 是否允许非回环地址（默认 false） */
  allowNonLoopback?: boolean;
  /** 打印钩子（默认 console.info），单测静音用 */
  log?: (line: string) => void;
  /** 失败时回显响应体的最大字符数（默认 120，够排障又不刷屏） */
  maxBodyChars?: number;
}

/** 适配器对外留痕（只记脱敏后的地址与字节数，不记 body / token） */
export interface WebhookLastRequest {
  url: string;
  bodyBytes: number;
  at: string;
}

export interface WebhookAdapter extends AlertDeliveryAdapter {
  /** 实际 HTTP 调用次数（含失败），用于断言重试与幂等 */
  calls(): number;
  /** 最近一次请求留痕（脱敏） */
  lastRequest(): WebhookLastRequest | null;
}

const DEFAULT_WEBHOOK_TIMEOUT_MS = 1_500;

/** 截断响应体：去控制字符、压空白，避免日志被注入或刷屏 */
function snippet(text: string, maxChars: number): string {
  const printable = Array.from(text)
    .map((ch) => {
      const code = ch.charCodeAt(0);
      return code < 32 || code === 127 ? ' ' : ch;
    })
    .join('');
  const flat = printable.replace(/\s+/g, ' ').trim();
  return flat.length > maxChars ? `${flat.slice(0, maxChars)}…` : flat;
}

/**
 * 创建 webhook 适配器。
 *
 * `channel = 'webhook'`、`external = true`——注意：`external=true` 只表示「该实现具有外发能力」，
 * 是否真的投递由 `ANCHOR_ALERT_DELIVERY` 与运营开关双重决定（默认 off）。
 *
 * @throws WebhookTargetError 地址缺失 / 非法 / 指向非回环主机（未显式放行）
 */
export function createWebhookAdapter(options: WebhookAdapterOptions): WebhookAdapter {
  const target = resolveWebhookTarget(options.url, { allowNonLoopback: options.allowNonLoopback });
  if (!target.ok) throw new WebhookTargetError(target.code, target.message);

  const timeoutMs = Math.max(0, Math.floor(options.timeoutMs ?? DEFAULT_WEBHOOK_TIMEOUT_MS));
  const maxBodyChars = Math.max(20, Math.floor(options.maxBodyChars ?? 120));
  const log = options.log ?? ((line: string) => console.info(line));
  const safeUrl = redactUrl(target.url);
  const token = (options.token ?? '').trim();
  const headers: Record<string, string> = {
    'content-type': 'application/json; charset=utf-8',
    'user-agent': 'jl-anchor-alert-delivery/1.0',
    ...(token === '' ? {} : { authorization: `Bearer ${token}` }),
    ...(options.headers ?? {}),
  };
  const fetchImpl: WebhookFetch = options.fetchImpl
    ?? ((url, init) => (globalThis as unknown as { fetch: WebhookFetch }).fetch(url, init));

  let calls = 0;
  let last: WebhookLastRequest | null = null;

  return {
    channel: 'webhook',
    external: true,

    async deliver(envelope: AlertDeliveryEnvelope): Promise<AlertDeliveryAttemptResult> {
      calls += 1;
      const body = JSON.stringify({
        idempotencyKey: envelope.idempotencyKey,
        kind: envelope.kind,
        title: envelope.title,
        text: envelope.text,
        meta: envelope.meta ?? {},
        occurredAt: envelope.occurredAt,
      });
      last = { url: safeUrl, bodyBytes: body.length, at: new Date().toISOString() };

      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | null = null;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          controller.abort();
        }, timeoutMs);
      }
      try {
        const res = await fetchImpl(target.url, {
          method: 'POST',
          headers,
          body,
          signal: controller.signal,
        });
        if (res.ok) {
          log(`[deliver:webhook] ✓ ${envelope.kind} key=${envelope.idempotencyKey} → ${safeUrl} HTTP ${res.status}`);
          return { ok: true };
        }
        let text = '';
        try {
          text = await res.text();
        } catch {
          text = '';
        }
        const detail = text === '' ? '' : `：${snippet(text, maxBodyChars)}`;
        log(`[deliver:webhook] ✗ ${envelope.kind} → ${safeUrl} HTTP ${res.status}${detail}`);
        return { ok: false, reason: `webhook 返回 HTTP ${res.status}${detail}` };
      } catch (error) {
        if (controller.signal.aborted) {
          return { ok: false, reason: `webhook 请求超时（>${timeoutMs}ms）` };
        }
        const message = error instanceof Error ? error.message : String(error);
        log(`[deliver:webhook] ✗ ${envelope.kind} → ${safeUrl} 请求异常：${message}`);
        return { ok: false, reason: `webhook 请求异常：${message}` };
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    },

    calls: () => calls,
    lastRequest: () => (last === null ? null : { ...last }),
  };
}
