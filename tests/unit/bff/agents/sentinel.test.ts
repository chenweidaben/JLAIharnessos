/**
 * 健澜AI原生医院操作系统OS - Sentinel 审批网关策略裁决单元测试
 *
 * 覆盖 src/bff/agents/sentinel.ts 不触达工单落库的纯裁决分支：
 *  - evaluate：info 直接放行、warning 按二次确认放行/拦截、critical 兜底拦截；
 *  - resolveApprovalTicket：critical 级申请人不得自批的前置校验（repo 调用前抛错）。
 *
 * 工单创建/决议落库/过期扫描属 medmuseRepo IO 边界，不在本文件覆盖；
 * 断言基于固定风险等级策略，不依赖时间与外部状态。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import type { SentinelContext } from '@/bff/agents/sentinel.js';
import { evaluate, resolveApprovalTicket } from '@/bff/agents/sentinel.js';

const baseCtx: SentinelContext = { userId: 'u-1', sessionId: 's-1' };

describe('evaluate - 风险等级裁决', () => {
  it('info 级只读工具直接放行，无需审批', () => {
    const decision = evaluate('view_record', 'info', baseCtx);
    expect(decision.approved).toBe(true);
    expect(decision.requiresApproval).toBe(false);
    expect(decision.reason).toContain('info');
  });

  it('warning 级用户已二次确认后放行', () => {
    const decision = evaluate('draft_note', 'warning', { ...baseCtx, confirmed: true });
    expect(decision.approved).toBe(true);
    expect(decision.requiresApproval).toBe(false);
  });

  it('warning 级未二次确认则拦截并要求确认', () => {
    const decision = evaluate('draft_note', 'warning', { ...baseCtx, confirmed: false });
    expect(decision.approved).toBe(false);
    expect(decision.requiresApproval).toBe(true);
    expect(decision.reason).toContain('二次确认');
  });

  it('critical 级兜底拦截，必须经上级审批', () => {
    const decision = evaluate('change_diagnosis', 'critical', baseCtx);
    expect(decision.approved).toBe(false);
    expect(decision.requiresApproval).toBe(true);
    expect(decision.reason).toContain('上级审批');
  });
});

describe('resolveApprovalTicket - 自批前置校验', () => {
  it('critical 级申请人与审批人相同时拒绝自批，在落库前抛错', async () => {
    let caught: unknown;
    try {
      await resolveApprovalTicket({
        approvalId: 'ap-1',
        approved: true,
        approvedBy: 'u-1',
        requesterId: 'u-1',
        riskLevel: 'critical',
      });
    } catch (err) {
      caught = err;
    }
    expect(caught instanceof Error).toBe(true);
    expect((caught as Error).message).toBe('SELF_APPROVAL_FORBIDDEN');
  });
});
