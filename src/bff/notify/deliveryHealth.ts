/**
 * 健澜AI原生医院操作系统OS - 告警投递「值班健康度」聚合
 *
 * 背景（S18-C1）：`/alerts/scan` 已经把单轮投递的 transport / breaker / fallback 挂在响应里，
 * 但值班同学要看的是「最近一段时间整体健不健康」，而不是每次手动点扫描。本模块把最近 N 轮扫描
 * 的计数聚合成一个只读视图，供 `/metrics/live`（以及专门的 `/metrics/delivery`）直接返回：
 *   - 熔断态与剩余冷却：直接取熔断器快照（服务端唯一真相，前端不重算）；
 *   - 近窗计数：attempted / delivered / deduped / failed / skippedByBreaker / 回落 off 次数；
 *   - 最近扫描时刻与最近成功/失败时刻（后两者取熔断器快照，避免窗口裁剪后失真）。
 *
 * 【不编造 0】窗口内没有任何扫描记录时，返回 `available=false` + `reason='no-scans-yet'`，
 * `window=null`，由调用方降级（`/metrics/delivery` 直接 503），绝不返回一整排假零。
 *
 * 语义边界：
 *  - 纯内存环形缓冲，进程重启即清空（与熔断器同一取舍，见 deliveryCircuitBreaker.ts 头注释）；
 *  - 只做聚合，不发网络、不碰数据库、不读环境变量；
 *  - 计数只按「轮」累加，不做时间衰减：`DELIVERY_HEALTH_WINDOW_SIZE` 轮滚动即窗口边界。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { type DeliveryBreakerSnapshot, type DeliveryCircuitBreaker } from './deliveryCircuitBreaker.js';

/** 近窗容量（按扫描轮数滚动，不按时间；50 轮足够覆盖一个值班班的巡检节奏） */
export const DELIVERY_HEALTH_WINDOW_SIZE = 50;

/** 投递模式（与 anchorAlertDelivery 的 AnchorDeliveryMode 结构一致，此处不反向依赖以免循环引用） */
export type DeliveryHealthMode = 'off' | 'dry-run' | 'webhook';

/** 回落原因（与 AnchorDeliveryFallback 结构一致） */
export type DeliveryHealthFallback = 'target-not-ready' | 'circuit-open' | null;

/** 单轮扫描的计数样本（编排层每轮扫描结束后写入一条） */
export interface DeliveryScanSample {
  mode: DeliveryHealthMode;
  attempted: number;
  delivered: number;
  deduped: number;
  failed: number;
  skippedByBreaker: number;
  fallback: DeliveryHealthFallback;
  /** 本轮是否发出了「一次性熔断告警」 */
  breakerAlerted: boolean;
  /** 扫描发生时刻（ISO，来自服务端时钟） */
  at: string;
}

/** 近窗聚合（全部来自样本逐字段求和，无任何推算） */
export interface DeliveryHealthWindowStats {
  /** 窗口容量 */
  windowSize: number;
  /** 已记录轮数（≤ windowSize） */
  scans: number;
  attempted: number;
  delivered: number;
  deduped: number;
  failed: number;
  /** 因熔断被跳过的信封数 */
  skippedByBreaker: number;
  /** 回落到 off 的轮数：出口未就绪 / 熔断打开 */
  fallbackTargetNotReady: number;
  fallbackCircuitOpen: number;
  /** 窗口内「一次性熔断告警」触发次数（正常应为 0 或极少数） */
  breakerAlerted: number;
  lastScanAt: string | null;
  lastMode: DeliveryHealthMode | null;
}

/** 值班健康度视图（/metrics/live 的 delivery 段 / /metrics/delivery 整体响应） */
export interface DeliveryHealthReport {
  /** 是否有可信数据可展示；false 时 window 为 null，调用方必须降级 */
  available: boolean;
  /** 不可用原因（当前只有「还没扫描过」这一种正常缺数） */
  reason: 'no-scans-yet' | null;
  /** 最近一轮扫描声明的投递模式（无记录时 null） */
  mode: DeliveryHealthMode | null;
  /** 熔断器实时快照（阈值/连续失败/是否跳闸/剩余冷却/一次性告警次数/最近成功失败时刻） */
  breaker: DeliveryBreakerSnapshot;
  /** 近窗聚合；available=false 时为 null */
  window: DeliveryHealthWindowStats | null;
}

const samples: DeliveryScanSample[] = [];

/** 记录一轮扫描（编排层调用；环形缓冲，超出容量丢最旧一条） */
export function recordDeliveryScan(sample: DeliveryScanSample): void {
  samples.push(sample);
  if (samples.length > DELIVERY_HEALTH_WINDOW_SIZE) {
    samples.splice(0, samples.length - DELIVERY_HEALTH_WINDOW_SIZE);
  }
}

/** 清空近窗（单测与进程级复位用；不影响熔断器本身） */
export function resetDeliveryHealth(): void {
  samples.length = 0;
}

/** 当前窗口容量（观测用） */
export function deliveryHealthSampleCount(): number {
  return samples.length;
}

/** 由样本数组计算近窗聚合（纯函数，便于单测） */
export function aggregateDeliveryWindow(
  input: readonly DeliveryScanSample[],
): DeliveryHealthWindowStats {
  const base: DeliveryHealthWindowStats = {
    windowSize: DELIVERY_HEALTH_WINDOW_SIZE,
    scans: input.length,
    attempted: 0,
    delivered: 0,
    deduped: 0,
    failed: 0,
    skippedByBreaker: 0,
    fallbackTargetNotReady: 0,
    fallbackCircuitOpen: 0,
    breakerAlerted: 0,
    lastScanAt: null,
    lastMode: null,
  };
  // 取最近一条已裁到窗口内的样本作为「最近扫描」；输入已按时间先后排列
  const last = input.length > 0 ? input[input.length - 1] : null;
  for (const s of input) {
    base.attempted += s.attempted;
    base.delivered += s.delivered;
    base.deduped += s.deduped;
    base.failed += s.failed;
    base.skippedByBreaker += s.skippedByBreaker;
    if (s.fallback === 'target-not-ready') base.fallbackTargetNotReady += 1;
    if (s.fallback === 'circuit-open') base.fallbackCircuitOpen += 1;
    if (s.breakerAlerted) base.breakerAlerted += 1;
  }
  if (last !== null) {
    base.lastScanAt = last.at;
    base.lastMode = last.mode;
  }
  return base;
}

/**
 * 生成值班健康度视图。
 *
 * @param breaker 熔断器（由编排层传入进程级单例，保证与 /alerts/scan 报告同源）
 */
export function getDeliveryHealthReport(breaker: DeliveryCircuitBreaker): DeliveryHealthReport {
  const breakerSnap = breaker.snapshot();
  if (samples.length === 0) {
    return {
      available: false,
      reason: 'no-scans-yet',
      mode: null,
      breaker: breakerSnap,
      window: null,
    };
  }
  return {
    available: true,
    reason: null,
    mode: samples[samples.length - 1].mode,
    breaker: breakerSnap,
    window: aggregateDeliveryWindow(samples),
  };
}
