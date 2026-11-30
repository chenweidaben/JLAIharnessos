/**
 * 健澜科技 jlmedaios - 低代码编排 DAG 校验分支专项测试
 *
 * 覆盖 src/pages/builder/dag.ts 的纯内存校验分支：入口 / 终点 / 悬挂边 / 重复 ID、
 * 各节点类型配置合法性、条件分支端口完整性、智能体元信息校验，以及
 * detectCycle / reachableNodes 边界与 defaultAgentMeta 默认快照。
 * 纯内存确定性断言，不挂载 React Flow 画布、不触发网络与持久化。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import type { BuilderEdge, BuilderNode, NodeType } from '@/types/builder';

import {
  detectCycle,
  reachableNodes,
  validateWorkflow,
  defaultAgentMeta,
} from '@/pages/builder/dag';

function n(
  id: string,
  nodeType: NodeType,
  config: Record<string, unknown> = {},
): BuilderNode {
  return { id, type: 'medicalNode', position: { x: 0, y: 0 }, data: { nodeType, name: id, config } };
}

function e(source: string, target: string, sourceHandle = 'out'): BuilderEdge {
  return { id: `e-${source}-${target}-${sourceHandle}`, source, target, sourceHandle };
}

/** 合法线性基线：start -> llm(带模板) -> end */
function baseFlow(): { nodes: BuilderNode[]; edges: BuilderEdge[] } {
  return {
    nodes: [n('start', 'start'), n('llm1', 'llm', { userTemplate: 'hi' }), n('end', 'end', { outputMapping: {} })],
    edges: [e('start', 'llm1'), e('llm1', 'end')],
  };
}

function codesOf(result: ReturnType<typeof validateWorkflow>): string[] {
  return result.issues.map((issue) => issue.code);
}

describe('图论纯函数边界', () => {
  it('无环工作流 detectCycle 返回空数组', () => {
    const { nodes, edges } = baseFlow();
    expect(detectCycle(nodes, edges)).toEqual([]);
  });

  it('缺少开始节点时 reachableNodes 返回空集', () => {
    const { nodes, edges } = baseFlow();
    const withoutStart = nodes.filter((node) => node.data.nodeType !== 'start');
    expect(reachableNodes(withoutStart, edges).size).toBe(0);
  });
});

describe('入口 / 终点与结构校验', () => {
  it('缺少开始节点报 NO_ENTRY', () => {
    const { nodes, edges } = baseFlow();
    const withoutStart = nodes.filter((node) => node.data.nodeType !== 'start');
    expect(codesOf(validateWorkflow(withoutStart, edges))).toContain('NO_ENTRY');
  });

  it('存在多个开始节点报 MULTIPLE_ENTRY', () => {
    const nodes = [n('start', 'start'), n('start2', 'start'), n('end', 'end', { outputMapping: {} })];
    const edges = [e('start', 'end'), e('start2', 'end')];
    expect(codesOf(validateWorkflow(nodes, edges))).toContain('MULTIPLE_ENTRY');
  });

  it('缺少结束节点报 NO_TERMINAL', () => {
    const { nodes, edges } = baseFlow();
    const withoutEnd = nodes.filter((node) => node.data.nodeType !== 'end');
    expect(codesOf(validateWorkflow(withoutEnd, edges))).toContain('NO_TERMINAL');
  });

  it('节点 ID 重复报 DUPLICATE_NODE_ID', () => {
    const nodes = [
      n('start', 'start'),
      n('dup', 'llm', { userTemplate: 'a' }),
      n('dup', 'llm', { userTemplate: 'b' }),
      n('end', 'end', { outputMapping: {} }),
    ];
    const edges = [e('start', 'dup'), e('dup', 'end')];
    expect(codesOf(validateWorkflow(nodes, edges))).toContain('DUPLICATE_NODE_ID');
  });

  it('边指向不存在节点报 DANGLING_EDGE', () => {
    const { nodes } = baseFlow();
    const edges = [e('start', 'ghost-node')];
    expect(codesOf(validateWorkflow(nodes, edges))).toContain('DANGLING_EDGE');
  });

  it('开始节点存在入边报 START_HAS_INPUT 告警', () => {
    const nodes = [n('start', 'start'), n('llm1', 'llm', { userTemplate: 'hi' }), n('end', 'end', { outputMapping: {} })];
    const edges = [e('llm1', 'start'), e('llm1', 'end')];
    const result = validateWorkflow(nodes, edges);
    expect(result.issues.some((issue) => issue.code === 'START_HAS_INPUT' && issue.severity === 'warning')).toBe(true);
  });

  it('结束节点存在出边报 END_HAS_OUTPUT 错误', () => {
    const nodes = [n('start', 'start'), n('llm1', 'llm', { userTemplate: 'hi' }), n('end', 'end', { outputMapping: {} })];
    const edges = [e('start', 'llm1'), e('llm1', 'end'), e('end', 'llm1')];
    expect(codesOf(validateWorkflow(nodes, edges))).toContain('END_HAS_OUTPUT');
  });
});

