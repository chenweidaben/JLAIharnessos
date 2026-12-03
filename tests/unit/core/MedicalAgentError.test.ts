/**
 * 健澜AI原生医院操作系统OS — MedicalAgentError 错误归一与序列化纯逻辑单测
 *
 * 覆盖 `src/core/errors/MedicalAgentError.ts`：
 *  - 构造保留 code / message / details，标记错误名与时间戳，原型链正确；
 *  - `toJSON()` 序列化为含 name/code/message/details/timestamp/stack 的纯对象；
 *  - 静态 `from` 归一：已是 MedicalAgentError 原样返回；普通 Error 取其 message；
 *    非 Error 原始值经 String 归一；自定义 code 覆盖默认，并合并附加 details 与 originalError。
 *
 * 纯类、无 I/O；时间戳仅断言为数字，不写死具体值。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import { ErrorCodes, MedicalAgentError } from '@/core/errors/index.js';

describe('MedicalAgentError 构造', () => {
  it('保留 code/message/details，标记错误名与数字时间戳', () => {
    const err = new MedicalAgentError('VALIDATION_ERROR', '参数缺失', { field: 'age' });

    expect(err.code).toBe('VALIDATION_ERROR');
    expect(err.message).toBe('参数缺失');
    expect(err.details).toEqual({ field: 'age' });
    expect(err.name).toBe('MedicalAgentError');
    expect(err.timestamp).toBeTypeOf('number');
    expect(err.timestamp).toBeGreaterThan(0);
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(MedicalAgentError);
  });

  it('details 缺省时为 undefined', () => {
    const err = new MedicalAgentError(ErrorCodes.TOOL_NOT_FOUND, '工具未注册');

    expect(err.details).toBeUndefined();
    expect(err.code).toBe(ErrorCodes.TOOL_NOT_FOUND);
  });
});

describe('MedicalAgentError toJSON', () => {
  it('序列化为含 code/message/details/timestamp/stack 的纯对象', () => {
    const err = new MedicalAgentError('PERMISSION_DENIED', '无患者查询权限', { userId: 'u001' });
    const json = err.toJSON();

    expect(json.name).toBe('MedicalAgentError');
    expect(json.code).toBe('PERMISSION_DENIED');
    expect(json.message).toBe('无患者查询权限');
    expect(json.details).toEqual({ userId: 'u001' });
    expect(json.timestamp).toBeTypeOf('number');
  });
});

describe('MedicalAgentError.from 归一', () => {
  it('已是 MedicalAgentError 时原样返回同一引用，不二次包装', () => {
    const original = new MedicalAgentError('PATIENT_NOT_FOUND', '患者不存在');
    const wrapped = MedicalAgentError.from(original);

    expect(wrapped).toBe(original);
    expect(wrapped.code).toBe('PATIENT_NOT_FOUND');
  });

  it('普通 Error 取其 message，默认 code 为 INTERNAL_ERROR，记录 originalError', () => {
    const wrapped = MedicalAgentError.from(new Error('boom'));

    expect(wrapped.code).toBe(ErrorCodes.INTERNAL_ERROR);
    expect(wrapped.message).toBe('boom');
    expect(wrapped.details?.originalError).toBe('boom');
  });

  it('非 Error 原始值经 String 归一为 message 与 originalError', () => {
    const wrapped = MedicalAgentError.from(42, ErrorCodes.EXTERNAL_SYSTEM_ERROR);

    expect(wrapped.code).toBe(ErrorCodes.EXTERNAL_SYSTEM_ERROR);
    expect(wrapped.message).toBe('42');
    expect(wrapped.details?.originalError).toBe('42');
  });

  it('附加 details 与 originalError 合并，originalError 不被 details 覆盖', () => {
    const wrapped = MedicalAgentError.from(new Error('x'), ErrorCodes.VALIDATION_ERROR, {
      userId: 'u1',
    });

    expect(wrapped.code).toBe(ErrorCodes.VALIDATION_ERROR);
    expect(wrapped.details?.userId).toBe('u1');
    expect(wrapped.details?.originalError).toBe('x');
  });
});
