/**
 * 健澜AI原生医院操作系统OS - 证据锚定缺口队列告警 → 投递适配器接线
 *
 * 职责边界：
 *  - `notifyChannels` 保留为「院内既有渠道骨架」（危急值/审批/随访 + 配置页联调）；
 *  - 本模块只负责把 `/alerts/scan` 产出的两类事件（SLA 超期 / P0 积压）转成
 *    `AlertDeliveryEnvelope`，交给可插拔的 `AlertDeliveryDispatcher`；
 *  - **默认关闭**：`ANCHOR_ALERT_DELIVERY` 未设置（或为 `off`）时一键不外发，
 *    与 `notifyConfig.enabled.anchorSla / anchorP0Backlog`（默认 false）形成双保险；
 *  - 本机唯一实现是 dry-run（只打印与内存留痕），不向院内发任何通知。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import {
  AlertDeliveryDispatcher,
  type AlertDeliveryEnvelope,
  type AlertDeliveryKind,
  type AlertDeliveryOutcome,
  createDryRunAdapter,
  DEFAULT_DELIVERY_POLICY,
} from './alertDelivery.js';
import {
  createWebhookAdapter,
  WebhookTargetError,
  webhookTargetFromEnv,
} from './alertWebhookAdapter.js';
import { type AnchorSlaAlertEvent,getNotifyConfig } from './notifyChannels.js';

/**
 * 投递模式：
 *  - `off`（默认）：绝不外发；
 *  - `dry-run`：只打印与内存留痕，零网络；
 *  - `webhook`：真实 HTTP 出口（地址必须经 `resolveWebhookTarget` 校验，默认只允许回环）。
 */
export type AnchorDeliveryMode = 'off' | 'dry-run' | 'webhook';

/**
 * 从环境变量读取「声明」的投递模式（未知值一律按 off 处理，fail-safe）。
 *
 * 注意：`webhook` 只是**声明**；真正投递前还要过 `webhookTargetFromEnv()` 的目标校验
 * （缺地址 / 指向非回环地址 → 回落 off，见 `deliverAnchorAlerts`）。
 */
export function anchorDeliveryModeFromEnv(env: NodeJS.ProcessEnv = process.env): AnchorDeliveryMode {
  const raw = (env.ANCHOR_ALERT_DELIVERY ?? '').trim().toLowerCase();
  if (raw === 'dry-run' || raw === 'dryrun') return 'dry-run';
  if (raw === 'webhook') return 'webhook';
  return 'off';
}

/** 单个事件是否被运营开关放行（默认 false，不擅自外发） */
export function anchorDeliverySwitches(): { anchorSla: boolean; anchorP0Backlog: boolean } {
  const cfg = getNotifyConfig().enabled;
  return { anchorSla: cfg.anchorSla, anchorP0Backlog: cfg.anchorP0Backlog };
}

/** 幂等桶起点：按抑制窗口对齐，保证「同窗口内重复扫描」命中同一个键 */
export function deliveryBucketStart(nowMs: number, suppressionMs: number): number {
  if (suppressionMs <= 0) return nowMs;
  return Math.floor(nowMs / suppressionMs) * suppressionMs;
}

/** 组装信封时的上下文 */
export interface AnchorDeliveryContext {
  now: Date;
  /** 抑制窗口（毫秒），用于推导幂等键桶 */
  suppressionMs?: number;
}

function envelopeFor(
  kind: AlertDeliveryKind,
  title: string,
  text: string,
  ev: AnchorSlaAlertEvent,
  ctx: AnchorDeliveryContext,
): AlertDeliveryEnvelope {
  const suppressionMs = ctx.suppressionMs ?? DEFAULT_DELIVERY_POLICY.suppressionMs;
  const bucket = deliveryBucketStart(ctx.now.getTime(), suppressionMs);
  return {
    idempotencyKey: `${kind}:${bucket}`,
    kind,
    title,
    text,
    meta: {
      overdueTotal: ev.overdueTotal,
      overdueByPriority: ev.overdueByPriority,
      p0Backlog: ev.p0Backlog,
      bucketAt: new Date(bucket).toISOString(),
    },
    occurredAt: ctx.now.toISOString(),
  };
}

/**
 * 组装待投递信封（纯函数，不投递、不读状态；便于单测断言键与文案）。
 * 仅当对应运营开关打开时才产出信封；两类事件互不牵连。
 */
export function buildAnchorDeliveryEnvelopes(
  ev: AnchorSlaAlertEvent,
  ctx: AnchorDeliveryContext,
  switches: { anchorSla: boolean; anchorP0Backlog: boolean } = anchorDeliverySwitches(),
): AlertDeliveryEnvelope[] {
  const envelopes: AlertDeliveryEnvelope[] = [];
  if (switches.anchorSla && ev.overdueTotal > 0) {
    envelopes.push(envelopeFor(
      'anchorSla',
      '【证据锚定缺口复核 SLA 超期】',
      `超期合计：${ev.overdueTotal} 条\n`
        + `分级：P0 ${ev.overdueByPriority.P0} / P1 ${ev.overdueByPriority.P1} / P2 ${ev.overdueByPriority.P2}\n`
        + (ev.topOverdue.length > 0 ? `${ev.topOverdue.join('\n')}\n` : '')
        + '请登录复核队列看板分派处理。',
      ev,
      ctx,
    ));
  }
  if (switches.anchorP0Backlog && ev.p0Backlog > 0) {
    envelopes.push(envelopeFor(
      'anchorP0Backlog',
      '【证据锚定缺口 P0 积压】',
      `P0 未关闭积压：${ev.p0Backlog} 条\n其中 SLA 超期：${ev.overdueByPriority.P0} 条\n请优先安排核查与补证据。`,
      ev,
      ctx,
    ));
  }
  return envelopes;
}

