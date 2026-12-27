/**
 * 趋势「窗口计划」配置点单测（r81/S62 第 11 批）
 *
 * 约束：
 *  - 默认粒度只有一处定义（TREND_DEFAULT_WINDOW_POLICY），并冻结，禁止运行期改写；
 *  - 非法配置（0 / 负数 / 小数 / NaN / Infinity）不夹取、不回退默认值，而是如实报错；
 *  - 覆盖只影响传入项，未传项仍取默认值。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { describe, expect, it } from 'vitest';

import {
  TREND_DEFAULT_WINDOW_POLICY,
  resolveTrendWindowPolicy,
  type TrendWindowPolicy,
} from '../trendWindowPolicy';

describe('trendWindowPolicy', () => {
  it('默认值：3 窗 × 30 天（与第 9 批上屏口径一致），且被冻结', () => {
    expect(TREND_DEFAULT_WINDOW_POLICY).toEqual({ windows: 3, stepDays: 30 });
    expect(Object.isFrozen(TREND_DEFAULT_WINDOW_POLICY)).toBe(true);
  });

  it('无覆盖时返回默认值且 ok=true', () => {
    const r = resolveTrendWindowPolicy();
    expect(r.ok).toBe(true);
    expect(r.errors).toEqual([]);
    expect(r.policy).toEqual({ windows: 3, stepDays: 30 });
  });

  it('部分覆盖：只改传入项，未传项仍取默认值', () => {
    const r = resolveTrendWindowPolicy({ windows: 7 });
    expect(r.ok).toBe(true);
    expect(r.policy).toEqual({ windows: 7, stepDays: 30 });

    const r2 = resolveTrendWindowPolicy({ stepDays: 7 });
    expect(r2.ok).toBe(true);
    expect(r2.policy).toEqual({ windows: 3, stepDays: 7 });
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    '窗口数非法（%s）不夹取、不回退，原值带出并报 WINDOWS_INVALID',
    (bad) => {
      const r = resolveTrendWindowPolicy({ windows: bad as number });
      expect(r.ok).toBe(false);
      expect(r.errors).toEqual(['WINDOWS_INVALID']);
      expect(r.policy.windows).toBe(bad);
    },
  );

  it.each([0, -30, 0.5, Number.NaN, Number.POSITIVE_INFINITY])(
    '步长非法（%s）报 STEP_DAYS_INVALID，且不静默改成默认值',
    (bad) => {
      const r = resolveTrendWindowPolicy({ stepDays: bad as number });
      expect(r.ok).toBe(false);
      expect(r.errors).toEqual(['STEP_DAYS_INVALID']);
      expect(r.policy.stepDays).toBe(bad);
    },
  );

  it('两项同时非法时两条错误都报出（不短路）', () => {
    const r = resolveTrendWindowPolicy({ windows: 0, stepDays: 0 });
    expect(r.ok).toBe(false);
    expect(r.errors).toEqual(['WINDOWS_INVALID', 'STEP_DAYS_INVALID']);
  });

  it('返回值是新的普通对象，改它不会污染冻结的默认值', () => {
    const r = resolveTrendWindowPolicy();
    const mutable = r.policy as TrendWindowPolicy & { windows: number };
    mutable.windows = 99;
    expect(TREND_DEFAULT_WINDOW_POLICY.windows).toBe(3);
  });
});
