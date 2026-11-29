/**
 * 健澜AI原生医院操作系统OS - BFF 岗位 agent 注册表单测
 *
 * 覆盖 src/bff/agents/agentRegistry.ts 的纯查表与清单映射：
 *  - 七个已登记角色码命中查表、条目字段自洽；
 *  - 未知 / 空 / 大小写不一致角色码返回 null（现状大小写敏感，不归一）；
 *  - listAgentEntries 与注册表键、查表结果一一对应；
 *  - 各条目工具清单为非空字符串数组且无重复。
 *
 * 注册表为启动期默认值纯常量，零 IO、确定性断言；不修改任何条目。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import {
  AGENT_REGISTRY,
  getAgentEntry,
  listAgentEntries,
  type MedmuseRoleCode,
} from '@/bff/agents/agentRegistry.js';

const KNOWN_ROLES: MedmuseRoleCode[] = [
  'attending',
  'resident',
  'nurse',
  'pharmacist',
  'medical_director',
  'finance',
  'patient',
];

describe('agentRegistry - 注册表查表', () => {
  it('七个已登记角色码均可命中，条目字段自洽', () => {
    for (const code of KNOWN_ROLES) {
      const entry = getAgentEntry(code);
      expect(entry).not.toBeNull();
      expect(entry?.roleCode).toBe(code);
      expect(entry?.name.length).toBeGreaterThan(0);
      expect(entry?.defaultSystemPrompt.length).toBeGreaterThan(0);
      expect(entry?.allowedTools.length).toBeGreaterThan(0);
      expect(entry?.painPoint.length).toBeGreaterThan(0);
      expect(entry?.dailyProductivityGain.length).toBeGreaterThan(0);
    }
  });

  it('未知 / 空角色码返回 null；现状大小写敏感，不归一', () => {
    expect(getAgentEntry('admin')).toBeNull();
    expect(getAgentEntry('unknown_role')).toBeNull();
    expect(getAgentEntry('')).toBeNull();
    expect(getAgentEntry('Attending')).toBeNull();
    expect(getAgentEntry('PATIENT')).toBeNull();
  });

  it('listAgentEntries 返回全部七条，与注册表键及查表结果一致', () => {
    const entries = listAgentEntries();
    expect(entries).toHaveLength(KNOWN_ROLES.length);
    expect(Object.keys(AGENT_REGISTRY).sort()).toEqual([...KNOWN_ROLES].sort());
    expect(entries.map((entry) => entry.roleCode).sort()).toEqual([...KNOWN_ROLES].sort());

    for (const code of KNOWN_ROLES) {
      const listed = entries.find((entry) => entry.roleCode === code);
      const direct = getAgentEntry(code);
      expect(listed).not.toBeUndefined();
      expect(direct).not.toBeNull();
      expect(listed?.roleCode).toBe(direct?.roleCode);
      expect(listed?.name).toBe(direct?.name);
      expect(listed?.defaultSystemPrompt).toBe(direct?.defaultSystemPrompt);
      expect(listed?.allowedTools).toEqual(direct?.allowedTools);
      expect(listed?.painPoint).toBe(direct?.painPoint);
      expect(listed?.dailyProductivityGain).toBe(direct?.dailyProductivityGain);
    }
  });

  it('各条目工具清单为非空字符串数组且无重复项', () => {
    for (const entry of listAgentEntries()) {
      expect(entry.allowedTools.every((tool) => typeof tool === 'string' && tool.length > 0)).toBe(true);
      expect(new Set(entry.allowedTools).size).toBe(entry.allowedTools.length);
    }
  });
});
