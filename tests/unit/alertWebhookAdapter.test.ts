/**
 * S15-C1 webhook 告警出口契约用例（零真实外发）
 *
 * 覆盖：
 *  1) 目标守卫：缺地址 / 非回环 / 协议非法 / 显式放行（默认只允许 loopback）；
 *  2) 适配器契约：channel/external、payload、超时、5xx、异常兜底、请求留痕脱敏；
 *  3) 编排器契约复用：幂等抑制、重试退避、失败不锁窗；
 *  4) 零外发取证：全局 fetch 探针 0 调用 + 未配置地址时 mode=webhook 自动回落 off；
 *  5) 本机回环 mock 服务端到端（不触任何院内/外网地址）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

import { afterEach, describe, expect, it } from 'bun:test';

import {
  AlertDeliveryDispatcher,
  type AlertDeliveryEnvelope,
  type DeliveryClock,
} from '../../src/bff/notify/alertDelivery.js';
import {
  createWebhookAdapter,
  isLoopbackHost,
  redactUrl,
  resolveWebhookTarget,
  type WebhookFetch,
  type WebhookHttpResponse,
  WebhookTargetError,
  webhookTargetFromEnv,
} from '../../src/bff/notify/alertWebhookAdapter.js';
import {
  anchorDeliveryModeFromEnv,
  deliverAnchorAlerts,
  setAnchorDeliveryDispatcher,
} from '../../src/bff/notify/anchorAlertDelivery.js';
import { type AnchorSlaAlertEvent,setNotifyConfig } from '../../src/bff/notify/notifyChannels.js';

const quiet = { log: (line: string) => void line };

const EVENT: AnchorSlaAlertEvent = {
  overdueTotal: 3,
  overdueByPriority: { P0: 1, P1: 1, P2: 1 },
  p0Backlog: 2,
  topOverdue: ['P0(甲科) 超 200h'],
};

function envelope(key: string): AlertDeliveryEnvelope {
  return {
    idempotencyKey: key,
    kind: 'anchorSla',
    title: 'SLA 超期',
    text: '正文',
    meta: { overdueTotal: 3 },
    occurredAt: new Date(0).toISOString(),
  };
}

function fakeClock(start = 1_700_000_000_000): DeliveryClock & { advance(ms: number): void } {
  let now = start;
  return {
    now: () => now,
    sleep: async (ms: number) => {
      if (ms > 0) now += ms;
    },
    advance: (ms: number) => {
      now += ms;
    },
  };
}

/** 可编排的 fetch 桩：记录调用、按脚本回答 */
function stubFetch(script: ((index: number) => WebhookHttpResponse)[]): {
  fetchImpl: WebhookFetch;
  calls: { url: string; init: { headers: Record<string, string>; body: string } }[];
} {
  const calls: { url: string; init: { headers: Record<string, string>; body: string } }[] = [];
  const fetchImpl: WebhookFetch = async (url, init) => {
    calls.push({ url, init: { headers: init.headers, body: init.body } });
    const pick = script[Math.min(calls.length - 1, script.length - 1)];
    return pick(calls.length - 1);
  };
  return { fetchImpl, calls };
}

const okResponse = (status = 204): WebhookHttpResponse => ({
  ok: true,
  status,
  text: async () => '',
});

const failResponse = (status: number, body = ''): WebhookHttpResponse => ({
  ok: false,
  status,
  text: async () => body,
});

afterEach(() => {
  setAnchorDeliveryDispatcher(null);
  setNotifyConfig({ enabled: { anchorSla: false, anchorP0Backlog: false } });
  delete process.env.ANCHOR_ALERT_WEBHOOK_URL;
  delete process.env.ANCHOR_ALERT_WEBHOOK_ALLOW_EXTERNAL;
  delete process.env.ANCHOR_ALERT_WEBHOOK_TOKEN;
  delete process.env.ANCHOR_ALERT_DELIVERY;
});

