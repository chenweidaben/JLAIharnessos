/**
 * S40-C1：读路由查询参数解析（纯函数，不读数据源、不产生副作用）
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, it } from 'bun:test';

import {
  buildProfileReadQueryContract,
  PROFILE_READ_QUERY_BAD_REQUEST_REASONS,
  type ProfileReadQueryBadRequestReason,
  resolveProfileReadQuery,
} from '../../src/bff/agents/healthProfileReadQuery';

const NOW = new Date('2026-12-14T00:00:00.000Z');

function q(text: string): URLSearchParams {
  return new URLSearchParams(text);
}

describe('S40-C1 合法入参归一', () => {
  it('两参数都不给 → 原路径（asOf=null、lookbackDays=null，不引入任何默认）', () => {
    expect(resolveProfileReadQuery(q(''), NOW)).toEqual({ ok: true, asOf: null, lookbackDays: null });
  });

  it('asOf 带偏移时区 → 归一化为 UTC ISO（口径统一，前端/审计同源）', () => {
    const result = resolveProfileReadQuery(q('asOf=2026-12-13T18:00:00%2B08:00'), NOW);
    expect(result).toEqual({ ok: true, asOf: '2026-12-13T10:00:00.000Z', lookbackDays: null });
  });

  it('带毫秒与 Z 的 asOf 原样归一；lookbackDays 边界 1 / 3650 均接受', () => {
    expect(resolveProfileReadQuery(q('asOf=2026-12-13T10:00:00.123Z&lookbackDays=1'), NOW)).toEqual({
      ok: true,
      asOf: '2026-12-13T10:00:00.123Z',
      lookbackDays: 1,
    });
    expect(resolveProfileReadQuery(q('asOf=2026-12-13T10:00:00Z&lookbackDays=3650'), NOW)).toEqual({
      ok: true,
      asOf: '2026-12-13T10:00:00.000Z',
      lookbackDays: 3650,
    });
  });

  it('asOf 恰为当前时刻 → 允许（「不得晚于」是闭区间）', () => {
    expect(resolveProfileReadQuery(q('asOf=2026-12-14T00:00:00Z'), NOW)).toEqual({
      ok: true,
      asOf: '2026-12-14T00:00:00.000Z',
      lookbackDays: null,
    });
  });

  it('未知查询参数一律忽略（既往调用方可能带缓存穿透参数，不因此 400）', () => {
    expect(resolveProfileReadQuery(q('_t=123&foo=bar'), NOW)).toEqual({ ok: true, asOf: null, lookbackDays: null });
    expect(resolveProfileReadQuery(q('asOf=2026-12-13T10:00:00Z&_t=1&foo=bar'), NOW)).toEqual({
      ok: true,
      asOf: '2026-12-13T10:00:00.000Z',
      lookbackDays: null,
    });
  });
});

describe('S40-C1 非法入参一律 400（不静默回落、不猜值）', () => {
  const cases: [string, ProfileReadQueryBadRequestReason][] = [
    ['asOf=2026-12-13', 'ASOF_INVALID'], // 日期-only
    ['asOf=2026-12-13T10:00:00', 'ASOF_INVALID'], // 无时区
    ['asOf=2026-12-13%2010:00:00Z', 'ASOF_INVALID'], // 空格分隔
    ['asOf=not-a-time', 'ASOF_INVALID'],
    ['asOf=2026-12-15T00:00:00Z', 'ASOF_IN_FUTURE'], // 晚于 NOW
    ['asOf=2026-12-13T10:00:00Z&asOf=2026-12-13T11:00:00Z', 'ASOF_DUPLICATE'],
    ['asOf=2026-12-13T10:00:00Z&lookbackDays=1&lookbackDays=2', 'LOOKBACK_DAYS_DUPLICATE'],
    ['asOf=2026-12-13T10:00:00Z&lookbackDays=1.5', 'LOOKBACK_DAYS_NOT_INTEGER'],
    ['asOf=2026-12-13T10:00:00Z&lookbackDays=1e3', 'LOOKBACK_DAYS_NOT_INTEGER'],
    ['asOf=2026-12-13T10:00:00Z&lookbackDays=%2B30', 'LOOKBACK_DAYS_NOT_INTEGER'],
    ['asOf=2026-12-13T10:00:00Z&lookbackDays=', 'LOOKBACK_DAYS_NOT_INTEGER'],
    ['asOf=2026-12-13T10:00:00Z&lookbackDays=0', 'LOOKBACK_DAYS_OUT_OF_RANGE'],
    ['asOf=2026-12-13T10:00:00Z&lookbackDays=3651', 'LOOKBACK_DAYS_OUT_OF_RANGE'],
    ['lookbackDays=30', 'LOOKBACK_DAYS_WITHOUT_ASOF'],
  ];

  for (const [text, reason] of cases) {
    it(`${text} → ${reason}`, () => {
      const result = resolveProfileReadQuery(q(text), NOW);
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error('应当判非法');
      expect(result.reason).toBe(reason);
      // 固定文案：不回显任何入参原文
      expect(result.detail.includes(text)).toBe(false);
      expect(result.detail.includes('not-a-time')).toBe(false);
    });
  }

  it('原因码全集与契约面同源（新增码不补契约即失败）', () => {
    expect(PROFILE_READ_QUERY_BAD_REQUEST_REASONS.length).toBe(7);
    expect(buildProfileReadQueryContract().badRequestReasons).toEqual([...PROFILE_READ_QUERY_BAD_REQUEST_REASONS]);
    expect(buildProfileReadQueryContract().params).toEqual(['asOf', 'lookbackDays']);
    expect(buildProfileReadQueryContract().lookbackRange).toEqual({ minDays: 1, maxDays: 3650 });
    expect(buildProfileReadQueryContract().requiresAsOfForLookback).toBe(true);
  });
});
