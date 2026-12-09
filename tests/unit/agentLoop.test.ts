/**
 * 健澜科技 jlmedaios - S4 多轮工具内核单测（计划→工具→反思）
 *
 * 覆盖：工具结果回灌模型后模型给出结论（反思）、白名单外工具拒绝、
 *       工具不存在跳过、warning/critical 建票据并挂起（绝不执行）、
 *       票据创建失败 fail-closed、轮次/工具预算上限、结果截断脱敏。
 * 全部用注入的假 provider / 假工具，不连数据库。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { describe, expect, it } from 'bun:test';

import {
  buildToolMissingMessage,
  buildToolRejectedMessage,
  DEFAULT_MAX_TOOL_CALLS,
  MAX_TOOL_RESULT_CHARS,
  runAgentLoop,
  summarizeToolResult,
  type AgentLoopDeps,
  type KernelToolResult,
} from '../../src/bff/agents/agentLoop';
import type { AgentReply, ChatMessage, ModelProvider, ToolDefinition } from '../../src/bff/agents/modelProvider';

/** 记录调用过程的假 provider */
class FakeProvider implements ModelProvider {
  readonly received: ChatMessage[][] = [];

  constructor(private readonly replies: AgentReply[]) {}

  async chat(messages: ChatMessage[], _tools: ToolDefinition[]): Promise<AgentReply> {
    this.received.push(messages.map((m) => ({ ...m })));
    const next = this.replies.shift();
    if (!next) {
      return { content: '（无更多回复）', confidence: 'low', disclaimer: '', toolCalls: [], degraded: true };
    }
    return next;
  }
}

const TOOLS: ToolDefinition[] = [
  {
    type: 'function',
    function: { name: 'listMyPatients', description: '列出在管患者', parameters: { type: 'object' } },
  },
];

/** 构造模型发起的工具调用（AgentReply.toolCalls 口径：id / name / args） */
function toolCall(name: string, args: Record<string, unknown> = {}, id = 'call-1') {
  return { id, name, args };
}

/** 记录工具执行与审批的依赖装配 */
function makeDeps(overrides: Partial<AgentLoopDeps> = {}): AgentLoopDeps & {
  executed: string[];
  approvals: string[];
} {
  const executed: string[] = [];
  const approvals: string[] = [];
  const deps: AgentLoopDeps = {
    provider: new FakeProvider([]),
    allowedToolNames: new Set(['listMyPatients']),
    // 注册表视角：listMyPatients 已登记；reviewPrescription 已登记但不在岗位白名单；
    // createNoteDraft 已登记且在白名单（供 warning 用例覆盖）
    getToolMeta: (name) =>
      name === 'notExistTool' ? null : { name, riskLevel: 'info' },
    evaluateRisk: () => ({ approved: true, requiresApproval: false, reason: 'info 级放行' }),
    executeTool: async (name): Promise<KernelToolResult> => {
      executed.push(name);
      return { ok: true, result: { patients: ['P-1', 'P-2'] } };
    },
    requestApproval: async (req) => {
      approvals.push(req.toolName);
      return { ...req, approvalId: 'ap-1' };
    },
    ...overrides,
  };
  return Object.assign(deps, { executed, approvals });
}

