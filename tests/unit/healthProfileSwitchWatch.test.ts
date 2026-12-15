/**
 * 健澜科技 jlmedaios - S44-C2 切换后观测窗与自动回滚判据单测
 *
 * 只测纯函数：窗口有界、计数截顶、预算引用既有熔断常量、五条回滚触发、非法输入 fail-closed、纯函数性。
 * 不连网、不连库、不读环境变量。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, it } from 'bun:test';

import {
  judgeSwitchWatch,
  SWITCH_WATCH_COOLDOWN_MS,
  SWITCH_WATCH_FAILURE_COUNT_CAP,
  SWITCH_WATCH_FAILURE_BUDGET,
  SWITCH_WATCH_REASON_CODES,
  SWITCH_WATCH_WINDOW_CAP,
  type SwitchWatchInput,
  type SwitchWatchWindow,
} from '../../src/bff/agents/healthProfileSwitchWatch';
import {
  PROFILE_READ_BREAKER_COOLDOWN_MS_DEFAULT,
  PROFILE_READ_BREAKER_FAILURES_DEFAULT,
  PROFILE_READ_BREAKER_FAILURES_HARD_MAX,
} from '../../src/bff/agents/healthProfileReadBreaker';

const NOW = '2026-12-15T06:00:00.000Z';

function windowAt(minute: number, overrides: Partial<SwitchWatchWindow> = {}): SwitchWatchWindow {
  const hh = String(5 + Math.floor(minute / 60)).padStart(2, '0');
  const mm = String(minute % 60).padStart(2, '0');
  return {
    windowStart: `2026-12-15T${hh}:${mm}:00.000Z`,
    requests: 100,
    status5xx: 0,
    status429: 0,
    timeouts: 0,
    breakerOpen: false,
    ...overrides,
  };
}

function input(windows: SwitchWatchWindow[], now = NOW): SwitchWatchInput {
  return { windows, now };
}

describe('S44-C2 切换后观测窗与自动回滚判据（纯函数）', () => {
  it('阈值全部引用既有熔断常量，本模块不新设魔数', () => {
    expect(SWITCH_WATCH_WINDOW_CAP).toBe(PROFILE_READ_BREAKER_FAILURES_HARD_MAX);
    expect(SWITCH_WATCH_FAILURE_COUNT_CAP).toBe(PROFILE_READ_BREAKER_FAILURES_HARD_MAX);
    expect(SWITCH_WATCH_FAILURE_BUDGET).toBe(PROFILE_READ_BREAKER_FAILURES_DEFAULT);
    expect(SWITCH_WATCH_COOLDOWN_MS).toBe(PROFILE_READ_BREAKER_COOLDOWN_MS_DEFAULT);
  });

  it('无样本不算健康：keep 但 reason=WATCH_NO_SAMPLES', () => {
    const result = judgeSwitchWatch(input([]));
    expect(result.verdict).toBe('keep');
    expect(result.reason).toBe('WATCH_NO_SAMPLES');
    expect(result.windows).toHaveLength(0);
    expect(result.cooldownMs).toBe(0);
    expect(result.persisted).toBe(false);
    expect(result.networkUsed).toBe(false);
  });

  it('预算内 → keep；cooldown=0；totals 如实累加', () => {
    const result = judgeSwitchWatch(
      input([
        windowAt(0, { status5xx: 1, status429: 1, timeouts: 1 }),
        windowAt(1, { requests: 50 }),
      ]),
    );
    expect(result.verdict).toBe('keep');
    expect(result.reason).toBe('WATCH_WITHIN_BUDGET');
    expect(result.totals.requests).toBe(150);
    expect(result.totals.status5xx).toBe(1);
    expect(result.totals.status429).toBe(1);
    expect(result.totals.timeouts).toBe(1);
    expect(result.cooldownMs).toBe(0);
  });

  it('5xx 达预算 → rollback（WATCH_ROLLBACK_5XX）+ 冷却时长', () => {
    const result = judgeSwitchWatch(
      input([windowAt(0), windowAt(1, { status5xx: SWITCH_WATCH_FAILURE_BUDGET })]),
    );
    expect(result.verdict).toBe('rollback');
    expect(result.reason).toBe('WATCH_ROLLBACK_5XX');
    expect(result.cooldownMs).toBe(SWITCH_WATCH_COOLDOWN_MS);
  });

  it('超时达预算 → rollback（WATCH_ROLLBACK_TIMEOUTS）', () => {
    const result = judgeSwitchWatch(input([windowAt(0, { timeouts: SWITCH_WATCH_FAILURE_BUDGET })]));
    expect(result.verdict).toBe('rollback');
    expect(result.reason).toBe('WATCH_ROLLBACK_TIMEOUTS');
  });

  it('429 达预算 → rollback（WATCH_ROLLBACK_429）', () => {
    const result = judgeSwitchWatch(input([windowAt(0, { status429: SWITCH_WATCH_FAILURE_BUDGET })]));
    expect(result.verdict).toBe('rollback');
    expect(result.reason).toBe('WATCH_ROLLBACK_429');
  });

  it('熔断打开 → rollback（WATCH_ROLLBACK_BREAKER_OPEN），优先级低于 5xx/超时/429', () => {
    const breakerOnly = judgeSwitchWatch(input([windowAt(0, { breakerOpen: true })]));
    expect(breakerOnly.verdict).toBe('rollback');
    expect(breakerOnly.reason).toBe('WATCH_ROLLBACK_BREAKER_OPEN');

    const both = judgeSwitchWatch(
      input([windowAt(0, { breakerOpen: true, status5xx: SWITCH_WATCH_FAILURE_BUDGET })]),
    );
    expect(both.reason).toBe('WATCH_ROLLBACK_5XX');
  });

  it('跨窗取最早越界窗口（越早越说明问题起点）', () => {
    const early = windowAt(0, { status5xx: SWITCH_WATCH_FAILURE_BUDGET });
    const late = windowAt(1, { status5xx: SWITCH_WATCH_FAILURE_BUDGET });
    const result = judgeSwitchWatch(input([early, late, windowAt(2)]));
    expect(result.verdict).toBe('rollback');
    expect(result.windows[0].windowStart).toBe(early.windowStart);
    expect(result.windows[0].status5xx).toBe(SWITCH_WATCH_FAILURE_BUDGET);
  });

  it('窗口有界：超过上限只保留最近 CAP 个，并报告 droppedWindows', () => {
    const many = Array.from({ length: SWITCH_WATCH_WINDOW_CAP + 3 }, (_, i) => windowAt(i));
    const result = judgeSwitchWatch(input(many));
    expect(result.windows).toHaveLength(SWITCH_WATCH_WINDOW_CAP);
    expect(result.droppedWindows).toBe(3);
    expect(result.windowCap).toBe(SWITCH_WATCH_WINDOW_CAP);
    // 保留的是最近的：最后一个窗口起点应等于输入最后一个
    expect(result.windows[result.windows.length - 1].windowStart).toBe(many[many.length - 1].windowStart);
  });

  it('失败计数截顶：5xx 超过硬上限被压回上限，且必然触发回滚；请求总数不截顶', () => {
    const result = judgeSwitchWatch(input([windowAt(0, { requests: 100, status5xx: SWITCH_WATCH_FAILURE_COUNT_CAP + 500 })]));
    expect(result.windows[0].status5xx).toBe(SWITCH_WATCH_FAILURE_COUNT_CAP);
    expect(result.verdict).toBe('rollback');
    expect(result.reason).toBe('WATCH_ROLLBACK_5XX');

    const big = judgeSwitchWatch(input([windowAt(0, { requests: 120_000 })]));
    expect(big.totals.requests).toBe(120_000);
    expect(big.verdict).toBe('keep');
  });

  it('非法输入一律 fail-closed 回滚（WATCH_INPUT_INVALID）', () => {
    const badInputs: SwitchWatchInput[] = [
      { windows: [windowAt(0)], now: '2026-12-15 06:00:00' }, // now 无时区
      { windows: [{ ...windowAt(0), windowStart: '2026-12-15T05:00:00' }], now: NOW }, // 窗口起点无时区
      { windows: [{ ...windowAt(0), windowStart: '2026-12-16T00:00:00.000Z' }], now: NOW }, // 未来窗口
      { windows: [{ ...windowAt(0), status5xx: -1 }], now: NOW }, // 负计数
      { windows: [{ ...windowAt(0), status429: 1.5 }], now: NOW }, // 非整数
      { windows: [{ ...windowAt(0), requests: 10, status5xx: 20 }], now: NOW }, // 和大于请求数
      { windows: [windowAt(1), windowAt(0)], now: NOW }, // 倒序
      { windows: [windowAt(0), windowAt(0)], now: NOW }, // 重复起点
    ];
    for (const bad of badInputs) {
      const result = judgeSwitchWatch(bad);
      expect(result.verdict).toBe('rollback');
      expect(result.reason).toBe('WATCH_INPUT_INVALID');
      expect(result.cooldownMs).toBe(SWITCH_WATCH_COOLDOWN_MS);
    }
  });

  it('纯函数性与码表完整性：同输入逐字相等；窗口龄随 now 变化', () => {
    const windows = [windowAt(0, { status5xx: 1 }), windowAt(1, { status429: 1 })];
    const a = JSON.stringify(judgeSwitchWatch(input(windows)));
    const b = JSON.stringify(judgeSwitchWatch(input(windows)));
    expect(a).toBe(b);

    const later = judgeSwitchWatch({ windows, now: '2026-12-15T06:10:00.000Z' });
    expect(later.windows[0].ageMs).toBe(4_200_000);
    expect(SWITCH_WATCH_REASON_CODES).toHaveLength(7);
  });
});
