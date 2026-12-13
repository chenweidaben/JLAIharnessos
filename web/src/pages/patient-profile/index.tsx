/**
 * 健澜科技 jlmedaios - S28-C2 健康画像只读页（/patient-profile/:patientRef）
 *
 * 薄壳页面：真正的只读面板在 `@/components/healthProfile/HealthProfilePanel`；
 * 本页只负责「取 patientRef（路由参数或手动录入）+ 参数校验 + 页面标题」，
 * 权限判定一律交给路由守卫 `RequirePermission permission="patient_profile:read"`。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { Button, Card, Input, Space, Typography } from 'antd';

import {
  loadProfileFhirTransport,
  loadProfileReadMetrics,
  loadProfileSourceDescriptor,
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

export default function PatientProfilePage() {
  const { patientRef: routeRef } = useParams<{ patientRef: string }>();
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
      <HealthProfilePanel patientRef={patientRef} />
    </div>
  );
}
