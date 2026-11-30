/**
 * 健澜科技 jlmedaios - 医生站工作台风险标签工具测试
 *
 * 覆盖 src/utils/doctorWorkbench.ts：风险等级到颜色标签的映射。
 * 纯内存确定性断言，无 IO / Hook 耦合。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';

import { RISK_COLOR, riskTag } from '@/utils/doctorWorkbench';

describe('riskTag - 风险等级颜色映射', () => {
  it('red 等级映射红色', () => {
    expect(riskTag('red')).toBe(RISK_COLOR.red);
    expect(riskTag('red')).toBe('red');
  });

  it('yellow 等级映射橙色', () => {
    expect(riskTag('yellow')).toBe('orange');
  });

  it('green 等级映射绿色', () => {
    expect(riskTag('green')).toBe('green');
  });
});
