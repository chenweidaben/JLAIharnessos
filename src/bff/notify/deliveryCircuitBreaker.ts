/**
 * 健澜AI原生医院操作系统OS - 告警投递「连续失败熔断」器
 *
 * 背景（S16-C1）：webhook 出口一旦指向一个持续 5xx / 连不通的地址，每一次 `/alerts/scan`
 * 都会按 3 次重试 × 2s 超时把扫描请求拖慢，并且日志被同一个失败刷屏。需要：
 *  1) **连续失败 N 次自动回落 off**：熔断打开后不再发起投递（扫描报告里明确标注回落原因）；
 *  2) **一次性告警只报一次**：熔断「跳闸」这个状态迁移只上报一次，后续被阻断的扫描不重复告警；
 *  3) **失败计数可复位**：任意一次成功投递即清零并解除熔断（不粘死）；另有冷却期半开与人工 reset。
 *
 * 边界：
 *  - 纯内存状态机，不读环境变量、不碰数据库、不发网络，因此可零依赖单测；
 *  - 只对「真实外发渠道」有意义（dry-run 不会失败）；是否启用由编排层决定（默认阈值 3）；
 *  - 时钟可注入，测试零等待。
 *
 * 进程重启语义（S18-C3，明确取舍而非隐式行为）：
 *
 *  1) **重启即清零**：`failures / trippedAtMs / alertsEmitted / lastFailureAtMs / lastSuccessAtMs`
 *     全部是实例字段，进程退出即丢弃；新进程从「未熔断、0 次失败、0 次告警」开始，
 *     `snapshot().cooldownRemainingMs` 也必然为 0（不存在跨重启的冷却窗口）。
 *  2) **不做持久化**（与 `/metrics/live` 的 delivery 近窗数据同一口径），理由三条：
 *     a. 熔断保护的是「单进程内的出口带宽与日志噪声」——重启后第一轮 `/alerts/scan`
 *        会重新真实探测出口，陈旧状态没有参考价值；
 *     b. 持久化会把「陈旧跳闸」跨重启粘住：出口已修好但库里还写着 tripped，
 *        运维必须先手工复位才能恢复投递，属于把故障放大；
 *     c. 本轮硬约束是院内库零写入 + 审计链未授权，任何新的持久化面都不可引入。
 *  3) **一次性告警的口径**：`alertsEmitted` 按「跳闸事件」计数，同一跳闸事件期间
 *     后续失败轮只累加 `failures` 而不重复告警（`recordFailure` 返回 false）；
 *     冷却半开后再失败 → 重新跳闸，属于**新的一次跳闸事件**，计数 +1 并再次告警，
 *     这不是「重复发同一条」，而是新事件。重启后计数从 0 重算，同理。
 *  4) 观测侧：重启后 `/metrics/delivery` 返回 503（`reason='no-scans-yet'`）、
 *     `/metrics/live` 的 delivery 段 `available=false / window=null`，前端不补零、不推算。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

/** 默认熔断阈值：连续 3 次「整轮投递全失败」即跳闸 */
export const DEFAULT_BREAKER_THRESHOLD = 3;

/** 默认冷却时长：跳闸 5 分钟后半开，允许一次试探性投递（失败立即重新跳闸） */
export const DEFAULT_BREAKER_COOLDOWN_MS = 5 * 60 * 1_000;

export interface DeliveryCircuitBreakerOptions {
  /** 连续失败阈值（>=1） */
  threshold?: number;
  /** 冷却时长（毫秒，>=0；0 表示只能人工复位） */
  cooldownMs?: number;
  /** 注入时钟（毫秒），测试用 */
  now?: () => number;
  /** 日志钩子（默认 console.warn，仅用于跳闸/半开两条状态迁移） */
  log?: (line: string) => void;
}

/** 熔断状态快照（回给 `/alerts/scan` 的 delivery 报告，便于排障） */
export interface DeliveryBreakerSnapshot {
  threshold: number;
  cooldownMs: number;
  /** 当前连续失败轮数（成功后清零） */
  consecutiveFailures: number;
  /** 是否处于熔断（阻断投递）状态 */
  tripped: boolean;
  /** 跳闸时刻（ISO）；未跳闸为 null */
  trippedAt: string | null;
  /** 距离半开还剩多少毫秒；未跳闸或已到期为 0 */
  cooldownRemainingMs: number;
  /** 已发出的一次性熔断告警次数（正常恒为 0 或 1，复位后可再次累计） */
  alertsEmitted: number;
  lastFailureAt: string | null;
  lastSuccessAt: string | null;
}

