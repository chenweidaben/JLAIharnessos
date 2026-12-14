/**
 * 健康画像域 · 读路径熔断（S37-C2，默认 off）
 *
 * 为什么现在做：S36 的有界并发闸解决的是「并发打爆上游」，但**上游持续不可用**时，
 * 每个请求仍会各打一次网关（等超时、吃 429/5xx），把故障窗口拉长、把等待时间叠加给用户。
 * 熔断器在连续可用性失败达阈值后直接打开：冷却期内**对网关零请求**、固定码快失败；
 * 冷却结束半开探测**恰好 1 次**，成功即闭合、失败重新打开。
 *
 * 三条硬约束（单测逐条断言）：
 *  1) **默认 off**：`PROFILE_READ_BREAKER` 逐字 `on` 才启用；其余取值（含拼写错误/空串）一律 off，
 *     off 时每一次读行为与接入前逐字一致（不改变任何既有响应/计数）。
 *  2) **只计可用性失败**：`TIMEOUT` / `CONNECTION` / `CLOSE` / `SOURCE_CLOSED` 累加连续失败；
 *     `QUERY` / `TRUNCATED` 是「读到了但结果不合规」，不是上游不可用，既不累加也不清零
 *     （否则一条超限大包会把网关「洗白」，或反过来让数据问题伪装成网关故障）。
 *  3) **内存态、重启清零**：不持久化、不写库、不写 `audit.*`；与既有告警出口熔断语义一致。
 *
 * 拒绝语义（与 `ProfileReadBusyError` 同一范式）：独立错误类型 `ProfileReadBreakerOpenError`
 * （`PROFILE_READ_BREAKER_OPEN` / `reason=BREAKER_OPEN` / HTTP 503 / `SERVICE_NOT_READY`），
 * **不并入**六类读取原因码：被熔断拒的请求没走到数据源，`byReason` 计数不得被污染。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import {
  type HealthProfileBundleRead,
  type HealthProfileSource,
  HealthProfileSourceError,
  type HealthProfileSourceErrorCode,
} from './healthProfileSource.js';
import type { HealthProfileSourcePort } from './healthProfileSourcePort.js';

export const PROFILE_READ_BREAKER_MODES = ['off', 'on'] as const;
export type ProfileReadBreakerMode = (typeof PROFILE_READ_BREAKER_MODES)[number];

/** 生产默认：熔断关闭（不改变现有行为） */
export const PROFILE_READ_BREAKER_MODE_DEFAULT: ProfileReadBreakerMode = 'off';

/** 连续失败阈值默认 3（硬上限 20，越界回落默认，不放大） */
export const PROFILE_READ_BREAKER_FAILURES_DEFAULT = 3;
export const PROFILE_READ_BREAKER_FAILURES_HARD_MAX = 20;

/** 冷却期默认 60s（硬上限 3600s，越界回落默认，不放大） */
export const PROFILE_READ_BREAKER_COOLDOWN_MS_DEFAULT = 60_000;
export const PROFILE_READ_BREAKER_COOLDOWN_MS_HARD_MAX = 3_600_000;

/** 固定原因码（HTTP 层以 `[BREAKER_OPEN]` 标记，语义 503） */
export const PROFILE_READ_BREAKER_REASON = 'BREAKER_OPEN' as const;

/** 计入「连续失败」的后端码：只有可用性类失败（不含 QUERY / TRUNCATED） */
export const PROFILE_READ_BREAKER_FAILURE_CODES: readonly HealthProfileSourceErrorCode[] = [
  'PROFILE_READ_TIMEOUT',
  'PROFILE_READ_CONNECTION',
  'PROFILE_READ_CLOSE',
  'PROFILE_READ_SOURCE_CLOSED',
];

export interface ProfileReadBreakerConfig {
  readonly enabled: boolean;
  readonly failureThreshold: number;
  readonly cooldownMs: number;
}

function parsePositiveInt(raw: string | undefined, fallback: number, hardMax: number): number {
  if (raw === undefined) return fallback;
  const value = Number(raw.trim());
  if (!Number.isInteger(value) || value <= 0 || value > hardMax) return fallback;
  return value;
}

/** 环境变量 → 熔断配置（开关只认逐字 `on`；阈值/冷却非法或越界一律回落默认） */
export function resolveProfileReadBreakerConfig(
  env: Record<string, string | undefined> = process.env,
): ProfileReadBreakerConfig {
  const mode = (env.PROFILE_READ_BREAKER ?? '').trim().toLowerCase();
  return {
    enabled: mode === 'on',
    failureThreshold: parsePositiveInt(
      env.PROFILE_READ_BREAKER_FAILURES,
      PROFILE_READ_BREAKER_FAILURES_DEFAULT,
      PROFILE_READ_BREAKER_FAILURES_HARD_MAX,
    ),
    cooldownMs: parsePositiveInt(
      env.PROFILE_READ_BREAKER_COOLDOWN_MS,
      PROFILE_READ_BREAKER_COOLDOWN_MS_DEFAULT,
      PROFILE_READ_BREAKER_COOLDOWN_MS_HARD_MAX,
    ),
  };
}

