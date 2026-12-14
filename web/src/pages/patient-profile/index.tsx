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
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { useEffect, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Alert, Button, Card, Input, Space, Typography } from 'antd';

import {
  loadProfileFhirTransport,
  loadProfileReadMetrics,
  loadProfileSourceDescriptor,
  type PatientProfileReadQuery,
  type ProfileMetricsLoadResult,
  type ProfileSourceLoadResult,
  type ProfileTransportLoadResult,
} from '@/api/healthProfile';
import HealthProfilePanel from '@/components/healthProfile/HealthProfilePanel';
import ProfileReadHealthCard from '@/components/healthProfile/ProfileReadHealthCard';
import ProfileSourceTransportCard from '@/components/healthProfile/ProfileSourceTransportCard';

const { Title, Text } = Typography;

/** 与后端 `PATIENT_REF_RE` 同口径：只允许字母数字与 . _ : -，长度 1-64 */
const PATIENT_REF_RE = /^[A-Za-z0-9._:-]{1,64}$/;

/** 读路由查询参数的本地校验原因码（与 BFF `PROFILE_READ_QUERY_BAD_REQUEST_REASONS` 同源） */
type ProfileQueryInvalidReason =
  | 'ASOF_DUPLICATE'
  | 'ASOF_INVALID'
  | 'ASOF_IN_FUTURE'
  | 'LOOKBACK_DAYS_DUPLICATE'
  | 'LOOKBACK_DAYS_NOT_INTEGER'
  | 'LOOKBACK_DAYS_OUT_OF_RANGE'
  | 'LOOKBACK_DAYS_WITHOUT_ASOF';

/** 原因码 → 固定文案（与 BFF `PROFILE_READ_QUERY_BAD_REQUEST_TEXT` 逐字对齐；不含入参原文） */
const QUERY_INVALID_TEXT: Readonly<Record<ProfileQueryInvalidReason, string>> = {
  ASOF_DUPLICATE: 'asOf 只允许出现一次（重复参数无法在多个值之间裁决）',
  ASOF_INVALID:
    'asOf 必须是带时区的 ISO-8601 时刻，例如 2026-12-13T10:00:00Z 或 2026-12-13T18:00:00+08:00',
  ASOF_IN_FUTURE: 'asOf 不得晚于当前时刻（回溯快照不允许穿越到未来）',
  LOOKBACK_DAYS_DUPLICATE: 'lookbackDays 只允许出现一次',
  LOOKBACK_DAYS_NOT_INTEGER: 'lookbackDays 必须是十进制整数（不接受小数、指数、正负号或空值）',
  LOOKBACK_DAYS_OUT_OF_RANGE: 'lookbackDays 必须落在 1..3650（路由层不静默回落，回落只存在于纯函数层）',
  LOOKBACK_DAYS_WITHOUT_ASOF: 'lookbackDays 必须与 asOf 同时提供（窗口基准时点不得由服务端时钟顶替）',
};

/** 带时区 ISO-8601 时刻（不允许日期-only / 无时区 / 空格分隔），与 BFF 同一正则 */
const ISO_INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
/** 十进制整数字面量（不允许 `+1` / `1.0` / `1e3` / 空白），与 BFF 同一正则 */
const DECIMAL_INT_RE = /^\d+$/;

/** 窗口天数区间（与 BFF `PROFILE_READ_QUERY_LOOKBACK_MIN/MAX_DAYS` 同源） */
const LOOKBACK_MIN_DAYS = 1;
const LOOKBACK_MAX_DAYS = 3650;

type ResolvedReadQuery =
  | { readonly ok: true; readonly query: PatientProfileReadQuery | null }
  | { readonly ok: false; readonly reason: ProfileQueryInvalidReason; readonly message: string };

function invalid(reason: ProfileQueryInvalidReason): ResolvedReadQuery {
  return { ok: false, reason, message: QUERY_INVALID_TEXT[reason] };
}

/**
 * 查询串 → 本地校验结果（纯函数，不读时钟以外状态、不产生请求）。
 * 通过时 `asOf` 保持查询串原文原样透传，前端不做归一化改写；两个参数都不给时 `query=null`。
 * @param now 判定「未来值」的基准时刻；测试可传入固定时刻
 */
function resolveReadQuery(search: URLSearchParams, now: Date = new Date()): ResolvedReadQuery {
  const asOfRaw = search.getAll('asOf');
  const lookbackRaw = search.getAll('lookbackDays');

  if (asOfRaw.length > 1) return invalid('ASOF_DUPLICATE');
  if (lookbackRaw.length > 1) return invalid('LOOKBACK_DAYS_DUPLICATE');

  let asOf: string | null = null;
  if (asOfRaw.length === 1) {
    const raw = asOfRaw[0].trim();
    if (!ISO_INSTANT_RE.test(raw)) return invalid('ASOF_INVALID');
    const ms = Date.parse(raw);
    if (Number.isNaN(ms)) return invalid('ASOF_INVALID');
    if (ms > now.getTime()) return invalid('ASOF_IN_FUTURE');
    asOf = raw;
  }

  let lookbackDays: number | null = null;
  if (lookbackRaw.length === 1) {
    if (asOf === null) return invalid('LOOKBACK_DAYS_WITHOUT_ASOF');
    const raw = lookbackRaw[0].trim();
    if (!DECIMAL_INT_RE.test(raw)) return invalid('LOOKBACK_DAYS_NOT_INTEGER');
    const days = Number(raw);
    if (!Number.isSafeInteger(days)) return invalid('LOOKBACK_DAYS_NOT_INTEGER');
    if (days < LOOKBACK_MIN_DAYS || days > LOOKBACK_MAX_DAYS) return invalid('LOOKBACK_DAYS_OUT_OF_RANGE');
    lookbackDays = days;
  }

  const query: PatientProfileReadQuery = {};
  if (asOf !== null) query.asOf = asOf;
  if (lookbackDays !== null) query.lookbackDays = lookbackDays;
  return { ok: true, query: Object.keys(query).length === 0 ? null : query };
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

  const patientRef = (routeRef ?? '').trim();

  // 查询参数本地校验：非法时不挂载画像面板，避免触发任何读取请求
  const resolved = resolveReadQuery(searchParams);

  if (patientRef === '') {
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
          患者引用：{patientRef} · 数据来源与合规口径由服务端返回，前端零重算
        </Text>
      </Space>
      <ProfileSourceTransportCard source={source} transport={transport} loading={source === null || transport === null} />
      <ProfileReadHealthCard result={metrics} loading={metricsLoading} />
      {resolved.ok === false ? (
        <Alert
          type="warning"
          showIcon
          data-testid="profile-query-invalid"
          data-reason={resolved.reason}
          message="读取参数不合法"
          description={resolved.message}
        />
      ) : (
        <HealthProfilePanel patientRef={patientRef} query={resolved.query ?? undefined} />
      )}
    </div>
  );
}
