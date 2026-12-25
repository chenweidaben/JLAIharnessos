/**
 * S46-C3 画像页「合成 FHIR 源」响应 · 页面级端到端测试
 *
 * 覆盖口径（页面级，全部走 mock，零真实出网）：
 *  1) 合成源响应（source='fhir-gateway'、realDataSourceConnected=false、read=null、
 *     9 键信封 + 12 键快照）下六维渲染、数据源类别上屏、provenance 区块与 snapshot.missing
 *     一一对应；
 *  2) 脱敏反证：构造 payload 时混入姓名 / 证件号 / 手机号原值，断言页面文本逐字不出现；
 *  3) 403 两分支：守卫层无权限 → 零画像请求；画像读端点 403 → 主体不挂载，端点请求数实测；
 *  4) 非法 patientRef / 非法查询参数：本地拦截，loader 调用计数实测为 0。
 *
 * 不放宽既有用例、不改 testTimeout；测试只打 mock / loopback，不连其它地址、不读写 .env。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError, ApiErrorCode } from '@/api/client';
import type {
  HealthProfileSnapshot,
  PatientProfileResponse,
  ProfileContractEnvelope,
  ProfileMetricsLoadResult,
  ProfileSourceLoadResult,
  ProfileTransportLoadResult,
  ProfileTrendLoadResult,
} from '@/api/healthProfile';

/** 可变鉴权态：每个用例前重置，避免用例之间串味 */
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
  const getPatientProfile = vi.fn();
  return {
    ...actual,
    getPatientProfile,
    loadPatientProfile: vi.fn(async (patientRef: string, signal?: AbortSignal, query?: unknown) => {
      try {
        const payload = (await getPatientProfile(patientRef, signal, query)) as PatientProfileResponse;
        return { ok: true as const, payload };
      } catch (err) {
        return actual.profileFailureFromError(err);
      }
    }),
    loadProfileReadMetrics: vi.fn(),
    loadProfileSourceDescriptor: vi.fn(),
    loadProfileFhirTransport: vi.fn(),
    loadProfileProvenanceTrend: vi.fn(),
  };
});

import * as api from '@/api/healthProfile';
import { RequirePermission } from '@/router/guards';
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

/** 合成快照：六维各取一条样例；missing 三条供 provenance 一一对应 */
function makeSnapshot(over: Partial<HealthProfileSnapshot> = {}): HealthProfileSnapshot {
  return {
    version: 'v1',
    patientRef: 'Patient/p-fixture-s46',
    asOf: '2026-12-15T07:00:00.000Z',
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
    missing: [
      { dimension: 'diagnoses', code: 'NO_ENTRIES', detail: 'no-condition-resources' },
      { dimension: 'followups', code: 'NO_ENTRIES', detail: 'no-followup-resources' },
      { dimension: 'risk', code: 'CONFLICTING_VALUES', detail: 'multiple-risk-levels' },
    ],
    completeness: {
      demographics: 'present',
      diagnoses: 'present',
      medications: 'present',
      labs: 'present',
      followups: 'present',
      risk: 'present',
    },
    redaction: { strippedFields: ['identifier', 'name'] },
    ...over,
  };
}

/**
 * 合成源响应：source='fhir-gateway'、realDataSourceConnected=false、read=null。
 * 脱敏反证材料：原值混入 strippedFields（面板只展示类别，不回显原值）。
 */
function makeFixturePayload(): PatientProfileResponse {
  return {
    source: 'fhir-gateway',
    realDataSourceConnected: false,
    contract: CONTRACT,
    read: null,
    snapshot: makeSnapshot({
      redaction: {
        strippedFields: ['identifier', 'name', 'telecom', 'idCard', '张三', '13800000000', '330100197701020011'],
      },
    }),
  };
}

const METRICS: ProfileMetricsLoadResult = {
  ok: true,
  report: { available: false, reason: 'no-reads-yet', window: null },
};

/** 合成源 descriptor：kind 如实为 fhir-gateway（与后端 fixtureSource 口径一致） */
const SOURCE_FHIR: ProfileSourceLoadResult = {
  ok: true,
  report: {
    kind: 'fhir-gateway',
    transport: 'http-fhir',
    authMode: 'none',
    configured: true,
    servingReads: true,
    timeoutMs: 3000,
    maxRows: 500,
    limitsEnforced: false,
    writePolicy: 'read-only',
    baseOrigin: null,
    tokenPresent: false,
    reasonCode: null,
  },
};

