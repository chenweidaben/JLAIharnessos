/**
 * 健澜科技 jlmedaios - MEDMUSE 多轮工具内核（S4）
 *
 * 断链诊断（AI 原生生效度审计）：
 *   agentEngine 只调一次 provider.chat()——模型发起 tool_calls 后，BFF 执行工具、
 *   把结果写进 medmuse_messages 就直接拼进回复，**模型从未看到工具结果**，
 *   也无法基于结果再推理一轮。核心 MedicalAgentLoop 早已实现「计划→工具→反思」
 *   多轮语义，却从未接入生产路径（src/core 仅被自身单测引用）。
 *
 * 本模块提供 BFF 生产路径的多轮内核：
 *   ① 模型调用 → ② 工具裁决（Sentinel 风险权威）→ ③ 工具执行 → ④ 结果回灌模型
 *   → ⑤ 模型基于结果给出最终结论（反思）；warning / critical 级工具不执行，
 *   走审批票据并挂起（与既有 pendingApproval 契约一致）。
 *
 * 为什么不在 BFF 里直接 new MedicalAgentLoop：
 *   核心内核硬绑定 ① Anthropic 形状的 ILLMClient、② zod schema 的工具定义
 *   （其 extractInputSchema 还会丢掉工具参数名）、③ 核心 ToolRiskManager 风险裁决。
 *   BFF 侧的真实权威是 OpenAI 兼容 provider + JSON Schema 工具表 + Sentinel
 *   （info/warning/critical）+ medmuse_approvals 审批票据。强行复用核心类会在
 *   同一条链路上并存两套风险裁决，且 BFF 工具参数会丢失——比不复用更危险。
 *   因此本模块对齐核心内核的**事件契约与轮次语义**，核心类保持不变，
 *   未来若核心完成 provider 中立化，可按本模块的依赖注入形状直接替换。
 *
 * 医疗安全（依据宪法第三章 / 第七章）：
 *   - warning / critical 工具绝不自动执行：一律建审批票据并挂起；
 *   - 工具结果回灌模型时截断长度，避免上下文膨胀与超长患者数据外泄；
 *   - 工具调用只允许岗位白名单内的工具，其余一律拒绝并回报模型；
 *   - 回合级反馈、幂等键、落库语义沿用既有 agentEngine 行为，不做弱化。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import type { MedicalAgentLoopEvent } from '@/core/agent/MedicalAgentLoop';

import {
  type ChatMessage,
  type Confidence,
  DEFAULT_DISCLAIMER,
  type ModelProvider,
  type ToolDefinition,
} from './modelProvider';

/* ------------------------------------------------------------------ */
/* 类型                                                                */
/* ------------------------------------------------------------------ */

/** BFF 侧风险等级（与 Sentinel 口径一致：info / warning / critical） */
export type KernelRiskLevel = 'info' | 'warning' | 'critical';

/** 工具元信息（只读最小集，避免内核层依赖完整工具注册表） */
export interface KernelToolMeta {
  name: string;
  riskLevel: KernelRiskLevel;
}

/** 风险裁决结果（与 Sentinel 语义对齐：requiresApproval 时绝不执行） */
export interface KernelRiskDecision {
  approved: boolean;
  requiresApproval: boolean;
  reason: string;
}

/** 工具执行结果 */
export interface KernelToolResult {
  ok: boolean;
  result: unknown;
  error?: string;
}

/** 需要审批挂起时的信息 */
export interface KernelApprovalRequest {
  toolName: string;
  args: Record<string, unknown>;
  riskLevel: KernelRiskLevel;
  reason: string;
  /** 审批票据 id（建票据成功时回填） */
  approvalId?: string;
}

