/**
 * MEDMUSE agent 执行引擎 - 单轮对话编排：上下文拼装、模型调用、工具裁决、落库。
 *
 * 医疗安全：
 *   - 上下文窗口最近 20 轮，更早消息折叠为摘要占位，避免 prompt 爆炸；
 *   - 每条 agent 回复强制带 confidence + disclaimer；
 *   - warning/critical 工具绝不自动执行，写 medmuse_approvals 并挂起；
 *   - Idempotency-Key 命中缓存直接回放上次结果，防重放。
 *
 * S4（Agent 内核接入生产）：
 *   模型调用路径抽象为「内核」——runAgentTurn 的对外契约完全不变（单调用路径），
 *   内部由 MEDMUSE_AGENT_LOOP 开关决定走多轮内核（agentLoop.ts，默认）还是
 *   单次调用（旧路径）。多轮内核让模型在拿到工具结果后再给结论（计划→工具→反思），
 *   旧路径下模型发起 tool_calls 后拿不到结果，只能给出不含数据的中空结论。
 *   开关可一键回滚到旧路径，属生产灰度手段而非架构分叉。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { getAgentContext, recordAgentTurnFeedback } from './agentContext';
import {
  type AgentLoopDeps,
  type KernelApprovalRequest,
  type KernelToolResult,
  runAgentLoop,
} from './agentLoop';
import { recordCall } from './agentMetrics';
import { getAgentEntry } from './agentRegistry';
import { splitForSummary } from './contextSummary';
import { anchorEvidence } from './evidenceCitationBridge';
import { buildAnchorGapReport } from './evidenceAnchorPolicy';
import { buildCitationBlock,searchKnowledge } from './kbSearchTool';
import {
  appendMessage,
  consumeIdempotencyKey,
  getSessionById,
  listMessages,
  type MedmuseAgentRow,
  saveIdempotencyResponse,
  touchSession,
  upsertSessionSummary,
} from './medmuseRepo';
import { type AgentReply, type ChatMessage, type Confidence,DEFAULT_DISCLAIMER, getModelProvider, type ToolDefinition } from './modelProvider';
import { createApprovalTicket,evaluate } from './sentinel';
import {
  defaultToolExecutor,
  getTool,
  listOpenAiTools,
  type ToolContext,
} from './toolRegistry';

/** 拉取历史的窗口：超阈值后用于覆盖早期对话做规则压缩 */
const CONTEXT_FETCH_LIMIT = 200;

/**
 * 内核开关：true = 多轮内核（默认），false = 单次调用（旧路径，可一键回滚）。
 *
 * 取值口径：'1' / 'true' / 'on' / 'kernel' 显式开启；'0' / 'false' / 'off' /
 * 'legacy' 显式关闭；未设置时默认开启多轮内核（生产路径）。
 */
export function isMultiTurnKernelEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const raw = (env.MEDMUSE_AGENT_LOOP ?? '').trim().toLowerCase();
  if (raw === '') return true;
  if (raw === '0' || raw === 'false' || raw === 'off' || raw === 'legacy') return false;
  return true;
}

/**
 * S5 证据锚定开关：true = 引用协议路径（版本 + 逐句回链 + 证据级别守卫，默认），
 * false = 旧纯标题列表（可一键回滚）。口径与内核开关一致。
 */
export function isEvidenceAnchorEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const raw = (env.MEDMUSE_EVIDENCE_ANCHOR ?? '').trim().toLowerCase();
  if (raw === '') return true;
  if (raw === '0' || raw === 'false' || raw === 'off' || raw === 'legacy') return false;
  return true;
}

/**
 * S9 C3 结构化拒答开关（**默认关闭**）：只有显式开启时，S9 缺口策略的 REFUSE 文案才会取代
 * 旧引用块。默认关闭的原因：拒答口径需院内药事/质控/医务三方确认，未确认前不得改变对外话术。
 */
