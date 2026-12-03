/**
 * 健澜AI原生医院操作系统OS — formatMedical 医疗数据格式化纯逻辑单测
 *
 * 覆盖 `src/ui/utils/formatMedical.ts` 中既有未被直测的纯函数：
 *  - 检验结果：formatLabResult / isAbnormal / isCriticalValue / formatReferenceRange；
 *  - 生命体征：formatVitalSign / isVitalAbnormal / isVitalCritical / formatBloodPressure / getVitalsSummary；
 *  - 日期时间：formatDateTime / formatDate / formatTime（Date 对象注入，不依赖时钟；非法日期回退原串）；
 *  - 用药：formatMedicationDosage / formatAdministrationRoute / formatFrequency；
 *  - 文本与脱敏：truncateText / maskPatientName / maskIdCard / maskPhone / formatNumber。
 *
 * 纯函数、无 I/O；`formatRelativeTime` 依赖当前时钟，按口径不纳入。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, test } from 'bun:test';

import type { LabResultItem, VitalSign, VitalSigns } from '@/ui/types';
import {
  formatAdministrationRoute,
  formatBloodPressure,
  formatDate,
  formatDateTime,
  formatFrequency,
  formatLabResult,
  formatMedicationDosage,
  formatNumber,
  formatReferenceRange,
  formatTime,
  formatVitalSign,
  getVitalsSummary,
  isAbnormal,
  isCriticalValue,
  isVitalAbnormal,
  isVitalCritical,
  maskIdCard,
  maskPatientName,
  maskPhone,
  truncateText,
} from '@/ui/utils/formatMedical';

/** 构造一条可覆盖字段的检验结果项 */
function makeLab(overrides: Partial<LabResultItem> = {}): LabResultItem {
  return {
    code: 'LAB-001',
    name: '白细胞计数',
    value: '7.2',
    unit: 'mmol/L',
    referenceRange: '4.0-10.0',
    abnormalFlag: 'normal',
    isCritical: false,
    category: '血常规',
    reportedAt: '2026-03-08 10:30',
    ...overrides,
  };
}

/** 构造一条可覆盖字段的生命体征 */
function makeVital(overrides: Partial<VitalSign> = {}): VitalSign {
  return {
    name: '体温',
    value: 36.5,
    unit: '℃',
    normalMin: 36.0,
    normalMax: 37.2,
    trend: 'stable',
    abnormalLevel: 'normal',
    measuredAt: '2026-03-08 10:30',
    ...overrides,
  };
}

describe('检验结果格式化', () => {
  test('formatLabResult 正常标记：值 + 单位，无异常符号且去除尾空格', () => {
    const out = formatLabResult(makeLab());

    expect(out).toBe('7.2 mmol/L');
  });

  test('formatLabResult 高 / 危急高标记携带方向箭头', () => {
    expect(formatLabResult(makeLab({ abnormalFlag: 'high' }))).toBe('7.2 mmol/L ↑');
    expect(formatLabResult(makeLab({ abnormalFlag: 'critical-high' }))).toBe('7.2 mmol/L ↑↑');
  });

  test('isAbnormal：normal 为否，其余标记为是', () => {
    expect(isAbnormal('normal')).toBe(false);
    expect(isAbnormal('high')).toBe(true);
    expect(isAbnormal('low')).toBe(true);
    expect(isAbnormal('critical-high')).toBe(true);
    expect(isAbnormal('critical-low')).toBe(true);
  });

  test('isCriticalValue：仅危急高 / 危急低为是', () => {
    expect(isCriticalValue('critical-high')).toBe(true);
    expect(isCriticalValue('critical-low')).toBe(true);
    expect(isCriticalValue('normal')).toBe(false);
    expect(isCriticalValue('high')).toBe(false);
    expect(isCriticalValue('low')).toBe(false);
  });

  test('formatReferenceRange：有范围返回范围，空串回退占位符', () => {
    expect(formatReferenceRange(makeLab({ referenceRange: '3.5-5.5' }))).toBe('3.5-5.5');
    expect(formatReferenceRange(makeLab({ referenceRange: '' }))).toBe('-');
  });
});

