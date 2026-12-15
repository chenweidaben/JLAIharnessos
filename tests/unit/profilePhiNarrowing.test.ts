/**
 * S49-C3（r68）单测：健康画像 PHI 收窄四模式的纯判定
 *
 * 关键口径（本轮不改变现状）：
 *  - `off`（默认）=== 现状：只由 `patient_profile:read` 码门禁负责，`permissions:['*']` 的 admin 仍可读；
 *  - 三种收窄模式可切换，但**只有显式打开**才起作用；
 *  - 未知开关值一律回落 `off`（拼错开关名不会把临床读路径收紧成全拒绝）。
 *
 * 全部用例为纯函数，不连库、不起 HTTP（memory store 自洽）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, it } from 'bun:test';

import {
  ADMIN_PHI_ROLE,
  DEFAULT_PHI_NARROWING_MODE,
  PHI_NARROWING_BASES,
  PHI_NARROWING_ENV,
  PHI_NARROWING_MODES,
  evaluatePhiNarrowing,
  resolvePhiNarrowingMode,
  type PhiNarrowingInput,
  type PhiNarrowingMode,
  type PhiNarrowingSubject,
} from '../../src/bff/agents/profilePhiNarrowing';

const CODE = 'patient_profile:read';

const explicit: PhiNarrowingSubject = { roles: ['doctor'], permissions: [CODE] };
const wildcardAdmin: PhiNarrowingSubject = { roles: ['admin'], permissions: ['*'] };
const adminRoleOnly: PhiNarrowingSubject = { roles: ['admin'], permissions: [] };
const adminPhi: PhiNarrowingSubject = { roles: [ADMIN_PHI_ROLE], permissions: [] };
const nobody: PhiNarrowingSubject = { roles: ['nurse'], permissions: ['report:read'] };

function judge(mode: PhiNarrowingMode, subject: PhiNarrowingSubject, stepUpConfirmed = false): boolean {
  const input: PhiNarrowingInput = { mode, subject, code: CODE, stepUpConfirmed };
  return evaluatePhiNarrowing(input).allowed;
}

describe('开关解析：默认 off，未知值回落 off', () => {
  it('未设 / 空 / 拼错 → off', () => {
    expect(resolvePhiNarrowingMode({})).toBe('off');
    expect(resolvePhiNarrowingMode({ [PHI_NARROWING_ENV]: '' })).toBe('off');
    expect(resolvePhiNarrowingMode({ [PHI_NARROWING_ENV]: '  ' })).toBe('off');
    expect(resolvePhiNarrowingMode({ [PHI_NARROWING_ENV]: 'explicit_code' })).toBe('off'); // 下划线是拼错
    expect(resolvePhiNarrowingMode({ [PHI_NARROWING_ENV]: 'ON' })).toBe('off');
    expect(DEFAULT_PHI_NARROWING_MODE).toBe('off');
  });

  it('四个合法值逐一可解析（含前后空白）', () => {
    for (const mode of PHI_NARROWING_MODES) {
      expect(resolvePhiNarrowingMode({ [PHI_NARROWING_ENV]: ` ${mode} ` })).toBe(mode);
    }
    expect(PHI_NARROWING_MODES.length).toBe(4);
  });
});

describe('off（默认）：现状一字不变', () => {
  it('任何主体都放行 —— 含 permissions:[\'*\'] 的 admin（这是明示的现状，不是收窄）', () => {
    for (const subject of [explicit, wildcardAdmin, adminRoleOnly, adminPhi, nobody]) {
      expect(judge('off', subject)).toBe(true);
    }
  });

  it('判定依据为 off，且文案不承诺任何收窄', () => {
    const decision = evaluatePhiNarrowing({ mode: 'off', subject: wildcardAdmin, code: CODE, stepUpConfirmed: false });
    expect(decision.basis).toBe('off');
    expect(decision.reason).toContain('默认现状');
  });
});

describe('explicit-code：只认显式码（或 * 显式全授）', () => {
  it('显式码 / 通配 * 放行；只有 admin 角色或分组通配 → 拒绝', () => {
    expect(judge('explicit-code', explicit)).toBe(true);
    expect(judge('explicit-code', wildcardAdmin)).toBe(true);
    expect(judge('explicit-code', adminRoleOnly)).toBe(false);
    expect(judge('explicit-code', nobody)).toBe(false);
  });

  it('拒绝码与文案：缺显式码，且明确写「admin 角色不构成授权」', () => {
    const decision = evaluatePhiNarrowing({ mode: 'explicit-code', subject: adminRoleOnly, code: CODE, stepUpConfirmed: false });
    expect(decision.basis).toBe('denied-no-explicit-code');
    expect(decision.reason).toContain('admin 角色');
  });
});

describe('admin-phi-role：显式码之外，只多认一个专责子角色', () => {
  it('admin_phi 角色放行；纯 admin 不放行；显式码仍放行', () => {
    expect(judge('admin-phi-role', adminPhi)).toBe(true);
    expect(judge('admin-phi-role', explicit)).toBe(true);
    expect(judge('admin-phi-role', wildcardAdmin)).toBe(true);
    expect(judge('admin-phi-role', adminRoleOnly)).toBe(false);
    expect(judge('admin-phi-role', nobody)).toBe(false);
  });

  it('依据码区分 explicit 与 admin-phi-role（便于观测到底凭哪条进来）', () => {
    expect(evaluatePhiNarrowing({ mode: 'admin-phi-role', subject: adminPhi, code: CODE, stepUpConfirmed: false }).basis).toBe(
      'admin-phi-role',
    );
    expect(evaluatePhiNarrowing({ mode: 'admin-phi-role', subject: explicit, code: CODE, stepUpConfirmed: false }).basis).toBe(
      'explicit-code',
    );
    expect(evaluatePhiNarrowing({ mode: 'admin-phi-role', subject: adminRoleOnly, code: CODE, stepUpConfirmed: false }).basis).toBe(
      'denied-no-admin-phi-role',
    );
  });
});

describe('step-up-confirm：票据未到之前一律拒绝（fail-closed）', () => {
  it('有授权基础但没有二次确认 → 拒绝（不是「先放行再说」）', () => {
    expect(judge('step-up-confirm', explicit, false)).toBe(false);
    expect(judge('step-up-confirm', adminPhi, false)).toBe(false);
    expect(evaluatePhiNarrowing({ mode: 'step-up-confirm', subject: explicit, code: CODE, stepUpConfirmed: false }).basis).toBe(
      'denied-step-up-missing',
    );
  });

  it('有授权基础 + 已确认 → 放行；无授权基础即使已确认 → 拒绝', () => {
    expect(judge('step-up-confirm', explicit, true)).toBe(true);
    expect(judge('step-up-confirm', adminPhi, true)).toBe(true);
    expect(judge('step-up-confirm', nobody, true)).toBe(false);
    expect(judge('step-up-confirm', adminRoleOnly, true)).toBe(false);
  });
});

describe('棘轮：模式与依据码集合登记齐全', () => {
  it('新增模式/依据码必须同时登记（防止「只加分支不登记」）', () => {
    expect(new Set(PHI_NARROWING_MODES).size).toBe(PHI_NARROWING_MODES.length);
    expect(new Set(PHI_NARROWING_BASES).size).toBe(PHI_NARROWING_BASES.length);
    expect(PHI_NARROWING_BASES).toEqual([
      'off',
      'explicit-code',
      'admin-phi-role',
      'step-up-confirm',
      'denied-no-explicit-code',
      'denied-no-admin-phi-role',
      'denied-step-up-missing',
    ]);
  });

  it('四模式 × 五主体：判定结果与依据码都稳定（表格快照）', () => {
    const modes: PhiNarrowingMode[] = ['off', 'explicit-code', 'admin-phi-role', 'step-up-confirm'];
    const rows = modes.map((mode) => ({
      mode,
      explicit: judge(mode, explicit, true),
      wildcardAdmin: judge(mode, wildcardAdmin, true),
      adminRoleOnly: judge(mode, adminRoleOnly, true),
      nobody: judge(mode, nobody, true),
    }));
    expect(rows).toEqual([
      { mode: 'off', explicit: true, wildcardAdmin: true, adminRoleOnly: true, nobody: true },
      { mode: 'explicit-code', explicit: true, wildcardAdmin: true, adminRoleOnly: false, nobody: false },
      { mode: 'admin-phi-role', explicit: true, wildcardAdmin: true, adminRoleOnly: false, nobody: false },
      { mode: 'step-up-confirm', explicit: true, wildcardAdmin: true, adminRoleOnly: false, nobody: false },
    ]);
  });
});