export function isAnchorRefusalEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const raw = (env.MEDMUSE_ANCHOR_REFUSAL ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'on' || raw === 'yes' || raw === 'enabled';
}

/**
 * 由证据锚定结果拼引用块：
 *  - 命中且有可信引用 → 返回结构化 block（含版本、逐句回链、冲突提示）；
 *  - 拒答形态（无依据 / 无引用主张）→ 返回守卫拒答文案，绝不追加虚构引用；
 *  - 校验 BLOCK → 不追加结构化块（避免把未闭合引用当可信结论）。
 *  - S9 C3（`MEDMUSE_ANCHOR_REFUSAL=1`，默认关闭）→ 缺口策略判定 REFUSE 时改抛结构化拒答文案。
 */
export function buildAnchoredCitationBlock(
  modelReply: string,
  hits: ReturnType<typeof searchKnowledge>,
  env: Record<string, string | undefined> = process.env,
): string {
  const result = anchorEvidence(modelReply, hits);
  if (isAnchorRefusalEnabled(env)) {
    // 只在 REFUSE 时接管话术；PASS/CAUTION 继续走 S5 既有块，避免静默扩面。
    const report = buildAnchorGapReport(result);
    if (report.decision === 'REFUSE' && report.refusal) return report.refusal;
  }
  if (result.markedNoEvidence) {
    // 命中为空时旧行为是不追加任何块；保持向后兼容，不因 S5 引入额外拒答文案。
    if (hits.length === 0) return '';
    // 有命中但候选无引用：不伪造锚定，退回旧纯标题列表保证可读性。
    return buildCitationBlock(hits);
  }
  if (result.verdict === 'BLOCK') {
    // 引用未闭合 / 必填缺失：不把结构化块当可信结论，退回旧列表。
    return buildCitationBlock(hits);
  }
  return result.block;
}

export interface RunAgentTurnInput {
  agent: MedmuseAgentRow;
  userId: string;
  sessionId: string;
  userMessage: string;
  idempotencyKey?: string;
  confirmed?: boolean;
  /** 当前登录医生科室编码（可空）：用于拉取科室知识段学习上下文 */
  deptCode?: string;
}

export interface PendingApprovalInfo {
  approvalId: string;
  toolName: string;
  riskLevel: 'info' | 'warning' | 'critical';
  reason: string;
}

export interface RunAgentTurnResult {
  reply: string;
  confidence: Confidence;
  disclaimer: string;
  newMessages: {
    role: 'user' | 'agent' | 'tool';
    content: string;
    toolCalls?: unknown;
    toolResult?: unknown;
  }[];
  pendingApproval?: PendingApprovalInfo;
  cached?: boolean;
}

function toChatHistoryRole(m: { role: string }): 'system' | 'user' | 'assistant' | 'tool' {
  if (m.role === 'agent') return 'assistant';
  if (m.role === 'user' || m.role === 'tool') return m.role;
  return 'system';
}