/** 内核依赖（全部注入，便于单测与后续替换实现） */
export interface AgentLoopDeps {
  /** 模型提供者（OpenAI 兼容，含重试 / 熔断 / 模板降级） */
  provider: ModelProvider;
  /** 查询工具元信息；返回 null 表示工具不存在 */
  getToolMeta: (name: string) => KernelToolMeta | null;
  /** 风险裁决（Sentinel 权威实现注入） */
  evaluateRisk: (
    name: string,
    riskLevel: KernelRiskLevel,
  ) => KernelRiskDecision;
  /** 工具执行（注入既有 defaultToolExecutor） */
  executeTool: (
    name: string,
    args: Record<string, unknown>,
  ) => Promise<KernelToolResult>;
  /** 岗位允许的工具名白名单 */
  allowedToolNames: ReadonlySet<string>;
  /** 需要审批时建票据并返回挂起信息；返回 null 表示票据创建失败 */
  requestApproval: (
    req: KernelApprovalRequest,
  ) => Promise<KernelApprovalRequest | null>;
  /** 工具调用事件回调（用于落库 tool_calls / tool_result） */
  onToolCall?: (info: {
    callId: string;
    toolName: string;
    args: Record<string, unknown>;
    result?: KernelToolResult;
    blocked?: boolean;
    reason?: string;
  }) => Promise<void> | void;
}

/** 内核输入 */
export interface AgentLoopInput {
  /** 上下文消息（system + 学习上下文 + 历史），不含本轮用户输入 */
  messages: ChatMessage[];
  /** 本轮用户输入 */
  userMessage: string;
  /** 可用工具（OpenAI function calling 定义） */
  tools: ToolDefinition[];
  /** 最大轮次（默认 4） */
  maxTurns?: number;
  /** 最大工具调用次数（默认 8） */
  maxToolCalls?: number;
}

/** 内核产出 */
export interface AgentLoopResult {
  /** 最终回复正文（模型基于工具结果给出的结论） */
  reply: string;
  confidence: Confidence;
  disclaimer: string;
  /** 实际执行轮数 */
  turns: number;
  /** 实际工具调用次数（含被拦截的） */
  toolCalls: number;
  /** 是否发生上游降级（模板兜底） */
  degraded: boolean;
  /** 需要审批挂起的工具信息 */
  pendingApproval?: KernelApprovalRequest;
  /** 主循环事件流（与核心内核契约一致，便于 UI / 观测复用） */
  events: MedicalAgentLoopEvent[];
}

/* ------------------------------------------------------------------ */
/* 常量                                                                */
/* ------------------------------------------------------------------ */

/** 默认最大轮次：模型 → 工具 → 反思，通常 2~3 轮收敛 */
export const DEFAULT_MAX_TURNS = 4;

/** 默认最大工具调用次数：防止工具循环打爆上游与数据库 */
export const DEFAULT_MAX_TOOL_CALLS = 8;

/** 工具结果回灌模型的最大字符数（与核心内核 2000 对齐） */
export const MAX_TOOL_RESULT_CHARS = 2000;

/* ------------------------------------------------------------------ */
/* 工具                                                                */
/* ------------------------------------------------------------------ */

/** 把工具结果压成回灌模型的文本（截断 + 失败显式标注） */
export function summarizeToolResult(result: KernelToolResult): string {
  if (!result.ok) {
    return `[工具执行失败] ${result.error ?? '未知错误'}`;
  }
  if (result.result === null || result.result === undefined) {
    return '[工具执行完成，无返回内容]';
  }
  let text: string;
  try {
    const json = JSON.stringify(result.result);
    text = typeof json === 'string' ? json : '';
  } catch {
    text = typeof result.result === 'string' ? result.result : '';
  }
  if (text.length > MAX_TOOL_RESULT_CHARS) {
    return `${text.slice(0, MAX_TOOL_RESULT_CHARS)}…[已截断]`;
  }
  return text || '[工具执行完成，无返回内容]';
}

/** 岗位白名单外的工具：拒绝并回报模型（不执行、不静默） */
export function buildToolRejectedMessage(name: string): string {
  return `[工具不可用] ${name} 不在当前岗位允许的工具范围内，已拒绝执行。`;
}

