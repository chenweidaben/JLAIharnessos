/**
 * 健澜AI原生医院操作系统OS - 触发器管理器与 cron 匹配器纯内存单元测试
 *
 * 覆盖 cronFieldMatches（* / 单值 / 列表 / 范围 / 步进 / 非法值）、cronMatches（5 段校验与逐字段 AND），
 * 以及 TriggerManager 内存台账：注册跳过禁用、注销、手动/API 透传、事件匹配、定时同分钟去重、
 * 调度命中与失败不中断。runner 以 mock 注入，不调用 start()，不创建真实定时器；日期由参数注入，不依赖当前时间。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import type { AgentDefinition, TriggerDeclaration } from '@/orchestrator/dsl/types.js';
import {
  cronFieldMatches,
  cronMatches,
  TriggerManager,
  type TriggerRunner,
} from '@/orchestrator/trigger/TriggerManager.js';

function makeAgent(id: string, triggers: TriggerDeclaration[] = []): AgentDefinition {
  return {
    id,
    name: '演示智能体',
    version: '1.0.0',
    category: '病历',
    tags: ['demo'],
    description: '用于测试',
    allowedRoles: ['doctor'],
    riskLevel: 'medium',
    tools: [],
    model: { provider: 'anthropic', model: 'sonnet' },
    systemPrompt: 'prompts/system.md',
    entryWorkflow: 'main',
    workflows: [],
    disclaimer: 'AI 辅助生成，需医生审核',
    triggers,
  };
}

interface CallRecord {
  agent: AgentDefinition;
  input: Record<string, unknown>;
  trigger: { type: string; source?: string };
}

function makeRunner() {
  const calls: CallRecord[] = [];
  const runner: TriggerRunner = async (agent, input, trigger) => {
    calls.push({ agent, input, trigger: { type: trigger.type, source: trigger.source } });
    return `ok:${agent.id}`;
  };
  return { calls, runner };
}

// 2026-06-15 09:05（dow 断言一律用 *，不绑定星期）
const AT = new Date(2026, 5, 15, 9, 5);

describe('cronFieldMatches - 单字段匹配', () => {
  it('* 通配全部命中', () => {
    expect(cronFieldMatches('*', 30, 0, 59)).toBe(true);
    expect(cronFieldMatches('*', 0, 0, 23)).toBe(true);
  });

  it('单值命中与不命中', () => {
    expect(cronFieldMatches('15', 15, 0, 59)).toBe(true);
    expect(cronFieldMatches('15', 16, 0, 59)).toBe(false);
  });

  it('逗号列表命中任一即通过', () => {
    expect(cronFieldMatches('1,5,9', 5, 0, 59)).toBe(true);
    expect(cronFieldMatches('1,5,9', 3, 0, 59)).toBe(false);
  });

  it('范围区间闭区间匹配', () => {
    expect(cronFieldMatches('10-20', 15, 0, 59)).toBe(true);
    expect(cronFieldMatches('10-20', 9, 0, 59)).toBe(false);
    expect(cronFieldMatches('10-20', 21, 0, 59)).toBe(false);
  });

  it('步进：*/n 与范围步进', () => {
    expect(cronFieldMatches('*/15', 0, 0, 59)).toBe(true);
    expect(cronFieldMatches('*/15', 15, 0, 59)).toBe(true);
    expect(cronFieldMatches('*/15', 10, 0, 59)).toBe(false);
    expect(cronFieldMatches('10-30/10', 20, 0, 59)).toBe(true);
    expect(cronFieldMatches('10-30/10', 15, 0, 59)).toBe(false);
  });

  it('非法数值字段返回 false', () => {
    expect(cronFieldMatches('abc', 5, 0, 59)).toBe(false);
    expect(cronFieldMatches('10-x', 12, 0, 59)).toBe(false);
  });
});

describe('cronMatches - 5 段表达式', () => {
  it('合法表达式在指定时间命中', () => {
    expect(cronMatches('5 9 15 6 *', AT)).toBe(true);
  });

  it('段数不为 5 拒绝', () => {
    expect(cronMatches('5 9 15 6', AT)).toBe(false);
    expect(cronMatches('5 9 15 6 * 1', AT)).toBe(false);
  });

  it('任一字段不匹配即整体不命中', () => {
    expect(cronMatches('6 9 15 6 *', AT)).toBe(false); // 分钟不符
    expect(cronMatches('5 10 15 6 *', AT)).toBe(false); // 小时不符
    expect(cronMatches('5 9 16 6 *', AT)).toBe(false); // 日不符
    expect(cronMatches('5 9 15 7 *', AT)).toBe(false); // 月不符
  });
});

