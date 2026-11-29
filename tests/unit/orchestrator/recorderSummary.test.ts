/**
 * 健澜AI原生医院操作系统OS - 执行记录器摘要边界分支单元测试
 *
 * 覆盖 monitoringEvents 主聚合之外的兜底与边界：空台账摘要口径、人工决议无前置创建不计干预、
 * 多模型调用累加与排序、多节点耗时均值、completed 缺字段时不计入对应统计。
 * 纯内存台账，无 DB/网络/定时器；断言不依赖具体时间戳。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import { ExecutionEventType,ExecutionRecorder } from '@/orchestrator/engine/recorder.js';

function makeRecorder(): ExecutionRecorder {
  return new ExecutionRecorder('inst-rec-001', 'wf-demo', 'trace-rec-001');
}

describe('ExecutionRecorder.summarize - 空台账兜底', () => {
  it('无事件时计数为零、均值与模型调用为空', () => {
    const recorder = makeRecorder();
    const summary = recorder.summarize('running');
    expect(summary.nodesExecuted).toBe(0);
    expect(summary.nodesFailed).toBe(0);
    expect(summary.totalAttempts).toBe(0);
    expect(summary.tokens).toEqual({ input: 0, output: 0 });
    expect(summary.completionRate).toBe(0);
    expect(summary.avgNodeDurationMs).toBeUndefined();
    expect(summary.modelCalls).toEqual([]);
    expect(summary.anomalyBreakdown).toEqual({});
    expect(summary.failureCount).toBe(0);
    expect(summary.humanInterventionCount).toBe(0);
    expect(summary.humanModificationCount).toBe(0);
  });
});

describe('ExecutionRecorder - 人工决议边界', () => {
  it('无前置创建直接决议，不计人工干预次数；modified 仍计修改次数', () => {
    const recorder = makeRecorder();
    recorder.record(
      ExecutionEventType.HUMAN_TASK_RESOLVED,
      { humanAction: 'modified' },
      'review',
    );
    const summary = recorder.summarize('completed');
    expect(summary.humanInterventionCount).toBe(0);
    expect(summary.humanModificationCount).toBe(1);
  });

  it('创建后决议为 pending（非 modified），不计修改次数', () => {
    const recorder = makeRecorder();
    recorder.record(ExecutionEventType.HUMAN_TASK_CREATED, {}, 'review');
    recorder.record(ExecutionEventType.HUMAN_TASK_RESOLVED, { humanAction: 'pending' }, 'review');
    const summary = recorder.summarize('completed');
    expect(summary.humanInterventionCount).toBe(1);
    expect(summary.humanModificationCount).toBe(0);
  });
});

describe('ExecutionRecorder - 模型调用聚合', () => {
  it('多模型调用分别累加 calls/tokens，并按 modelId 字母序排序', () => {
    const recorder = makeRecorder();
    recorder.record(ExecutionEventType.NODE_STARTED, {}, 'b');
    recorder.record(
      ExecutionEventType.NODE_COMPLETED,
      { modelId: 'zeta-model', tokens: { input: 5, output: 2 }, durationMs: 10 },
      'b',
    );
    recorder.record(ExecutionEventType.NODE_STARTED, {}, 'a');
    recorder.record(
      ExecutionEventType.NODE_COMPLETED,
      { modelId: 'alpha-model', tokens: { input: 7, output: 3 }, durationMs: 20 },
      'a',
    );
    recorder.record(
      ExecutionEventType.NODE_COMPLETED,
      { modelId: 'alpha-model', tokens: { input: 4, output: 1 }, durationMs: 30 },
      'a',
    );

    const summary = recorder.summarize('completed');
    expect(summary.modelCalls).toEqual([
      { modelId: 'alpha-model', calls: 2, tokensInput: 11, tokensOutput: 4 },
      { modelId: 'zeta-model', calls: 1, tokensInput: 5, tokensOutput: 2 },
    ]);
  });
});

describe('ExecutionRecorder - 节点耗时均值', () => {
  it('多节点耗时取算术均值并保留一位小数', () => {
    const recorder = makeRecorder();
    recorder.record(ExecutionEventType.NODE_STARTED, {}, 'n1');
    recorder.record(ExecutionEventType.NODE_COMPLETED, { durationMs: 20 }, 'n1');
    recorder.record(ExecutionEventType.NODE_STARTED, {}, 'n2');
    recorder.record(ExecutionEventType.NODE_COMPLETED, { durationMs: 30 }, 'n2');
    const summary = recorder.summarize('completed');
    expect(summary.avgNodeDurationMs).toBe(25);
  });

  it('completed 缺 durationMs 时不纳入耗时均值', () => {
    const recorder = makeRecorder();
    recorder.record(ExecutionEventType.NODE_STARTED, {}, 'n1');
    recorder.record(ExecutionEventType.NODE_COMPLETED, {}, 'n1');
    const summary = recorder.summarize('completed');
    expect(summary.avgNodeDurationMs).toBeUndefined();
  });
});
