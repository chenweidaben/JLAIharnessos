/**
 * S25-C1 画像只读视图组件测试
 *
 * 四类必测场景：正常 / 部分缺失 / 冲突态 / 未接真实数据源；
 * 附加口径：前端零重算（年龄直接取服务端 ageYears，不用 birthDate 推算）、
 * 未接数据源横幅由 realDataSourceConnected 驱动（不是写死文案）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { HealthProfileSnapshot, PatientProfileResponse, ProfileContractEnvelope } from '@/api/healthProfile';

vi.mock('@/api/healthProfile', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/healthProfile')>();
  return {
    ...actual,
    getPatientProfile: vi.fn(),
    getProfileContract: vi.fn(),
    loadPatientProfile: vi.fn(),
  };
});

import * as api from '@/api/healthProfile';
import HealthProfilePanel, { type FieldProvenanceView } from '../HealthProfilePanel';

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

/** 复用既有 mock factory 模式：一个基础快照 + 局部覆写 */
function makeSnapshot(over: Partial<HealthProfileSnapshot> = {}): HealthProfileSnapshot {
  return {
    version: 'v1',
    patientRef: 'Patient/p-s25',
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
    followups: [
      { plannedAt: '2027-01-10T01:00:00.000Z', status: 'booked', kind: 'appointment' },
    ],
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

function makePayload(over: { snapshot?: Partial<HealthProfileSnapshot>; realDataSourceConnected?: boolean; source?: 'memory' | 'test-db-readonly'; read?: PatientProfileResponse['read'] } = {}): PatientProfileResponse {
  return {
    source: over.source ?? 'test-db-readonly',
    realDataSourceConnected: over.realDataSourceConnected ?? false,
    contract: CONTRACT,
    read: over.read ?? null,
    snapshot: makeSnapshot(over.snapshot),
  };
}

beforeEach(() => {
  mocked.getPatientProfile.mockReset();
  mocked.getProfileContract.mockReset();
  mocked.loadPatientProfile.mockReset();
});

/** 成功结果包装（S26-C1 后面板统一走 loadPatientProfile） */
function okResult(over: Parameters<typeof makePayload>[0] = {}) {
  return { ok: true as const, payload: makePayload(over) };
}

describe('S25-C1 画像视图 · 正常态', () => {
  it('六维齐全时逐维渲染，完整性标签来自服务端，未接数据源横幅常驻', async () => {
    mocked.loadPatientProfile.mockResolvedValue(okResult());

    render(<HealthProfilePanel patientRef="p-s25" />);

    expect(await screen.findByText('患者维度画像快照')).toBeInTheDocument();
    expect(mocked.loadPatientProfile).toHaveBeenCalledWith('p-s25');

    // 六维标题
    for (const title of ['人口学', '诊断', '用药', '检验', '随访', '风险分层']) {
      expect(screen.getByText(title)).toBeInTheDocument();
    }
    // 完整性标签 all present
    for (const dim of ['demographics', 'diagnoses', 'medications', 'labs', 'followups', 'risk']) {
      expect(screen.getByTestId(`profile-completeness-${dim}`)).toHaveTextContent('完整');
    }
    expect(screen.getByText('2型糖尿病')).toBeInTheDocument();
    expect(screen.getByText('二甲双胍')).toBeInTheDocument();
    expect(screen.getByText('空腹血糖')).toBeInTheDocument();
    expect(screen.getByText(/分级：高危（high）/)).toBeInTheDocument();
    // S29-C2：只展示类别（identifier→身份标识、name→姓名），不回显被剥离字段的任何原值
    expect(screen.getByTestId('profile-redaction')).toHaveTextContent('已剥离的直接标识字段类别：身份标识、姓名');
    expect(screen.getByTestId('profile-redaction')).toHaveTextContent('仅展示类别，不回显任何原值');
    expect(screen.getByTestId('profile-source-banner')).toHaveTextContent('未接真实数据源');
    expect(screen.queryByText('冲突值')).toBeNull();
  }, 30000);
});

describe('S25-C1 画像视图 · 部分缺失', () => {
  it('缺数维度不留白：空态文案 + 缺失原因码 + partial/absent 标签', async () => {
    mocked.loadPatientProfile.mockResolvedValue(
      okResult({
        snapshot: {
          diagnoses: [
            { code: 'LOCAL-9001', system: null, display: null, onsetDate: null, clinicalStatus: null },
          ],
          labs: [],
          medications: [],
          followups: [],
          risk: { level: null, score: null, basis: [] },
          missing: [
            { dimension: 'medications', code: 'NO_ENTRIES', detail: 'no-medication-resources' },
            { dimension: 'labs', code: 'NO_ENTRIES', detail: 'no-observation-resources' },
            { dimension: 'diagnoses', code: 'UNSUPPORTED_RESOURCE', detail: 'code-system-not-in-whitelist' },
            { dimension: 'followups', code: 'NO_ENTRIES', detail: 'no-followup-resources' },
            { dimension: 'risk', code: 'NO_ENTRIES', detail: 'no-risk-assessment' },
          ],
          completeness: {
            demographics: 'present',
            diagnoses: 'partial',
            medications: 'absent',
            labs: 'absent',
            followups: 'absent',
            risk: 'absent',
          },
        },
      }),
    );

    render(<HealthProfilePanel patientRef="p-partial" />);

    expect(await screen.findByText('无检验记录')).toBeInTheDocument();
    expect(screen.getByText('无用药记录')).toBeInTheDocument();
    expect(screen.getByTestId('profile-completeness-labs')).toHaveTextContent('缺失');
    expect(screen.getByTestId('profile-completeness-diagnoses')).toHaveTextContent('部分缺失');
    // 用药 / 检验 / 随访 / 风险四维均为 NO_ENTRIES，逐卡显示同一条原因文案
    expect(screen.getAllByText(/缺失原因：无相关记录（NO_ENTRIES）/).length).toBe(4);
    expect(screen.getByText(/缺失原因：资源类型或编码体系未支持（UNSUPPORTED_RESOURCE）/)).toBeInTheDocument();
    // 缺失原因码明细卡片逐条展示（含服务端 detail）
    expect(screen.getByText(/检验：无相关记录（NO_ENTRIES） · 明细 no-observation-resources/)).toBeInTheDocument();
  }, 30000);
});

describe('S25-C1 画像视图 · 冲突态', () => {
  it('人口学置空 / 检验 conflict / 风险 level=null 均有明确文案，不静默取一', async () => {
    mocked.loadPatientProfile.mockResolvedValue(
      okResult({
        snapshot: {
          demographics: null,
          labs: [
            { code: '2339-0', display: '空腹血糖', value: 5.4, unit: 'mmol/L', effectiveAt: '2026-12-01T02:00:00.000Z', conflict: true },
            { code: '2339-0', display: '空腹血糖', value: 7.1, unit: 'mmol/L', effectiveAt: '2026-12-01T02:00:00.000Z', conflict: true },
          ],
          risk: { level: null, score: 0.82, basis: ['RiskAssessment:high_risk'] },
          missing: [
            { dimension: 'demographics', code: 'CONFLICTING_VALUES', detail: 'multiple-patient-birthdate' },
            { dimension: 'labs', code: 'CONFLICTING_VALUES', detail: 'same-code-same-time-different-value' },
            { dimension: 'risk', code: 'CONFLICTING_VALUES', detail: 'multiple-risk-levels' },
          ],
          completeness: {
            demographics: 'absent',
            diagnoses: 'present',
            medications: 'present',
            labs: 'partial',
            followups: 'present',
            risk: 'partial',
          },
        },
      }),
    );

    render(<HealthProfilePanel patientRef="p-conflict" />);

    expect(await screen.findByText(/人口学信息冲突或缺失/)).toBeInTheDocument();
    expect(screen.getAllByText('冲突值').length).toBe(2);
    expect(screen.getAllByText(/同一编码同一时点存在多个不同取值/).length).toBe(2);
    expect(screen.getByText(/风险分层未识别（level=null）/)).toBeInTheDocument();
    expect(screen.getByText(/不按分值反推分级/)).toBeInTheDocument();
    // 冲突两值都展示（5.4 与 7.1 并存，未被覆盖成最后一个）
    expect(screen.getByText(/值 5\.4 mmol\/L/)).toBeInTheDocument();
    expect(screen.getByText(/值 7\.1 mmol\/L/)).toBeInTheDocument();
    expect(screen.getByTestId('profile-completeness-demographics')).toHaveTextContent('缺失');
  }, 30000);
});

describe('S25-C1 画像视图 · 未接真实数据源', () => {
  it('横幅由 realDataSourceConnected 驱动；false 显式告知未接院内真实数据源', async () => {
    mocked.loadPatientProfile.mockResolvedValue(okResult({ source: 'memory', realDataSourceConnected: false }));

    render(<HealthProfilePanel patientRef="p-memory" />);

    const banner = await screen.findByTestId('profile-source-banner');
    expect(banner).toHaveTextContent('未接真实数据源');
    expect(banner).toHaveTextContent('realDataSourceConnected=false');
    expect(banner).toHaveTextContent('数据源为 memory');
    expect(banner).toHaveTextContent('不代表院内真实临床数据');
    expect(screen.getByText(/数据源：memory/)).toBeInTheDocument();
  }, 30000);

  it('未接数据源横幅不写死：realDataSourceConnected=true 时不出现（防止假绿）', async () => {
    mocked.loadPatientProfile.mockResolvedValue(okResult({ source: 'test-db-readonly', realDataSourceConnected: true }));

    render(<HealthProfilePanel patientRef="p-connected" />);

    await screen.findByText('患者维度画像快照');
    await waitFor(() => expect(screen.queryByTestId('profile-source-banner')).toBeNull());
  }, 30000);
});

describe('S26-C3 标签目录渲染（取 registry 映射，不硬编码）', () => {
  it('9 条标签全部渲染；高危分层标注「敏感待授权」，reserved 标注结构预留', async () => {
    mocked.loadPatientProfile.mockResolvedValue(okResult());

    render(<HealthProfilePanel patientRef="p-label" />);

    const catalog = await screen.findByTestId('profile-label-registry');
    expect(catalog.querySelectorAll('[data-testid^="profile-label-"]')).toHaveLength(9);

    expect(screen.getByTestId('profile-label-risk:high_risk:v1')).toHaveTextContent('高危分层');
    expect(screen.getByTestId('profile-label-risk:high_risk:v1')).toHaveTextContent('敏感待授权');
    expect(screen.getByTestId('profile-label-demographics:sex:v1')).toHaveTextContent('性别');
    expect(screen.getByTestId('profile-label-demographics:sex:v1')).not.toHaveTextContent('结构预留');
    expect(screen.getByTestId('profile-label-labs:trend_worsening:v1')).toHaveTextContent('结构预留');
    expect(screen.getByText(/不做患者级命中计算/)).toBeInTheDocument();
  }, 30000);
});

describe('S26-C1 画像视图 · 失败语义分支', () => {
  const cases = [
    { reason: 'PERMISSION_DENIED' as const, status: 403, expectText: /权限不足或会话已失效/ },
    { reason: 'NO_ENTRIES' as const, status: 404, expectText: /暂无可用画像条目（NO_ENTRIES）/ },
    { reason: 'SERVICE_NOT_READY' as const, status: 503, expectText: /画像服务暂未就绪（503\/50300）/ },
  ];

  it.each(cases)('$reason：显式失败文案 + 原因标记，且不渲染任何快照内容', async ({ reason, status, expectText }) => {
    mocked.loadPatientProfile.mockResolvedValue({
      ok: false,
      reason,
      status,
      message: `stub-${reason}`,
    });

    render(<HealthProfilePanel patientRef="p-fail" />);

    const alert = await screen.findByTestId('profile-load-error');
    expect(alert).toHaveAttribute('data-reason', reason);
    expect(alert).toHaveTextContent('画像加载失败');
    expect(alert).toHaveTextContent(expectText);
    expect(alert).toHaveTextContent(`stub-${reason}`);
    // 失败态不得漏出六维或「未接数据源」横幅（防止把空对象兜底当正常态）
    expect(screen.queryByText('患者维度画像快照')).toBeNull();
    expect(screen.queryByTestId('profile-source-banner')).toBeNull();
    expect(screen.getByRole('button', { name: /重\s*试/ })).toBeInTheDocument();
  }, 30000);

  it('网络失败（无 HTTP 状态）：归入网络异常文案，不吞成空画像', async () => {
    mocked.loadPatientProfile.mockResolvedValue({
      ok: false,
      reason: 'NETWORK',
      message: '网络异常，请检查连接后重试',
    });

    render(<HealthProfilePanel patientRef="p-net" />);

    const alert = await screen.findByTestId('profile-load-error');
    expect(alert).toHaveAttribute('data-reason', 'NETWORK');
    expect(alert).toHaveTextContent(/网络异常或请求超时/);
    expect(screen.queryByText('患者维度画像快照')).toBeNull();
  }, 30000);
});

describe('S29-C2 截断/接近上限联动与脱敏类别化', () => {
  it('TRUNCATED：显式提示「结果被截断、需缩小范围」，且不渲染任何快照内容', async () => {
    mocked.loadPatientProfile.mockResolvedValue({
      ok: false,
      reason: 'TRUNCATED',
      status: 500,
      message: '画像快照生成失败[TRUNCATED]：单条查询返回 6 行，超过上限 5',
    });

    render(<HealthProfilePanel patientRef="p-trunc" />);

    const alert = await screen.findByTestId('profile-load-error');
    expect(alert).toHaveAttribute('data-reason', 'TRUNCATED');
    expect(alert).toHaveTextContent('结果被截断');
    expect(alert).toHaveTextContent('缩小');
    expect(alert).toHaveTextContent('当前不展示任何数据');
    // 不完整数据不得展示成完整：六维与横幅均不出现
    expect(screen.queryByText('患者维度画像快照')).toBeNull();
    expect(screen.queryByTestId('profile-source-banner')).toBeNull();
    expect(screen.queryByTestId('profile-near-limit-banner')).toBeNull();
  }, 30000);

  it('nearLimit=true：常驻「接近单次读取上限」横幅，含服务端行数/上限', async () => {
    mocked.loadPatientProfile.mockResolvedValue(okResult({ read: { rows: 420, maxRows: 500, nearLimit: true } }));

    render(<HealthProfilePanel patientRef="p-near" />);

    const banner = await screen.findByTestId('profile-near-limit-banner');
    expect(banner).toHaveTextContent('接近单次读取上限');
    expect(banner).toHaveTextContent('420 / 上限 500');
    expect(banner).toHaveTextContent('缩小');
    // 接近上限但数据仍完整：六维照常渲染（提示不阻断展示）
    expect(screen.getByText('患者维度画像快照')).toBeInTheDocument();
  }, 30000);

  it('nearLimit=false 或 read=null：不出现接近上限横幅（不误报）', async () => {
    mocked.loadPatientProfile.mockResolvedValue(okResult({ read: { rows: 120, maxRows: 500, nearLimit: false } }));
    const { unmount } = render(<HealthProfilePanel patientRef="p-far" />);
    await screen.findByText('患者维度画像快照');
    expect(screen.queryByTestId('profile-near-limit-banner')).toBeNull();
    unmount();

    mocked.loadPatientProfile.mockResolvedValue(okResult({ read: null }));
    render(<HealthProfilePanel patientRef="p-memory" />);
    await screen.findByText('患者维度画像快照');
    expect(screen.queryByTestId('profile-near-limit-banner')).toBeNull();
  }, 30000);

  it('反证：strippedFields 混入原始姓名/电话/证件号样例值时，面板输出里逐字不得出现', async () => {
    const rawName = '张三丰';
    const rawPhone = '13800138000';
    const rawId = '330102199001011234';
    mocked.loadPatientProfile.mockResolvedValue(
      okResult({
        snapshot: {
          // 模拟上游泄漏：把原值混进 strippedFields，前端必须仍只输出类别
          redaction: { strippedFields: ['name', rawName, 'telecom', rawPhone, 'idCard', rawId] },
        },
      }),
    );

    const { container } = render(<HealthProfilePanel patientRef="p-redact" />);
    await screen.findByText('患者维度画像快照');

    const redaction = screen.getByTestId('profile-redaction');
    // 未登记原值统一归一为「其他类别（未登记）」，且同类只出现一次
    expect(redaction).toHaveTextContent('已剥离的直接标识字段类别：姓名、其他类别（未登记）、联系方式、证件号');
    expect(redaction).toHaveTextContent('不回显任何原值');
    // 反向断言：整个面板文本不得出现任何原值（含子串）
    const text = container.textContent ?? '';
    for (const raw of [rawName, rawPhone, rawId]) {
      expect(text.includes(raw)).toBe(false);
    }
  }, 30000);
});

describe('S43-C3 字段来源区块（只读展示）', () => {
  const PROVENANCE: FieldProvenanceView = {
    rows: [
      { dimension: 'demographics', field: 'gender', source: 'label-registry', reason: 'LABEL_REGISTRY_SOURCE_FIELD', version: 'v1' },
      { dimension: 'medications', field: 'authoredOn', source: 'fhir-mapping', reason: 'FHIR_MAPPING_ENFORCE', version: null },
      { dimension: 'labs', field: null, source: 'evidence-bucket', reason: 'NO_ENTRIES', version: null },
    ],
    counts: { 'source-port': 0, 'fhir-mapping': 1, 'label-registry': 1, 'evidence-bucket': 1 },
    truncated: false,
    maxRows: 200,
  };

  it('有来源条目时渲染区块，条目数与来源标签正确', async () => {
    mocked.loadPatientProfile.mockResolvedValue(okResult());

    render(<HealthProfilePanel patientRef="p-prov" fieldProvenance={PROVENANCE} />);

    const block = await screen.findByTestId('profile-provenance');
    expect(block.querySelectorAll('[data-testid="profile-provenance-row"]')).toHaveLength(3);
    expect(block).toHaveTextContent('标签 registry');
    expect(block).toHaveTextContent('FHIR 映射');
    expect(block).toHaveTextContent('证据桶');
    expect(block).toHaveTextContent('原因 LABEL_REGISTRY_SOURCE_FIELD');
    expect(block).toHaveTextContent('原因 FHIR_MAPPING_ENFORCE');
    expect(block).toHaveTextContent('原因 NO_ENTRIES');
    expect(block).toHaveTextContent('registry v1');
  }, 30000);

  it('未传 prop 或条目为空时不渲染该区块（不占位、不写「未知」）', async () => {
    mocked.loadPatientProfile.mockResolvedValue(okResult());
    const { unmount } = render(<HealthProfilePanel patientRef="p-prov-none" />);
    await screen.findByText('患者维度画像快照');
    expect(screen.queryByTestId('profile-provenance')).toBeNull();
    unmount();

    mocked.loadPatientProfile.mockResolvedValue(okResult());
    render(
      <HealthProfilePanel
        patientRef="p-prov-empty"
        fieldProvenance={{ rows: [], counts: { 'source-port': 0, 'fhir-mapping': 0, 'label-registry': 0, 'evidence-bucket': 0 }, truncated: false, maxRows: 200 }}
      />,
    );
    await screen.findByText('患者维度画像快照');
    expect(screen.queryByTestId('profile-provenance')).toBeNull();
  }, 30000);

  it('区块文本不含 patientRef / 姓名等 PHI（只展示维度、字段、来源与原因码）', async () => {
    mocked.loadPatientProfile.mockResolvedValue(okResult());

    const { container } = render(<HealthProfilePanel patientRef="p-prov-secret" fieldProvenance={PROVENANCE} />);
    await screen.findByText('患者维度画像快照');

    const block = screen.getByTestId('profile-provenance');
    const blockText = block.textContent ?? '';
    expect(blockText).not.toContain('p-prov-secret');
    expect(blockText).not.toContain('p-s25');
    expect(blockText).not.toContain('Patient/');
    // 整个面板也不回显来源区块以外的患者标识原值（既有脱敏口径保持）
    expect(container.textContent ?? '').not.toContain('p-prov-secret');
  }, 30000);
});
