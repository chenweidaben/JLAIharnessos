/**
 * 健澜科技 jlmedaios - S44-C2 切换后观测窗与自动回滚判据（纯函数）
 *
 * 背景：S44-C1 执行器把源切过去之后，必须有**有界**的观测定窗口 + **可解释**的「继续 / 回滚」判定，
 * 否则「切过去」就是一次不可撤销的赌博。
 *
 * 设计红线：
 *  - **有界**：只保留最近 `SWITCH_WATCH_WINDOW_CAP` 个窗口，每窗计数按 `SWITCH_WATCH_COUNT_CAP` 截顶，
 *    超出丢弃并置 `droppedWindows`；**进程内不持久化**（`persisted=false` 作为不变量）；
 *  - **阈值不新设魔数**：失败预算 / 窗口上限 / 冷却时长全部引用既有熔断常量
 *    （`PROFILE_READ_BREAKER_FAILURES_DEFAULT`、`PROFILE_READ_BREAKER_FAILURES_HARD_MAX`、
 *    `PROFILE_READ_BREAKER_COOLDOWN_MS_DEFAULT`），本模块不引入任何新阈值；
 *  - **fail-closed**：无样本不算健康（`WATCH_NO_SAMPLES`）；时刻非法 / 计数非法 / 倒序窗口
 *    一律给出 `rollback`（宁可退回 memory，也不在不自洽的数据上放行）；
 *  - **只算不触网**：无 fetch / 无 DB / 无 fs / 无时钟；`now` 显式传入。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import {
  PROFILE_READ_BREAKER_COOLDOWN_MS_DEFAULT,
  PROFILE_READ_BREAKER_FAILURES_DEFAULT,
  PROFILE_READ_BREAKER_FAILURES_HARD_MAX,
} from './healthProfileReadBreaker.js';

/** 观测窗数量上限（引用熔断硬上限，不新设数字） */
export const SWITCH_WATCH_WINDOW_CAP = PROFILE_READ_BREAKER_FAILURES_HARD_MAX;

/**
 * 单窗**失败计数**截顶（同一上限）。只对 5xx / 429 / 超时三类失败计数生效：
 * 这些计数一旦越过硬上限就早已远超预算，压回上限既保持「必然触发回滚」的语义、又避免输出被天文数字撑爆。
 * 请求总数不做截顶（它只是一个整数，不构成样本膨胀），但必须是安全整数。
 */
export const SWITCH_WATCH_FAILURE_COUNT_CAP = PROFILE_READ_BREAKER_FAILURES_HARD_MAX;

/** 单窗失败预算（引用熔断默认失败次数） */
export const SWITCH_WATCH_FAILURE_BUDGET = PROFILE_READ_BREAKER_FAILURES_DEFAULT;

/** 冷却时长（引用熔断默认冷却；用于判定「回滚后应等待多久再谈复切」） */
export const SWITCH_WATCH_COOLDOWN_MS = PROFILE_READ_BREAKER_COOLDOWN_MS_DEFAULT;

/** 判定结论 */
export const SWITCH_WATCH_VERDICTS = ['keep', 'rollback'] as const;
export type SwitchWatchVerdict = (typeof SWITCH_WATCH_VERDICTS)[number];

/** 判定原因码（稳定英文常量） */
export const SWITCH_WATCH_REASON_CODES = [
  /** 窗口内无任何样本：未证明健康，不得放行 */
  'WATCH_NO_SAMPLES',
  /** 有样本且在预算内：继续观察 */
  'WATCH_WITHIN_BUDGET',
  /** 5xx 达到预算：回滚 */
  'WATCH_ROLLBACK_5XX',
  /** 超时达到预算：回滚 */
  'WATCH_ROLLBACK_TIMEOUTS',
  /** 429 达到预算：回滚 */
  'WATCH_ROLLBACK_429',
  /** 窗口内熔断处于打开态：回滚 */
  'WATCH_ROLLBACK_BREAKER_OPEN',
  /** 入参不自洽（时刻非法 / 计数非法 / 窗口倒序）：回滚（fail-closed） */
  'WATCH_INPUT_INVALID',
] as const;
export type SwitchWatchReasonCode = (typeof SWITCH_WATCH_REASON_CODES)[number];

