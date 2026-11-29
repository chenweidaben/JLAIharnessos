/**
 * 健澜AI原生医院操作系统OS - BFF 登录用户视图映射单测
 *
 * 覆盖 src/bff/view/userView.ts 的纯派生判定分支：
 *  - 角色优先取 user_roles 链接，缺失回落 users.role；
 *  - 职称 → 前端 RoleCode 映射（主任/副主任/主治/住院/缺省）；
 *  - dataScope 映射（self/department/其余 → all）；
 *  - 多角色权限码并集去重；
 *  - 科室编码映射与未分配科室回落；employeeNo 缺省回退；状态映射；
 *  - dept_head 继承 doctor 权限并叠加科室管理码；未知角色回落 visitor。
 *
 * buildAuthView 为纯视图组装，零 IO、不触达数据库；断言不依赖时间与随机。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import { buildAuthView, ROLE_PERMISSIONS } from '@/bff/view/userView.js';
import type { User, UserRoleLink } from '@/db/repositories/userRepo.js';

function makeUser(overrides: Partial<User> = {}): User {
  return {
    id: 'u-00000001abcd',
    username: 'zhang.wei',
    name: '张伟',
    employeeNo: null,
    department: '心血管内科',
    title: '主任医师',
    role: 'doctor',
    status: 'active',
    mfaEnabled: false,
    lastLoginAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function link(roleCode: string, dataScope: UserRoleLink['dataScope']): UserRoleLink {
  return { roleCode, dataScope, scopeValue: null };
}

describe('buildAuthView - 角色来源与职称映射', () => {
  it('无角色链接时回落 users.role，主任医师在 roleCodes 映射 chief_physician', () => {
    const view = buildAuthView(makeUser(), []);
    expect(view.rawRoles).toEqual(['doctor']);
    expect(view.roleCodes).toEqual(['chief_physician']);
    expect(view.roles).toHaveLength(1);
    // roles[].code 由 buildRoleView 以 null 职称取角色粗码（不带职称细分）。
    expect(view.roles[0]?.code).toBe('attending');
    expect(view.roles[0]?.name).toBe('医生');
  });

  it('角色链接优先于 users.role，多角色按链接顺序保留', () => {
    const view = buildAuthView(
      makeUser({ role: 'doctor', title: '主治医师' }),
      [link('nurse', 'self'), link('pharmacist', 'department')],
    );
    expect(view.rawRoles).toEqual(['nurse', 'pharmacist']);
    expect(view.roleCodes).toEqual(['nurse', 'pharmacist']);
    expect(view.roles).toHaveLength(2);
  });

  it('doctor 职称逐级映射：副主任/主治/住院/缺省', () => {
    const cases: [string | null, string][] = [
      ['副主任医师', 'associate_chief'],
      ['主治医师', 'attending'],
      ['住院医师', 'resident'],
      [null, 'attending'],
    ];
    for (const [title, expected] of cases) {
      const view = buildAuthView(makeUser({ title }), [link('doctor', 'hospital')]);
      expect(view.roleCodes[0]).toBe(expected);
    }
  });

  it('非 doctor 角色直映前端码，未知角色回落 visitor', () => {
    const view = buildAuthView(makeUser({ role: 'guest' }), [
      link('admin', 'hospital'),
      link('cashier', 'department'),
      link('dept_head', 'department'),
      link('guest', 'self'),
    ]);
    expect(view.roleCodes).toEqual(['system_admin', 'cashier', 'dept_head', 'visitor']);
    expect(view.roles[3]?.name).toBe('guest');
  });
});

describe('buildAuthView - 数据范围与科室映射', () => {
  it('dataScope：self 直通、department 直通、hospital 回落 all', () => {
    expect(buildAuthView(makeUser(), [link('nurse', 'self')]).dataScope).toBe('self');
    expect(buildAuthView(makeUser(), [link('nurse', 'department')]).dataScope).toBe('dept');
    expect(buildAuthView(makeUser(), [link('nurse', 'hospital')]).dataScope).toBe('all');
  });

  it('无角色链接且非 admin 时 dataScope 回落 dept，admin 回落 all', () => {
    expect(buildAuthView(makeUser({ role: 'doctor' }), []).dataScope).toBe('dept');
    expect(buildAuthView(makeUser({ role: 'admin' }), []).dataScope).toBe('all');
  });

  it('科室名映射编码，未分配科室回落 dept', () => {
    expect(buildAuthView(makeUser({ department: '心血管内科' }), []).deptCode).toBe('cardiology');
    const fallback = buildAuthView(makeUser({ department: null }), []);
    expect(fallback.deptName).toBe('未分配科室');
    expect(fallback.deptCode).toBe('dept');
  });
});

describe('buildAuthView - 权限并集与字段回退', () => {
  it('单角色权限码与角色登记一致，不含管理员专属码', () => {
    const view = buildAuthView(makeUser(), []);
    expect(view.permissions).toContain('medical_record:read');
    expect(view.permissions).toContain('report:clinical:read');
    expect(view.permissions).not.toContain('system:admin');
    // permissionCount 取角色原始登记列表长度（未去重），与视图层去重后的 permissions 长度口径不同。
    expect(view.roles[0]?.permissionCount).toBe(ROLE_PERMISSIONS.doctor.length);
  });

  it('多角色权限并集去重，交集码仅出现一次', () => {
    const view = buildAuthView(makeUser(), [link('nurse', 'self'), link('pharmacist', 'department')]);
    expect(view.permissions).toContain('nursing:record');
    expect(view.permissions).toContain('pharmacy:dispense');
    const shared = 'dashboard:view';
    expect(view.permissions).toContain(shared);
    expect(view.permissions.indexOf(shared)).toBe(view.permissions.lastIndexOf(shared));
  });

  it('dept_head 继承 doctor 权限并叠加科室管理码', () => {
    const view = buildAuthView(makeUser({ role: 'dept_head' }), [link('dept_head', 'department')]);
    expect(view.permissions).toContain('medical_record:read');
    expect(view.permissions).toContain('dept:manage');
    expect(view.roleCodes[0]).toBe('dept_head');
  });

  it('employeeNo 缺省回退 EMP + 前 8 位 id；非 active 状态映射 disabled', () => {
    const view = buildAuthView(makeUser({ employeeNo: null, status: 'locked' }), []);
    expect(view.employeeNo).toBe('EMPu-000000');
    expect(view.status).toBe('disabled');
    const active = buildAuthView(makeUser({ employeeNo: 'E1001' }), []);
    expect(active.employeeNo).toBe('E1001');
    expect(active.status).toBe('active');
  });

  it('科室编码登记表各角色均非空，doctor 列表为 dept_head 继承基底', () => {
    for (const [role, codes] of Object.entries(ROLE_PERMISSIONS)) {
      expect(codes.length).toBeGreaterThan(0);
      expect(role).not.toBe('');
    }
    expect(ROLE_PERMISSIONS.dept_head).toContain('dept:manage');
  });
});
