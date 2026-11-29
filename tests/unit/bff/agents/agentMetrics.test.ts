/**
 * 健澜AI原生医院操作系统OS - Agent 健康度看板纯函数聚合单元测试
 *
 * 覆盖 src/bff/agents/agentMetrics.ts 的纯函数 buildHealthBoard：
 *  - 熔断门槛（样本数 + 失败率）、critical / warning / healthy 三态判定；
 *  - overall 汇总优先级（熔断 critical 优先于 warning）；
 *  - 看板排序稳定性、totals 汇总与平均响应、失败数钳制、时间戳透传。
 *
 * 仅对入参快照做派生聚合，不读写进程内 Map 台账；recordCall/takeSnapshot/resetMetrics
 * 属内存台账与跨天清零，不在本文件覆盖。断言基于固定阈值常量，不依赖当前时间。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import {
  type AgentCallRecord,
  buildHealthBoard,
  CIRCUIT_FAILURE_RATE,
  MIN_CALLS_TO_TRIP,
  SLOW_AVG_MS,
  WARNING_FAILURE_RATE,
} from '@/bff/agents/agentMetrics.js';

function rec(calls: number, failures: number, totalDurationMs: number): AgentCallRecord {
  return { calls, failures, totalDurationMs };
}

describe('buildHealthBoard - 空快照', () => {
  it('空快照返回 healthy 空看板，totals 归零，时间戳透传', () => {
    const board = buildHealthBoard({}, '2026-11-30T00:00:00.000Z');
    expect(board.overall).toBe('healthy');
    expect(board.agents).toHaveLength(0);
    expect(board.totals).toEqual({ calls: 0, failures: 0, avgDurationMs: 0 });
    expect(board.generatedAt).toBe('2026-11-30T00:00:00.000Z');
  });
});

describe('buildHealthBoard - 单 agent 状态判定', () => {
  it('低失败率、快响应判为 healthy', () => {
    const board = buildHealthBoard({ agentA: rec(3, 0, 3000) });
    const row = board.agents[0];
    expect(row.status).toBe('healthy');
    expect(row.circuitOpen).toBe(false);
    expect(row.avgDurationMs).toBe(1000);
    expect(row.failureRate).toBe(0);
  });

  it('样本数低于最小门槛时即使失败率 100% 也不熔断，降为 warning', () => {
    const board = buildHealthBoard({ agentA: rec(MIN_CALLS_TO_TRIP - 1, MIN_CALLS_TO_TRIP - 1, 1000) });
    const row = board.agents[0];
    expect(row.circuitOpen).toBe(false);
    expect(row.status).toBe('warning');
  });

  it('样本达标且失败率达熔断阈值时判 critical 并打开熔断', () => {
    const board = buildHealthBoard({ agentA: rec(6, 3, 6000) });
    const row = board.agents[0];
    expect(row.circuitOpen).toBe(true);
    expect(row.status).toBe('critical');
    expect(row.failureRate).toBeCloseTo(CIRCUIT_FAILURE_RATE, 5);
    expect(board.overall).toBe('critical');
  });

  it('平均响应超慢响应阈值判 warning（未熔断）', () => {
    const board = buildHealthBoard({ agentA: rec(4, 0, SLOW_AVG_MS * 4) });
    const row = board.agents[0];
    expect(row.circuitOpen).toBe(false);
    expect(row.status).toBe('warning');
    expect(row.avgDurationMs).toBe(SLOW_AVG_MS);
  });

  it('失败率达到 warning 阈值（未达熔断）判 warning', () => {
    const board = buildHealthBoard({ agentA: rec(5, 1, 5000) });
    const row = board.agents[0];
    expect(row.circuitOpen).toBe(false);
    expect(row.status).toBe('warning');
    expect(row.failureRate).toBeCloseTo(WARNING_FAILURE_RATE, 5);
  });

  it('失败数超过调用数时钳制到调用数，失败率不超过 1', () => {
    const board = buildHealthBoard({ agentA: rec(4, 9, 4000) });
    const row = board.agents[0];
    expect(row.failures).toBe(4);
    expect(row.failureRate).toBe(1);
  });
});

describe('buildHealthBoard - 汇总与排序', () => {
  it('任一 agent 熔断时 overall 为 critical，优先于 warning', () => {
    const board = buildHealthBoard({
      healthy: rec(5, 0, 5000),
      bad: rec(6, 3, 6000),
      idle: rec(4, 0, 4000),
    });
    expect(board.overall).toBe('critical');
  });

  it('无熔断但存在 warning 时 overall 为 warning', () => {
    const board = buildHealthBoard({
      healthy: rec(5, 0, 5000),
      slow: rec(4, 0, SLOW_AVG_MS * 4),
    });
    expect(board.overall).toBe('warning');
  });

  it('看板按调用数降序排列，同调用数按 agent 名字典序', () => {
    const board = buildHealthBoard({
      zebra: rec(3, 0, 3000),
      alpha: rec(8, 0, 8000),
      mike: rec(3, 0, 3000),
    });
    expect(board.agents.map((row) => row.agent)).toEqual(['alpha', 'mike', 'zebra']);
  });

  it('totals 汇总各 agent 调用数、失败数与整体平均响应', () => {
    const board = buildHealthBoard({
      a: rec(2, 1, 2000),
      b: rec(4, 0, 4000),
    });
    expect(board.totals.calls).toBe(6);
    expect(board.totals.failures).toBe(1);
    expect(board.totals.avgDurationMs).toBe(1000);
  });
});
