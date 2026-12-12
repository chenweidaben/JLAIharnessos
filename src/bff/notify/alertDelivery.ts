/**
 * 健澜AI原生医院操作系统OS - 告警投递适配器（可插拔出口 / 默认关闭）
 *
 * 现状与目标：
 *  - 现状（S11/S12）：SLA 超期与 P0 积压事件在 `/alerts/scan` 里由 `notifyChannels` 打印，
 *    渠道写死为企业微信/钉钉 webhook 骨架，既无法单独开关，也无法做幂等/重试/超时治理。
 *  - 目标（S14）：把「投递」抽成适配器接口 + 策略编排器（重试 / 超时 / 幂等 / 重复抑制），
 *    本机只挂 `dry-run` 实现（仅打印与内存留痕，绝不发起网络请求、绝不向院内发通知）。
 *
 * 设计要点：
 *  - **默认关闭**：`ANCHOR_ALERT_DELIVERY` 未设置时模式为 `off`，编排器不产生任何外发；
 *  - **幂等键由调用方给**：同一 `idempotencyKey` 在抑制窗口内只投递一次（重复扫描不刷屏）；
 *  - **失败重试**：指数退避，重试耗尽后返回 `delivered:false` + 最后一次失败原因；
 *  - **超时**：单次投递超过 `timeoutMs` 视为该次失败（不阻塞扫描请求）；
 *  - **可插拔**：生产实现（HTTP / 消息队列）只需实现 `AlertDeliveryAdapter`，无需改路由。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

/** 告警投递事件类型（当前接的是证据锚定缺口队列的两类事件） */
export type AlertDeliveryKind = 'anchorSla' | 'anchorP0Backlog' | 'generic';

/** 一条待投递告警（与具体渠道无关） */
export interface AlertDeliveryEnvelope {
  /** 幂等键：同一键在抑制窗口内只投递一次 */
  idempotencyKey: string;
  /** 事件类型 */
  kind: AlertDeliveryKind;
  /** 标题 */
  title: string;
  /** 正文（纯文本，不含患者标识符） */
  text: string;
  /** 结构化扩展字段（不含凭据、不含患者标识） */
  meta?: Record<string, unknown>;
  /** 事件产生时间（ISO） */
  occurredAt: string;
}

/** 适配器单次投递结果 */
export interface AlertDeliveryAttemptResult {
  ok: boolean;
  /** 失败原因（ok=false 时给出，便于日志与告警治理） */
  reason?: string;
}

/** 投递适配器接口：真实渠道（HTTP webhook / MQ）与 dry-run 实现都实现它 */
export interface AlertDeliveryAdapter {
  /** 渠道名（日志与报表用，如 `dry-run` / `wechat-webhook`） */
  readonly channel: string;
  /** 是否真实外发（dry-run 为 false，用于门禁断言「本机不外发」） */
  readonly external: boolean;
  /** 投递一次；实现方自行保证不抛异常（编排器也会兜住） */
  deliver(envelope: AlertDeliveryEnvelope): Promise<AlertDeliveryAttemptResult>;
}

/** 编排策略 */
export interface AlertDeliveryPolicy {
  /** 最大尝试次数（含首次），>=1 */
  maxAttempts: number;
  /** 重试退避基数（毫秒），第 n 次重试等待 base * 2^(n-1) */
  backoffMs: number;
  /** 单次投递超时（毫秒），<=0 表示不设超时 */
  timeoutMs: number;
  /** 同一幂等键的重复抑制窗口（毫秒） */
  suppressionMs: number;
}

/** 默认策略：3 次尝试、50ms 退避、2s 超时、30 分钟抑制窗口 */
export const DEFAULT_DELIVERY_POLICY: AlertDeliveryPolicy = {
  maxAttempts: 3,
  backoffMs: 50,
  timeoutMs: 2_000,
  suppressionMs: 30 * 60 * 1_000,
};

/** 单条投递的最终结果 */
export interface AlertDeliveryOutcome {
  channel: string;
  kind: AlertDeliveryKind;
  idempotencyKey: string;
  /** 是否成功投递到渠道 */
  delivered: boolean;
  /** 是否被重复抑制（同键窗口内已投递过） */
  deduped: boolean;
  /** 实际尝试次数（被抑制时为 0） */
  attempts: number;
  /** 总耗时（毫秒，含退避与超时等待） */
  elapsedMs: number;
  /** 最终失败原因 */
  reason?: string;
}

/** 适配器自身的传输层留痕（webhook 等真实出口提供；dry-run 为 null） */
export interface AlertDeliveryTransportStats {
  /** 实际发起次数（含失败），用于断言熔断后不再发请求 */
  calls: number;
  /** 最近一次请求的脱敏留痕（结构由适配器定义，绝不回显 token / 正文） */
  lastRequest: unknown;
}