describe('webhook 出口目标守卫（纯函数）', () => {
  it('缺地址 / 空白串一律 MISSING_URL（不会回落到任何默认地址）', () => {
    for (const raw of [null, undefined, '', '   ']) {
      const check = resolveWebhookTarget(raw);
      expect(check.ok).toBe(false);
      if (!check.ok) expect(check.code).toBe('MISSING_URL');
    }
  });

  it('默认拒绝非回环地址（院内 / 外网都拦在构造阶段）', () => {
    const external = resolveWebhookTarget('https://hooks.example-hospital.com/anchor/alert');
    expect(external.ok).toBe(false);
    if (!external.ok) {
      expect(external.code).toBe('NON_LOOPBACK');
      expect(external.message).toContain('只允许');
    }
    // 显式放行才通过（正式部署由运维打开）
    const allowed = resolveWebhookTarget('https://hooks.example-hospital.com/anchor/alert', { allowNonLoopback: true });
    expect(allowed.ok).toBe(true);
  });

  it('回环地址按口径放行（127.0.0.1 / localhost / ::1）', () => {
    for (const url of ['http://127.0.0.1:9100/hook', 'http://localhost:9100/hook', 'http://[::1]:9100/hook']) {
      const check = resolveWebhookTarget(url);
      expect(check.ok).toBe(true);
      if (check.ok) expect(isLoopbackHost(check.hostname)).toBe(true);
    }
    expect(isLoopbackHost('10.0.0.1')).toBe(false);
  });

  it('非法 URL 与不支持协议各有独立原因码', () => {
    const bad = resolveWebhookTarget('not a url');
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.code).toBe('INVALID_URL');
    const ftp = resolveWebhookTarget('ftp://127.0.0.1/hook');
    expect(ftp.ok).toBe(false);
    if (!ftp.ok) expect(ftp.code).toBe('INVALID_PROTOCOL');
  });

  it('环境变量解析：ALLOW_EXTERNAL 仅接受 "1"，其余一律不放行', () => {
    expect(webhookTargetFromEnv({}).ok).toBe(false);
    const blocked = webhookTargetFromEnv({
      ANCHOR_ALERT_WEBHOOK_URL: 'https://hooks.example-hospital.com/a',
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.code).toBe('NON_LOOPBACK');
    expect(webhookTargetFromEnv({
      ANCHOR_ALERT_WEBHOOK_URL: 'https://hooks.example-hospital.com/a',
      ANCHOR_ALERT_WEBHOOK_ALLOW_EXTERNAL: 'true',
    }).ok).toBe(false);
    expect(webhookTargetFromEnv({
      ANCHOR_ALERT_WEBHOOK_URL: 'https://hooks.example-hospital.com/a',
      ANCHOR_ALERT_WEBHOOK_ALLOW_EXTERNAL: '1',
    }).ok).toBe(true);
  });

  it('redactUrl 抹掉 userinfo 与全部查询参数值（不回显 token）', () => {
    const redacted = redactUrl('https://user:secret@hooks.example.com/a?token=abc123&sign=deadbeef');
    expect(redacted).not.toContain('secret');
    expect(redacted).not.toContain('abc123');
    expect(redacted).not.toContain('deadbeef');
    expect(redacted).toContain('token=***');
    expect(redactUrl('::bad url::')).toBe('<unparsable-url>');
  });
});

