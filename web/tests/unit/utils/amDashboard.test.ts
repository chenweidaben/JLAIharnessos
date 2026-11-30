/**
 * 健澜科技 jlmedaios - 药事看板阈值判定工具测试
 *
 * 覆盖 src/utils/amDashboard.ts：DDDs 每百人天上限阈值的越界判定与边界。
 * 纯内存确定性断言，无 IO / Hook 耦合。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';

import { DDDS_PER100_THRESHOLD, isOverDddsThreshold } from '@/utils/amDashboard';

describe('isOverDddsThreshold - DDDs 越界判定', () => {
  it('等于阈值不判为越界（严格大于）', () => {
    expect(isOverDddsThreshold(DDDS_PER100_THRESHOLD)).toBe(false);
  });

  it('高于阈值判为越界', () => {
    expect(isOverDddsThreshold(DDDS_PER100_THRESHOLD + 1)).toBe(true);
  });

  it('零与负数不判为越界', () => {
    expect(isOverDddsThreshold(0)).toBe(false);
    expect(isOverDddsThreshold(-1)).toBe(false);
  });
});
