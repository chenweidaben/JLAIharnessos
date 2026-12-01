/**
 * 健澜科技 jlmedaios - 数据质量检测引擎 · SQL 标识符转义纯函数单测
 *
 * 锁定 `qi()` 语义：标识符以双引号包裹，内部双引号翻倍转义；
 * 不做字符合法性校验，中文/空格/连字符/反斜杠等原样保留。
 * 本用例为零 IO 内存断言，不连接数据库、不发起网络请求。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import { qi } from '../../../src/data-platform/dataQuality.js';

describe('dataQuality · qi SQL 标识符转义', () => {
  it('普通标识符以双引号包裹', () => {
    expect(qi('patient')).toBe('"patient"');
    expect(qi('visit_detail')).toBe('"visit_detail"');
    expect(qi('col1')).toBe('"col1"');
  });

  it('内部双引号翻倍转义', () => {
    expect(qi('a"b')).toBe('"a""b"');
  });

  it('连续双引号逐个翻倍', () => {
    expect(qi('a""b')).toBe('"a""""b"');
  });

  it('首尾双引号同样翻倍', () => {
    expect(qi('"x"')).toBe('"""x"""');
  });

  it('空字符串包裹为一对双引号', () => {
    expect(qi('')).toBe('""');
  });

  it('中文/空格/连字符原样包裹，不做合法性校验', () => {
    expect(qi('患者 就诊')).toBe('"患者 就诊"');
    expect(qi('col-1')).toBe('"col-1"');
  });

  it('反斜杠原样保留（双引号字符串内不作为转义符）', () => {
    expect(qi('a\\b')).toBe('"a\\b"');
  });
});
