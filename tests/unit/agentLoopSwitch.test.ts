/**
 * 健澜科技 jlmedaios - S4 内核开关契约单测
 *
 * 覆盖 MEDMUSE_AGENT_LOOP 的默认值与显式取值：
 *   - 未设置 → 开启多轮内核（生产路径）
 *   - 0/false/off/legacy → 回滚到单次调用旧路径
 *   - 1/true/on/kernel → 显式开启
 *   - 非法值 → 回落开启（fail-safe 到更强能力，但保留单次调用回滚开关）
 *
 * 纯函数，不读 process.env、不连数据库。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { describe, expect, it } from 'bun:test';

import { isMultiTurnKernelEnabled } from '../../src/bff/agents/agentEngine';

describe('S4 内核开关 isMultiTurnKernelEnabled', () => {
  it('未设置时默认开启多轮内核', () => {
    expect(isMultiTurnKernelEnabled({})).toBe(true);
    expect(isMultiTurnKernelEnabled({ MEDMUSE_AGENT_LOOP: '' })).toBe(true);
  });

  it('显式关闭值回滚到单次调用旧路径', () => {
    for (const v of ['0', 'false', 'off', 'legacy', 'OFF', 'Legacy']) {
      expect(isMultiTurnKernelEnabled({ MEDMUSE_AGENT_LOOP: v })).toBe(false);
    }
  });

  it('显式开启值保持多轮内核', () => {
    for (const v of ['1', 'true', 'on', 'kernel', 'KERNEL']) {
      expect(isMultiTurnKernelEnabled({ MEDMUSE_AGENT_LOOP: v })).toBe(true);
    }
  });

  it('非法值回落开启（不因拼写错误静默退回旧路径）', () => {
    expect(isMultiTurnKernelEnabled({ MEDMUSE_AGENT_LOOP: 'maybe' })).toBe(true);
  });
});
