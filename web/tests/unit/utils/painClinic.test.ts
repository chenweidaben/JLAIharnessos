/**
 * 健澜科技 jlmedaios - 疼痛门诊 NRS 分级工具测试
 *
 * 覆盖 src/utils/painClinic.ts：NRS 数值到严重度标签的分段边界。
 * 纯内存确定性断言，无 IO / Hook 耦合。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';

import { nrsLevel } from '@/utils/painClinic';

describe('nrsLevel - NRS 数值严重度分段', () => {
  it('0-3 分为轻度', () => {
    expect(nrsLevel(0)).toBe('轻度');
    expect(nrsLevel(3)).toBe('轻度');
  });

  it('4-6 分为中度（边界 4）', () => {
    expect(nrsLevel(4)).toBe('中度');
    expect(nrsLevel(6)).toBe('中度');
  });

  it('7-10 分为重度（边界 7）', () => {
    expect(nrsLevel(7)).toBe('重度');
    expect(nrsLevel(10)).toBe('重度');
  });

  it('负数按低于轻度阈值回退轻度', () => {
    expect(nrsLevel(-1)).toBe('轻度');
  });
});
