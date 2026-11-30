/** 健澜科技 jlmedaios - FHIR Questionnaire 问卷（M368 对接真实 API） Copyright (c) 2026 杭州健澜科技有限公司 */
import { useEffect, useState } from 'react';
import { Alert, Card, Empty, Spin, Table, Tag } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { PageContainer } from '@/components/common';
import { usePageTitle } from '@/hooks';
interface Row { id: string; resourceType: string; status: string; name?: string }
export default function FhirQuestionnairePage() {
  usePageTitle('FHIR Questionnaire 问卷');
  const [list, setList] = useState<Row[]>([]); const [loading, setLoading] = useState(true); const [error, setError] = useState<string | null>(null);
  useEffect(() => { let alive = true; setLoading(true); fetch('/api/v1/fhir/questionnaire').then((r) => r.json()).then((j) => { if (alive) setList(((j.data?.entry ?? []) as { resource?: Row }[]).map((e) => e.resource).filter((r): r is Row => Boolean(r))); }).catch((e: Error) => { if (alive) setError(e.message); }).finally(() => { if (alive) setLoading(false); }); return () => { alive = false; }; }, []);
  const columns: ColumnsType<Row> = [
    { title: '资源ID', dataIndex: 'id', render: (v: string) => <Tag color="purple">{v}</Tag> },
    { title: '资源类型', dataIndex: 'resourceType', render: (v: string) => <Tag color="blue">{v}</Tag> },
    { title: '状态', dataIndex: 'status', render: (v: string) => <Tag color={v === 'active' ? 'green' : 'orange'}>{v}</Tag> },
    { title: '名称', dataIndex: 'name', render: (v?: string) => v ?? '-' },
  ];
  return (<PageContainer title="FHIR Questionnaire 问卷"><Spin spinning={loading}>{error && <Alert type="error" showIcon message={error} style={{ marginBottom: 16 }} />}<Card><Table rowKey="id" columns={columns} dataSource={list} locale={{ emptyText: <Empty description="无 Questionnaire" /> }} pagination={{ pageSize: 10 }} /></Card></Spin></PageContainer>);
}