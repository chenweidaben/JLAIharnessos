/**
 * 健澜AI原生医院操作系统OS - 工作流状态机纯内存单元测试
 *
 * 覆盖：初始状态判定、合法迁移表逐边、非法跃迁抛错及 from/to 字段、
 * 终态 / 可执行 / 可恢复判定、人工挂起恢复、暂停恢复、终态修复重跑。
 * 迁移表口径与 src/orchestrator/engine/state.ts 的 ALLOWED_TRANSITIONS 严格一致。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import { WorkflowState } from '@/orchestrator/dsl/types.js';
import {
  IllegalStateTransitionError,
  WorkflowStateMachine,
} from '@/orchestrator/engine/state.js';

describe('WorkflowStateMachine - 初始状态与派生判定', () => {
  it('默认初始为 DRAFT，非终态、不可执行、不可恢复', () => {
    const sm = new WorkflowStateMachine();
    expect(sm.state).toBe(WorkflowState.DRAFT);
    expect(sm.isTerminal).toBe(false);
    expect(sm.isRunnable).toBe(false);
    expect(sm.isResumable).toBe(false);
  });

  it('可指定初始状态', () => {
    const sm = new WorkflowStateMachine(WorkflowState.PAUSED);
    expect(sm.state).toBe(WorkflowState.PAUSED);
    expect(sm.isRunnable).toBe(true);
    expect(sm.isResumable).toBe(true);
  });
});

describe('WorkflowStateMachine - canTransitionTo 迁移表', () => {
  it('DRAFT 仅可前往 VALIDATED / FAILED', () => {
    const sm = new WorkflowStateMachine(WorkflowState.DRAFT);
    expect(sm.canTransitionTo(WorkflowState.VALIDATED)).toBe(true);
    expect(sm.canTransitionTo(WorkflowState.FAILED)).toBe(true);
    expect(sm.canTransitionTo(WorkflowState.RUNNING)).toBe(false);
    expect(sm.canTransitionTo(WorkflowState.COMPLETED)).toBe(false);
    expect(sm.canTransitionTo(WorkflowState.CANCELLED)).toBe(false);
  });

  it('VALIDATED 可前往 RUNNING / 回退 DRAFT / 取消 CANCELLED', () => {
    const sm = new WorkflowStateMachine(WorkflowState.VALIDATED);
    expect(sm.canTransitionTo(WorkflowState.RUNNING)).toBe(true);
    expect(sm.canTransitionTo(WorkflowState.DRAFT)).toBe(true);
    expect(sm.canTransitionTo(WorkflowState.CANCELLED)).toBe(true);
    expect(sm.canTransitionTo(WorkflowState.COMPLETED)).toBe(false);
  });

  it('RUNNING 可挂起 / 暂停 / 完成 / 失败 / 取消', () => {
    const sm = new WorkflowStateMachine(WorkflowState.RUNNING);
    expect(sm.canTransitionTo(WorkflowState.WAITING_HUMAN)).toBe(true);
    expect(sm.canTransitionTo(WorkflowState.PAUSED)).toBe(true);
    expect(sm.canTransitionTo(WorkflowState.COMPLETED)).toBe(true);
    expect(sm.canTransitionTo(WorkflowState.FAILED)).toBe(true);
    expect(sm.canTransitionTo(WorkflowState.CANCELLED)).toBe(true);
  });

  it('WAITING_HUMAN 可恢复 RUNNING / 暂停 / 失败 / 取消', () => {
    const sm = new WorkflowStateMachine(WorkflowState.WAITING_HUMAN);
    expect(sm.canTransitionTo(WorkflowState.RUNNING)).toBe(true);
    expect(sm.canTransitionTo(WorkflowState.PAUSED)).toBe(true);
    expect(sm.canTransitionTo(WorkflowState.FAILED)).toBe(true);
    expect(sm.canTransitionTo(WorkflowState.CANCELLED)).toBe(true);
    expect(sm.canTransitionTo(WorkflowState.COMPLETED)).toBe(false);
  });

  it('PAUSED 可恢复 RUNNING / 取消 / 失败', () => {
    const sm = new WorkflowStateMachine(WorkflowState.PAUSED);
    expect(sm.canTransitionTo(WorkflowState.RUNNING)).toBe(true);
    expect(sm.canTransitionTo(WorkflowState.CANCELLED)).toBe(true);
    expect(sm.canTransitionTo(WorkflowState.FAILED)).toBe(true);
    expect(sm.canTransitionTo(WorkflowState.WAITING_HUMAN)).toBe(false);
  });

  it('COMPLETED 为终态，无任何出边', () => {
    const sm = new WorkflowStateMachine(WorkflowState.COMPLETED);
    expect(sm.isTerminal).toBe(true);
    expect(sm.canTransitionTo(WorkflowState.RUNNING)).toBe(false);
    expect(sm.canTransitionTo(WorkflowState.VALIDATED)).toBe(false);
  });

  it('FAILED / CANCELLED 允许修复后重跑回 VALIDATED', () => {
    expect(new WorkflowStateMachine(WorkflowState.FAILED).canTransitionTo(WorkflowState.VALIDATED)).toBe(true);
    expect(new WorkflowStateMachine(WorkflowState.CANCELLED).canTransitionTo(WorkflowState.VALIDATED)).toBe(true);
  });
});

describe('WorkflowStateMachine - transition 合法链与非法跃迁', () => {
  it('DRAFT -> VALIDATED -> RUNNING -> COMPLETED 合法链', () => {
    const sm = new WorkflowStateMachine();
    expect(sm.transition(WorkflowState.VALIDATED)).toBe(WorkflowState.VALIDATED);
    expect(sm.transition(WorkflowState.RUNNING)).toBe(WorkflowState.RUNNING);
    expect(sm.transition(WorkflowState.COMPLETED)).toBe(WorkflowState.COMPLETED);
    expect(sm.isTerminal).toBe(true);
    expect(sm.isRunnable).toBe(false);
    expect(sm.isResumable).toBe(false);
  });

  it('人工挂起后可恢复 RUNNING', () => {
    const sm = new WorkflowStateMachine(WorkflowState.RUNNING);
    sm.transition(WorkflowState.WAITING_HUMAN);
    expect(sm.isResumable).toBe(true);
    expect(sm.transition(WorkflowState.RUNNING)).toBe(WorkflowState.RUNNING);
  });

  it('暂停后可恢复 RUNNING', () => {
    const sm = new WorkflowStateMachine(WorkflowState.RUNNING);
    sm.transition(WorkflowState.PAUSED);
    expect(sm.isRunnable).toBe(true);
    expect(sm.isResumable).toBe(true);
    expect(sm.transition(WorkflowState.RUNNING)).toBe(WorkflowState.RUNNING);
  });

  it('非法跃迁抛 IllegalStateTransitionError，且携带 from/to', () => {
    const sm = new WorkflowStateMachine(WorkflowState.DRAFT);
    expect(() => sm.transition(WorkflowState.RUNNING)).toThrow(IllegalStateTransitionError);
    try {
      sm.transition(WorkflowState.RUNNING);
    } catch (err) {
      expect(err).toBeInstanceOf(IllegalStateTransitionError);
      expect((err as IllegalStateTransitionError).from).toBe(WorkflowState.DRAFT);
      expect((err as IllegalStateTransitionError).to).toBe(WorkflowState.RUNNING);
    }
    // 非法迁移不应改变当前状态
    expect(sm.state).toBe(WorkflowState.DRAFT);
  });

  it('终态 COMPLETED 拒绝再次跃迁', () => {
    const sm = new WorkflowStateMachine(WorkflowState.COMPLETED);
    expect(() => sm.transition(WorkflowState.RUNNING)).toThrow(IllegalStateTransitionError);
    expect(sm.state).toBe(WorkflowState.COMPLETED);
  });

  it('FAILED 终态可修复重跑回 VALIDATED', () => {
    const sm = new WorkflowStateMachine(WorkflowState.RUNNING);
    sm.transition(WorkflowState.FAILED);
    expect(sm.isTerminal).toBe(true);
    expect(sm.transition(WorkflowState.VALIDATED)).toBe(WorkflowState.VALIDATED);
    expect(sm.isRunnable).toBe(true);
  });
});
