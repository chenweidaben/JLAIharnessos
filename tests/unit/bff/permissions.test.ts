/**
 * 健澜AI原生医院操作系统OS - BFF 业务权限码登记自检测试
 *
 * 覆盖 src/bff/permissions.ts 的纯常量登记完整性：
 *  - 各组权限码非空、符合 `域:动作[:子动作]` 小写/下划线格式；
 *  - 成对的 `ALL_*_CODES` 数组与对应常量 `Object.values` 顺序一致；
 *  - 跨组权限码全局唯一，无重复登记；
 *  - 在线咨询智能体三码契约值锁定。
 *
 * 模块为启动期常量单一事实来源，零 IO、确定性断言；不校验角色授予与中间件鉴权
 * （后者由 tests/security 与 tests/integration 既有用例覆盖）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import {
  ALL_CONSULT_AGENT_PERMISSION_CODES,
  ALL_IMAGING_PERMISSION_CODES,
  ALL_INPATIENT_CARE_PERMISSION_CODES,
  ALL_INPATIENT_PERMISSION_CODES,
  ALL_MOBILE_NURSING_PERMISSION_CODES,
  ALL_MOBILE_STAFF_PERMISSION_CODES,
  ALL_NURSING_ADMIN_PERMISSION_CODES,
  ALL_PHARMACY_PERMISSION_CODES,
  CONSULT_AGENT_PERMISSIONS,
  EMERGENCY_PERMISSIONS,
  IMAGING_PERMISSIONS,
  INPATIENT_CARE_PERMISSIONS,
  INPATIENT_PERMISSIONS,
  MOBILE_NURSING_PERMISSIONS,
  MOBILE_STAFF_PERMISSIONS,
  NURSING_ADMIN_PERMISSIONS,
  PHARMACY_PERMISSIONS,
} from '@/bff/permissions.js';

const PERMISSION_CODE_PATTERN = /^[a-z0-9_-]+(:[a-z0-9_-]+)+$/;

const GROUPS: { name: string; codes: readonly string[]; all?: readonly string[] }[] = [
  { name: 'imaging', codes: Object.values(IMAGING_PERMISSIONS), all: ALL_IMAGING_PERMISSION_CODES },
  { name: 'inpatient', codes: Object.values(INPATIENT_PERMISSIONS), all: ALL_INPATIENT_PERMISSION_CODES },
  { name: 'emergency', codes: Object.values(EMERGENCY_PERMISSIONS) },
  {
    name: 'inpatient-care',
    codes: Object.values(INPATIENT_CARE_PERMISSIONS),
    all: ALL_INPATIENT_CARE_PERMISSION_CODES,
  },
  { name: 'pharmacy', codes: Object.values(PHARMACY_PERMISSIONS), all: ALL_PHARMACY_PERMISSION_CODES },
  {
    name: 'mobile-nursing',
    codes: Object.values(MOBILE_NURSING_PERMISSIONS),
    all: ALL_MOBILE_NURSING_PERMISSION_CODES,
  },
  {
    name: 'mobile-staff',
    codes: Object.values(MOBILE_STAFF_PERMISSIONS),
    all: ALL_MOBILE_STAFF_PERMISSION_CODES,
  },
  {
    name: 'nursing-admin',
    codes: Object.values(NURSING_ADMIN_PERMISSIONS),
    all: ALL_NURSING_ADMIN_PERMISSION_CODES,
  },
  {
    name: 'consult-agent',
    codes: Object.values(CONSULT_AGENT_PERMISSIONS),
    all: ALL_CONSULT_AGENT_PERMISSION_CODES,
  },
];

describe('权限码登记 - 格式与完整性', () => {
  it('每组至少登记一条权限码，且均为合法 `域:动作` 小写/下划线格式', () => {
    for (const group of GROUPS) {
      expect(group.codes.length).toBeGreaterThan(0);
      for (const code of group.codes) {
        expect(typeof code).toBe('string');
        expect(code.length).toBeGreaterThan(0);
        expect(PERMISSION_CODE_PATTERN.test(code)).toBe(true);
      }
    }
  });

  it('成对的 ALL_*_CODES 数组与常量 Object.values 顺序一致', () => {
    for (const group of GROUPS) {
      if (!group.all) continue;
      expect([...group.all]).toEqual([...group.codes]);
    }
  });

  it('跨组权限码全局唯一，无重复登记', () => {
    const seen = new Set<string>();
    for (const group of GROUPS) {
      for (const code of group.codes) {
        expect(seen.has(code)).toBe(false);
        seen.add(code);
      }
    }
  });
});

describe('在线咨询智能体权限码 - 契约锁定', () => {
  it('read / write / audit 三码值稳定', () => {
    expect(CONSULT_AGENT_PERMISSIONS.READ).toBe('consult-agent:read');
    expect(CONSULT_AGENT_PERMISSIONS.WRITE).toBe('consult-agent:write');
    expect(CONSULT_AGENT_PERMISSIONS.AUDIT).toBe('consult-agent:audit');
  });

  it('咨询智能体权限码不授予服务账号语义：三码分属读/写/审计三类', () => {
    const codes = Object.values(CONSULT_AGENT_PERMISSIONS);
    expect(codes).toHaveLength(3);
    expect(new Set(codes).size).toBe(3);
  });
});