/** 一次扫描的投递汇总（回给路由，便于响应字段与排障） */
export interface AnchorAlertDeliveryReport {
  mode: AnchorDeliveryMode;
  /** 实际渠道名（off 时为 none；dry-run / webhook 取编排器渠道） */
  channel: string;
  /** 运营开关放行的信封数 */
  attempted: number;
  delivered: number;
  deduped: number;
  failed: number;
  outcomes: AlertDeliveryOutcome[];
}

let override: AlertDeliveryDispatcher | null = null;
const dispatcherCache = new Map<Exclude<AnchorDeliveryMode, 'off'>, AlertDeliveryDispatcher>();

function realClock(): {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
} {
  return {
    now: () => Date.now(),
    sleep: async (ms: number) => {
      if (ms <= 0) return;
      await new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      });
    },
  };
}

/**
 * 取（并惰性创建）进程级编排器。
 *
 *  - 不传 mode（或 off）时固定 dry-run 适配器：本机默认路径绝不外发；
 *  - `webhook` 才构造真实出口，且地址若未通过校验会抛 `WebhookTargetError`
 *    （`deliverAnchorAlerts` 会先校验并回落 off，不会把异常抛给扫描请求）。
 */
export function getAnchorDeliveryDispatcher(mode: Exclude<AnchorDeliveryMode, 'off'> = 'dry-run'): AlertDeliveryDispatcher {
  if (override !== null) return override;
  const cached = dispatcherCache.get(mode);
  if (cached) return cached;
  let dispatcher: AlertDeliveryDispatcher;
  if (mode === 'webhook') {
    const target = webhookTargetFromEnv();
    if (!target.ok) throw new WebhookTargetError(target.code, target.message);
    dispatcher = new AlertDeliveryDispatcher(
      createWebhookAdapter({
        url: target.url,
        token: process.env.ANCHOR_ALERT_WEBHOOK_TOKEN ?? null,
        allowNonLoopback: true, // 目标已在上面按 env 规则校验过（仅 ALLOW_EXTERNAL=1 才会到这里）
      }),
      undefined,
      realClock(),
    );
  } else {
    dispatcher = new AlertDeliveryDispatcher(createDryRunAdapter(), undefined, realClock());
  }
  dispatcherCache.set(mode, dispatcher);
  return dispatcher;
}

/** 仅测试/演练用：替换进程级编排器（传 null 清空覆盖与缓存） */
export function setAnchorDeliveryDispatcher(dispatcher: AlertDeliveryDispatcher | null): void {
  override = dispatcher;
  if (dispatcher === null) dispatcherCache.clear();
}

/**
 * 投递一次扫描的两类告警。
 *
 * 默认（`ANCHOR_ALERT_DELIVERY` 未设置 / off / 运营开关关闭）不产生任何外发，只打一行跳过日志；
 * 模式为 dry-run 且开关打开时走 dry-run 适配器（打印 + 内存留痕）；
 * 模式为 webhook 时先校验出口目标——缺地址或指向非回环地址即**回落 off**（绝不把异常抛给扫描请求），
 * 只有显式 `ANCHOR_ALERT_WEBHOOK_ALLOW_EXTERNAL=1` 指向真实渠道才会真正 POST。
 */
export async function deliverAnchorAlerts(
  ev: AnchorSlaAlertEvent,
  options: { now?: Date; mode?: AnchorDeliveryMode; switches?: { anchorSla: boolean; anchorP0Backlog: boolean } } = {},
): Promise<AnchorAlertDeliveryReport> {
  const declared = options.mode ?? anchorDeliveryModeFromEnv();
  const switches = options.switches ?? anchorDeliverySwitches();
  let mode: AnchorDeliveryMode = declared;
  if (declared === 'webhook') {
    const target = webhookTargetFromEnv();
    if (!target.ok) {
      console.warn(`[deliver:anchor] webhook 出口未就绪（${target.code}）：${target.message}，本次按 off 处理`);
      mode = 'off';
    }
  }
  const dispatcher = getAnchorDeliveryDispatcher(mode === 'webhook' ? 'webhook' : 'dry-run');
  const ctx: AnchorDeliveryContext = {
    now: options.now ?? new Date(),
    suppressionMs: dispatcher.getPolicy().suppressionMs,
  };

  const envelopes = buildAnchorDeliveryEnvelopes(ev, ctx, switches);
  if (mode === 'off' || envelopes.length === 0) {
    console.info(
      `[deliver:anchor] 开关关闭（mode=${mode}，anchorSla=${switches.anchorSla}，`
      + `anchorP0Backlog=${switches.anchorP0Backlog}），跳过 ${envelopes.length}`,
    );
    return { mode, channel: 'none', attempted: envelopes.length, delivered: 0, deduped: 0, failed: 0, outcomes: [] };
  }

  const outcomes: AlertDeliveryOutcome[] = [];
  for (const envelope of envelopes) {
    outcomes.push(await dispatcher.deliver(envelope));
  }
  return {
    mode,
    channel: dispatcher.channel,
    attempted: envelopes.length,
    delivered: outcomes.filter((o) => o.delivered).length,
    deduped: outcomes.filter((o) => o.deduped).length,
    failed: outcomes.filter((o) => !o.delivered && !o.deduped).length,
    outcomes,
  };
}