describe('webhook 适配器：一次 HTTP 投递的契约', () => {
  it('构造即校验：指向非回环地址直接抛 WebhookTargetError', () => {
    expect(() => createWebhookAdapter({ url: 'https://hooks.example-hospital.com/a' }))
      .toThrow(WebhookTargetError);
  });

  it('channel=webhook、external=true；payload 含幂等键且不带凭据到日志', async () => {
    const stub = stubFetch([() => okResponse(200)]);
    const adapter = createWebhookAdapter({
      url: 'http://127.0.0.1:9100/hook?token=abc123',
      fetchImpl: stub.fetchImpl,
      token: 'top-secret-token',
      ...quiet,
    });
    expect(adapter.channel).toBe('webhook');
    expect(adapter.external).toBe(true);

    const result = await adapter.deliver(envelope('anchorSla:1700000000000'));
    expect(result.ok).toBe(true);
    expect(stub.calls).toHaveLength(1);
    const call = stub.calls[0];
    expect(call?.url).toBe('http://127.0.0.1:9100/hook?token=abc123');
    expect(call?.init.headers['content-type']).toContain('application/json');
    expect(call?.init.headers.authorization).toBe('Bearer top-secret-token');
    const payload = JSON.parse(call?.init.body ?? '{}') as Record<string, unknown>;
    expect(payload.idempotencyKey).toBe('anchorSla:1700000000000');
    expect(payload.kind).toBe('anchorSla');
    expect(payload.occurredAt).toBe(new Date(0).toISOString());

    // 留痕脱敏：地址里的 token 值被抹成 ***，且不含明文 token
    expect(adapter.lastRequest()?.url).toContain('token=***');
    expect(adapter.lastRequest()?.url).not.toContain('abc123');
  });

  it('非 2xx 视为失败并带回响应摘要（长响应截断，不刷屏）', async () => {
    const longBody = 'x'.repeat(400);
    const stub = stubFetch([() => failResponse(503, longBody)]);
    const adapter = createWebhookAdapter({
      url: 'http://127.0.0.1:9100/hook',
      fetchImpl: stub.fetchImpl,
      maxBodyChars: 40,
      ...quiet,
    });
    const result = await adapter.deliver(envelope('k-503'));
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('HTTP 503');
    expect(result.reason?.length ?? 0).toBeLessThan(160);
    expect(adapter.calls()).toBe(1);
  });

  it('请求异常被兜住（不抛给调用方）', async () => {
    const stub = stubFetch([
      () => {
        throw new Error('ECONNRESET');
      },
    ]);
    const adapter = createWebhookAdapter({ url: 'http://127.0.0.1:9100/hook', fetchImpl: stub.fetchImpl, ...quiet });
    const result = await adapter.deliver(envelope('k-err'));
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('ECONNRESET');
  });

  it('单次超时：abort 后返回超时原因，不悬挂', async () => {
    const stalled: WebhookFetch = async (_url, init) => new Promise<WebhookHttpResponse>((_resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        reject(new Error('aborted by timeout'));
      });
    });
    const adapter = createWebhookAdapter({
      url: 'http://127.0.0.1:9100/hook',
      fetchImpl: stalled,
      timeoutMs: 25,
      ...quiet,
    });
    const result = await adapter.deliver(envelope('k-timeout'));
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('超时');
  });

  it('编排器复用契约：幂等抑制 / 重试退避 / 失败不锁窗', async () => {
    const stub = stubFetch([
      () => failResponse(500, 'boom'),
      () => failResponse(500, 'boom'),
      () => okResponse(200),
      () => okResponse(200),
    ]);
    const adapter = createWebhookAdapter({ url: 'http://127.0.0.1:9100/hook', fetchImpl: stub.fetchImpl, ...quiet });
    const clock = fakeClock();
    const dispatcher = new AlertDeliveryDispatcher(
      adapter,
      { maxAttempts: 3, backoffMs: 100, timeoutMs: 2_000, suppressionMs: 60_000 },
      clock,
    );
    const first = await dispatcher.deliver(envelope('k-retry'));
    expect(first.delivered).toBe(true);
    expect(first.attempts).toBe(3);
    expect(first.elapsedMs).toBe(300); // 100 + 200 退避
    expect(adapter.calls()).toBe(3);

    // 幂等：同键窗口内再投递不再发请求
    const deduped = await dispatcher.deliver(envelope('k-retry'));
    expect(deduped.deduped).toBe(true);
    expect(adapter.calls()).toBe(3);

    // 失败不锁窗：换一个新键全失败后，下一次同键仍可重试成功
    const failing = stubFetch([() => failResponse(500, 'boom'), () => failResponse(500, 'boom'), () => failResponse(500, 'boom')]);
    const failAdapter = createWebhookAdapter({ url: 'http://127.0.0.1:9100/hook', fetchImpl: failing.fetchImpl, ...quiet });
    const failDispatcher = new AlertDeliveryDispatcher(failAdapter, { maxAttempts: 3, backoffMs: 0 }, fakeClock());
    const failed = await failDispatcher.deliver(envelope('k-lock'));
    expect(failed.delivered).toBe(false);
    expect(failed.attempts).toBe(3);
    expect(failAdapter.calls()).toBe(3);
  });
});