describe('生命体征格式化', () => {
  test('formatVitalSign：值 + 单位 + 趋势箭头，去除尾空格', () => {
    expect(formatVitalSign(makeVital({ trend: 'up' }))).toBe('36.5℃ ↑');
    expect(formatVitalSign(makeVital({ trend: 'stable' }))).toBe('36.5℃ →');
  });

  test('isVitalAbnormal：normal 为否，其余等级为是', () => {
    expect(isVitalAbnormal(makeVital({ abnormalLevel: 'normal' }))).toBe(false);
    expect(isVitalAbnormal(makeVital({ abnormalLevel: 'borderline' }))).toBe(true);
    expect(isVitalAbnormal(makeVital({ abnormalLevel: 'abnormal' }))).toBe(true);
    expect(isVitalAbnormal(makeVital({ abnormalLevel: 'critical' }))).toBe(true);
  });

  test('isVitalCritical：仅 critical 为是', () => {
    expect(isVitalCritical(makeVital({ abnormalLevel: 'critical' }))).toBe(true);
    expect(isVitalCritical(makeVital({ abnormalLevel: 'abnormal' }))).toBe(false);
    expect(isVitalCritical(makeVital({ abnormalLevel: 'normal' }))).toBe(false);
  });

  test('formatBloodPressure：收缩压/舒张压拼接 mmHg', () => {
    expect(formatBloodPressure(makeVital({ value: 120 }), makeVital({ value: 80 }))).toBe(
      '120/80 mmHg',
    );
  });

  test('getVitalsSummary：五段生命体征按固定顺序拼接', () => {
    const vitals: VitalSigns = {
      temperature: makeVital({ value: 36.5, unit: '℃' }),
      pulse: makeVital({ name: '脉搏', value: 72, unit: '次/分' }),
      respiration: makeVital({ name: '呼吸', value: 18, unit: '次/分' }),
      systolicBP: makeVital({ name: '收缩压', value: 120, unit: 'mmHg' }),
      diastolicBP: makeVital({ name: '舒张压', value: 80, unit: 'mmHg' }),
      spo2: makeVital({ name: '血氧', value: 98, unit: '%' }),
    };

    expect(getVitalsSummary(vitals)).toBe('T36.5℃ P72次/分 R18次/分 BP120/80mmHg SpO298%');
  });
});

describe('日期时间格式化（Date 对象注入，不依赖时钟）', () => {
  const fixed = new Date(2026, 0, 5, 9, 7, 3);

  test('formatDateTime 输出 YYYY-MM-DD HH:mm', () => {
    expect(formatDateTime(fixed)).toBe('2026-01-05 09:07');
  });

  test('formatDate 输出 YYYY-MM-DD', () => {
    expect(formatDate(fixed)).toBe('2026-01-05');
  });

  test('formatTime 输出 HH:mm:ss', () => {
    expect(formatTime(fixed)).toBe('09:07:03');
  });

  test('非法日期字符串原样回退', () => {
    expect(formatDateTime('not-a-date')).toBe('not-a-date');
    expect(formatDate('not-a-date')).toBe('not-a-date');
    expect(formatTime('not-a-date')).toBe('not-a-date');
  });
});

describe('用药剂量 / 途径 / 频次', () => {
  test('formatMedicationDosage：有频次追加频次，无频次仅剂量单位', () => {
    expect(formatMedicationDosage('0.5', '片', 'bid')).toBe('0.5片 bid');
    expect(formatMedicationDosage('0.5', '片')).toBe('0.5片');
  });

  test('formatAdministrationRoute：已知 code 映射中文，大小写不敏感，未知原样', () => {
    expect(formatAdministrationRoute('po')).toBe('口服');
    expect(formatAdministrationRoute('IV')).toBe('静脉注射');
    expect(formatAdministrationRoute('ivgtt')).toBe('静脉滴注');
    expect(formatAdministrationRoute('unknown-route')).toBe('unknown-route');
  });

  test('formatFrequency：已知 code 映射中文，大小写不敏感，未知原样', () => {
    expect(formatFrequency('bid')).toBe('每日两次');
    expect(formatFrequency('QD')).toBe('每日一次');
    expect(formatFrequency('prn')).toBe('必要时');
    expect(formatFrequency('xx')).toBe('xx');
  });
});

describe('文本截断与脱敏', () => {
  test('truncateText：未超上限原样，超长截断并补省略号', () => {
    expect(truncateText('短文本', 10)).toBe('短文本');
    expect(truncateText('abcdefghij', 6)).toBe('abc...');
  });

  test('maskPatientName：单字原样，两字保留首字，多字首尾保留中间掩码', () => {
    expect(maskPatientName('王')).toBe('王');
    expect(maskPatientName('李四')).toBe('李*');
    expect(maskPatientName('王秀兰')).toBe('王*兰');
  });

  test('maskIdCard：短于 8 位原样，长号保留首 4 尾 4', () => {
    expect(maskIdCard('12345')).toBe('12345');
    expect(maskIdCard('11010119900307777X')).toBe('1101**********777X');
  });

  test('maskPhone：短于 7 位原样，长号首 3 + 星号 + 尾 4', () => {
    expect(maskPhone('123456')).toBe('123456');
    expect(maskPhone('13812345678')).toBe('138****5678');
  });

  test('formatNumber：按指定小数位固定精度', () => {
    expect(formatNumber(3.14159, 2)).toBe('3.14');
    expect(formatNumber(5)).toBe('5.0');
  });
});
