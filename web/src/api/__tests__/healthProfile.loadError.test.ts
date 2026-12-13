/**
 * S26-C1：画像读取错误语义映射（客户端契约）
 *
 * 硬口径：任何失败都必须落成显式原因码，禁止空对象 / 空快照兜底；
 * 401/403 → 权限不足，404 → NO_ENTRIES，503/50300 → 服务未就绪，无状态 → 网络失败。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, it } from 'vitest';

import { ApiError, ApiErrorCode } from '@/api/client';
import {
  loadPatientProfile,
  PROFILE_FAILURE_TEXT,
  profileFailureFromError,
} from '@/api/healthProfile';

describe('profileFailureFromError 分支', () => {
  it('401 / 403 / 40100 / 40101 / 40300 一律归 PERMISSION_DENIED', () => {
    const cases = [
      new ApiError('无权限', ApiErrorCode.FORBIDDEN, { status: 403 }),
      new ApiError('未登录', ApiErrorCode.UNAUTHORIZED, { status: 401 }),
      new ApiError('令牌过期', ApiErrorCode.TOKEN_EXPIRED, { status: 401 }),
      new ApiError('权限码缺失', ApiErrorCode.FORBIDDEN, { status: 403, traceId: 't-1' }),
    ];
    for (const err of cases) {
      const failure = profileFailureFromError(err);
      expect(failure.ok).toBe(false);
      expect(failure.reason).toBe('PERMISSION_DENIED');
    }
  });

  it('404 / 40400 → NO_ENTRIES', () => {
    const failure = profileFailureFromError(new ApiError('无条目', ApiErrorCode.NOT_FOUND, { status: 404 }));
    expect(failure.reason).toBe('NO_ENTRIES');
    expect(String(failure.message)).toContain('无条目');
  });

  it('503 与业务码 50300 → SERVICE_NOT_READY', () => {
    expect(profileFailureFromError(new ApiError('未就绪', 50300, { status: 503 })).reason).toBe(
      'SERVICE_NOT_READY',
    );
    // 离线网关只给 HTTP 503、信封缺失时也必须是「未就绪」，不能滑向 UNKNOWN
    expect(profileFailureFromError(new ApiError('网关不可用', 503, { status: 503 })).reason).toBe(
      'SERVICE_NOT_READY',
    );
  });

  it('无 HTTP 状态 ⇒ NETWORK；有状态但未归类 ⇒ UNKNOWN', () => {
    expect(profileFailureFromError(new ApiError('网络异常', ApiErrorCode.INTERNAL_ERROR)).reason).toBe(
      'NETWORK',
    );
    expect(profileFailureFromError(new Error('boom')).reason).toBe('NETWORK');
    expect(
      profileFailureFromError(new ApiError('服务端错误', ApiErrorCode.INTERNAL_ERROR, { status: 500 })).reason,
    ).toBe('UNKNOWN');
  });

  it('S29-C2：500 且 message 带 [TRUNCATED] → TRUNCATED（与普通 500 区分）', () => {
    const failure = profileFailureFromError(
      new ApiError('画像快照生成失败[TRUNCATED]：单条查询返回 6 行，超过上限 5', ApiErrorCode.INTERNAL_ERROR, { status: 500 }),
    );
    expect(failure.reason).toBe('TRUNCATED');
    expect(failure.status).toBe(500);
    // message 保留服务端原始信息（面板另有固定文案）；固定文案的「缩小范围」承诺见下一条用例
    expect(failure.message).toContain('[TRUNCATED]');

    // 无 [TRUNCATED] 标记的 500 仍归 UNKNOWN，不得被误升级成截断语义
    expect(
      profileFailureFromError(new ApiError('画像快照生成失败[QUERY]：boom', ApiErrorCode.INTERNAL_ERROR, { status: 500 })).reason,
    ).toBe('UNKNOWN');
  });

  it('每种原因都有固定文案，且文案明确「不兜底/不降级/不推测」', () => {
    expect(Object.keys(PROFILE_FAILURE_TEXT).sort()).toEqual(
      ['NETWORK', 'NO_ENTRIES', 'PERMISSION_DENIED', 'SERVICE_NOT_READY', 'TRUNCATED', 'UNKNOWN'].sort(),
    );
    expect(PROFILE_FAILURE_TEXT.NO_ENTRIES).toContain('不以空对象兜底渲染');
    expect(PROFILE_FAILURE_TEXT.SERVICE_NOT_READY).toContain('不降级展示缓存');
    expect(PROFILE_FAILURE_TEXT.TRUNCATED).toContain('结果被截断');
    expect(PROFILE_FAILURE_TEXT.TRUNCATED).toContain('当前不展示任何数据');
    expect(PROFILE_FAILURE_TEXT.UNKNOWN).toContain('不做推测性展示');
  });
});

describe('loadPatientProfile 结果联合类型', () => {
  it('失败结果不含 payload 字段（类型与运行时双重隔离，无法被当成空快照读取）', async () => {
    // 测试环境无后端：请求必然失败 → 必须落成 NETWORK，而不是 resolve 空 payload
    const result = await loadPatientProfile('p-any');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('NETWORK');
      expect(Object.prototype.hasOwnProperty.call(result, 'payload')).toBe(false);
    }
  });
});
