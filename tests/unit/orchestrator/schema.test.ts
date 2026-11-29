/**
 * 健澜AI原生医院操作系统OS - DSL Zod 结构校验单元测试
 *
 * 覆盖 parseWorkflow 合法路径与默认值/名称兜底，以及缺字段、空节点数组、
 * 非法节点 ID、非法版本号、非法节点类型等结构层拒绝分支。纯 zod 解析，无 IO。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import { parseWorkflow } from '@/orchestrator/dsl/schema.js';

function validWorkflow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    meta: { id: 'wf1', name: '测试工作流', version: '1.0.0' },
    nodes: [
      { id: 'start', type: 'start' },
      { id: 'end', type: 'end' },
    ],
    ...overrides,
  };
}

describe('parseWorkflow - 合法路径', () => {
  it('解析合法工作流，edges/config 缺省补默认值', () => {
    const wf = parseWorkflow(validWorkflow());
    expect(wf.meta.id).toBe('wf1');
    expect(wf.nodes).toHaveLength(2);
    expect(wf.edges).toEqual([]);
    expect(wf.nodes[0].config).toEqual({});
  });

  it('节点缺 name 时以 id 兜底', () => {
    const wf = parseWorkflow(validWorkflow());
    expect(wf.nodes[0].name).toBe('start');
    expect(wf.nodes[1].name).toBe('end');
  });

  it('显式提供的 edges 与 config 被保留', () => {
    const wf = parseWorkflow(
      validWorkflow({
        edges: [{ id: 'e1', source: 'start', target: 'end' }],
        nodes: [
          { id: 'start', type: 'start', name: '开始', config: { a: 1 } },
          { id: 'end', type: 'end' },
        ],
      }),
    );
    expect(wf.edges).toHaveLength(1);
    expect(wf.nodes[0].name).toBe('开始');
    expect((wf.nodes[0].config as Record<string, unknown>)).toEqual({ a: 1 });
  });
});

describe('parseWorkflow - 结构层拒绝', () => {
  it('缺少 meta 抛错', () => {
    expect(() => parseWorkflow({ nodes: [{ id: 'start', type: 'start' }] })).toThrow();
  });

  it('nodes 为空数组抛错（至少 1 个节点）', () => {
    expect(() => parseWorkflow(validWorkflow({ nodes: [] }))).toThrow();
  });

  it('节点 ID 不以字母开头抛错', () => {
    expect(() =>
      parseWorkflow(validWorkflow({ nodes: [{ id: '1start', type: 'start' }] })),
    ).toThrow();
  });

  it('节点 ID 含非法字符抛错', () => {
    expect(() =>
      parseWorkflow(validWorkflow({ nodes: [{ id: 'start-node', type: 'start' }] })),
    ).toThrow();
  });

  it('版本号非 SemVer 抛错', () => {
    expect(() =>
      parseWorkflow(validWorkflow({ meta: { id: 'wf1', name: 'x', version: 'v1.0' } })),
    ).toThrow();
  });

  it('节点类型不在枚举内抛错', () => {
    expect(() =>
      parseWorkflow(validWorkflow({ nodes: [{ id: 'start', type: 'not-a-node' }] })),
    ).toThrow();
  });

  it('非对象输入抛错', () => {
    expect(() => parseWorkflow('not-an-object')).toThrow();
    expect(() => parseWorkflow(null)).toThrow();
  });
});