/** 工具不存在时的回灌文本 */
export function buildToolMissingMessage(name: string): string {
  return `[工具不存在] ${name} 未在工具注册表中登记，已跳过。`;
}

/* ------------------------------------------------------------------ */
/* 内核                                                                */
/* ------------------------------------------------------------------ */

/**
 * runAgentLoop：执行一轮「计划 → 工具 → 反思」多轮内核。
 *
 * 流程：
 *  1. 组装消息（本轮用户输入挂在末尾）；
 *  2. 循环调用模型：模型给出 tool_calls → 逐个裁决并执行 → 结果回灌 → 下一轮；
 *  3. 模型不再请求工具时，其正文即最终结论（反思结果）；
 *  4. warning / critical 工具：建审批票据、挂起并立即结束本轮；
 *  5. 达到轮次 / 工具预算上限时，以最后一轮的正文兜底，绝不无限循环。
 *
 * 全程不抛错：上游异常由 provider 内部降级为模板兜底；工具异常收敛为
 * 「工具执行失败」文本回灌模型，由模型自行判断，不阻断诊疗会话。
 */
export async function runAgentLoop(
  deps: AgentLoopDeps,
  input: AgentLoopInput,
): Promise<AgentLoopResult> {
  const maxTurns = Math.max(1, input.maxTurns ?? DEFAULT_MAX_TURNS);
  const maxToolCalls = Math.max(1, input.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS);

  const events: MedicalAgentLoopEvent[] = [];
  const messages: ChatMessage[] = [
    ...input.messages,
    { role: 'user', content: input.userMessage },
  ];

  let turns = 0;
  let toolCallCount = 0;
  let degraded = false;
  let confidence: Confidence = 'medium';
  let disclaimer = DEFAULT_DISCLAIMER;
  let finalText = '';
  let pendingApproval: KernelApprovalRequest | undefined;

  events.push({ type: 'response_start', timestamp: Date.now() });

  while (turns < maxTurns) {
    turns += 1;

    const reply = await deps.provider.chat(messages, input.tools);
    if (reply.degraded) degraded = true;
    if (reply.confidence) confidence = reply.confidence;
    if (reply.disclaimer) disclaimer = reply.disclaimer;

    const text = (reply.content ?? '').trim();
    if (text) {
      events.push({ type: 'response_delta', text, timestamp: Date.now() });
      finalText = text;
    }

    if (reply.toolCalls.length === 0) {
      events.push({ type: 'response_end', text: finalText, timestamp: Date.now() });
      break;
    }

    // 模型发起工具调用：写入 assistant 消息（含 tool_calls），供上游识别上下文
    messages.push({
      role: 'assistant',
      content: text,
      tool_calls: reply.toolCalls.map((call) => ({
        id: call.id,
        type: 'function' as const,
        function: {
          name: call.name,
          arguments: JSON.stringify(call.args ?? {}),
        },
      })),
    });

    for (const call of reply.toolCalls) {
      toolCallCount += 1;
      events.push({
        type: 'tool_call_start',
        callId: call.id,
        toolName: call.name,
        input: call.args ?? {},
        timestamp: Date.now(),
      });

      const toolResult = await dispatchToolCall(deps, call);
      if (toolResult.approval) {
        pendingApproval = toolResult.approval;
        events.push({
          type: 'tool_call_end',
          callId: call.id,
          toolName: call.name,
          success: false,
          summary: toolResult.approval.reason,
          durationMs: toolResult.durationMs,
          timestamp: Date.now(),
        });
        break;
      }

      const summary = toolResult.summary ?? '';
      events.push({
        type: 'tool_call_end',
        callId: call.id,
        toolName: call.name,
        success: toolResult.ok,
        summary,
        durationMs: toolResult.durationMs,
        timestamp: Date.now(),
      });

      // 工具结果回灌模型：这是「反思」的关键——模型必须看到结果才能给结论
      messages.push({
        role: 'tool',
        content: summary,
        tool_call_id: call.id,
      });
    }

    events.push({
      type: 'turn_end',
      turn: turns,
      toolCallsThisTurn: reply.toolCalls.length,
      timestamp: Date.now(),
    });

    if (pendingApproval) break;

    if (toolCallCount >= maxToolCalls) {
      finalText =
        finalText ||
        '已达到本轮工具调用上限，未给出完整结论，请缩小问题范围后重试。';
      break;
    }
  }

  if (!finalText) {
    finalText = '本轮未产出有效结论，请补充信息后重试。';
  }

  events.push({
    type: 'done',
    output: finalText,
    toolCalls: [],
    turns,
    totalToolCalls: toolCallCount,
    tokensUsed: { input: 0, output: 0 },
    timestamp: Date.now(),
  });

  return {
    reply: finalText,
    confidence,
    disclaimer,
    turns,
    toolCalls: toolCallCount,
    degraded,
    pendingApproval,
    events,
  };
}