/** 单个观测窗（由调用方按窗口聚合后传入；本模块不做采样） */
export interface SwitchWatchWindow {
  /** 窗口起点（ISO-8601 带时区） */
  readonly windowStart: string;
  /** 该窗内读请求数 */
  readonly requests: number;
  /** 该窗内 5xx 次数 */
  readonly status5xx: number;
  /** 该窗内 429 次数 */
  readonly status429: number;
  /** 该窗内超时次数 */
  readonly timeouts: number;
  /** 该窗结束时读路径熔断是否为打开态 */
  readonly breakerOpen: boolean;
}

export interface SwitchWatchInput {
  readonly windows: readonly SwitchWatchWindow[];
  /** 判定基准时刻（ISO-8601 带时区）；用于计算窗口龄与回滚后冷却 */
  readonly now: string;
}

export interface SwitchWatchWindowView {
  readonly windowStart: string;
  readonly requests: number;
  readonly status5xx: number;
  readonly status429: number;
  readonly timeouts: number;
  readonly breakerOpen: boolean;
  /** 距 now 的窗口龄（毫秒）；当前窗口为 0 */
  readonly ageMs: number;
}

export interface SwitchWatchResult {
  readonly verdict: SwitchWatchVerdict;
  readonly reason: SwitchWatchReasonCode;
  /** 被采用的窗口（最近 CAP 个，按时间升序） */
  readonly windows: readonly SwitchWatchWindowView[];
  /** 超过上限被丢弃的窗口数 */
  readonly droppedWindows: number;
  readonly totals: {
    readonly requests: number;
    readonly status5xx: number;
    readonly status429: number;
    readonly timeouts: number;
  };
  readonly failureBudget: number;
  readonly windowCap: number;
  /** 回滚后建议的冷却时长（keep 时为 0） */
  readonly cooldownMs: number;
  /** 是否落盘（恒 false：观测窗只在进程内） */
  readonly persisted: false;
  readonly networkUsed: false;
}