/**
 * 连续失败熔断器。
 *
 * 语义要点：
 *  - `recordFailure()` 在「刚好达到阈值」的那一次返回 `true`（状态迁移），调用方据此只发一次告警；
 *  - 已熔断期间继续失败返回 `false`（不重复告警），但计数继续累加（用于观测失败总量）；
 *  - `recordSuccess()` 无条件清零并解除熔断（失败计数可复位，不粘死）；
 *  - `allowAttempt()` 处理冷却期半开：到期即解除熔断并把连续失败计数清零，放行一次试探。
 */
export class DeliveryCircuitBreaker {
  private readonly threshold: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;
  private readonly log: (line: string) => void;

  private failures = 0;
  private trippedAtMs: number | null = null;
  private alertsEmitted = 0;
  private lastFailureAtMs: number | null = null;
  private lastSuccessAtMs: number | null = null;

  constructor(options: DeliveryCircuitBreakerOptions = {}) {
    this.threshold = Math.max(1, Math.floor(options.threshold ?? DEFAULT_BREAKER_THRESHOLD));
    this.cooldownMs = Math.max(0, Math.floor(options.cooldownMs ?? DEFAULT_BREAKER_COOLDOWN_MS));
    this.now = options.now ?? (() => Date.now());
    this.log = options.log ?? ((line: string) => console.warn(line));
  }

  /** 是否处于熔断（不含半开判定，便于断言；投递前请用 allowAttempt） */
  get tripped(): boolean {
    return this.trippedAtMs !== null;
  }

  /** 当前连续失败轮数 */
  get consecutiveFailures(): number {
    return this.failures;
  }

  /**
   * 投递前询问：现在能否发起投递？
   *
   * - 未熔断 → true；
   * - 熔断且冷却未到期 → false（本轮直接回落 off，不发请求）；
   * - 熔断且冷却到期 → 半开：解除熔断、清零计数，放行一次（只这一次，失败会立即重新跳闸）。
   */
  allowAttempt(): boolean {
    if (this.trippedAtMs === null) return true;
    if (this.cooldownMs > 0 && this.now() - this.trippedAtMs >= this.cooldownMs) {
      this.trippedAtMs = null;
      this.failures = 0;
      this.log('[deliver:breaker] ↻ 冷却期结束，半开放行一次试探投递');
      return true;
    }
    return false;
  }

  /** 一轮投递里至少有一条成功 → 清零并解除熔断 */
  recordSuccess(): void {
    this.lastSuccessAtMs = this.now();
    if (this.failures !== 0 || this.trippedAtMs !== null) {
      this.failures = 0;
      this.trippedAtMs = null;
      this.log('[deliver:breaker] ✓ 投递恢复，失败计数清零、熔断解除');
    }
  }

  /**
   * 记录一轮「全部失败」的投递。
   *
   * @returns 本次是否「刚好跳闸」（true 时调用方发一次性告警）
   */
  recordFailure(count = 1): boolean {
    const n = Math.max(1, Math.floor(count));
    this.failures += n;
    this.lastFailureAtMs = this.now();
    if (this.trippedAtMs !== null) return false;
    if (this.failures < this.threshold) return false;
    this.trippedAtMs = this.now();
    this.alertsEmitted += 1;
    return true;
  }

  /** 人工复位（运维排障后调用；同时清除告警计数与时间戳） */
  reset(): void {
    this.failures = 0;
    this.trippedAtMs = null;
    this.alertsEmitted = 0;
    this.lastFailureAtMs = null;
    this.lastSuccessAtMs = null;
  }

  /** 快照（副本，给扫描报告与看板） */
  snapshot(): DeliveryBreakerSnapshot {
    const nowMs = this.now();
    const trippedAt = this.trippedAtMs;
    const tripped = trippedAt !== null;
    const remaining = tripped && this.cooldownMs > 0
      ? Math.max(0, this.cooldownMs - (nowMs - trippedAt))
      : 0;
    return {
      threshold: this.threshold,
      cooldownMs: this.cooldownMs,
      consecutiveFailures: this.failures,
      tripped,
      trippedAt: trippedAt === null ? null : new Date(trippedAt).toISOString(),
      cooldownRemainingMs: remaining,
      alertsEmitted: this.alertsEmitted,
      lastFailureAt: this.lastFailureAtMs === null ? null : new Date(this.lastFailureAtMs).toISOString(),
      lastSuccessAt: this.lastSuccessAtMs === null ? null : new Date(this.lastSuccessAtMs).toISOString(),
    };
  }
}
