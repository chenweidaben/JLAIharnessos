/**
 * S40-C1 健康画像页面级（路由层）测试
 *
 * 覆盖 C2 需求原文：
 *  1) `asOf` / `lookbackDays` 从查询串透传到 API 层：前端不重算、不改写、不补默认；
 *     无该参数时请求不带该参数（与现状字节级一致）；
 *  2) 非法输入本地拦截且不发请求：与后端同口径校验，任一非法 → 固定文案、零 getPatientProfile 调用；
 *  3) 无 `patient_profile:read` 时沿用路由守卫，画像面板整块不渲染、受守卫路由返回 403 态；
 *  4) 证据桶空态与未装配态不渲染计数：`window=null` / `evidenceBuckets=null` 无计数块、无「0 次」；
 *  5) `TRUNCATED` / `nearLimit` 横幅沿用既有实现与固定文案（不在本页新编文案）；
 *  6) 错误态不带 payload 字段名：错误响应下页面文本不出现 snapshot/diagnoses/labs 等字段名。
 *
 * 测试只打 loopback / mock，零真实出网。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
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
  // 保留生产链路「面板 → loadPatientProfile → getPatientProfile」的调用层级：
  // 仅把末端 HTTP 函数与三个运维卡加载函数换成 spy，不打真实网络。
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

function makeSnapshot(over: Partial<HealthProfileSnapshot> = {}): HealthProfileSnapshot {
  return {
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
    ...over,
  };
}

function makePayload(over: { read?: PatientProfileResponse['read'] } = {}): PatientProfileResponse {
  return {
    source: 'test-db-readonly',
    realDataSourceConnected: false,
    contract: CONTRACT,
    read: over.read ?? null,
    snapshot: makeSnapshot(),
  };
}

const METRICS: ProfileMetricsLoadResult = {
  ok: true,
  report: { available: false, reason: 'no-reads-yet', window: null },
};

const SOURCE: ProfileSourceLoadResult = {
  ok: true,
  report: {
    kind: 'memory',
    transport: 'none',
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

/** 未装配 + 空证据桶：window=null、evidenceBuckets=null（第 4 条口径的默认态） */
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
      asOf: '2026-12-13T12:00:00.000Z',
      windows: 1,
      stepDays: 30,
      series: [
        {
          windowIndex: 0,
          startAt: '2026-11-13T12:00:00.000Z',
          endAt: '2026-12-13T12:00:00.000Z',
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

/** 路由位置探针：记录渲染时的 pathname/search，用于断言页面不会改写 URL */
const locationProbe = { current: { pathname: '', search: '' } };

function LocationProbe() {
  const loc = useLocation();
  locationProbe.current = { pathname: loc.pathname, search: loc.search };
  return null;
}

/** 与真实 router 同构的最小路由骨架：/403 用标记文案代替真实页面 */
function renderShell(initialPath: string) {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <LocationProbe />
      <Routes>
        <Route path="/403" element={<div data-testid="forbidden-page">权限不足</div>} />
        <Route
          path="/patient-profile/:patientRef"
          element={
            <RequirePermission permission="patient_profile:read">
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
  auth.permissions = ['patient_profile:read'];
  auth.isAuthenticated = true;
  mocked.getPatientProfile.mockReset();
  // mockClear 保留工厂里装配的委托实现（面板 → loadPatientProfile → getPatientProfile）
  mocked.loadPatientProfile.mockClear();
  mocked.loadProfileReadMetrics.mockReset();
  mocked.loadProfileSourceDescriptor.mockReset();
  mocked.loadProfileFhirTransport.mockReset();
  mocked.loadProfileProvenanceTrend.mockReset();

  mocked.getPatientProfile.mockResolvedValue(makePayload());
  mocked.loadProfileReadMetrics.mockResolvedValue(METRICS);
  mocked.loadProfileSourceDescriptor.mockResolvedValue(SOURCE);
  mocked.loadProfileFhirTransport.mockResolvedValue(TRANSPORT_NOT_ASSEMBLED);
  mocked.loadProfileProvenanceTrend.mockResolvedValue(TREND_OK);
});

describe('S40-C1 读路由参数 · 透传口径', () => {
  it('无查询串：不带任何读参数，画像仅按 patientRef 读取（与现状字节级一致）', async () => {
    renderShell('/patient-profile/p-s28');

    expect(await screen.findByText('患者维度画像快照')).toBeInTheDocument();
    expect(mocked.getPatientProfile).toHaveBeenCalledTimes(1);
    const [ref, signal, query] = mocked.getPatientProfile.mock.calls[0];
    expect(ref).toBe('p-s28');
    expect(signal).toBeUndefined();
    // 无参数时第三参必须为 undefined，请求 URL 不得携带 asOf / lookbackDays
    expect(query).toBeUndefined();
  });

  it('合法 asOf + lookbackDays：查询串原样透传到 API 层，不改写、不补默认', async () => {
    renderShell('/patient-profile/p-s28?asOf=2026-12-13T10:00:00Z&lookbackDays=30');

    expect(await screen.findByText('患者维度画像快照')).toBeInTheDocument();
    expect(mocked.getPatientProfile).toHaveBeenCalledWith('p-s28', undefined, {
      asOf: '2026-12-13T10:00:00Z',
      lookbackDays: 30,
    });
  });
});

describe('S40-C1 读路由参数 · 本地拦截（零请求）', () => {
  it('仅给 lookbackDays 缺 asOf：固定文案拦截，不发起画像请求', async () => {
    renderShell('/patient-profile/p-s28?lookbackDays=30');

    const alert = await screen.findByTestId('profile-query-invalid');
    expect(alert).toHaveAttribute('data-reason', 'LOOKBACK_DAYS_WITHOUT_ASOF');
    expect(alert).toHaveTextContent('lookbackDays 必须与 asOf 同时提供');
    expect(mocked.getPatientProfile).not.toHaveBeenCalled();
    expect(mocked.loadPatientProfile).not.toHaveBeenCalled();
    expect(screen.queryByText('患者维度画像快照')).toBeNull();
  });

  it('边界 lookbackDays=3651：越界拦截，不发起画像请求', async () => {
    renderShell('/patient-profile/p-s28?asOf=2026-12-13T10:00:00Z&lookbackDays=3651');

    const alert = await screen.findByTestId('profile-query-invalid');
    expect(alert).toHaveAttribute('data-reason', 'LOOKBACK_DAYS_OUT_OF_RANGE');
    expect(alert).toHaveTextContent('1..3650');
    expect(mocked.getPatientProfile).not.toHaveBeenCalled();
    expect(screen.queryByText('患者维度画像快照')).toBeNull();
  });

  it('边界 asOf 日期-only：无时区 ISO 判定非法，不发起画像请求', async () => {
    renderShell('/patient-profile/p-s28?asOf=2026-12-13');

    const alert = await screen.findByTestId('profile-query-invalid');
    expect(alert).toHaveAttribute('data-reason', 'ASOF_INVALID');
    expect(alert).toHaveTextContent('带时区的 ISO-8601 时刻');
    expect(mocked.getPatientProfile).not.toHaveBeenCalled();
    expect(screen.queryByText('患者维度画像快照')).toBeNull();
  });

  it('边界 重复 asOf 参数：重复裁决拦截，不发起画像请求', async () => {
    renderShell('/patient-profile/p-s28?asOf=2026-12-13T10:00:00Z&asOf=2026-12-13T11:00:00Z');

    const alert = await screen.findByTestId('profile-query-invalid');
    expect(alert).toHaveAttribute('data-reason', 'ASOF_DUPLICATE');
    expect(alert).toHaveTextContent('只允许出现一次');
    expect(mocked.getPatientProfile).not.toHaveBeenCalled();
    expect(screen.queryByText('患者维度画像快照')).toBeNull();
  });
});

describe('S28-C2 权限守卫 · 403 态', () => {
  it('缺 patient_profile:read：守卫落 403，画像面板整块不渲染、零请求', async () => {
    auth.permissions = ['patient:view'];
    renderShell('/patient-profile/p-s28');

    expect(await screen.findByTestId('forbidden-page')).toBeInTheDocument();
    expect(screen.queryByText('患者维度画像快照')).toBeNull();
    expect(screen.queryByTestId('profile-load-error')).toBeNull();
    expect(mocked.getPatientProfile).not.toHaveBeenCalled();
    expect(mocked.loadPatientProfile).not.toHaveBeenCalled();
  });
});

describe('S40-C2 空态 · 零计数', () => {
  it('未装配 / 空证据桶：window=null 与 evidenceBuckets=null 时不渲染计数块与「0 次」', async () => {
    const { container } = renderShell('/patient-profile/p-s28');

    expect(await screen.findByText('患者维度画像快照')).toBeInTheDocument();
    const unavailable = screen.getByTestId('profile-transport-unavailable');
    expect(unavailable).toHaveTextContent('传输层未装配');
    // 计数块、证据段整段不渲染
    expect(screen.queryByTestId('profile-transport-counts')).toBeNull();
    expect(screen.queryByTestId('profile-transport-requests')).toBeNull();
    expect(screen.queryByTestId('profile-transport-evidence')).toBeNull();
    expect(screen.queryByTestId('profile-transport-evidence-buckets')).toBeNull();
    // 反向：不出现任何「0 次」假零占位
    expect(textOf(container)).not.toContain('0 次');
  });
});

describe('S29-C2 截断 / 接近上限横幅（沿用既有固定文案）', () => {
  it('nearLimit=true：常驻「接近单次读取上限」横幅，文案与服务端行数逐字一致', async () => {
    mocked.getPatientProfile.mockResolvedValue(
      makePayload({ read: { rows: 420, maxRows: 500, nearLimit: true } }),
    );
    renderShell('/patient-profile/p-s28');

    const banner = await screen.findByTestId('profile-near-limit-banner');
    expect(banner).toHaveTextContent('接近单次读取上限：结果可能不完整，请缩小范围');
    expect(banner).toHaveTextContent('420 / 上限 500');
    // 接近上限但数据仍完整：六维照常渲染
    expect(screen.getByText('患者维度画像快照')).toBeInTheDocument();
  });

  it('TRUNCATED 错误态：固定截断文案上屏，页面文本不回显 snapshot/diagnoses/labs 等 payload 字段名', async () => {
    mocked.getPatientProfile.mockRejectedValue(
      new ApiError(
        '画像快照生成失败[TRUNCATED]：单条查询返回 6 行，超过上限 5',
        ApiErrorCode.INTERNAL_ERROR,
        { status: 500 },
      ),
    );
    const { container } = renderShell('/patient-profile/p-s28');

    const alert = await screen.findByTestId('profile-load-error');
    expect(alert).toHaveAttribute('data-reason', 'TRUNCATED');
    expect(alert).toHaveTextContent('结果被截断');
    expect(alert).toHaveTextContent('当前不展示任何数据');
    // 不完整数据不得展示成完整：快照标题与未接数据源横幅均不出现
    expect(screen.queryByText('患者维度画像快照')).toBeNull();
    expect(screen.queryByTestId('profile-source-banner')).toBeNull();

    // 反向断言：错误态页面文本不得出现任何 payload 字段名（回归 S26 口径）
    const text = textOf(container).toLowerCase();
    for (const field of ['snapshot', 'diagnoses', 'medications', 'labs', 'followups', 'demographics', 'payload']) {
      expect(text).not.toContain(field);
    }
  });
});

describe('S43-C2 深链解析 · patientRef 形状与 PHI 拒挂', () => {
  it('非法 ref：不挂载画像面板、零画像请求，固定文案上屏', async () => {
    renderShell('/patient-profile/foo$bar');

    const alert = await screen.findByTestId('patient-link-invalid');
    expect(alert).toHaveAttribute('data-reason', 'PATIENT_REF_INVALID');
    expect(alert).toHaveTextContent('字母数字与 . _ : -');
    expect(screen.queryByText('患者维度画像快照')).toBeNull();
    expect(mocked.getPatientProfile).not.toHaveBeenCalled();
    expect(mocked.loadPatientProfile).not.toHaveBeenCalled();
  });

  it('查询串携带 PHI 键：整链拒挂、固定文案、URL 不被改写、零画像请求', async () => {
    renderShell('/patient-profile/p-s28?name=zhang&address=hangzhou');

    const alert = await screen.findByTestId('patient-link-invalid');
    expect(alert).toHaveAttribute('data-reason', 'LINK_CARRIES_PHI');
    expect(alert).toHaveTextContent('PHI');
    expect(screen.queryByText('患者维度画像快照')).toBeNull();
    expect(mocked.getPatientProfile).not.toHaveBeenCalled();
    expect(mocked.loadPatientProfile).not.toHaveBeenCalled();
    // 页面不得因为拒挂而改写或重定向当前 URL
    expect(locationProbe.current.pathname).toBe('/patient-profile/p-s28');
    expect(locationProbe.current.search).toBe('?name=zhang&address=hangzhou');
  });

  it('合法深链：挂载面板，请求查询体只含 asOf / lookbackDays，不携带任何 PHI 键', async () => {
    renderShell('/patient-profile/p-s28?asOf=2026-12-13T10:00:00Z&lookbackDays=30');

    expect(await screen.findByText('患者维度画像快照')).toBeInTheDocument();
    expect(mocked.getPatientProfile).toHaveBeenCalled();
    const [ref, signal, query] = mocked.getPatientProfile.mock.calls[0];
    expect(ref).toBe('p-s28');
    expect(signal).toBeUndefined();
    expect(Object.keys(query as Record<string, unknown>).sort()).toEqual(['asOf', 'lookbackDays']);
    for (const phiKey of [
      'name', 'patientName', 'idCard', 'idNumber', 'phone',
      'mobile', 'tel', 'address', 'birthDate', 'ssn', 'email',
    ]) {
      expect(query as Record<string, unknown>).not.toHaveProperty(phiKey);
    }
  });
});
