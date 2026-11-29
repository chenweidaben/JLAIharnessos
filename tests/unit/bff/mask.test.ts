/**
 * 健澜AI原生医院操作系统OS - BFF 隐私脱敏工具（utils/mask）单测
 *
 * 覆盖 src/bff/utils/mask.ts 的纯脱敏函数：姓名 / 证件号 / 手机号掩码规则，
 * 以及 maskBody 递归按字段名脱敏（不改入参、非对象值原样保留、字段名大小写不敏感）。
 * 零 IO、确定性断言，不依赖时间或随机数。
 *
 * 注意：本文件对齐 utils/mask.ts 源码口径（姓名单星、证件号前 3 后 4、手机号前 3 后 4），
 * 与 adapters/desensitize.ts 的另一套掩码实现不同，两者分别由各自测试锁定。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import { maskBody, maskIdCard, maskName, maskPhone } from '../../../src/bff/utils/mask';

describe('maskName - 保留首字其余单星掩码', () => {
  it('空值 / 非字符串返回空串', () => {
    expect(maskName(null)).toBe('');
    expect(maskName(undefined)).toBe('');
    expect(maskName(123 as never)).toBe('');
  });

  it('空白与单字姓名不掩码', () => {
    expect(maskName('')).toBe('');
    expect(maskName('   ')).toBe('');
    expect(maskName('李')).toBe('李');
    expect(maskName(' 李 ')).toBe('李');
  });

  it('多字姓名取首字加单个星号', () => {
    expect(maskName('张三')).toBe('张*');
    expect(maskName('张三丰')).toBe('张*');
    expect(maskName('欧阳娜娜')).toBe('欧*');
  });
});

describe('maskIdCard - 前 3 后 4 中间掩码', () => {
  it('空值 / 非字符串返回空串', () => {
    expect(maskIdCard(null)).toBe('');
    expect(maskIdCard(undefined)).toBe('');
    expect(maskIdCard('')).toBe('');
    expect(maskIdCard('   ')).toBe('');
  });

  it('短输入从两侧掩码，星号数不超过 8', () => {
    expect(maskIdCard('12345')).toBe('*****');
    expect(maskIdCard('1234567')).toBe('*******');
  });

  it('长证件号保留前 3 后 4', () => {
    expect(maskIdCard('330106199001011234')).toBe('330********1234');
  });
});

describe('maskPhone - 前 3 后 4 中间四星', () => {
  it('空值 / 非字符串返回空串', () => {
    expect(maskPhone(null)).toBe('');
    expect(maskPhone(undefined)).toBe('');
    expect(maskPhone('')).toBe('');
    expect(maskPhone('   ')).toBe('');
  });

  it('短输入星号数不超过 4', () => {
    expect(maskPhone('123')).toBe('***');
    expect(maskPhone('1234567')).toBe('****');
  });

  it('长手机号保留前 3 后 4', () => {
    expect(maskPhone('13812345678')).toBe('138****5678');
  });
});

describe('maskBody - 递归按字段名脱敏且不改入参', () => {
  it('非对象值原样返回', () => {
    expect(maskBody(null)).toBeNull();
    expect(maskBody(undefined)).toBeUndefined();
    expect(maskBody(42)).toBe(42);
    expect(maskBody('plain')).toBe('plain');
  });

  it('对象命中姓名 / 证件 / 手机号字段脱敏，其余字段保留', () => {
    const source = {
      name: '张三',
      patientName: '欧阳娜娜',
      idCard: '330106199001011234',
      mobile: '13812345678',
      dept: '心内科',
      age: 58,
    };
    const result = maskBody(source);
    expect(result).toEqual({
      name: '张*',
      patientName: '欧*',
      idCard: '330********1234',
      mobile: '138****5678',
      dept: '心内科',
      age: 58,
    });
  });

  it('字段名大小写不敏感，嵌套对象与数组递归脱敏', () => {
    const source = {
      PatientName: '李四',
      records: [{ Phone: '13998765432' }, { IdNo: '330106198802029999' }],
    };
    const result = maskBody(source);
    expect((result as { PatientName: string }).PatientName).toBe('李*');
    const records = (result as unknown as { records: Record<string, unknown>[] }).records;
    expect(records[0].Phone).toBe('139****5432');
    expect(records[1].IdNo).toBe('330********9999');
  });

  it('非字符串敏感值按空串脱敏，且不修改原始入参', () => {
    const source = { name: 123, phone: null as unknown };
    const result = maskBody(source) as unknown as { name: string; phone: string };
    expect(result.name).toBe('');
    expect(result.phone).toBe('');
    expect(source.name).toBe(123);
    expect(source.phone).toBeNull();
  });
});
