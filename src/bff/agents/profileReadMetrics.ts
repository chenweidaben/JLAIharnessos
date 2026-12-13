/**
 * 健澜AI原生医院操作系统OS - 画像读路径「端点级可观测」（S29-C1）
 *
 * 背景：S28-C1 已把六类读失败收敛成原因码，但只剩响应体里的一行文案，
 * 值班/排障看不到「近一段时间读了多少次、哪类失败在涨」。本模块把每次画像读的结局
 * （成功 或 六类失败之一）记入**近窗环形缓冲**，聚合成只读视图，供
 * `GET /api/v1/patient-profile/metrics` 直接下发：
 *   - 形态对齐 `notify/deliveryHealth.ts`：采样 → 纯函数聚合 → report{available,reason,window}；
 *   - **不编造 0**：一条记录都没有时 `available=false` + `reason='no-reads-yet'` + `window=null`，
 *     绝不返回一排假零；`successRate` 在 reads=0 时也为 `null`（不编造 0%/100%）；
 *   - 六类原因码逐一计数（`byReason` 恒含 6 个键），超时 / TRUNCATED / SOURCE_CLOSED 分别可辨识；
 *   - 纯内存、进程重启即清空；不碰数据库、不发网络、不读环境变量、不写 `audit.*`。
 *
 * 端点选择理由（与 `/metrics/ops` 的取舍）：
 *  - `/metrics/ops` 是锚定复核域的值班单页（live/delivery/SLA），其信封键由 `anchorOpsEnvelope` 棘轮守护；
 *    把画像读可观测塞进去会让两个域的契约耦合，且画像端点不可用时值班单页会被牵连；
 *  - 独立端点可让「暂无数据」与「读路径异常」各自表达状态，权限面也仍收在 `patient_profile:read` 单一码。
 *  因此本轮选择独立端点，不追加 `/metrics/ops` 的 `profile` 段。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { PROFILE_READ_FAILURE_REASONS, type ProfileReadFailureReason } from './healthProfileSource.js';

/** 近窗容量（按「读次数」滚动，与 deliveryHealth 的 50 轮同量级） */
export const PROFILE_READ_METRICS_WINDOW_SIZE = 50;

/** 一次画像读的结局：成功 或 六类失败之一（数组派生，避免类型与计数两处漂移） */
export const PROFILE_READ_METRICS_OUTCOMES = ['OK', ...PROFILE_READ_FAILURE_REASONS] as const;
export type ProfileReadOutcome = (typeof PROFILE_READ_METRICS_OUTCOMES)[number];

/** report 顶层键（契约：只增不改；顺序即契约） */
export const PROFILE_READ_METRICS_REPORT_KEYS = ['available', 'reason', 'window'] as const;

/** window 段键（契约：只增不改；顺序即契约） */
export const PROFILE_READ_METRICS_WINDOW_KEYS = [
  'windowSize',
  'reads',
  'successes',
  'failures',
  'byReason',
  'successRate',
  'lastReadAt',
  'lastOutcome',
] as const;

export interface ProfileReadSample {
  outcome: ProfileReadOutcome;
  /** 读发生时刻（服务端时钟 ISO） */
  at: string;
}

export interface ProfileReadMetricsWindow {
  windowSize: number;
  /** 窗口内读次数（≤ windowSize） */
  reads: number;
  successes: number;
  /** 失败总数 = reads - successes（逐条累加，不做二次推算） */
  failures: number;
  /** 六类原因码逐一计数；available=true 时 6 个键恒存在（真实 0 与「缺数」不同） */
  byReason: Record<ProfileReadFailureReason, number>;
  /** successes / reads；reads=0 时为 null（不编造百分比） */
  successRate: number | null;
  lastReadAt: string | null;
  lastOutcome: ProfileReadOutcome | null;
}

export interface ProfileReadMetricsReport {
  available: boolean;
  reason: 'no-reads-yet' | null;
  window: ProfileReadMetricsWindow | null;
}

const samples: ProfileReadSample[] = [];

/** 记录一次画像读结局（路由在成功/失败出口各调用一次；环形缓冲超容量丢最旧） */
export function recordProfileReadOutcome(outcome: ProfileReadOutcome, at: string = new Date().toISOString()): void {
  samples.push({ outcome, at });
  if (samples.length > PROFILE_READ_METRICS_WINDOW_SIZE) {
    samples.splice(0, samples.length - PROFILE_READ_METRICS_WINDOW_SIZE);
  }
}

/** 清空近窗（单测与进程级复位用） */
export function resetProfileReadMetrics(): void {
  samples.length = 0;
}

/** 当前窗口内样本数（观测用） */
export function profileReadMetricsSampleCount(): number {
  return samples.length;
}

/** 由样本数组计算近窗聚合（纯函数，便于单测） */
export function aggregateProfileReadWindow(input: readonly ProfileReadSample[]): ProfileReadMetricsWindow {
  const byReason = {} as Record<ProfileReadFailureReason, number>;
  for (const reason of PROFILE_READ_FAILURE_REASONS) byReason[reason] = 0;

  let successes = 0;
  let failures = 0;
  for (const sample of input) {
    if (sample.outcome === 'OK') {
      successes += 1;
    } else {
      failures += 1;
      byReason[sample.outcome] += 1;
    }
  }

  const last = input.length > 0 ? input[input.length - 1] : null;
  return {
    windowSize: PROFILE_READ_METRICS_WINDOW_SIZE,
    reads: input.length,
    successes,
    failures,
    byReason,
    successRate: input.length > 0 ? successes / input.length : null,
    lastReadAt: last === null ? null : last.at,
    lastOutcome: last === null ? null : last.outcome,
  };
}

/**
 * 生成读路径可观测视图。
 * 无样本时 `available=false` / `window=null`，由调用方降级展示，**绝不返回假零**。
 */
export function getProfileReadMetricsReport(): ProfileReadMetricsReport {
  if (samples.length === 0) {
    return { available: false, reason: 'no-reads-yet', window: null };
  }
  return { available: true, reason: null, window: aggregateProfileReadWindow(samples) };
}