describe('节点类型配置校验', () => {
  it('大模型节点缺少用户消息模板报 LLM_NO_TEMPLATE', () => {
    const nodes = [n('start', 'start'), n('llm1', 'llm', {}), n('end', 'end', { outputMapping: {} })];
    const edges = [e('start', 'llm1'), e('llm1', 'end')];
    expect(codesOf(validateWorkflow(nodes, edges))).toContain('LLM_NO_TEMPLATE');
  });

  it('工具节点选用非内置工具报 TOOL_NOT_FOUND 告警', () => {
    const nodes = [
      n('start', 'start'),
      n('tool1', 'tool', { toolName: 'not-a-builtin-tool' }),
      n('end', 'end', { outputMapping: {} }),
    ];
    const edges = [e('start', 'tool1'), e('tool1', 'end')];
    const result = validateWorkflow(nodes, edges);
    expect(result.issues.some((issue) => issue.code === 'TOOL_NOT_FOUND' && issue.severity === 'warning')).toBe(true);
  });

  it('知识检索选用未知知识库报 KNOWLEDGE_NOT_FOUND 告警', () => {
    const nodes = [
      n('start', 'start'),
      n('rag1', 'rag', { knowledgeBases: ['no-such-kb'], query: 'input.q' }),
      n('end', 'end', { outputMapping: {} }),
    ];
    const edges = [e('start', 'rag1'), e('rag1', 'end')];
    const result = validateWorkflow(nodes, edges);
    expect(result.issues.some((issue) => issue.code === 'KNOWLEDGE_NOT_FOUND' && issue.severity === 'warning')).toBe(true);
  });

  it('知识检索缺少查询表达式报 RAG_NO_QUERY', () => {
    const nodes = [
      n('start', 'start'),
      n('rag1', 'rag', { knowledgeBases: ['clinical-guidelines'], query: '' }),
      n('end', 'end', { outputMapping: {} }),
    ];
    const edges = [e('start', 'rag1'), e('rag1', 'end')];
    expect(codesOf(validateWorkflow(nodes, edges))).toContain('RAG_NO_QUERY');
  });

  it('条件分支存在未接出线的端口报 MISSING_PORT', () => {
    const nodes = [
      n('start', 'start'),
      n('cond1', 'condition', {
        branches: [{ name: 'true', when: '' }, { name: 'false', when: '' }],
        defaultPort: 'false',
      }),
      n('end', 'end', { outputMapping: {} }),
    ];
    // 仅 true 端口出线，false 端口缺出线
    const edges = [e('start', 'cond1'), e('cond1', 'end', 'true')];
    expect(codesOf(validateWorkflow(nodes, edges))).toContain('MISSING_PORT');
  });

  it('循环节点缺少循环体入口报 LOOP_NO_BODY', () => {
    const nodes = [n('start', 'start'), n('loop1', 'loop', {}), n('end', 'end', { outputMapping: {} })];
    const edges = [e('start', 'loop1'), e('loop1', 'end')];
    expect(codesOf(validateWorkflow(nodes, edges))).toContain('LOOP_NO_BODY');
  });

  it('循环体入口指向不存在节点报 LOOP_NO_BODY', () => {
    const nodes = [
      n('start', 'start'),
      n('loop1', 'loop', { bodyEntry: 'ghost-body' }),
      n('end', 'end', { outputMapping: {} }),
    ];
    const edges = [e('start', 'loop1'), e('loop1', 'end')];
    expect(codesOf(validateWorkflow(nodes, edges))).toContain('LOOP_NO_BODY');
  });

  it('人工节点缺少处理角色报 HUMAN_NO_ROLE', () => {
    const nodes = [
      n('start', 'start'),
      n('human1', 'human', { assigneeRoles: [] }),
      n('end', 'end', { outputMapping: {} }),
    ];
    const edges = [e('start', 'human1'), e('human1', 'end')];
    expect(codesOf(validateWorkflow(nodes, edges))).toContain('HUMAN_NO_ROLE');
  });

  it('子智能体节点未指定目标智能体报 SUBAGENT_EMPTY', () => {
    const nodes = [
      n('start', 'start'),
      n('sub1', 'subagent', {}),
      n('end', 'end', { outputMapping: {} }),
    ];
    const edges = [e('start', 'sub1'), e('sub1', 'end')];
    expect(codesOf(validateWorkflow(nodes, edges))).toContain('SUBAGENT_EMPTY');
  });

  it('延时节点时长非正数报 DELAY_INVALID', () => {
    const nodes = [
      n('start', 'start'),
      n('delay1', 'delay', { durationMs: 0 }),
      n('end', 'end', { outputMapping: {} }),
    ];
    const edges = [e('start', 'delay1'), e('delay1', 'end')];
    expect(codesOf(validateWorkflow(nodes, edges))).toContain('DELAY_INVALID');
  });
});

describe('智能体元信息校验', () => {
  it('智能体名称为空报 AGENT_NAME_EMPTY', () => {
    const meta = defaultAgentMeta();
    meta.name = '';
    const { nodes, edges } = baseFlow();
    expect(codesOf(validateWorkflow(nodes, edges, meta))).toContain('AGENT_NAME_EMPTY');
  });

  it('缺少免责声明报 DISCLAIMER_EMPTY 告警', () => {
    const meta = defaultAgentMeta();
    meta.disclaimer = '';
    const { nodes, edges } = baseFlow();
    const result = validateWorkflow(nodes, edges, meta);
    expect(result.issues.some((issue) => issue.code === 'DISCLAIMER_EMPTY' && issue.severity === 'warning')).toBe(true);
  });
});

describe('defaultAgentMeta 默认快照', () => {
  it('返回内置默认元信息，工具与知识库为空集合', () => {
    const meta = defaultAgentMeta();
    expect(meta.id).toBe('my-agent');
    expect(meta.model).toBe('sonnet');
    expect(meta.temperature).toBe(0.2);
    expect(meta.tools).toEqual([]);
    expect(meta.knowledgeBases).toEqual([]);
    expect(meta.disclaimer).toContain('不能替代医生面诊');
  });
});