export async function runAgentTurn(input: RunAgentTurnInput): Promise<RunAgentTurnResult> {
  // 健康度埋点：入口打时戳；try 体内任一 return 前置 ok=true，抛错则保持 false。
  const startedAt = Date.now();
  const { agent } = input;
  let ok = false;

  try {
  const { userId, sessionId, userMessage, idempotencyKey, confirmed } = input;
  const newMessages: RunAgentTurnResult['newMessages'] = [];

  // 0. 会话归属校验
  const session = await getSessionById(sessionId);
  if (!session || session.user_id !== userId) {
    throw new Error('SESSION_NOT_FOUND');
  }

  // 1. 幂等键：命中已消费缓存直接回放
  if (idempotencyKey) {
    const { cached } = await consumeIdempotencyKey({ key: idempotencyKey, sessionId, userId });
    if (cached?.consumed_at && cached.response) {
      ok = true;
      return { ...(cached.response as RunAgentTurnResult), cached: true };
    }
  }

  // 2. 落用户消息（带幂等键）
  const userRow = await appendMessage({
    sessionId,
    role: 'user',
    content: userMessage,
    idempotencyKey: idempotencyKey ?? null,
  });
  newMessages.push({ role: 'user', content: userMessage });

  // 3. 拼上下文：历史超 20 条时，早期 N 条压缩为规则摘要 + 最近 10 条原文；
  //    未超阈值则保留全部历史原文（行为与压缩前一致）。
  const history = (await listMessages(sessionId, CONTEXT_FETCH_LIMIT)).filter(
    (m) => m.id !== userRow.id,
  );
  const { recent, summary } = splitForSummary(history);
  // 3.5 学习上下文注入（依据宪法第三章：六路学习数据各自降级，脱敏快照，
  //     失败不阻断主流程）：患者画像 > 医生偏好 > 反馈进化 > 策略权重 >
  //     组织记忆 > 科室知识，拼到 system 段。
  const learningCtx = await getAgentContext(
    userId,
    session.patient_id,
    input.deptCode,
  );
  const messages: ChatMessage[] = [{ role: 'system', content: agent.system_prompt }];
  if (learningCtx.contextText) {
    messages.push({ role: 'system', content: learningCtx.contextText });
  }
  if (summary) {
    messages.push({ role: 'system', content: summary });
    // 摘要落库（写 sessions.context_summary，不进入消息流）
    await upsertSessionSummary(sessionId, summary);
  }
  for (const m of recent) {
    messages.push({ role: toChatHistoryRole(m), content: m.content ?? '' });
  }

  // 4. 岗位允许的工具子集
  const entry = getAgentEntry(agent.role_code);
  const allowedNames = new Set(entry?.allowedTools ?? []);
  const tools: ToolDefinition[] = listOpenAiTools().filter((t) => allowedNames.has(t.function.name));

  // 5. 执行内核：默认多轮（计划→工具→反思），开关可回滚到单次调用旧路径
  const execCtx: ToolContext = {
    userId,
    sessionId,
    patientId: session.patient_id,
    confirmed,
  };

  const useKernel = isMultiTurnKernelEnabled();
  const outcome = useKernel
    ? await runKernelTurn({
        agent,
        sessionId,
        userId,
        userMessage,
        messages,
        tools,
        allowedNames,
        execCtx,
        newMessages,
      })
    : await runSingleShotTurn({
        agent,
        sessionId,
        messages,
        tools,
        execCtx,
        newMessages,
        userMessage,
      });

  const { reply: modelReplyText, confidence, disclaimer, pendingApproval } = outcome;

  // 6. 知识中台 RAG：对用户提问做关键词倒序扫描，命中院内规章制度/临床路径时，
  //    在回复尾部追加「参考依据」引用块；无命中不追加。
  //    S5 证据锚定：新路径走引用协议（版本 + 逐句回链 + 证据级别守卫），
  //    MEDMUSE_EVIDENCE_ANCHOR=legacy 可一键回滚到旧的纯标题列表。
  const hits = searchKnowledge(userMessage);
  const citationBlock = isEvidenceAnchorEnabled()
    ? buildAnchoredCitationBlock(modelReplyText, hits)
    : buildCitationBlock(hits);
  const reply = [modelReplyText, citationBlock].filter(Boolean).join('\n\n');
  await appendMessage({ sessionId, role: 'agent', content: reply, confidence, disclaimer });
  newMessages.push({ role: 'agent', content: reply });

  // 6.5 回合级反馈落库（依据宪法第三章）：fire-and-forget 写
  //     medmuse.ai_feedback_log（222），独立 suggestion_type 成桶、
  //     不 await、写失败仅告警，绝不阻塞诊疗主流程。
  recordAgentTurnFeedback({
    agentRole: agent.role_code,
    doctorId: userId,
    patientId: session.patient_id,
    contextSnapshot: {
      deptCode: input.deptCode ?? null,
      contextEmpty: learningCtx.empty,
      contextLength: learningCtx.contextText.length,
      kernel: useKernel,
      turns: outcome.turns,
      toolCalls: outcome.toolCalls,
    },
  });

  await touchSession(sessionId);

  const result: RunAgentTurnResult = { reply, confidence, disclaimer, newMessages, pendingApproval };

  // 7. 缓存响应
  if (idempotencyKey) {
    await saveIdempotencyResponse({ key: idempotencyKey, response: result });
  }

  ok = true;
  return result;
  } finally {
    // 无论成功/失败/缓存回放都上报；ok=false 仅由体内抛错产生
    recordCall(agent.role_code, Date.now() - startedAt, ok);
  }
}

