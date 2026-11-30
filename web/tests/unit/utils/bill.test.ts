/**
 * 健澜科技 jlmedaios - 住院费用清单格式化工具测试
 *
 * 覆盖 src/utils/bill.ts：金额两位小数格式化与非法值兜底、
 * 费用类别 / 明细状态中文标签映射与未知原样回退。纯内存确定性断言。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';

import { formatMoney, categoryLabel, statusLabel, CATEGORY_LABEL, STATUS_LABEL } from '@/utils/bill';

describe('formatMoney - 金额两位小数格式化', () => {
  it('整数补两位小数', () => {
    expect(formatMoney(100)).toBe('100.00');
    expect(formatMoney(0)).toBe('0.00');
  });

  it('不足两位小数补零', () => {
    expect(formatMoney(12.5)).toBe('12.50');
  });

  it('负数按原值保留两位小数', () => {
    expect(formatMoney(-3.456)).toBe((-3.456).toFixed(2));
  });

  it('null / undefined / NaN / Infinity 兜底 0.00', () => {
    expect(formatMoney(null)).toBe('0.00');
    expect(formatMoney(undefined)).toBe('0.00');
    expect(formatMoney(Number.NaN)).toBe('0.00');
    expect(formatMoney(Number.POSITIVE_INFINITY)).toBe('0.00');
    expect(formatMoney(Number.NEGATIVE_INFINITY)).toBe('0.00');
  });
});

describe('categoryLabel - 费用类别标签', () => {
  it('已知类别返回中文标签', () => {
    expect(categoryLabel('registration')).toBe(CATEGORY_LABEL.registration);
    expect(categoryLabel('drug')).toBe('药品');
    expect(categoryLabel('treatment')).toBe('治疗');
    expect(categoryLabel('other')).toBe('其他');
  });

  it('未知类别原样返回', () => {
    expect(categoryLabel('not-a-category')).toBe('not-a-category');
  });
});

describe('statusLabel - 明细状态标签', () => {
  it('已知状态返回中文标签', () => {
    expect(statusLabel('active')).toBe(STATUS_LABEL.active);
    expect(statusLabel('settled')).toBe('已结算');
    expect(statusLabel('refunded')).toBe('已退费');
    expect(statusLabel('void')).toBe('已作废');
  });

  it('未知状态原样返回', () => {
    expect(statusLabel('pending')).toBe('pending');
  });
});