/** 单次工具调用的内部结果 */
interface DispatchOutcome {
  ok: boolean;
  summary: string;
  durationMs: number;
  approval?: KernelApprovalRequest;
}

/**
 * dispatchToolCall：工具裁决 + 执行 + 留痕。
 *
 * 顺序固定：存在性 → 岗位白名单 → 风险裁决 → 执行。
 * 存在性先于白名单，区分「模型臆造的工具」与「本岗位无权用的工具」，
 * 两者都不执行，但给模型的反馈必须准确，否则模型会反复重试同一个调用。
 * 任一步不通过都不执行工具，并把原因回灌模型，让模型明确告知用户而非静默。
 */
async function dispatchToolCall(
  deps: AgentLoopDeps,
  call: { id: string; name: string; args: Record<string, unknown> },
): Promise<DispatchOutcome> {
  const startedAt = Date.now();
  const args = call.args ?? {};

  const meta = deps.getToolMeta(call.name);
  if (!meta) {
    const reason = buildToolMissingMessage(call.name);
    await deps.onToolCall?.({
      callId: call.id,
      toolName: call.name,
      args,
      blocked: true,
      reason,
    });
    return { ok: false, summary: reason, durationMs: Date.now() - startedAt };
  }

  if (!deps.allowedToolNames.has(call.name)) {
    const reason = buildToolRejectedMessage(call.name);
    await deps.onToolCall?.({
      callId: call.id,
      toolName: call.name,
      args,
      blocked: true,
      reason,
    });
    return { ok: false, summary: reason, durationMs: Date.now() - startedAt };
  }

  const decision = deps.evaluateRisk(call.name, meta.riskLevel);
  if (decision.requiresApproval || !decision.approved) {
    const request: KernelApprovalRequest = {
      toolName: call.name,
      args,
      riskLevel: meta.riskLevel,
      reason: decision.reason,
    };
    const ticket = await deps.requestApproval(request);
    if (!ticket) {
      // 票据创建失败：按 fail-closed 处理，绝不降级为直接执行
      const reason = `[工具已拦截] ${call.name} 需要审批但审批票据创建失败，已拒绝执行。`;
      await deps.onToolCall?.({
        callId: call.id,
        toolName: call.name,
        args,
        blocked: true,
        reason,
      });
      return { ok: false, summary: reason, durationMs: Date.now() - startedAt };
    }
    await deps.onToolCall?.({
      callId: call.id,
      toolName: call.name,
      args,
      blocked: true,
      reason: decision.reason,
    });
    return {
      ok: false,
      summary: decision.reason,
      durationMs: Date.now() - startedAt,
      approval: ticket,
    };
  }

  const result = await deps.executeTool(call.name, args);
  const summary = summarizeToolResult(result);
  await deps.onToolCall?.({
    callId: call.id,
    toolName: call.name,
    args,
    result,
  });
  return { ok: result.ok, summary, durationMs: Date.now() - startedAt };
}

/** 供观测使用的工具定义名集合（避免把完整 schema 泄漏到日志） */
export function listToolNames(tools: readonly ToolDefinition[]): string[] {
  return tools.map((t) => t.function.name);
}
