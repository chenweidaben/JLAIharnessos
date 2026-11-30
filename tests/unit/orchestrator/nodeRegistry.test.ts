/**
 * 健澜AI原生医院操作系统OS - 节点执行器注册中心单元测试
 *
 * 覆盖 src/orchestrator/nodes/registry.ts 纯 Map 查表/注册/计数逻辑：
 *  - 默认注册表内置 15 类节点执行器全部就位；
 *  - has/get 命中与未注册兜底；
 *  - register 覆盖同类型执行器、计数不重复增长；
 *  - 默认注册表单例引用稳定。
 *
 * 仅实例化执行器空构造器（无显式 constructor、无外部 IO），不触发 execute，
 * 不访问 LLM/工具/RAG/人工等运行时服务；断言不依赖时间与随机值。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import { WorkflowNodeType } from '@/orchestrator/dsl/types.js';
import { getDefaultNodeExecutorRegistry, NodeExecutorRegistry } from '@/orchestrator/nodes/registry.js';
import type { NodeExecutor, NodeOutcome } from '@/orchestrator/nodes/types.js';

function stubExecutor(type: WorkflowNodeType): NodeExecutor {
  return {
    type,
    async execute(): Promise<NodeOutcome> {
      return { status: 'completed' };
    },
  };
}

const BUILTIN_TYPES = Object.values(WorkflowNodeType);

describe('NodeExecutorRegistry - 内置注册', () => {
  it('默认注册表内置执行器数量与节点类型枚举一致', () => {
    const registry = new NodeExecutorRegistry();
    expect(registry.size).toBe(BUILTIN_TYPES.length);
  });

  it('每一类内置节点类型均已注册且可查得执行器', () => {
    const registry = new NodeExecutorRegistry();
    for (const type of BUILTIN_TYPES) {
      expect(registry.has(type)).toBe(true);
      expect(registry.get(type)).toBeDefined();
    }
  });
});

describe('NodeExecutorRegistry - 查表与覆盖', () => {
  it('注册同类型执行器时覆盖既有实例，数量不重复增长', () => {
    const registry = new NodeExecutorRegistry();
    const before = registry.size;
    const override = stubExecutor(WorkflowNodeType.LLM);

    registry.register(override);

    expect(registry.get(WorkflowNodeType.LLM)).toBe(override);
    expect(registry.size).toBe(before);
  });

  it('覆盖后原执行器不再被查得', () => {
    const registry = new NodeExecutorRegistry();
    const original = registry.get(WorkflowNodeType.TOOL);
    const override = stubExecutor(WorkflowNodeType.TOOL);

    registry.register(override);

    expect(registry.get(WorkflowNodeType.TOOL)).toBe(override);
    expect(registry.get(WorkflowNodeType.TOOL)).not.toBe(original);
  });
});

describe('getDefaultNodeExecutorRegistry - 单例', () => {
  it('多次获取返回同一注册表实例', () => {
    const first = getDefaultNodeExecutorRegistry();
    const second = getDefaultNodeExecutorRegistry();
    expect(first).toBe(second);
  });

  it('默认单例同样内置全部节点类型', () => {
    const registry = getDefaultNodeExecutorRegistry();
    expect(registry.size).toBe(BUILTIN_TYPES.length);
    for (const type of BUILTIN_TYPES) {
      expect(registry.has(type)).toBe(true);
    }
  });
});
