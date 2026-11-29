/**
 * 健澜AI原生医院操作系统OS - WorkflowContext 运行时上下文纯内存单元测试
 *
 * 覆盖：初始化默认值与透传、节点记录台账（开始/完成/失败/状态/重试计数/输出保留）、
 * 待人工任务台账幂等与只读副本、变量读写与隔离、局部作用域栈与栈顶优先、
 * 表达式上下文 nodes 映射、求值/布尔/模板渲染、数据映射、快照与断点回填。
 * 上下文为纯内存结构，无 DB/网络/定时器依赖；断言不依赖具体时间戳。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import { WorkflowContext } from '@/orchestrator/engine/context.js';

function makeContext(init: Partial<ConstructorParameters<typeof WorkflowContext>[0]> = {}): WorkflowContext {
  return new WorkflowContext({
    trigger: { type: 'manual', traceId: 'trace-ctx-001' },
    instanceId: 'inst-ctx-001',
    ...init,
  });
}

describe('WorkflowContext - 初始化', () => {
  it('缺省 input/vars/patient/user 为空对象，trigger/instanceId 透传', () => {
    const ctx = makeContext();
    expect(ctx.input).toEqual({});
    expect(ctx.patient).toEqual({});
    expect(ctx.user).toEqual({});
    expect(ctx.trigger.traceId).toBe('trace-ctx-001');
    expect(ctx.instanceId).toBe('inst-ctx-001');
    expect(ctx.getVariables()).toEqual({});
  });

  it('入参与变量默认值被保留', () => {
    const ctx = makeContext({
      input: { name: '张三' },
      variables: { threshold: 7.0 },
      patient: { mrn: 'P001' },
      user: { role: 'doctor' },
    });
    expect(ctx.input.name).toBe('张三');
    expect(ctx.getVariables()).toEqual({ threshold: 7.0 });
    expect(ctx.patient.mrn).toBe('P001');
    expect(ctx.user.role).toBe('doctor');
  });
});

describe('WorkflowContext - 节点记录台账', () => {
  it('markNodeStarted 标记 running 并累计重试次数', () => {
    const ctx = makeContext();
    ctx.markNodeStarted('n1');
    const first = ctx.getRecord('n1');
    expect(first).toBeDefined();
    expect(first?.state).toBe('running');
    expect(first?.attempts).toBe(1);
    expect(first?.startedAt).toBeTypeOf('number');
    ctx.markNodeStarted('n1');
    const second = ctx.getRecord('n1');
    expect(second?.attempts).toBe(2);
  });

  it('markNodeCompleted 落完成态/输出/tokens 并保留 startedAt 与重试次数', () => {
    const ctx = makeContext();
    ctx.markNodeStarted('n1');
    ctx.markNodeCompleted('n1', { glucose: 8.4 }, { input: 12, output: 30 });
    const rec = ctx.getRecord('n1');
    expect(rec).toBeDefined();
    expect(rec?.state).toBe('completed');
    expect(rec?.output).toEqual({ glucose: 8.4 });
    expect(rec?.tokens).toEqual({ input: 12, output: 30 });
    expect(rec?.attempts).toBe(1);
    expect(rec?.startedAt).toBeTypeOf('number');
    expect(rec?.finishedAt).toBeTypeOf('number');
    expect(rec?.durationMs).toBeGreaterThanOrEqual(0);
    expect(ctx.getNodeOutput('n1')).toEqual({ glucose: 8.4 });
  });

  it('markNodeFailed 落失败态与错误信息，并保留既有输出', () => {
    const ctx = makeContext();
    ctx.markNodeStarted('n1');
    ctx.markNodeCompleted('n1', { partial: 1 });
    ctx.markNodeFailed('n1', '模型调用超时');
    const rec = ctx.getRecord('n1');
    expect(rec?.state).toBe('failed');
    expect(rec?.error).toBe('模型调用超时');
    expect(rec?.output).toEqual({ partial: 1 });
  });

  it('markNodeState 改写状态；getAllRecords 返回全部记录', () => {
    const ctx = makeContext();
    ctx.markNodeStarted('a');
    ctx.markNodeStarted('b');
    ctx.markNodeState('a', 'waiting_human');
    expect(ctx.getRecord('a')?.state).toBe('waiting_human');
    const all = ctx.getAllRecords();
    expect(all).toHaveLength(2);
    expect(all.map((r) => r.nodeId).sort()).toEqual(['a', 'b']);
  });

  it('未登记节点记录返回 undefined', () => {
    const ctx = makeContext();
    expect(ctx.getRecord('missing')).toBeUndefined();
    expect(ctx.getNodeOutput('missing')).toBeUndefined();
  });
});

describe('WorkflowContext - 待人工任务台账', () => {
  it('登记幂等，重复 ID 不重复入列', () => {
    const ctx = makeContext();
    ctx.addPendingHumanTask('h1');
    ctx.addPendingHumanTask('h1');
    ctx.addPendingHumanTask('h2');
    expect(ctx.getPendingHumanTasks()).toEqual(['h1', 'h2']);
  });

  it('移除存在的任务，不存在的 ID 不影响台账', () => {
    const ctx = makeContext();
    ctx.addPendingHumanTask('h1');
    ctx.addPendingHumanTask('h2');
    ctx.removePendingHumanTask('h1');
    expect(ctx.getPendingHumanTasks()).toEqual(['h2']);
    ctx.removePendingHumanTask('nope');
    expect(ctx.getPendingHumanTasks()).toEqual(['h2']);
  });

  it('getPendingHumanTasks 返回只读副本，外部篡改不影响内部', () => {
    const ctx = makeContext();
    ctx.addPendingHumanTask('h1');
    const copy = ctx.getPendingHumanTasks();
    copy.push('h-hacked');
    expect(ctx.getPendingHumanTasks()).toEqual(['h1']);
  });

  it('restorePendingHumanTasks 清空后按列表重建并去重', () => {
    const ctx = makeContext();
    ctx.addPendingHumanTask('old');
    ctx.restorePendingHumanTasks(['h1', 'h2', 'h1']);
    expect(ctx.getPendingHumanTasks()).toEqual(['h1', 'h2']);
  });
});

describe('WorkflowContext - 变量与局部作用域', () => {
  it('setVariable/getVariables 读写全局变量，getVariables 为只读副本', () => {
    const ctx = makeContext({ variables: { a: 1 } });
    ctx.setVariable('b', 2);
    const vars = ctx.getVariables();
    expect(vars).toEqual({ a: 1, b: 2 });
    vars.c = 99;
    expect(ctx.getVariables()).toEqual({ a: 1, b: 2 });
  });

  it('mergeVariables 合并外部变量到全局变量', () => {
    const ctx = makeContext({ variables: { a: 1 } });
    ctx.mergeVariables({ b: 2, a: 10 });
    expect(ctx.getVariables()).toEqual({ a: 10, b: 2 });
  });

  it('pushScope/popScope 进出局部作用域，栈顶变量优先覆盖', () => {
    const ctx = makeContext({ variables: { shared: 'vars', outer: 1 } });
    ctx.pushScope({ shared: 'scope1', only1: 'x' });
    ctx.pushScope({ shared: 'scope2' });
    const root = ctx.buildExpressionContext();
    expect(root.shared).toBe('scope2');
    expect(root.only1).toBe('x');
    const rootVars = root.vars as Record<string, unknown>;
    expect(rootVars.outer).toBe(1);
    expect(rootVars.shared).toBe('vars');
    ctx.popScope();
    const afterPop = ctx.buildExpressionContext();
    expect(afterPop.shared).toBe('scope1');
    expect(afterPop.only1).toBe('x');
    ctx.popScope();
    const empty = ctx.buildExpressionContext();
    expect(empty.shared).toBeUndefined();
    expect((empty.vars as Record<string, unknown>).shared).toBe('vars');
  });
});

describe('WorkflowContext - 表达式上下文与映射', () => {
  it('buildExpressionContext 将节点输出/状态/错误映射到 nodes 根', () => {
    const ctx = makeContext({ input: { name: '张三' } });
    ctx.markNodeCompleted('lab', { glucose: 8.4 });
    const root = ctx.buildExpressionContext();
    expect((root.input as Record<string, unknown>).name).toBe('张三');
    const lab = (root.nodes as Record<string, unknown>).lab as Record<string, unknown>;
    expect((lab.output as Record<string, unknown>).glucose).toBe(8.4);
    expect(lab.state).toBe('completed');
  });

  it('evaluate/evaluateBool/render 经上下文取值', () => {
    const ctx = makeContext({ input: { name: '张三', age: 65 } });
    ctx.markNodeCompleted('lab', { glucose: 8.4 });
    expect(ctx.evaluate('input.name')).toBe('张三');
    expect(ctx.evaluateBool('input.age >= 18')).toBe(true);
    expect(ctx.render('患者 ${input.name}，血糖 ${nodes.lab.output.glucose}')).toBe('患者 张三，血糖 8.4');
  });

  it('applyMapping 逐字段求值表达式并聚合为对象', () => {
    const ctx = makeContext({ input: { glucose: 8.4 } });
    const out = ctx.applyMapping({
      glucose: 'input.glucose',
      highRisk: 'input.glucose > 7.0',
      label: '"血糖"',
    });
    expect(out.glucose).toBe(8.4);
    expect(out.highRisk).toBe(true);
    expect(out.label).toBe('血糖');
  });
});

describe('WorkflowContext - 快照与断点回填', () => {
  it('snapshot 包含 input/vars/patient/user/trigger/instanceId/records', () => {
    const ctx = makeContext({
      input: { name: '张三' },
      variables: { t: 1 },
      patient: { mrn: 'P001' },
      user: { role: 'doctor' },
    });
    ctx.markNodeCompleted('n1', { v: 1 });
    const snap = ctx.snapshot();
    expect(snap.input).toEqual({ name: '张三' });
    expect(snap.vars).toEqual({ t: 1 });
    expect(snap.patient).toEqual({ mrn: 'P001' });
    expect(snap.user).toEqual({ role: 'doctor' });
    expect(snap.instanceId).toBe('inst-ctx-001');
    expect(snap.records).toHaveLength(1);
  });

  it('restoreCompletedRecords 回填节点记录，restoreInput/restoreActorContext 合并上下文', () => {
    const ctx = makeContext();
    ctx.restoreCompletedRecords({
      n1: { nodeId: 'n1', state: 'completed', output: { v: 1 }, startedAt: 1, finishedAt: 2, durationMs: 1 },
    });
    expect(ctx.getNodeOutput('n1')).toEqual({ v: 1 });
    ctx.restoreInput({ name: '李四' });
    ctx.restoreActorContext({ mrn: 'P002' }, { role: 'nurse' });
    expect(ctx.input.name).toBe('李四');
    expect(ctx.patient.mrn).toBe('P002');
    expect(ctx.user.role).toBe('nurse');
  });
});