const ISO_INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function instantMs(value: string): number | null {
  if (typeof value !== 'string' || !ISO_INSTANT_RE.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

/** 失败计数截顶：安全整数且非负，越界压回上限 */
function clampFailureCount(value: number): number | null {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return null;
  return value > SWITCH_WATCH_FAILURE_COUNT_CAP ? SWITCH_WATCH_FAILURE_COUNT_CAP : value;
}

/** 请求总数：安全整数且非负（不截顶，避免把正常大窗口误判为异常） */
function validRequestCount(value: number): number | null {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return null;
  return value;
}

function invalidResult(reason: SwitchWatchReasonCode): SwitchWatchResult {
  return {
    verdict: 'rollback',
    reason,
    windows: [],
    droppedWindows: 0,
    totals: { requests: 0, status5xx: 0, status429: 0, timeouts: 0 },
    failureBudget: SWITCH_WATCH_FAILURE_BUDGET,
    windowCap: SWITCH_WATCH_WINDOW_CAP,
    cooldownMs: SWITCH_WATCH_COOLDOWN_MS,
    persisted: false,
    networkUsed: false,
  };
}

/**
 * 按观测窗判定「继续观察 / 回滚」。纯函数：同输入两次调用逐字相等，不触网、不写任何存储。
 *
 * 判定优先级（同一窗内按此顺序取第一条越界）：
 *  5xx → 超时 → 429 → 熔断打开；跨窗取**最早越界**的窗口（越早越说明问题起点）。
 */
export function judgeSwitchWatch(input: SwitchWatchInput): SwitchWatchResult {
  const nowMs = instantMs(input.now);
  if (nowMs === null) return invalidResult('WATCH_INPUT_INVALID');

  // 逐窗校验并把计数截顶（任何非法计数即判输入不自洽）
  interface NormalizedWindow {
    startMs: number;
    requests: number;
    status5xx: number;
    status429: number;
    timeouts: number;
    breakerOpen: boolean;
    windowStart: string;
  }
  const normalized: NormalizedWindow[] = [];
  for (const w of input.windows) {
    const startMs = instantMs(w.windowStart);
    if (startMs === null || startMs > nowMs) return invalidResult('WATCH_INPUT_INVALID');
    const requests = validRequestCount(w.requests);
    const status5xx = clampFailureCount(w.status5xx);
    const status429 = clampFailureCount(w.status429);
    const timeouts = clampFailureCount(w.timeouts);
    if (requests === null || status5xx === null || status429 === null || timeouts === null) {
      return invalidResult('WATCH_INPUT_INVALID');
    }
    if (status5xx + status429 + timeouts > requests) return invalidResult('WATCH_INPUT_INVALID');
    normalized.push({ startMs, requests, status5xx, status429, timeouts, breakerOpen: w.breakerOpen === true, windowStart: w.windowStart });
  }

  // 窗口必须按时间升序（倒序/重复起点视为不自洽：聚合口径被破坏）
  for (let i = 1; i < normalized.length; i += 1) {
    if (normalized[i].startMs <= normalized[i - 1].startMs) return invalidResult('WATCH_INPUT_INVALID');
  }

  const keptRaw = normalized.slice(Math.max(0, normalized.length - SWITCH_WATCH_WINDOW_CAP));
  const droppedWindows = normalized.length - keptRaw.length;

  const views: SwitchWatchWindowView[] = keptRaw.map((w) => ({
    windowStart: w.windowStart,
    requests: w.requests,
    status5xx: w.status5xx,
    status429: w.status429,
    timeouts: w.timeouts,
    breakerOpen: w.breakerOpen,
    ageMs: nowMs - w.startMs,
  }));

  const totals = views.reduce(
    (acc, w) => ({
      requests: acc.requests + w.requests,
      status5xx: acc.status5xx + w.status5xx,
      status429: acc.status429 + w.status429,
      timeouts: acc.timeouts + w.timeouts,
    }),
    { requests: 0, status5xx: 0, status429: 0, timeouts: 0 },
  );

  let verdict: SwitchWatchVerdict = 'keep';
  let reason: SwitchWatchReasonCode = 'WATCH_WITHIN_BUDGET';

  for (const w of views) {
    if (w.status5xx >= SWITCH_WATCH_FAILURE_BUDGET) {
      verdict = 'rollback';
      reason = 'WATCH_ROLLBACK_5XX';
      break;
    }
    if (w.timeouts >= SWITCH_WATCH_FAILURE_BUDGET) {
      verdict = 'rollback';
      reason = 'WATCH_ROLLBACK_TIMEOUTS';
      break;
    }
    if (w.status429 >= SWITCH_WATCH_FAILURE_BUDGET) {
      verdict = 'rollback';
      reason = 'WATCH_ROLLBACK_429';
      break;
    }
    if (w.breakerOpen) {
      verdict = 'rollback';
      reason = 'WATCH_ROLLBACK_BREAKER_OPEN';
      break;
    }
  }

  // 无样本 ≠ 健康：没有窗口就谈不上「继续」
  if (verdict === 'keep' && views.length === 0) {
    reason = 'WATCH_NO_SAMPLES';
  }

  return {
    verdict,
    reason,
    windows: views,
    droppedWindows,
    totals,
    failureBudget: SWITCH_WATCH_FAILURE_BUDGET,
    windowCap: SWITCH_WATCH_WINDOW_CAP,
    cooldownMs: verdict === 'rollback' ? SWITCH_WATCH_COOLDOWN_MS : 0,
    persisted: false,
    networkUsed: false,
  };
}