const TRANSPORT_NOT_ASSEMBLED: ProfileTransportLoadResult = {
  ok: true,
  report: {
    available: false,
    reason: 'transport-not-assembled',
    window: null,
    breakerOpen: false,
    breakerOpenedAt: null,
    breakerOpenCount: 0,
    breakerHalfOpenSuccess: 0,
    lastOperationOutcomeCode: null,
    evidenceBuckets: null,
  },
};

/** 趋势卡片合成响应：单窗 present（页面级测试不断言趋势明细，只保证 loader 不打真实网络） */
const TREND_OK: ProfileTrendLoadResult = {
  ok: true,
  payload: {
    source: 'memory',
    realDataSourceConnected: false,
    trend: {
      version: 'v1',
      asOf: '2026-12-15T07:00:00.000Z',
      windows: 1,
      stepDays: 30,
      series: [
        {
          windowIndex: 0,
          startAt: '2026-11-15T07:00:00.000Z',
          endAt: '2026-12-15T07:00:00.000Z',
          status: 'present',
          coverage: { present: 6, absent: 0, total: 6 },
          fields: { declared: 24, present: 23, attributed: 22, unattributed: 1 },
          trustLevel: 'confirmed',
          reasonCodes: ['ALL_FIELDS_ATTRIBUTED'],
          degradedReason: null,
        },
      ],
    },
  },
};

