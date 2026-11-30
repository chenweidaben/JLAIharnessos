/**
 * 健澜科技 jlmedaios - 院感看板阈值判定工具测试
 *
 * 覆盖 src/utils/infectionDashboard.ts：器械感染率越阈值判定与边界。
 * 纯内存确定性断言，无 IO / Hook 耦合。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';

import { DEVICE_RATE_THRESHOLD, HAND_HYGIENE_MIN, isOverDeviceThreshold } from '@/utils/infectionDashboard';

describe('isOverDeviceThreshold - 器械感染率越界判定', () => {
  it('等于阈值不判为越界（严格大于）', () => {
    expect(isOverDeviceThreshold(DEVICE_RATE_THRESHOLD)).toBe(false);
  });

  it('高于阈值判为越界', () => {
    expect(isOverDeviceThreshold(DEVICE_RATE_THRESHOLD + 1)).toBe(true);
  });

  it('零与负数不判为越界', () => {
    expect(isOverDeviceThreshold(0)).toBe(false);
    expect(isOverDeviceThreshold(-0.5)).toBe(false);
  });

  it('手卫生达标下限常量保持既定值', () => {
    expect(HAND_HYGIENE_MIN).toBe(90);
  });
});