/** 熔断拒绝错误（独立类型，不并进六类原因码；路由直接映射 503） */
export class ProfileReadBreakerOpenError extends Error {
  readonly code = 'PROFILE_READ_BREAKER_OPEN' as const;
  readonly reason = PROFILE_READ_BREAKER_REASON;
  readonly httpStatus = 503 as const;
  readonly businessCode = 'SERVICE_NOT_READY' as const;
  /** 可直接回给调用方的短原因（不含任何配置原文 / 主机 / 令牌 / 计数明细以外信息） */
  readonly detail: string;

  constructor(detail: string) {
    super(`[health-profile-read-breaker] ${PROFILE_READ_BREAKER_REASON}: ${detail}`);
    this.name = 'ProfileReadBreakerOpenError';
    this.detail = detail;
  }
}

export function isProfileReadBreakerOpenError(value: unknown): value is ProfileReadBreakerOpenError {
  return value instanceof ProfileReadBreakerOpenError;
}

/** 该错误是否应计入连续失败（纯函数，不看状态机） */
export function shouldCountBreakerFailure(error: unknown): boolean {
  return error instanceof HealthProfileSourceError && PROFILE_READ_BREAKER_FAILURE_CODES.includes(error.code);
}

export type ProfileReadBreakerState = 'disabled' | 'closed' | 'open' | 'half-open';

export interface ProfileReadBreakerSnapshot {
  readonly enabled: boolean;
  readonly state: ProfileReadBreakerState;
  readonly failureThreshold: number;
  readonly cooldownMs: number;
  readonly consecutiveFailures: number;
  /** 打开时刻（ISO；未打开/已闭合为 null） */
  readonly openedAt: string | null;
  /** 半开探测是否在途（0/1；恒 ≤ 1） */
  readonly probesInFlight: number;
  /** S38-C2：累计打开次数（每次 closed→open、half-open→open 各 +1；off 时恒 0） */
  readonly openCount: number;
  /** S38-C2：半开探测成功并闭合的累计次数（off 时恒 0） */
  readonly halfOpenSuccessCount: number;
}

export interface ProfileReadBreakerTicket {
  readonly allowed: boolean;
  /** 本次是否为半开探测（唯一允许的探路请求） */
  readonly probe: boolean;
  /** 必须调用（finally）：释放探测占位，否则半开会永远卡住 */
  release(): void;
}

/** 拒绝票不占探测位，释放是空操作（保留显式函数体让「无需释放」这件事可读） */
function noopRelease(): void {
  return;
}

const DENIED_TICKET: ProfileReadBreakerTicket = Object.freeze({
  allowed: false,
  probe: false,
  release: noopRelease,
});

/**
 * 三态熔断状态机（closed → open → half-open → closed/open），时钟可注入。
 *
 * 并发安全口径：单线程事件循环内状态迁移是原子的；半开期 `probesInFlight` 恒 ≤ 1，
 * 其余请求一律拒绝（不做排队——排队会把故障窗口重新拉长）。
 */
export class ProfileReadBreaker {
  private readonly enabled: boolean;
  readonly failureThreshold: number;
  readonly cooldownMs: number;
  private readonly clock: () => number;
  private state: ProfileReadBreakerState;
  private consecutiveFailures = 0;
  private openedAtMs: number | null = null;
  private probesInFlight = 0;
  /** S38-C2 累计计数：只增不减、进程重启归零（内存态；不写库、不写 audit.*） */
  private openCount = 0;
  private halfOpenSuccessCount = 0;

  constructor(config: ProfileReadBreakerConfig = resolveProfileReadBreakerConfig(), clock: () => number = Date.now) {
    this.enabled = config.enabled;
    this.failureThreshold = config.failureThreshold;
    this.cooldownMs = config.cooldownMs;
    this.clock = clock;
    this.state = config.enabled ? 'closed' : 'disabled';
  }

  snapshot(): ProfileReadBreakerSnapshot {
    return {
      enabled: this.enabled,
      state: this.state,
      failureThreshold: this.failureThreshold,
      cooldownMs: this.cooldownMs,
      consecutiveFailures: this.consecutiveFailures,
      openedAt: this.openedAtMs === null ? null : new Date(this.openedAtMs).toISOString(),
      probesInFlight: this.probesInFlight,
      openCount: this.openCount,
      halfOpenSuccessCount: this.halfOpenSuccessCount,
    };
  }