/** 可注入时钟与睡眠，便于单测零等待 */
export interface DeliveryClock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

const REAL_CLOCK: DeliveryClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise<void>((resolve) => {
    setTimeout(resolve, Math.max(0, ms));
  }),
};

function normalizePolicy(policy: Partial<AlertDeliveryPolicy> | undefined): AlertDeliveryPolicy {
  const merged = { ...DEFAULT_DELIVERY_POLICY, ...(policy ?? {}) };
  return {
    maxAttempts: Math.max(1, Math.floor(merged.maxAttempts)),
    backoffMs: Math.max(0, Math.floor(merged.backoffMs)),
    timeoutMs: Math.max(0, Math.floor(merged.timeoutMs)),
    suppressionMs: Math.max(0, Math.floor(merged.suppressionMs)),
  };
}

/** 把一次投递包进超时控制（超时视为该次失败，不会悬挂扫描请求） */
async function withTimeout<T>(
  task: () => Promise<T>,
  timeoutMs: number,
  _clock: DeliveryClock,
): Promise<{ ok: true; value: T } | { ok: false; reason: string }> {
  if (timeoutMs <= 0) {
    return { ok: true, value: await task() };
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<{ __timeout: true }>((resolve) => {
    timer = setTimeout(() => resolve({ __timeout: true }), timeoutMs);
  });
  const raced = await Promise.race([
    task().then((value) => ({ value })),
    timeout,
  ]);
  if (timer) clearTimeout(timer);
  if ('__timeout' in raced) {
    return { ok: false, reason: `投递超时（>${timeoutMs}ms）` };
  }
  return { ok: true, value: raced.value };
}

/**
 * 投递编排器：幂等抑制 + 重试 + 超时 + 结果留痕。
 *
 * 说明：抑制窗口按幂等键记录「最近一次成功投递时刻」；失败不写入抑制表，
 * 因此下一轮扫描仍会重试（避免一次失败把 30 分钟窗口锁死）。
 */
export class AlertDeliveryDispatcher {
  private readonly adapter: AlertDeliveryAdapter;
  private readonly policy: AlertDeliveryPolicy;
  private readonly clock: DeliveryClock;
  /** 幂等键 → 最近成功投递时刻（毫秒） */
  private readonly deliveredAt = new Map<string, number>();
  /** 最近投递结果（内存留痕，供看板/排障读取，最多 100 条） */
  private readonly history: AlertDeliveryOutcome[] = [];

  constructor(
    adapter: AlertDeliveryAdapter,
    policy?: Partial<AlertDeliveryPolicy>,
    clock: DeliveryClock = REAL_CLOCK,
  ) {
    this.adapter = adapter;
    this.policy = normalizePolicy(policy);
    this.clock = clock;
  }

  /** 当前策略（副本） */
  getPolicy(): AlertDeliveryPolicy {
    return { ...this.policy };
  }

  /** 渠道名 */
  get channel(): string {
    return this.adapter.channel;
  }

  /** 是否真实外发（dry-run=false 的适配器恒为 false） */
  get external(): boolean {
    return this.adapter.external;
  }

  /** 最近投递记录（副本） */
  recent(): AlertDeliveryOutcome[] {
    return [...this.history];
  }

  /**
   * 传输层留痕（适配器可选实现 `calls()/lastRequest()`；未实现时为 null）。
   *
   * 用途（S16-C1）：把「实际发了几次请求、最近一次发往哪里（脱敏）、字节数、时间」
   * 暴露给 `/alerts/scan` 的 delivery 报告，运维不必翻日志就能确认是否真的外发。
   */
  transportSnapshot(): AlertDeliveryTransportStats | null {
    const adapter = this.adapter as unknown as {
      calls?: () => number;
      lastRequest?: () => unknown;
    };
    if (typeof adapter.calls !== 'function') return null;
    return {
      calls: adapter.calls(),
      lastRequest: typeof adapter.lastRequest === 'function' ? adapter.lastRequest() : null,
    };
  }

  /** 判断某幂等键是否仍在抑制窗口内（不修改状态，便于门禁断言） */
  isSuppressed(key: string): boolean {
    const at = this.deliveredAt.get(key);
    if (at === undefined) return false;
    return this.clock.now() - at < this.policy.suppressionMs;
  }

  /** 投递一条告警 */
  async deliver(envelope: AlertDeliveryEnvelope): Promise<AlertDeliveryOutcome> {
    const startedAt = this.clock.now();
    const base: Omit<AlertDeliveryOutcome, 'delivered' | 'deduped' | 'attempts' | 'elapsedMs'> = {
      channel: this.adapter.channel,
      kind: envelope.kind,
      idempotencyKey: envelope.idempotencyKey,
    };

    if (this.policy.suppressionMs > 0 && this.isSuppressed(envelope.idempotencyKey)) {
      const outcome: AlertDeliveryOutcome = {
        ...base,
        delivered: false,
        deduped: true,
        attempts: 0,
        elapsedMs: 0,
        reason: '重复抑制：同幂等键已在抑制窗口内投递过',
      };
      this.record(outcome);
      return outcome;
    }

    let attempts = 0;
    let lastReason = '';
    while (attempts < this.policy.maxAttempts) {
      attempts += 1;
      if (attempts > 1 && this.policy.backoffMs > 0) {
        await this.clock.sleep(this.policy.backoffMs * 2 ** (attempts - 2));
      }
      let result: AlertDeliveryAttemptResult;
      try {
        const raced = await withTimeout(
          () => Promise.resolve(this.adapter.deliver(envelope)),
          this.policy.timeoutMs,
          this.clock,
        );
        if (!raced.ok) {
          result = { ok: false, reason: raced.reason };
        } else {
          result = raced.value;
        }
      } catch (error) {
        result = {
          ok: false,
          reason: error instanceof Error ? error.message : String(error),
        };
      }
      if (result.ok) {
        this.deliveredAt.set(envelope.idempotencyKey, this.clock.now());
        const outcome: AlertDeliveryOutcome = {
          ...base,
          delivered: true,
          deduped: false,
          attempts,
          elapsedMs: this.clock.now() - startedAt,
        };
        this.record(outcome);
        return outcome;
      }
      lastReason = result.reason ?? '未知失败';
    }

    const failed: AlertDeliveryOutcome = {
      ...base,
      delivered: false,
      deduped: false,
      attempts,
      elapsedMs: this.clock.now() - startedAt,
      reason: `重试耗尽（${attempts} 次）：${lastReason}`,
    };
    this.record(failed);
    return failed;
  }

  /** 清空抑制表与历史（测试与运维排障用） */
  reset(): void {
    this.deliveredAt.clear();
    this.history.length = 0;
  }

  private record(outcome: AlertDeliveryOutcome): void {
    this.history.push(outcome);
    if (this.history.length > 100) this.history.splice(0, this.history.length - 100);
  }
}

/** dry-run 适配器构造参数（仅测试/演练用，默认全 0） */
export interface DryRunAdapterOptions {
  /** 每次投递的模拟耗时（毫秒），用于超时用例 */
  latencyMs?: number;
  /** 前 n 次投递模拟失败，用于重试用例 */
  failFirst?: number;
  /** 失败原因文案 */
  failReason?: string;
  /** 内存留痕上限 */
  historyLimit?: number;
  /** 打印钩子（默认 console.info），便于单测静音 */
  log?: (line: string) => void;
}

/** dry-run 适配器：只打印与内存留痕，**绝不发起任何网络请求**（external=false） */
export interface DryRunAdapter extends AlertDeliveryAdapter {
  /** 已「投递」过的信封（dry-run 留痕） */
  records(): AlertDeliveryEnvelope[];
  /** 实际调用次数（含失败尝试），用于断言重试行为 */
  calls(): number;
}

/**
 * 创建 dry-run 适配器。
 *
 * 关键约束：不使用 fetch / http / 任何 socket，只做内存与日志，符合「本机不外发」。
 */
export function createDryRunAdapter(options: DryRunAdapterOptions = {}): DryRunAdapter {
  const latencyMs = Math.max(0, Math.floor(options.latencyMs ?? 0));
  const failFirst = Math.max(0, Math.floor(options.failFirst ?? 0));
  const historyLimit = Math.max(1, Math.floor(options.historyLimit ?? 50));
  const log = options.log ?? ((line: string) => console.info(line));
  const stored: AlertDeliveryEnvelope[] = [];
  let calls = 0;

  return {
    channel: 'dry-run',
    external: false,
    async deliver(envelope: AlertDeliveryEnvelope): Promise<AlertDeliveryAttemptResult> {
      calls += 1;
      if (latencyMs > 0) {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, latencyMs);
        });
      }
      if (calls <= failFirst) {
        return { ok: false, reason: options.failReason ?? `dry-run 模拟失败（第 ${calls} 次）` };
      }
      stored.push(envelope);
      if (stored.length > historyLimit) stored.splice(0, stored.length - historyLimit);
      log(`[deliver:dry-run] ${envelope.kind} key=${envelope.idempotencyKey} title=${envelope.title}`);
      return { ok: true };
    },
    records: () => [...stored],
    calls: () => calls,
  };
}
