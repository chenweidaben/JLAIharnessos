/**
 * S28-C2 健康画像前端入口与权限闭环测试
 *
 * 覆盖三件事（用户口径原文）：
 * 1) 有权限可见：侧栏出现「健康画像」入口，且 /patient-profile/:patientRef 正常渲染面板；
 * 2) 无权限隐藏：侧栏整项隐藏（不置灰、不残留空组）；
 * 3) 缺码 403：直接访问页面被 RequirePermission 跳 /403，不出现空白页与数据请求。
 *
 * 权限判定只认 `patient_profile:read` 单一码，与后端 routes/healthProfile.ts 同一口径。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { HealthProfileSnapshot, PatientProfileResponse, ProfileContractEnvelope } from '@/api/healthProfile';

/** 可变的鉴权态：每个用例前重置，避免用例之间串味 */
const auth = vi.hoisted(() => ({
  permissions: [] as string[],
  isAuthenticated: true,
  hasRole: (_role: string | string[]): boolean => false,
}));

vi.mock('@/store/authStore', () => ({
  useAuthStore: (sel: (s: unknown) => unknown) =>
    sel({
      permissions: auth.permissions,
      isAuthenticated: auth.isAuthenticated,
      hasPermission: (code: string): boolean =>
        auth.permissions.includes(code) || auth.permissions.includes('*'),
      hasRole: (role: string | string[]) => auth.hasRole(role),
    }),
}));

vi.mock('@/api/healthProfile', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/healthProfile')>();
  return { ...actual, loadPatientProfile: vi.fn() };
});

import * as api from '@/api/healthProfile';
import { RequirePermission } from '@/router/guards';
import SideMenu from '@/components/layout/SideMenu';
import PatientProfilePage from '@/pages/patient-profile';

const mocked = vi.mocked(api, true);

const CONTRACT: ProfileContractEnvelope = {
  contractVersion: 'v1',
  snapshotKeys: [
    'version', 'patientRef', 'asOf', 'demographics', 'diagnoses', 'medications',
    'labs', 'followups', 'risk', 'missing', 'completeness', 'redaction',
  ],
  dimensionFields: {
    demographics: ['birthDate', 'gender', 'ageYears'],
    diagnoses: ['code', 'system', 'display', 'onsetDate', 'clinicalStatus'],
    medications: ['code', 'system', 'display', 'status', 'authoredOn'],
    labs: ['code', 'display', 'value', 'unit', 'effectiveAt', 'conflict'],
    followups: ['plannedAt', 'status', 'kind'],
    risk: ['level', 'score', 'basis'],
  },
  missingFields: ['dimension', 'code', 'detail'],
  missingCodes: ['NO_ENTRIES', 'UNSUPPORTED_RESOURCE', 'CONFLICTING_VALUES', 'INVALID_FIELD'],
  redactionFields: ['strippedFields'],
  completenessValues: ['present', 'partial', 'absent'],
  mappingMode: 'off',
  labelRegistryVersion: 'v1',
};

const SNAPSHOT: HealthProfileSnapshot = {
  version: 'v1',
  patientRef: 'Patient/p-s28',
  asOf: '2026-12-13T07:00:00.000Z',
  demographics: { birthDate: '1980-02-29', gender: 'male', ageYears: 46 },
  diagnoses: [
    { code: 'E11.9', system: 'ICD10', display: '2型糖尿病', onsetDate: '2020-05-01', clinicalStatus: 'active' },
  ],
  medications: [
    { code: '860975', system: 'RXNORM', display: '二甲双胍', status: 'active', authoredOn: '2026-11-01' },
  ],
  labs: [
    { code: '2339-0', display: '空腹血糖', value: 5.4, unit: 'mmol/L', effectiveAt: '2026-12-01T02:00:00.000Z', conflict: false },
  ],
  followups: [{ plannedAt: '2027-01-10T01:00:00.000Z', status: 'booked', kind: 'appointment' }],
  risk: { level: 'high', score: 0.82, basis: ['RiskAssessment:high_risk'] },
  missing: [],
  completeness: {
    demographics: 'present',
    diagnoses: 'present',
    medications: 'present',
    labs: 'present',
    followups: 'present',
    risk: 'present',
  },
  redaction: { strippedFields: ['identifier', 'name'] },
};

