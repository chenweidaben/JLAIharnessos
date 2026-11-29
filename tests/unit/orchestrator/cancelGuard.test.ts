/**
 * 健澜AI原生医院操作系统OS - 取消信号守卫纯函数单元测试
 *
 * 覆盖：未发出取消信号时放行；已 abort 时抛 WorkflowCancelledError；
 * 错误类名称与消息。对应 src/orchestrator/nodes/types.ts。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import { assertNotCancelled, WorkflowCancelledError } from '@/orchestrator/nodes/types.js';

describe('assertNotCancelled - 取消守卫', () => {
  it('未 abort 的信号不抛错', () => {
    const controller = new AbortController();
    expect(() => assertNotCancelled(controller.signal)).not.toThrow();
  });

  it('已 abort 的信号抛 WorkflowCancelledError', () => {
    const controller = new AbortController();
    controller.abort();
    expect(controller.signal.aborted).toBe(true);
    expect(() => assertNotCancelled(controller.signal)).toThrow(WorkflowCancelledError);
  });

  it('WorkflowCancelledError 名称与消息正确', () => {
    const err = new WorkflowCancelledError();
    expect(err.name).toBe('WorkflowCancelledError');
    expect(err.message).toBe('工作流已被取消');
    expect(err).toBeInstanceOf(Error);
  });
});
