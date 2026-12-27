/**
 * 健澜科技 jlmedaios - S28-C2 健康画像只读页（/patient-profile/:patientRef）
 *
 * 薄壳页面：真正的只读面板在 `@/components/healthProfile/HealthProfilePanel`；
 * 本页只负责「取 patientRef（路由参数或手动录入）+ 参数校验 + 页面标题」，
 * 权限判定一律交给路由守卫 `RequirePermission permission="patient_profile:read"`。
 *
 * S40-C1：`asOf` / `lookbackDays` 从查询串本地解析并**同口径拦截**后原样透传：
 *  - 前端不重算、不改写、不补默认；查询串没有该参数时请求不带该参数（与现状字节级一致）；
 *  - 非法入参在本地拦截，给出固定文案，且不触发画像读取请求；
 *  - 口径与 BFF `src/bff/agents/healthProfileReadQuery.ts` 逐字对齐。
 *
 * S43-C2：`patientRef` 形状校验与深链解析下沉到纯函数模块 `./patientRefLink`
 * （无 DOM 依赖、可同构复用）；本页只做挂载决策：非法 ref / 深链携带 PHI / 查询参数非法
 * 均不挂载画像面板、不发画像请求；合法时透传参数与现状逐字一致。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { useEffect, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Alert, Button, Card, Input, Space, Typography } from 'antd';

import {
  loadProfileFhirTransport,
  loadProfileProvenanceTrend,
  loadProfileReadMetrics,
  loadProfileSourceDescriptor,
  type PatientProfileReadQuery,
  type ProfileMetricsLoadResult,
  type ProfileSourceLoadResult,
  type ProfileTransportLoadResult,
  type ProfileTrendLoadResult,
  type ProfileTrendQuery,
} from '@/api/healthProfile';
import HealthProfilePanel from '@/components/healthProfile/HealthProfilePanel';
import ProfileReadHealthCard from '@/components/healthProfile/ProfileReadHealthCard';
import ProfileSourceTransportCard from '@/components/healthProfile/ProfileSourceTransportCard';
import ProvenanceTrendCard from '@/components/healthProfile/ProvenanceTrendCard';
import { resolveTrendWindowPolicy } from '@/components/healthProfile/trendWindowPolicy';

import {
  PATIENT_REF_RE,
  QUERY_INVALID_TEXT,
  resolvePatientProfileLink,
  type PatientProfileLinkQuery,
  type PatientRefLinkReason,
} from './patientRefLink';

const { Title, Text } = Typography;

/**
 * 趋势视图窗口计划（只读展示）。服务端不补默认，产品粒度口径待拍板
 * （见 `docs/ops/health-profile-trend-20261223.md` §7）；默认值集中在
 * `@/components/healthProfile/trendWindowPolicy` 的 `TREND_DEFAULT_WINDOW_POLICY`，
 * 拍板后只改那一处常量，本页与卡片结构不动。
 */
const trendWindowPolicy = resolveTrendWindowPolicy();

/** 查询参数非法原因码（其余深链原因码为链接层；此处仅用于选择告警壳与文案口径） */
function isQueryInvalidReason(reason: PatientRefLinkReason): boolean {
  return reason in QUERY_INVALID_TEXT;
}

/** 纯函数放行后的字符串查询 → 面板契约查询（`lookbackDays` 转回十进制整数） */
function toPanelQuery(query: PatientProfileLinkQuery): PatientProfileReadQuery | undefined {
  const panel: PatientProfileReadQuery = {};
  if (query.asOf !== undefined) panel.asOf = query.asOf;
  if (query.lookbackDays !== undefined) panel.lookbackDays = Number(query.lookbackDays);
  return Object.keys(panel).length === 0 ? undefined : panel;
}