describe('S4 多轮内核：计划→工具→反思', () => {
  it('工具结果回灌模型，模型基于结果给出结论', async () => {
    const provider = new FakeProvider([
      {
        content: '',
        confidence: 'medium',
        disclaimer: 'd',
        toolCalls: [toolCall('listMyPatients')],
        degraded: false,
      },
      {
        content: '您当前在管 2 位患者：P-1、P-2。',
        confidence: 'high',
        disclaimer: 'd',
        toolCalls: [],
        degraded: false,
      },
    ]);
    const deps = makeDeps({ provider });

    const result = await runAgentLoop(deps, {
      messages: [{ role: 'system', content: '你是主治医师助手' }],
      userMessage: '我有几个患者？',
      tools: TOOLS,
    });

    expect(result.turns).toBe(2);
    expect(result.toolCalls).toBe(1);
    expect(result.reply).toContain('2 位患者');
    expect(result.confidence).toBe('high');
    // 第二轮请求必须带上工具结果，模型才可能"反思"
    const secondRequest = provider.received[1];
    const toolMessage = secondRequest.find((m) => m.role === 'tool');
    expect(toolMessage).toBeDefined();
    expect(toolMessage?.content).toContain('P-1');
  });

  it('白名单外的工具被拒绝，不执行且原因回灌模型', async () => {
    const provider = new FakeProvider([
      {
        content: '',
        confidence: 'medium',
        disclaimer: 'd',
        toolCalls: [toolCall('reviewPrescription', { id: 'x' })],
        degraded: false,
      },
      {
        content: '该操作不在我的权限范围内。',
        confidence: 'medium',
        disclaimer: 'd',
        toolCalls: [],
        degraded: false,
      },
    ]);
    const deps = makeDeps({ provider });

    const result = await runAgentLoop(deps, {
      messages: [],
      userMessage: '帮我审方',
      tools: TOOLS,
    });

    expect(deps.executed).toEqual([]);
    const secondRequest = provider.received[1];
    expect(secondRequest.find((m) => m.role === 'tool')?.content).toContain('不在当前岗位允许');
  });

  it('工具不存在时跳过并回报模型', async () => {
    const provider = new FakeProvider([
      {
        content: '',
        confidence: 'medium',
        disclaimer: 'd',
        toolCalls: [toolCall('notExistTool')],
        degraded: false,
      },
      { content: '抱歉，该查询暂不可用。', confidence: 'low', disclaimer: 'd', toolCalls: [], degraded: false },
    ]);
    const deps = makeDeps({ provider });

    await runAgentLoop(deps, { messages: [], userMessage: 'x', tools: TOOLS });
    expect(deps.executed).toEqual([]);
    expect(provider.received[1].find((m) => m.role === 'tool')?.content).toContain('未在工具注册表中登记');
  });

  it('warning 级工具建审批票据并挂起，绝不执行', async () => {
    const provider = new FakeProvider([
      {
        content: '',
        confidence: 'medium',
        disclaimer: 'd',
        toolCalls: [toolCall('createNoteDraft')],
        degraded: false,
      },
    ]);
    const deps = makeDeps({
      provider,
      allowedToolNames: new Set(['listMyPatients', 'createNoteDraft']),
      getToolMeta: (name) => ({ name, riskLevel: 'warning' }),
      evaluateRisk: () => ({
        approved: false,
        requiresApproval: true,
        reason: 'warning 级，需用户本人二次确认',
      }),
    });

    const result = await runAgentLoop(deps, { messages: [], userMessage: '写病历', tools: TOOLS });

    expect(deps.executed).toEqual([]);
    expect(deps.approvals).toEqual(['createNoteDraft']);
    expect(result.pendingApproval?.approvalId).toBe('ap-1');
    expect(result.pendingApproval?.riskLevel).toBe('warning');
    // 挂起后立即结束本轮，不再发起第二轮模型调用
    expect(provider.received.length).toBe(1);
  });

  it('critical 级工具同样挂起（不因等级自动放行）', async () => {
    const provider = new FakeProvider([
      {
        content: '',
        confidence: 'medium',
        disclaimer: 'd',
        toolCalls: [toolCall('reviewPrescription')],
        degraded: false,
      },
    ]);
    const deps = makeDeps({
      provider,
      allowedToolNames: new Set(['reviewPrescription']),
      getToolMeta: (name) => ({ name, riskLevel: 'critical' }),
      evaluateRisk: () => ({
        approved: false,
        requiresApproval: true,
        reason: 'critical 级，必须经上级审批',
      }),
    });

    const result = await runAgentLoop(deps, { messages: [], userMessage: '审方', tools: TOOLS });
    expect(deps.executed).toEqual([]);
    expect(result.pendingApproval?.riskLevel).toBe('critical');
  });

  it('审批票据创建失败时 fail-closed：拒绝执行且不挂起', async () => {
    const provider = new FakeProvider([
      {
        content: '',
        confidence: 'medium',
        disclaimer: 'd',
        toolCalls: [toolCall('createNoteDraft')],
        degraded: false,
      },
    ]);
    const deps = makeDeps({
      provider,
      allowedToolNames: new Set(['listMyPatients', 'createNoteDraft']),
      getToolMeta: (name) => ({ name, riskLevel: 'warning' }),
      evaluateRisk: () => ({ approved: false, requiresApproval: true, reason: '需审批' }),
      requestApproval: async () => null,
    });

    const result = await runAgentLoop(deps, { messages: [], userMessage: '写病历', tools: TOOLS });
    expect(deps.executed).toEqual([]);
    expect(result.pendingApproval).toBeUndefined();
  });

  it('达到工具预算上限时停止循环并给出兜底结论', async () => {
    const provider = new FakeProvider([
      {
        content: '',
        confidence: 'medium',
        disclaimer: 'd',
        toolCalls: [toolCall('listMyPatients', {}, 'c1')],
        degraded: false,
      },
      {
        content: '',
        confidence: 'medium',
        disclaimer: 'd',
        toolCalls: [toolCall('listMyPatients', {}, 'c2')],
        degraded: false,
      },
    ]);
    const deps = makeDeps({ provider });

    const result = await runAgentLoop(deps, {
      messages: [],
      userMessage: 'x',
      tools: TOOLS,
      maxToolCalls: 2,
      maxTurns: 5,
    });
    expect(result.toolCalls).toBe(2);
    expect(provider.received.length).toBe(2);
    expect(result.reply.length).toBeGreaterThan(0);
  });

  it('模型无工具调用时一轮收敛', async () => {
    const provider = new FakeProvider([
      { content: '好的。', confidence: 'high', disclaimer: 'd', toolCalls: [], degraded: false },
    ]);
    const deps = makeDeps({ provider });
    const result = await runAgentLoop(deps, { messages: [], userMessage: 'hi', tools: TOOLS });
    expect(result.turns).toBe(1);
    expect(result.reply).toBe('好的。');
  });

  it('上游降级时标记 degraded 且不伪造工具执行', async () => {
    const provider = new FakeProvider([
      { content: '已切换到本地辅助模式。', confidence: 'low', disclaimer: 'd', toolCalls: [], degraded: true },
    ]);
    const deps = makeDeps({ provider });
    const result = await runAgentLoop(deps, { messages: [], userMessage: 'hi', tools: TOOLS });
    expect(result.degraded).toBe(true);
    expect(deps.executed).toEqual([]);
  });

  it('工具结果超长时截断，避免上下文膨胀', () => {
    const long = 'x'.repeat(MAX_TOOL_RESULT_CHARS + 500);
    const summary = summarizeToolResult({ ok: true, result: { big: long } });
    expect(summary.length).toBeLessThanOrEqual(MAX_TOOL_RESULT_CHARS + 20);
    expect(summary).toContain('已截断');
  });

  it('工具执行失败时明确标注失败而非静默', () => {
    expect(summarizeToolResult({ ok: false, result: null, error: '患者不存在' })).toContain(
      '工具执行失败',
    );
    expect(summarizeToolResult({ ok: true, result: null })).toContain('无返回内容');
  });

  it('默认预算常量受保护', () => {
    expect(DEFAULT_MAX_TOOL_CALLS).toBeGreaterThan(0);
    expect(buildToolRejectedMessage('x')).toContain('不在当前岗位允许');
    expect(buildToolMissingMessage('y')).toContain('未在工具注册表中登记');
  });
});
