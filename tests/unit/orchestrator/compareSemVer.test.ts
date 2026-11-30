/**
 * 健澜AI原生医院操作系统OS - SemVer 三段数值比较器单元测试
 *
 * 覆盖 src/orchestrator/agent/AgentRegistry.ts 导出的纯函数 compareSemVer：
 * 按 major / minor / patch 三段数值依次比较，缺段补 0；不解析预发布/构建元数据。
 * 纯内存确定性断言，不依赖时间、随机值或外部服务。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import { compareSemVer } from '@/orchestrator/agent/AgentRegistry.js';

describe('compareSemVer - 三段数值比较', () => {
  it('major 段更高返回 1，更低返回 -1', () => {
    expect(compareSemVer('2.0.0', '1.9.9')).toBe(1);
    expect(compareSemVer('1.9.9', '2.0.0')).toBe(-1);
  });

  it('major 相同时比较 minor 段（含两位数 minor 数值大小）', () => {
    expect(compareSemVer('1.10.0', '1.9.0')).toBe(1);
    expect(compareSemVer('1.9.0', '1.10.0')).toBe(-1);
    expect(compareSemVer('1.5.0', '1.4.0')).toBe(1);
  });

  it('major/minor 相同时比较 patch 段', () => {
    expect(compareSemVer('1.0.2', '1.0.1')).toBe(1);
    expect(compareSemVer('1.0.1', '1.0.2')).toBe(-1);
  });

  it('三段完全相等返回 0', () => {
    expect(compareSemVer('1.0.0', '1.0.0')).toBe(0);
    expect(compareSemVer('3.2.1', '3.2.1')).toBe(0);
  });

  it('缺段按 0 补齐：两段与三段等价', () => {
    expect(compareSemVer('1.0', '1.0.0')).toBe(0);
    expect(compareSemVer('2.1', '2.1.0')).toBe(0);
    expect(compareSemVer('1.0.0', '1.0')).toBe(0);
  });
});
