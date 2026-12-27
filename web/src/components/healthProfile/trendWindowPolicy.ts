/**
 * 健澜科技 jlmedaios - 来源可信度趋势「窗口计划」唯一配置点
 *
 * 为什么单独一个模块：
 *  - 卡片只展示服务端逐窗结果（前端不重算、不补零），真正需要「拍板」的只有**请求时**的
 *    窗口数 × 步长天数；把这两项收在这里，产品口径变化时只改常量，不动页面与卡片结构。
 *  - 服务端不补默认（`ProfileTrendQuery` 四项必填），因此前端必须给出显式默认值；
 *    默认值属于产品口径，不是前端可以自行决定的事，故集中 + TODO 标注。
 *
 * TODO(product, r81/S62 第 11 批)：默认窗口粒度（窗口数 × 步长天数）仍待产品拍板，
 * 见 `docs/ops/health-profile-trend-20261223.md` §7 与
 * `docs/ops/patrol-brief-template.md` 的待拍板清单；拍板后**只改本文件常量**，
 * 调用方（`pages/patient-profile`）与展示层（`ProvenanceTrendCard`）不需要改。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

/** 趋势请求窗口计划的形状（与服务端 `ProfileTrendQuery` 的两项计划参数同构） */
export interface TrendWindowPolicy {
  /** 窗口数，≥1 的整数 */
  readonly windows: number;
  /** 步长天数，≥1 的整数 */
  readonly stepDays: number;
}

/**
 * 默认窗口粒度：3 窗 × 30 天（与第 9 批上屏口径一致，仅作请求默认值，不参与展示判定）。
 * 待产品拍板；拍板后改这里即可，禁止在页面或卡片里另写一份。
 */
export const TREND_DEFAULT_WINDOW_POLICY: TrendWindowPolicy = Object.freeze({
  windows: 3,
  stepDays: 30,
});

/** 非法配置（0、负数、小数、NaN、Infinity）一律按非法处理，不做静默夹取 */
export type TrendWindowPolicyError = 'WINDOWS_INVALID' | 'STEP_DAYS_INVALID';

export interface TrendWindowPolicyResolution {
  readonly ok: boolean;
  readonly policy: TrendWindowPolicy;
  readonly errors: readonly TrendWindowPolicyError[];
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

/**
 * 把调用方给的部分覆盖与默认值合并，并逐项校验。
 * 非法项不夹取、不回退默认值，而是如实报错（调用方据此决定是否发请求）；
 * `ok=false` 时 `policy` 仍是合并后的原值，便于上层把非法值原样暴露在诊断里。
 */
export function resolveTrendWindowPolicy(
  override: Partial<TrendWindowPolicy> = {},
): TrendWindowPolicyResolution {
  const merged: TrendWindowPolicy = {
    windows: override.windows ?? TREND_DEFAULT_WINDOW_POLICY.windows,
    stepDays: override.stepDays ?? TREND_DEFAULT_WINDOW_POLICY.stepDays,
  };
  const errors: TrendWindowPolicyError[] = [];
  if (!isPositiveInteger(merged.windows)) errors.push('WINDOWS_INVALID');
  if (!isPositiveInteger(merged.stepDays)) errors.push('STEP_DAYS_INVALID');
  return { ok: errors.length === 0, policy: merged, errors };
}