/* ------------------------------------------------------------------ */
/* 内核路径输入                                                         */
/* ------------------------------------------------------------------ */

interface KernelTurnInput {
  agent: MedmuseAgentRow;
  sessionId: string;
  userId: string;
  userMessage: string;
  messages: ChatMessage[];
  tools: ToolDefinition[];
  allowedNames: ReadonlySet<string>;
  execCtx: ToolContext;
  newMessages: RunAgentTurnResult['newMessages'];
}

interface SingleShotInput {
  agent: MedmuseAgentRow;
  sessionId: string;
  messages: ChatMessage[];
  tools: ToolDefinition[];
  execCtx: ToolContext;
  newMessages: RunAgentTurnResult['newMessages'];
  userMessage: string;
}

/** 两条路径共用的产出结构 */
interface TurnOutcome {
  reply: string;
  confidence: Confidence;
  disclaimer: string;
  pendingApproval?: PendingApprovalInfo;
  turns: number;
  toolCalls: number;
}

/**
 * runKernelTurn：多轮内核路径（计划→工具→反思）。
 *
 * 风险裁决仍由 Sentinel 独占（warning/critical 建审批票据并挂起，绝不自动执行）；
 * 工具结果回灌模型后再由模型给结论——这是与单次调用路径的本质差异。
 */
async function runKernelTurn(input: KernelTurnInput): Promise<TurnOutcome> {
  const { sessionId, execCtx, allowedNames, newMessages } = input;

  const deps: AgentLoopDeps = {
    provider: getModelProvider(),
    allowedToolNames: allowedNames,
    getToolMeta: (name) => {
      const meta = getTool(name);
      return meta ? { name: meta.name, riskLevel: meta.riskLevel } : null;
    },
    evaluateRisk: (name, riskLevel) => evaluate(name, riskLevel, execCtx),
    executeTool: async (name, args): Promise<KernelToolResult> => {
      const result = await defaultToolExecutor.execute(name, args, execCtx);
      return { ok: result.ok, result: result.result, error: result.error };
    },
    requestApproval: async (req: KernelApprovalRequest) => {
      const pendingMsg = await appendMessage({
        sessionId,
        role: 'agent',
        content: `需要审批：工具 ${req.toolName}（${req.riskLevel} 级）${req.reason}`,
        toolCalls: [{ id: `approval-${req.toolName}`, name: req.toolName, args: req.args }],
      });
      const ticket = await createApprovalTicket({
        messageId: pendingMsg.id,
        toolName: req.toolName,
        args: req.args,
        riskLevel: req.riskLevel,
        requestedBy: execCtx.userId,
      });
      newMessages.push({
        role: 'agent',
        content: pendingMsg.content,
        toolCalls: [{ id: `approval-${req.toolName}`, name: req.toolName, args: req.args }],
      });
      return { ...req, approvalId: ticket.id };
    },
    onToolCall: async (info) => {
      if (info.blocked) {
        // 被拦截的工具不落 tool 结果消息（未执行），只把原因留在内核事件里
        return;
      }
      await appendMessage({
        sessionId,
        role: 'tool',
        content: `${info.toolName} 执行完成`,
        toolCalls: [{ id: info.callId, name: info.toolName, args: info.args }],
        toolResult: info.result,
      });
      newMessages.push({
        role: 'tool',
        content: `${info.toolName} 执行完成`,
        toolCalls: [{ id: info.callId, name: info.toolName, args: info.args }],
        toolResult: info.result,
      });
    },
  };

  const loop = await runAgentLoop(deps, {
    messages: input.messages,
    userMessage: input.userMessage,
    tools: input.tools,
  });

  const pendingApproval: PendingApprovalInfo | undefined = loop.pendingApproval
    ? {
        approvalId: loop.pendingApproval.approvalId ?? '',
        toolName: loop.pendingApproval.toolName,
        riskLevel: loop.pendingApproval.riskLevel,
        reason: loop.pendingApproval.reason,
      }
    : undefined;

  return {
    reply: loop.reply,
    confidence: loop.confidence,
    disclaimer: loop.disclaimer,
    pendingApproval,
    turns: loop.turns,
    toolCalls: loop.toolCalls,
  };
}

