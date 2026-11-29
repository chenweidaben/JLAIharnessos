/**
 * 健澜AI原生医院操作系统OS - 医疗工具适配器只读/风险等级委托分支单元测试
 *
 * 覆盖 MedicalToolInvoker 不触达执行链的纯委托与风险等级推断分支：has/riskLevel 透传注册表，
 * isReadOnly 在工具缺失、无 isReadOnly 方法、带 isReadOnly 函数三种情形下按 riskLevel 推断。
 * 注册表以内存 mock 注入，不调用 confirmation / execute / metrics，不依赖外部系统。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import type { MedicalToolRegistry, RiskLevel } from '@/medical-tools/types.js';
import { MedicalToolInvoker } from '@/orchestrator/adapters/medicalToolAdapter.js';

interface StubTool {
  name: string;
  riskLevel: RiskLevel;
  isReadOnly?: (input: unknown) => boolean;
}

function makeRegistry(tools: StubTool[]): MedicalToolRegistry {
  const byName = new Map(tools.map((t) => [t.name, t]));
  return {
    has: (name: string) => byName.has(name),
    get: (name: string) => byName.get(name) as never,
    getAll: () => [],
    getByCategory: () => [],
    register: () => undefined,
    size: tools.length,
  };
}

function makeInvoker(tools: StubTool[]): MedicalToolInvoker {
  const provider = { getContext: async () => ({}) } as never;
  return new MedicalToolInvoker(makeRegistry(tools), provider);
}

describe('MedicalToolInvoker - 注册表委托', () => {
  it('has 透传注册表存在性', () => {
    const invoker = makeInvoker([{ name: 't-low', riskLevel: 'low' }]);
    expect(invoker.has('t-low')).toBe(true);
    expect(invoker.has('missing')).toBe(false);
  });

  it('riskLevel 透传注册表，未注册返回 undefined', () => {
    const invoker = makeInvoker([{ name: 't-med', riskLevel: 'medium' }]);
    expect(invoker.riskLevel('t-med')).toBe('medium');
    expect(invoker.riskLevel('missing')).toBeUndefined();
  });
});

describe('MedicalToolInvoker - isReadOnly 风险等级推断', () => {
  it('工具未注册返回 false', () => {
    const invoker = makeInvoker([]);
    expect(invoker.isReadOnly('missing')).toBe(false);
  });

  it('无 isReadOnly 方法时按 riskLevel 推断：low 只读、medium 非只读', () => {
    const invoker = makeInvoker([
      { name: 't-low', riskLevel: 'low' },
      { name: 't-med', riskLevel: 'medium' },
    ]);
    expect(invoker.isReadOnly('t-low')).toBe(true);
    expect(invoker.isReadOnly('t-med')).toBe(false);
  });

  it('带 isReadOnly 函数时仍按 riskLevel 推断，不回调工具自带函数', () => {
    // 现状口径：无输入时不调用工具自带 isReadOnly，统一按 riskLevel=low 判定只读
    const invoker = makeInvoker([
      { name: 't-fn-low', riskLevel: 'low', isReadOnly: () => false },
      { name: 't-fn-high', riskLevel: 'high', isReadOnly: () => true },
    ]);
    expect(invoker.isReadOnly('t-fn-low')).toBe(true);
    expect(invoker.isReadOnly('t-fn-high')).toBe(false);
  });
});
