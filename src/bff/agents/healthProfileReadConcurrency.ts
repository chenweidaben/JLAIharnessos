/**
 * 健康画像域 · 读路径有界并发与背压（S36-C1）
 *
 * 为什么现在做：接院内 FHIR 网关前，最真实的可靠性缺口不是「能不能读」，而是「并发打上去会不会把
 * BFF 与上游一起拖垮」。因此给读路径加**有界并发闸**（不是无界排队、也不是任其涌向上游）：
 *
 * 三条硬不变量（`tests/unit/healthProfileReadConcurrency.test.ts` 逐条断言）：
 *  1) 槽位必归还：超时 / 异常 / 正常返回三条路径都走 `finally` 归还槽位；连续 20 次超时后仍能正常读，
 *     不留幽灵计数（`active` 归零、下一次读照常拿到槽位）；
 *  2) 有界背压：等待队列上限是**固定常量**（`PROFILE_READ_QUEUE_CAPACITY`，默认 0 = 不排队），
 *     队列长度不随请求数增长；达到上限立即以固定原因码快失败（语义 503），不做无界排队；
 *  3) 计数解耦：闸内 `busy/rejected` 只记在闸自己身上，**不触碰**传输层计数（`requests`/`hops` 等），
 *     也不写读指标（被闸拒的请求根本没走到数据源，不能算作一次读）。
 *
 * 配置钳制沿用既有范式（`resolveProfileReadLimits` 同款）：`PROFILE_READ_MAX_CONCURRENCY` 只接受
 * 1..`PROFILE_READ_CONCURRENCY_HARD_MAX` 的整数，越界（0 / 负数 / 小数 / 非数字 / >8）一律回落默认 2，
 * **不放大上限**、也不把越界配置带进运行期。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import type {
  HealthProfileBundleRead,
  HealthProfileSource,
} from './healthProfileSource.js';
import type { HealthProfileSourcePort } from './healthProfileSourcePort.js';

/** 并发闸默认上限（生产口径：单进程同时最多 2 个画像读取在上游） */
export const PROFILE_READ_CONCURRENCY_DEFAULT = 2;

/** 并发闸硬上限：任何配置都不得超过 8，越界按非法值回落默认（不放大上限） */
export const PROFILE_READ_CONCURRENCY_HARD_MAX = 8;

/** 等待队列固定容量：默认 0（达到上限立即快失败，不做任何排队） */
export const PROFILE_READ_QUEUE_CAPACITY = 0;

/** 等待队列硬上限（仅测试/后续调参用；运行期默认容量恒为 0） */
export const PROFILE_READ_QUEUE_HARD_MAX = 8;

/** 固定原因码字符串（HTTP 层以 `[BUSY]` 标记回给调用方，语义 503） */
export const PROFILE_READ_BUSY_REASON = 'BUSY';

/**
 * 闸拒绝错误（**独立类型**，不并进 `HealthProfileSourceError` 六类原因码）：
 *  - 理由：六类原因码是「数据源读取失败」的口径（文档 §4 已冻结），而闸拒绝请求根本没走到数据源，
 *    把它塞进 TIMEOUT/CONNECTION 会污染 byReason 计数；因此单独一类，由路由直接映射 503。
 */
export class ProfileReadBusyError extends Error {
  readonly code = 'PROFILE_READ_BUSY' as const;
  readonly reason = PROFILE_READ_BUSY_REASON;
  readonly httpStatus = 503 as const;
  readonly businessCode = 'SERVICE_NOT_READY' as const;
  /** 可直接回给调用方的短原因（不含任何配置原文 / 主机 / 令牌） */
  readonly detail: string;

  constructor(detail: string) {
    super(`[health-profile-read-gate] PROFILE_READ_BUSY: ${detail}`);
    this.name = 'ProfileReadBusyError';
    this.detail = detail;
  }
}

export function isProfileReadBusyError(value: unknown): value is ProfileReadBusyError {
  return value instanceof ProfileReadBusyError;
}

/** 环境变量 → 并发上限（非法 / 缺失 / 越界一律回落默认 2） */
export function resolveProfileReadConcurrency(env: Record<string, string | undefined> = process.env): number {
  const raw = env.PROFILE_READ_MAX_CONCURRENCY;
  if (raw === undefined) return PROFILE_READ_CONCURRENCY_DEFAULT;
  const value = Number(raw.trim());
  if (!Number.isInteger(value) || value <= 0 || value > PROFILE_READ_CONCURRENCY_HARD_MAX) {
    return PROFILE_READ_CONCURRENCY_DEFAULT;
  }
  return value;
}

export interface ProfileReadGateSnapshot {
  readonly maxConcurrent: number;
  readonly queueCapacity: number;
  /** 当前在途（持有槽位）的读数 */
  readonly active: number;
  /** 历史峰值在途（用于验证「没有突破上限」） */
  readonly peakActive: number;
  /** 当前排队数（容量恒为 0 时恒为 0） */
  readonly queued: number;
  /** 历史峰值排队数（用于验证「队列长度不随请求数增长」） */
  readonly peakQueued: number;
  /** 因达到上限被立即拒绝的请求数 */
  readonly rejected: number;
  /** 已完成的读（成功 + 失败，失败也归还槽位） */
  readonly completed: number;
}