/**
 * runSingleShotTurn：单次调用路径（旧行为，保留为开关回滚目标）。
 *
 * 模型发起 tool_calls 后工具结果不回灌模型——最终回复是模型首轮文本。
 * 该路径仅在 MEDMUSE_AGENT_LOOP 显式关闭时启用。
 */
async function runSingleShotTurn(input: SingleShotInput): Promise<TurnOutcome> {
  const { sessionId, execCtx, newMessages } = input;

  const provider = getModelProvider();
  const modelReply: AgentReply = await provider.chat(
    [...input.messages, { role: 'user', content: input.userMessage }],
    input.tools,
  );
  const confidence: Confidence = modelReply.confidence ?? 'medium';
  const disclaimer = modelReply.disclaimer ?? DEFAULT_DISCLAIMER;

  let pendingApproval: PendingApprovalInfo | undefined;
  const toolNotes: string[] = [];

  for (const call of modelReply.toolCalls) {
    const meta = getTool(call.name);
    if (!meta) continue;
    const decision = evaluate(call.name, meta.riskLevel, execCtx);

    if (decision.requiresApproval) {
      const pendingMsg = await appendMessage({
        sessionId,
        role: 'agent',
        content: `需要审批：工具 ${call.name}（${meta.riskLevel} 级）${decision.reason}`,
        toolCalls: [{ id: call.id, name: call.name, args: call.args }],
        confidence,
        disclaimer,
      });
      const ticket = await createApprovalTicket({
        messageId: pendingMsg.id,
        toolName: call.name,
        args: call.args,
        riskLevel: meta.riskLevel,
        requestedBy: execCtx.userId,
      });
      pendingApproval = {
        approvalId: ticket.id,
        toolName: call.name,
        riskLevel: meta.riskLevel,
        reason: decision.reason,
      };
      newMessages.push({
        role: 'agent',
        content: pendingMsg.content,
        toolCalls: [{ id: call.id, name: call.name, args: call.args }],
      });
      break;
    }

    const result = await defaultToolExecutor.execute(call.name, call.args, execCtx);
    await appendMessage({
      sessionId,
      role: 'tool',
      content: `${call.name} 执行完成`,
      toolCalls: [{ id: call.id, name: call.name, args: call.args }],
      toolResult: result,
      confidence,
      disclaimer,
    });
    newMessages.push({
      role: 'tool',
      content: `${call.name} 执行完成`,
      toolCalls: [{ id: call.id, name: call.name, args: call.args }],
      toolResult: result,
    });
    toolNotes.push(`[已调用工具 ${call.name}]`);
  }

  return {
    reply: [modelReply.content, ...toolNotes].filter(Boolean).join('\n\n'),
    confidence,
    disclaimer,
    pendingApproval,
    turns: 1,
    toolCalls: modelReply.toolCalls.length,
  };
}
