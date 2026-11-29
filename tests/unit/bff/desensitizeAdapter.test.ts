/**
 * 健澜AI原生医院操作系统OS - BFF 出参脱敏适配器单测
 *
 * 覆盖 src/bff/adapters/desensitize.ts 的纯脱敏函数：姓名/手机号/证件号/病案号
 * 掩码规则与患者详情浅拷贝脱敏（不改入参、非字符串字段跳过）。零 IO、确定性断言。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import {
  desensitizePatient,
  maskIdCard,
  maskMrn,
  maskName,
  maskPhone,
} from '../../../src/bff/adapters/desensitize';

describe('maskName - 保留首字其余全掩码', () => {
  it('多字名首字 + 其余长度星号', () => {
    expect(maskName('张三')).toBe('张*');
    expect(maskName('张三丰')).toBe('张**');
    expect(maskName('欧阳娜娜')).toBe('欧***');
  });

  it('单字/空值兜底', () => {
    expect(maskName('李')).toBe('李');
    expect(maskName('')).toBe('');
  });
});

describe('maskPhone - 前3后4中间掩码', () => {
  it('正常 11 位手机号保留前 3 后 4', () => {
    expect(maskPhone('13812345678')).toBe('138****5678');
  });

  it('空值或长度不足 7 返回固定四星', () => {
    expect(maskPhone('')).toBe('****');
    expect(maskPhone('123456')).toBe('****');
  });
});

describe('maskIdCard - 前4后4中间掩码', () => {
  it('18 位证件号保留前 4 后 4', () => {
    expect(maskIdCard('330106199001011234')).toBe('3301**********1234');
  });

  it('空值或长度不足 8 返回固定十星', () => {
    expect(maskIdCard('')).toBe('********');
    expect(maskIdCard('1234567')).toBe('********');
  });
});

describe('maskMrn - 病案号前4后2', () => {
  it('长度不足 6 原样返回', () => {
    expect(maskMrn('')).toBe('');
    expect(maskMrn('12345')).toBe('12345');
  });

  it('长度达标保留前 4 后 2', () => {
    expect(maskMrn('MRN001234')).toBe('MRN0****34');
  });
});

describe('desensitizePatient - 浅拷贝脱敏且不改入参', () => {
  it('命中字段按类型脱敏，其余字段保留', () => {
    const input = {
      name: '张三',
      phone: '13812345678',
      idCard: '330106199001011234',
      mrn: 'MRN001234',
      dept: 'cardiology',
    };
    const out = desensitizePatient(input);
    expect(out).toEqual({
      name: '张*',
      phone: '138****5678',
      idCard: '3301**********1234',
      mrn: 'MRN0****34',
      dept: 'cardiology',
    });
  });

  it('非字符串敏感字段跳过脱敏，且原对象不被修改', () => {
    const input = { name: 123, phone: null, note: 'ok' };
    const out = desensitizePatient(input);
    expect(out.name).toBe(123);
    expect(out.phone).toBeNull();
    expect(out.note).toBe('ok');
    expect(input.name).toBe(123);
    expect(input.phone).toBeNull();
  });
});
