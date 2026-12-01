/**
 * 健澜AI原生医院操作系统OS — 家属代办授权范围规范化纯函数单测
 *
 * 覆盖 `src/knowledge/rules/delegationScopes.ts`：
 *  - normalizeScopes：合法编码去重、非法编码归入 invalid、按字典固定顺序稳定输出；
 *  - 非数组输入兜底空结果；
 *  - hasHighRiskScope：高风险（支付/退费）识别；
 *  - assertNonEmpty：非空校验；
 *  - 字典自洽：有效编码与定义项一致，高风险仅支付项。
 *
 * 纯函数、无 I/O、无时钟与随机依赖。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import {
  assertNonEmpty,
  DELEGATION_SCOPES,
  hasHighRiskScope,
  normalizeScopes,
  VALID_SCOPE_CODES,
} from '../../src/knowledge/rules/delegationScopes.js';

describe('normalizeScopes 规范化与去重排序', () => {
  it('合法编码去重后按字典固定顺序输出，无非法项', () => {
    const r = normalizeScopes(['payment', 'booking', 'booking', 'consultation']);

    expect(r.scopes).toEqual(['booking', 'consultation', 'payment']);
    expect(r.invalid).toEqual([]);
  });

  it('非法编码归入 invalid，合法项仍按固定顺序保留', () => {
    const r = normalizeScopes(['medication', 'not_a_scope', 'report']);

    expect(r.scopes).toEqual(['report', 'medication']);
    expect(r.invalid).toEqual(['not_a_scope']);
  });

  it('非数组输入兜底为空，不抛错', () => {
    for (const bad of [null, undefined, 'payment', { code: 'payment' }, 42]) {
      const r = normalizeScopes(bad);
      expect(r.scopes).toEqual([]);
      expect(r.invalid).toEqual([]);
    }
  });

  it('重复合法项只保留一次，重复非法项逐条记录', () => {
    const r = normalizeScopes(['report', 'report', 'bogus', 'bogus']);

    expect(r.scopes).toEqual(['report']);
    expect(r.invalid).toEqual(['bogus', 'bogus']);
  });
});

describe('hasHighRiskScope 高风险识别', () => {
  it('含支付/退费编码判为高风险', () => {
    expect(hasHighRiskScope(['booking', 'payment'])).toBe(true);
  });

  it('仅低/中风险授权不判高风险，空数组为否', () => {
    expect(hasHighRiskScope(['booking', 'consultation', 'medication'])).toBe(false);
    expect(hasHighRiskScope([])).toBe(false);
  });
});

describe('assertNonEmpty 非空校验', () => {
  it('非空返回 true，空返回 false', () => {
    expect(assertNonEmpty(['report'])).toBe(true);
    expect(assertNonEmpty([])).toBe(false);
  });
});

describe('授权字典自洽', () => {
  it('VALID_SCOPE_CODES 与 DELEGATION_SCOPES 编码一一对应且顺序一致', () => {
    const codes = Object.values(DELEGATION_SCOPES).map((s) => s.code);
    expect(VALID_SCOPE_CODES).toEqual(codes);
  });

  it('高风险项仅支付/退费', () => {
    const high = Object.values(DELEGATION_SCOPES)
      .filter((s) => s.risk === 'high')
      .map((s) => s.code);
    expect(high).toEqual(['payment']);
  });
});