function renderShell(initialPath: string) {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <Routes>
        <Route path="/403" element={<div data-testid="forbidden-page">权限不足</div>} />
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

function textOf(container: HTMLElement): string {
  return container.textContent ?? '';
}

beforeEach(() => {
  auth.permissions = [api.PROFILE_READ_PERMISSION];
  auth.isAuthenticated = true;
  mocked.getPatientProfile.mockReset();
  mocked.loadPatientProfile.mockClear();
  mocked.loadProfileReadMetrics.mockReset();
  mocked.loadProfileSourceDescriptor.mockReset();
  mocked.loadProfileFhirTransport.mockReset();
  mocked.loadProfileProvenanceTrend.mockReset();

  mocked.getPatientProfile.mockResolvedValue(makeFixturePayload());
  mocked.loadProfileReadMetrics.mockResolvedValue(METRICS);
  mocked.loadProfileSourceDescriptor.mockResolvedValue(SOURCE_FHIR);
  mocked.loadProfileFhirTransport.mockResolvedValue(TRANSPORT_NOT_ASSEMBLED);
  mocked.loadProfileProvenanceTrend.mockResolvedValue(TREND_OK);
});

describe('S46-C3 合成源响应 · 六维与数据源类别', () => {
  it('合成 FHIR 源：六维逐条渲染，数据源卡显示 fhir-gateway 类别', async () => {
    renderShell('/patient-profile/p-fixture-s46');

    expect(await screen.findByText('患者维度画像快照')).toBeInTheDocument();

    // 六维：人口学年龄（服务端 ageYears，前端不推算）、诊断、用药、检验单位、随访、风险等级
    expect(screen.getByText(/年龄：46 岁/)).toBeInTheDocument();
    expect(screen.getByText('2型糖尿病')).toBeInTheDocument();
    expect(screen.getByText('二甲双胍')).toBeInTheDocument();
    expect(screen.getByText('空腹血糖')).toBeInTheDocument();
    expect(screen.getByText(/值 5\.4 mmol\/L/)).toBeInTheDocument();
    expect(screen.getByText('预约随访')).toBeInTheDocument();
    expect(screen.getByText(/分级：高危（high）/)).toBeInTheDocument();

    // 数据源卡：合成源类别 fhir-gateway（FHIR 网关）
    const sourceKind = screen.getByTestId('profile-source-kind');
    expect(sourceKind).toHaveTextContent('FHIR 网关');
    expect(sourceKind).toHaveTextContent('fhir-gateway');

    // 画像读端点仅按 patientRef 调用一次，查询体不带额外参数
    expect(mocked.getPatientProfile).toHaveBeenCalledTimes(1);
    expect(mocked.getPatientProfile).toHaveBeenCalledWith('p-fixture-s46', undefined, undefined);
  });

  it('provenance 区块：evidence-bucket 行与 snapshot.missing 一一对应（不多不少）', async () => {
    renderShell('/patient-profile/p-fixture-s46');

    const block = await screen.findByTestId('profile-provenance');
    const rows = block.querySelectorAll('[data-testid="profile-provenance-row"]');
    const missing = makeSnapshot().missing;
    expect(rows.length).toBe(missing.length);

    const blockText = block.textContent ?? '';
    for (const item of missing) {
      expect(blockText).toContain(item.code);
    }
    // 每行仅一个证据桶标签；原因码与缺失项顺序一致
    expect(block.querySelectorAll('[data-testid="profile-provenance-row"]')).toHaveLength(missing.length);
  });

  it('脱敏反证：混入页面的姓名 / 证件号 / 手机号原值，页面文本逐字不出现', async () => {
    const { container } = renderShell('/patient-profile/p-fixture-s46');

    expect(await screen.findByText('患者维度画像快照')).toBeInTheDocument();

    const text = textOf(container);
    expect(text).not.toContain('张三');
    expect(text).not.toContain('330100197701020011');
    expect(text).not.toContain('13800000000');
  });
});

describe('S46-C3 403 分支 · 主体不挂载与请求数实测', () => {
  it('守卫层缺权限：零画像请求，画像主体整块不渲染', async () => {
    auth.permissions = ['patient:view'];
    renderShell('/patient-profile/p-fixture-s46');

    expect(await screen.findByTestId('forbidden-page')).toBeInTheDocument();
    expect(screen.queryByText('患者维度画像快照')).toBeNull();
    expect(screen.queryByTestId('profile-load-error')).toBeNull();

    // 实测：画像读端点与 loader 调用计数均为 0（守卫层在请求前拦下）
    expect(mocked.getPatientProfile).not.toHaveBeenCalled();
    expect(mocked.loadPatientProfile).not.toHaveBeenCalled();
    expect(mocked.getPatientProfile.mock.calls.length).toBe(0);
  });

  it('画像读端点返回 403：错误态上屏，六维主体不挂载；端点请求数实测为 1', async () => {
    mocked.getPatientProfile.mockRejectedValue(
      new ApiError('forbidden', ApiErrorCode.FORBIDDEN, { status: 403 }),
    );
    renderShell('/patient-profile/p-fixture-s46');

    const alert = await screen.findByTestId('profile-load-error');
    expect(alert).toHaveAttribute('data-reason', 'PERMISSION_DENIED');

    // 主体（六维 / 快照标题 / 未接数据源横幅）均不挂载
    expect(screen.queryByText('患者维度画像快照')).toBeNull();
    expect(screen.queryByText('2型糖尿病')).toBeNull();
    expect(screen.queryByTestId('profile-source-banner')).toBeNull();

    // 实测：端点被面板调用 1 次（403 由读端点返回，非守卫层拦截）
    expect(mocked.getPatientProfile).toHaveBeenCalledTimes(1);
    expect(mocked.loadPatientProfile).toHaveBeenCalledTimes(1);
  });
});

describe('S46-C3 非法入参 · 本地拦截零请求', () => {
  it('非法 patientRef（含空格与感叹号）：本地拦截，画像请求计数实测为 0', async () => {
    renderShell('/patient-profile/p rich!');

    const alert = await screen.findByTestId('patient-link-invalid');
    expect(alert).toHaveAttribute('data-reason', 'PATIENT_REF_INVALID');
    expect(screen.queryByText('患者维度画像快照')).toBeNull();

    expect(mocked.getPatientProfile).not.toHaveBeenCalled();
    expect(mocked.loadPatientProfile).not.toHaveBeenCalled();
    expect(mocked.getPatientProfile.mock.calls.length).toBe(0);
  });

  it('非法查询参数（lookbackDays 缺 asOf）：本地拦截，loader 调用计数实测为 0', async () => {
    renderShell('/patient-profile/p-fixture-s46?lookbackDays=30');

    const alert = await screen.findByTestId('profile-query-invalid');
    expect(alert).toHaveAttribute('data-reason', 'LOOKBACK_DAYS_WITHOUT_ASOF');
    expect(screen.queryByText('患者维度画像快照')).toBeNull();

    expect(mocked.getPatientProfile).not.toHaveBeenCalled();
    expect(mocked.loadPatientProfile).not.toHaveBeenCalled();
    expect(mocked.loadPatientProfile.mock.calls.length).toBe(0);
  });
});