  /** 申请一次执行许可：关闭/关闭态放行；打开态冷却已过则放行**一次**半开探测；否则拒绝 */
  tryAcquire(): ProfileReadBreakerTicket {
    if (this.state === 'disabled') {
      return { allowed: true, probe: false, release: noopRelease };
    }
    if (this.state === 'open') {
      const now = this.clock();
      if (this.openedAtMs !== null && now - this.openedAtMs >= this.cooldownMs) {
        this.state = 'half-open';
        this.probesInFlight = 0;
      } else {
        return DENIED_TICKET;
      }
    }
    if (this.state === 'half-open') {
      if (this.probesInFlight > 0) return DENIED_TICKET;
      this.probesInFlight = 1;
      return {
        allowed: true,
        probe: true,
        release: () => {
          this.probesInFlight = 0;
        },
      };
    }
    return { allowed: true, probe: false, release: noopRelease };
  }

  /** 读成功：清零连续失败；半开探测成功 → 闭合 */
  recordSuccess(): void {
    if (this.state === 'disabled') return;
    this.consecutiveFailures = 0;
    if (this.state === 'half-open') {
      this.state = 'closed';
      this.openedAtMs = null;
      this.probesInFlight = 0;
      this.halfOpenSuccessCount += 1;
    }
  }

  /** 读失败（仅可用性类；调用方先用 `shouldCountBreakerFailure` 判定） */
  recordFailure(): void {
    if (this.state === 'disabled') return;
    this.consecutiveFailures += 1;
    if (this.state === 'half-open') {
      // 半开探测失败：重新打开，冷却重新计时
      this.state = 'open';
      this.openedAtMs = this.clock();
      this.probesInFlight = 0;
      this.openCount += 1;
      return;
    }
    if (this.state === 'closed' && this.consecutiveFailures >= this.failureThreshold) {
      this.state = 'open';
      this.openedAtMs = this.clock();
      this.openCount += 1;
    }
  }
}

let defaultBreaker: ProfileReadBreaker | null = null;

/** 进程级默认熔断器（惰性构造，配置只读一次；测试可重置） */
export function getDefaultProfileReadBreaker(): ProfileReadBreaker {
  defaultBreaker ??= new ProfileReadBreaker();
  return defaultBreaker;
}

/** 测试用：重置进程级默认熔断器（环境变量变化后重新解析配置） */
export function _resetDefaultProfileReadBreakerForTest(): void {
  defaultBreaker = null;
}

/** `/transport` 视图（S38-C2 追加两键）：布尔/时刻/累计计数；不暴露阈值以外的配置原文 */
export function getDefaultProfileReadBreakerView(): {
  breakerOpen: boolean;
  breakerOpenedAt: string | null;
  breakerOpenCount: number;
  breakerHalfOpenSuccess: number;
} {
  const snapshot = getDefaultProfileReadBreaker().snapshot();
  return {
    breakerOpen: snapshot.state === 'open' || snapshot.state === 'half-open',
    breakerOpenedAt: snapshot.openedAt,
    breakerOpenCount: snapshot.openCount,
    breakerHalfOpenSuccess: snapshot.halfOpenSuccessCount,
  };
}

/** 熔断拒绝文案（固定格式，供路由原样回给调用方） */
export function breakerOpenDetail(breaker: ProfileReadBreaker): string {
  const snapshot = breaker.snapshot();
  return `画像读取熔断已打开（连续可用性失败 ${snapshot.failureThreshold} 次）：冷却 ${Math.round(
    snapshot.cooldownMs / 1000,
  )}s 内不向数据源发起任何请求，冷却结束后半开探测 1 次；请稍后重试`;
}

async function runWithBreaker<T>(run: () => Promise<T>, breaker: ProfileReadBreaker): Promise<T> {
  const ticket = breaker.tryAcquire();
  if (!ticket.allowed) {
    return Promise.reject(new ProfileReadBreakerOpenError(breakerOpenDetail(breaker)));
  }
  try {
    const value = await run();
    breaker.recordSuccess();
    return value;
  } catch (error) {
    if (shouldCountBreakerFailure(error)) breaker.recordFailure();
    throw error;
  } finally {
    ticket.release();
  }
}

/** 给 `HealthProfileSource` 套熔断（kind 不变；off 时行为与未套逐字一致） */
export function breakerHealthProfileSource(
  source: HealthProfileSource,
  breaker: ProfileReadBreaker = getDefaultProfileReadBreaker(),
): HealthProfileSource {
  return {
    kind: source.kind,
    read: (patientRef: string): Promise<HealthProfileBundleRead> => runWithBreaker(() => source.read(patientRef), breaker),
  };
}

/** 给 `HealthProfileSourcePort` 套熔断（descriptor 原样透传） */
export function breakerHealthProfileSourcePort(
  port: HealthProfileSourcePort,
  breaker: ProfileReadBreaker = getDefaultProfileReadBreaker(),
): HealthProfileSourcePort {
  return {
    descriptor: port.descriptor,
    read: (patientRef: string, asOf: string): Promise<HealthProfileBundleRead> =>
      runWithBreaker(() => port.read(patientRef, asOf), breaker),
  };
}