interface Waiter {
  readonly task: () => Promise<unknown>;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: unknown) => void;
}

export interface ProfileReadGateOptions {
  readonly maxConcurrent?: number;
  readonly queueCapacity?: number;
}

/** 有界并发闸：默认不排队；容量可显式注入（仅用于证明队列确实有界） */
export class ProfileReadConcurrencyGate {
  readonly maxConcurrent: number;
  readonly queueCapacity: number;
  private active = 0;
  private peakActive = 0;
  private peakQueued = 0;
  private rejected = 0;
  private completedCount = 0;
  private readonly waiters: Waiter[] = [];

  constructor(options: ProfileReadGateOptions = {}) {
    const limit = options.maxConcurrent ?? resolveProfileReadConcurrency();
    this.maxConcurrent =
      Number.isInteger(limit) && limit > 0 && limit <= PROFILE_READ_CONCURRENCY_HARD_MAX
        ? limit
        : PROFILE_READ_CONCURRENCY_DEFAULT;
    const capacity = options.queueCapacity ?? PROFILE_READ_QUEUE_CAPACITY;
    this.queueCapacity =
      Number.isInteger(capacity) && capacity >= 0 && capacity <= PROFILE_READ_QUEUE_HARD_MAX ? capacity : PROFILE_READ_QUEUE_CAPACITY;
  }

  snapshot(): ProfileReadGateSnapshot {
    return {
      maxConcurrent: this.maxConcurrent,
      queueCapacity: this.queueCapacity,
      active: this.active,
      peakActive: this.peakActive,
      queued: this.waiters.length,
      peakQueued: this.peakQueued,
      rejected: this.rejected,
      completed: this.completedCount,
    };
  }

  /**
   * 进入闸执行一次读。
   * - 有空槽 → 立即执行（`finally` 必归还槽位）；
   * - 无空槽且队列未满 → 排队（**仅** 显式注入容量时出现）；
   * - 无空槽且队列已满 → 立即抛 `ProfileReadBusyError`（固定原因码，语义 503，不排队等上游）。
   */
  run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active < this.maxConcurrent) {
      return this.execute(task);
    }
    if (this.waiters.length < this.queueCapacity) {
      const queued = new Promise<T>((resolve, reject) => {
        this.waiters.push({
          task,
          resolve: resolve as (value: unknown) => void,
          reject,
        });
        if (this.waiters.length > this.peakQueued) this.peakQueued = this.waiters.length;
      });
      return queued;
    }
    this.rejected += 1;
    // 以「已拒绝的 Promise」交付（而不是同步 throw）：调用方 `await read()` 一律走进 reject 分支，
    // 不会出现「有的调用点是同步抛、有的是异步抛」两套语义。
    return Promise.reject(
      new ProfileReadBusyError(
        `画像读取并发已达上限 ${this.maxConcurrent}（等待队列上限 ${this.queueCapacity}，超限即拒）：请稍后重试`,
      ),
    );
  }

  private async execute<T>(task: () => Promise<T>): Promise<T> {
    this.active += 1;
    if (this.active > this.peakActive) this.peakActive = this.active;
    try {
      return await task();
    } finally {
      // 三条路径（成功 / 异常 / 超时）都会走到这里：槽位必归还
      this.active -= 1;
      this.completedCount += 1;
      this.drain();
    }
  }

  /** 归还槽位后把排队的读按先入先出推进（容量 0 时永远无事可做） */
  private drain(): void {
    while (this.active < this.maxConcurrent && this.waiters.length > 0) {
      const waiter = this.waiters.shift();
      if (waiter === undefined) return;
      this.execute(waiter.task).then(
        (value) => waiter.resolve(value),
        (error: unknown) => waiter.reject(error),
      );
    }
  }
}

let defaultGate: ProfileReadConcurrencyGate | null = null;

/** 进程级默认闸（惰性构造，配置只读一次；测试可重置） */
export function getDefaultProfileReadGate(): ProfileReadConcurrencyGate {
  defaultGate ??= new ProfileReadConcurrencyGate();
  return defaultGate;
}

/** 测试用：重置进程级默认闸（环境变量变化后重新解析上限） */
export function _resetDefaultProfileReadGateForTest(): void {
  defaultGate = null;
}

/** 给 `HealthProfileSource` 套上并发闸（kind 与读结果的 kind 都不变，调用面只多一层背压） */
export function gateHealthProfileSource(
  source: HealthProfileSource,
  gate: ProfileReadConcurrencyGate = getDefaultProfileReadGate(),
): HealthProfileSource {
  return {
    kind: source.kind,
    read: (patientRef: string): Promise<HealthProfileBundleRead> => gate.run(() => source.read(patientRef)),
  };
}

/** 给 `HealthProfileSourcePort` 套上并发闸（descriptor 原样透传，闸只影响 read） */
export function gateHealthProfileSourcePort(
  port: HealthProfileSourcePort,
  gate: ProfileReadConcurrencyGate = getDefaultProfileReadGate(),
): HealthProfileSourcePort {
  return {
    descriptor: port.descriptor,
    read: (patientRef: string, asOf: string): Promise<HealthProfileBundleRead> => gate.run(() => port.read(patientRef, asOf)),
  };
}