const PAYLOAD: PatientProfileResponse = {
  source: 'test-db-readonly',
  realDataSourceConnected: false,
  contract: CONTRACT,
  snapshot: SNAPSHOT,
};

/** 与真实 router 同构的最小路由骨架：/403 用标记文案代替真实页面 */
function renderShell(initialPath: string) {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <Routes>
        <Route path="/403" element={<div data-testid="forbidden-page">权限不足</div>} />
        <Route
          path="/patient-profile"
          element={
            <RequirePermission permission={api.PROFILE_READ_PERMISSION}>
              <PatientProfilePage />
            </RequirePermission>
          }
        />
        <Route
          path="/patient-profile/:patientRef"
          element={
            <RequirePermission permission={api.PROFILE_READ_PERMISSION}>
              <PatientProfilePage />
            </RequirePermission>
          }
        />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  auth.permissions = [];
  auth.isAuthenticated = true;
  mocked.loadPatientProfile.mockReset();
});

describe('S28-C2 健康画像 · 侧栏入口', () => {
  it('持 patient_profile:read 时侧栏出现「健康画像」入口', () => {
    auth.permissions = [api.PROFILE_READ_PERMISSION];
    render(
      <MemoryRouter initialEntries={['/dashboard']}>
        <SideMenu />
      </MemoryRouter>,
    );
    expect(screen.getByText('健康画像')).toBeInTheDocument();
  });

  it('无 patient_profile:read 时侧栏整项隐藏（患者管理仍在，证明只是该码过滤）', () => {
    auth.permissions = ['patient:view'];
    render(
      <MemoryRouter initialEntries={['/dashboard']}>
        <SideMenu />
      </MemoryRouter>,
    );
    expect(screen.queryByText('健康画像')).toBeNull();
    expect(screen.getByText('患者管理')).toBeInTheDocument();
  });
});

describe('S28-C2 健康画像 · 路由守卫', () => {
  it('缺码直接访问 /patient-profile/:patientRef → 跳 /403 且不发数据请求', async () => {
    renderShell('/patient-profile/p-s28');
    expect(await screen.findByTestId('forbidden-page')).toBeInTheDocument();
    expect(mocked.loadPatientProfile).not.toHaveBeenCalled();
  });

  it('持码访问 /patient-profile/:patientRef → 正常渲染面板并只按该引用取数', async () => {
    auth.permissions = [api.PROFILE_READ_PERMISSION];
    mocked.loadPatientProfile.mockResolvedValue({ ok: true, payload: PAYLOAD });

    renderShell('/patient-profile/p-s28');

    expect(await screen.findByText('患者维度画像快照')).toBeInTheDocument();
    expect(mocked.loadPatientProfile).toHaveBeenCalledWith('p-s28');
    expect(mocked.loadPatientProfile).toHaveBeenCalledTimes(1);
    // 页面标题与引用回显（薄壳页自有文案）
    expect(screen.getByText('患者维度画像（只读）')).toBeInTheDocument();
  });

  it('未带引用的 /patient-profile → 手动录入 + 本地校验，非法引用不发请求', async () => {
    auth.permissions = [api.PROFILE_READ_PERMISSION];
    renderShell('/patient-profile');

    const input = screen.getByLabelText('患者引用');
    fireEvent.change(input, { target: { value: 'bad ref/邪' } });
    fireEvent.click(screen.getByRole('button', { name: '查看画像' }));

    expect(await screen.findByText('患者引用只允许字母数字与 . _ : -，长度 1-64')).toBeInTheDocument();
    expect(mocked.loadPatientProfile).not.toHaveBeenCalled();
  });

  it('未带引用时合法录入进入面板（同一页内跳转，不新造第二套导航）', async () => {
    auth.permissions = [api.PROFILE_READ_PERMISSION];
    mocked.loadPatientProfile.mockResolvedValue({ ok: true, payload: PAYLOAD });

    renderShell('/patient-profile');
    fireEvent.change(screen.getByLabelText('患者引用'), { target: { value: 'p-s28' } });
    fireEvent.click(screen.getByRole('button', { name: '查看画像' }));

    await waitFor(() => {
      expect(mocked.loadPatientProfile).toHaveBeenCalledWith('p-s28');
    });
    expect(await screen.findByText('患者维度画像快照')).toBeInTheDocument();
  });
});