describe('TriggerManager - 内存台账与调度', () => {
  it('注册时跳过 enabled===false 的触发器', () => {
    const { runner } = makeRunner();
    const mgr = new TriggerManager(runner);
    const agent = makeAgent('a1', [
      { type: 'event', expression: 'evt.on', enabled: true },
      { type: 'event', expression: 'evt.off', enabled: false },
    ]);
    mgr.registerAgentTriggers(agent);
    expect(mgr.size).toBe(1);
  });

  it('无 triggers 时台账为空', () => {
    const { runner } = makeRunner();
    const mgr = new TriggerManager(runner);
    mgr.registerAgentTriggers(makeAgent('a2'));
    expect(mgr.size).toBe(0);
  });

  it('unregisterAgent 移除该智能体全部触发器，保留其他智能体', () => {
    const { runner } = makeRunner();
    const mgr = new TriggerManager(runner);
    mgr.registerAgentTriggers(makeAgent('a3', [{ type: 'event', expression: 'evt.x' }]));
    mgr.registerAgentTriggers(makeAgent('a4', [{ type: 'event', expression: 'evt.y' }]));
    expect(mgr.size).toBe(2);
    mgr.unregisterAgent('a3');
    expect(mgr.size).toBe(1);
  });

  it('invoke 透传 runner，默认类型 api，返回 runner 结果', async () => {
    const { calls, runner } = makeRunner();
    const mgr = new TriggerManager(runner);
    const agent = makeAgent('a5');
    const result = await mgr.invoke(agent, { k: 1 });
    expect(result).toBe('ok:a5');
    expect(calls).toHaveLength(1);
    expect(calls[0].trigger.type).toBe('api');
    expect(calls[0].input).toEqual({ k: 1 });
  });

  it('invoke 可显式指定 manual 类型', async () => {
    const { calls, runner } = makeRunner();
    const mgr = new TriggerManager(runner);
    await mgr.invoke(makeAgent('a6'), {}, 'manual');
    expect(calls[0].trigger.type).toBe('manual');
  });

  it('emit 仅匹配 event 类型且事件名相等，返回各匹配结果', async () => {
    const { calls, runner } = makeRunner();
    const mgr = new TriggerManager(runner);
    mgr.registerAgentTriggers(
      makeAgent('a7', [
        { type: 'event', expression: 'critical_value.emitted' },
        { type: 'event', expression: 'other.event' },
        { type: 'schedule', expression: '5 9 15 6 *' },
      ]),
    );
    const results = await mgr.emit('critical_value.emitted', { mrn: 'P001' });
    expect(results).toEqual(['ok:a7']);
    expect(calls).toHaveLength(1);
    expect(calls[0].trigger.type).toBe('event');
    expect(calls[0].trigger.source).toBe('critical_value.emitted');
    expect(calls[0].input).toMatchObject({ eventName: 'critical_value.emitted' });
  });

  it('tick 同一分钟内去重，不重复触发', async () => {
    const { calls, runner } = makeRunner();
    const mgr = new TriggerManager(runner);
    mgr.registerAgentTriggers(makeAgent('a8', [{ type: 'schedule', expression: '5 9 15 6 *' }]));
    await mgr.tick(AT);
    await mgr.tick(AT);
    expect(calls).toHaveLength(1);
  });

  it('tick 调度命中表达式时调用 runner，携带 scheduledAt 与 source', async () => {
    const { calls, runner } = makeRunner();
    const mgr = new TriggerManager(runner);
    mgr.registerAgentTriggers(makeAgent('a9', [{ type: 'schedule', expression: '5 9 15 6 *' }]));
    await mgr.tick(AT);
    expect(calls).toHaveLength(1);
    expect(calls[0].trigger.type).toBe('schedule');
    expect(calls[0].trigger.source).toBe('5 9 15 6 *');
    expect(calls[0].input).toHaveProperty('scheduledAt');
  });

  it('tick 表达式不命中不调用 runner；event/manual 触发器不被定时调度', async () => {
    const { calls, runner } = makeRunner();
    const mgr = new TriggerManager(runner);
    mgr.registerAgentTriggers(
      makeAgent('a10', [
        { type: 'schedule', expression: '6 9 15 6 *' },
        { type: 'event', expression: 'evt.z' },
        { type: 'manual' },
      ]),
    );
    await mgr.tick(AT);
    expect(calls).toHaveLength(0);
  });

  it('tick 单个 runner 抛错被捕获，不中断后续触发器', async () => {
    const okAgent = makeAgent('a11-ok', [{ type: 'schedule', expression: '5 9 15 6 *' }]);
    const failAgent = makeAgent('a11-fail', [{ type: 'schedule', expression: '5 9 15 6 *' }]);
    const calls: string[] = [];
    const runner: TriggerRunner = async (agent) => {
      if (agent.id === 'a11-fail') throw new Error('runner boom');
      calls.push(agent.id);
      return 'ok';
    };
    const mgr = new TriggerManager(runner);
    mgr.registerAgentTriggers(failAgent);
    mgr.registerAgentTriggers(okAgent);
    await mgr.tick(AT);
    expect(calls).toEqual(['a11-ok']);
  });
});