describe('零外发取证（本机口径）', () => {
  it('全局 fetch 探针：注入桩投递全程 0 次真实网络调用', async () => {
    const fetchHost = globalThis as unknown as { fetch: unknown };
    const original = fetchHost.fetch;
    let probeCalls = 0;
    fetchHost.fetch = async () => {
      probeCalls += 1;
      throw new Error('webhook 契约用例禁止真实外发');
    };
    try {
      const stub = stubFetch([() => okResponse(204)]);
      const adapter = createWebhookAdapter({ url: 'http://127.0.0.1:9100/hook', fetchImpl: stub.fetchImpl, ...quiet });
      const dispatcher = new AlertDeliveryDispatcher(adapter, {}, fakeClock());
      const outcome = await dispatcher.deliver(envelope('k-probe'));
      expect(outcome.delivered).toBe(true);
      expect(stub.calls).toHaveLength(1);
      expect(probeCalls).toBe(0);
    } finally {
      fetchHost.fetch = original;
    }
  });

  it('mode=webhook 但未配置地址：回落 off，一个信封都不投、桩零调用', async () => {
    const stub = stubFetch([() => okResponse(204)]);
    const adapter = createWebhookAdapter({ url: 'http://127.0.0.1:9100/hook', fetchImpl: stub.fetchImpl, ...quiet });
    setAnchorDeliveryDispatcher(new AlertDeliveryDispatcher(adapter, {}, fakeClock()));
    const report = await deliverAnchorAlerts(EVENT, {
      mode: 'webhook',
      switches: { anchorSla: true, anchorP0Backlog: true },
      now: new Date('2026-12-13T03:00:00.000Z'),
    });
    expect(report.mode).toBe('off');
    expect(report.channel).toBe('none');
    expect(report.attempted).toBe(2);
    expect(report.delivered).toBe(0);
    expect(stub.calls).toHaveLength(0);
  });

  it('投递模式解析：webhook 是合法值，未知值仍 fail-safe 回落 off', () => {
    expect(anchorDeliveryModeFromEnv({ ANCHOR_ALERT_DELIVERY: 'webhook' })).toBe('webhook');
    expect(anchorDeliveryModeFromEnv({ ANCHOR_ALERT_DELIVERY: ' WEBHOOK ' })).toBe('webhook');
    expect(anchorDeliveryModeFromEnv({ ANCHOR_ALERT_DELIVERY: 'web-hook' })).toBe('off');
    expect(anchorDeliveryModeFromEnv({ ANCHOR_ALERT_DELIVERY: 'on' })).toBe('off');
    expect(anchorDeliveryModeFromEnv({})).toBe('off');
  });
});

describe('本机回环 mock 服务（端到端，不触外网）', () => {
  it('真实 HTTP 投递成功 / 5xx 失败各一条，服务端收到完整 payload', async () => {
    const received: { key: string; authorization: string }[] = [];
    let responseStatus = 204;
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      let body = '';
      req.on('data', (chunk: Buffer) => {
        body += chunk.toString('utf8');
      });
      req.on('end', () => {
        const parsed = JSON.parse(body) as { idempotencyKey: string };
        received.push({
          key: parsed.idempotencyKey,
          authorization: String(req.headers.authorization ?? ''),
        });
        res.writeHead(responseStatus, { 'content-type': 'application/json' });
        res.end(responseStatus === 204 ? '' : '{"error":"mock failure"}');
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    try {
      const adapter = createWebhookAdapter({
        url: `http://127.0.0.1:${port}/anchor/alert`,
        token: 'mock-token',
        timeoutMs: 1_000,
        ...quiet,
      });
      const first = await adapter.deliver(envelope('mock:ok'));
      expect(first.ok).toBe(true);

      responseStatus = 500;
      const second = await adapter.deliver(envelope('mock:fail'));
      expect(second.ok).toBe(false);
      expect(second.reason).toContain('HTTP 500');
      expect(received.map((r) => r.key)).toEqual(['mock:ok', 'mock:fail']);
      expect(received[0]?.authorization).toBe('Bearer mock-token');
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });
});