export default function PatientProfilePage() {
  const { patientRef: routeRef } = useParams<{ patientRef: string }>();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);
  // S30-C3：读路径健康度只加载一次（服务端聚合，页面不做轮询与重算）
  const [metrics, setMetrics] = useState<ProfileMetricsLoadResult | null>(null);
  const [metricsLoading, setMetricsLoading] = useState(true);
  // S35-C1：数据源 descriptor 与传输可观测（同一次加载，页面不轮询、不重算）
  const [source, setSource] = useState<ProfileSourceLoadResult | null>(null);
  const [transport, setTransport] = useState<ProfileTransportLoadResult | null>(null);
  // r81/S62 第 9 批 P2-B：来源可信度趋势时间轴（服务端逐窗，页面不轮询、不重算）
  const [trend, setTrend] = useState<ProfileTrendLoadResult | null>(null);
  const [trendLoading, setTrendLoading] = useState(true);

  useEffect(() => {
    const ac = new AbortController();
    let alive = true;
    loadProfileReadMetrics(ac.signal).then((result) => {
      if (!alive) return;
      setMetrics(result);
      setMetricsLoading(false);
    });
    loadProfileSourceDescriptor(ac.signal).then((result) => {
      if (!alive) return;
      setSource(result);
    });
    loadProfileFhirTransport(ac.signal).then((result) => {
      if (!alive) return;
      setTransport(result);
    });
    return () => {
      alive = false;
      ac.abort();
    };
  }, []);

  // 深链解析/校验（纯函数：不读时钟以外状态、不产生请求）
  const resolved = resolvePatientProfileLink({ param: routeRef ?? null, search: searchParams.toString() });

  // 趋势时间轴：仅在患者引用合法时加载；asOf 沿用面板查询时点，缺省取当前时刻。
  const trendAsOf = resolved.ok ? resolved.query.asOf : undefined;
  const trendPatientRef = resolved.ok ? resolved.patientRef : undefined;
  useEffect(() => {
    if (!resolved.ok || trendPatientRef === undefined) return;
    // 窗口计划非法时不发请求（服务端不补默认，发出去只会得到 400）；如实落成失败态，不渲染假零。
    if (!trendWindowPolicy.ok) {
      setTrend({
        ok: false,
        reason: 'UNKNOWN',
        message: `趋势窗口配置非法：${trendWindowPolicy.errors.join(' / ')}`,
      });
      setTrendLoading(false);
      return;
    }
    const ac = new AbortController();
    let alive = true;
    const trendQuery: ProfileTrendQuery = {
      patientRef: trendPatientRef,
      asOf: trendAsOf ?? new Date().toISOString(),
      windows: trendWindowPolicy.policy.windows,
      stepDays: trendWindowPolicy.policy.stepDays,
    };
    loadProfileProvenanceTrend(trendQuery, ac.signal).then((result) => {
      if (!alive) return;
      setTrend(result);
      setTrendLoading(false);
    });
    return () => {
      alive = false;
      ac.abort();
    };
  }, [resolved.ok, trendPatientRef, trendAsOf]);

  if (resolved.ok === false && resolved.reason === 'PATIENT_REF_MISSING') {
    const submit = (): void => {
      const value = draft.trim();
      if (!PATIENT_REF_RE.test(value)) {
        setError('患者引用只允许字母数字与 . _ : -，长度 1-64');
        return;
      }
      setError(null);
      navigate(`/patient-profile/${value}`);
    };
    return (
      <div style={{ padding: 16 }}>
        <Card style={{ marginBottom: 16 }}>
          <Space direction="vertical" size="middle" style={{ width: '100%' }}>
            <Title level={4} style={{ margin: 0 }}>
              患者维度画像（只读）
            </Title>
            <Text type="secondary">
              画像按患者引用读取，读取权限受 patient_profile:read 单一权限码约束；未接真实临床数据源时不补零、不推断。
            </Text>
            <Space.Compact style={{ width: '100%', maxWidth: 480 }}>
              <Input
                placeholder="输入患者引用，如 p-rich"
                value={draft}
                aria-label="患者引用"
                onChange={(e) => setDraft(e.target.value)}
                onPressEnter={submit}
              />
              <Button type="primary" onClick={submit}>
                查看画像
              </Button>
            </Space.Compact>
            {error === null ? null : <Text type="danger">{error}</Text>}
          </Space>
        </Card>
        <ProfileSourceTransportCard source={source} transport={transport} loading={source === null || transport === null} />
        <ProfileReadHealthCard result={metrics} loading={metricsLoading} />
      </div>
    );
  }

  return (
    <div style={{ padding: 16 }}>
      <Space direction="vertical" size={4} style={{ width: '100%', marginBottom: 12 }}>
        <Title level={4} style={{ margin: 0 }}>
          患者维度画像（只读）
        </Title>
        <Text type="secondary">
          患者引用：{resolved.ok ? resolved.patientRef : '—'} · 数据来源与合规口径由服务端返回，前端零重算
        </Text>
      </Space>
      <ProfileSourceTransportCard source={source} transport={transport} loading={source === null || transport === null} />
      <ProfileReadHealthCard result={metrics} loading={metricsLoading} />
      <ProvenanceTrendCard result={trend} loading={trendLoading} />
      {resolved.ok === false ? (
        <Alert
          type="warning"
          showIcon
          data-testid={isQueryInvalidReason(resolved.reason) ? 'profile-query-invalid' : 'patient-link-invalid'}
          data-reason={resolved.reason}
          message={isQueryInvalidReason(resolved.reason) ? '读取参数不合法' : '患者引用或深链不合法'}
          description={resolved.text}
        />
      ) : (
        <HealthProfilePanel patientRef={resolved.patientRef} query={toPanelQuery(resolved.query)} />
      )}
    </div>
  );
}
