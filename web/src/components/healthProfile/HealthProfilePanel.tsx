/**
 * 健澜科技 jlmedaios - S25 患者维度健康画像只读视图
 *
 * 医疗安全与口径约束：
 *  - **零重算零推断**：六维字段、`completeness`、缺失原因码、年龄全部直接消费服务端快照，
 *    组件内不做任何派生计算（不改写、不补零、不按分值反推风险分级）；
 *  - **未接真实数据源必须显式上屏**：`realDataSourceConnected=false` 与「未接真实数据源」提示
 *    常驻在页头，不允许以降级为「看起来正常」的样式掩盖；
 *  - **冲突态不留白**：`demographics=null`、`lab.conflict=true`、`risk.level=null` 均有明确文案，
 *    说明「多条来源互斥、按契约置空、不取其一」；
 *  - 只读视图：无任何写动作、无患者直接标识符（姓名 / 证件 / 电话 / 住址只在 `redaction` 中体现为字段名）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { useCallback, useEffect, useState, type ReactElement, type ReactNode } from 'react';
import { Alert, Button, Card, Col, Empty, List, Row, Skeleton, Space, Tag, Typography } from 'antd';

import type {
  DimensionCompleteness,
  HealthProfileSnapshot,
  PatientProfileReadQuery,
  PatientProfileResponse,
  ProfileDimension,
  ProfileFailure,
  ProfileMissingCode,
} from '@/api/healthProfile';
import {
  loadPatientProfile,
  PROFILE_FAILURE_TEXT,
  sanitizeProfileServerMessage,
} from '@/api/healthProfile';
import { PROFILE_LABEL_RENDER_MAP } from './profileLabelKeys';
import { buildEvidenceBucketProvenance } from './profileEvidenceProvenanceView';

const { Text, Title } = Typography;
const VI = { deep: '#0A2540', mid: '#1E5F8C', accent: '#4A90D9', bg: '#f5f7fa' };

const DIMENSION_LABEL: Record<ProfileDimension, string> = {
  demographics: '人口学',
  diagnoses: '诊断',
  medications: '用药',
  labs: '检验',
  followups: '随访',
  risk: '风险分层',
};

const COMPLETENESS_LABEL: Record<DimensionCompleteness, string> = {
  present: '完整',
  partial: '部分缺失',
  absent: '缺失',
};

const COMPLETENESS_COLOR: Record<DimensionCompleteness, string> = {
  present: 'green',
  partial: 'orange',
  absent: 'default',
};

const MISSING_CODE_LABEL: Record<ProfileMissingCode, string> = {
  NO_ENTRIES: '无相关记录',
  UNSUPPORTED_RESOURCE: '资源类型或编码体系未支持',
  CONFLICTING_VALUES: '存在互相冲突的取值',
  INVALID_FIELD: '字段格式无效',
};

const GENDER_LABEL: Record<string, string> = {
  male: '男',
  female: '女',
  other: '其他',
  unknown: '未知',
};

const RISK_LEVEL_LABEL: Record<string, string> = {
  low: '低危',
  medium: '中危',
  high: '高危',
};

/** 字段来源标注行展示模型（与 BFF `buildFieldProvenance` 输出同构；只读、不带任何取值 / PHI） */
export interface FieldProvenanceRowView {
  readonly dimension: ProfileDimension | null;
  readonly field: string | null;
  readonly source: 'source-port' | 'fhir-mapping' | 'label-registry' | 'evidence-bucket';
  readonly reason: string;
  readonly version?: string | null;
}

/** 字段来源标注展示模型（与 BFF `buildFieldProvenance` 输出同构；只读、不带任何取值 / PHI） */
export interface FieldProvenanceView {
  readonly rows: FieldProvenanceRowView[];
  readonly counts: Readonly<Record<'source-port' | 'fhir-mapping' | 'label-registry' | 'evidence-bucket', number>>;
  readonly truncated: boolean;
  readonly maxRows: number;
}

const PROVENANCE_SOURCE_LABEL: Record<FieldProvenanceView['rows'][number]['source'], string> = {
  'source-port': '端口直连',
  'fhir-mapping': 'FHIR 映射',
  'label-registry': '标签 registry',
  'evidence-bucket': '证据桶',
};

const PROVENANCE_SOURCE_COLOR: Record<FieldProvenanceView['rows'][number]['source'], string> = {
  'source-port': 'default',
  'fhir-mapping': 'blue',
  'label-registry': 'geekblue',
  'evidence-bucket': 'orange',
};

/**
 * S29-C2：已剥离字段 → **类别名**（白名单）。
 * 只展示类别，绝不回显被剥离字段的原始取值（姓名/电话/证件号等）；
 * 未登记字段一律归一为「其他类别（未登记）」，也不回显原值。
 */
const STRIPPED_CATEGORY_LABEL: Record<string, string> = {
  identifier: '身份标识',
  name: '姓名',
  telecom: '联系方式',
  phone: '电话',
  email: '电子邮箱',
  address: '住址',
  idCard: '证件号',
  idcard: '证件号',
  birthDate: '出生日期',
  ssn: '社会保障号',
};

const STRIPPED_UNKNOWN_CATEGORY = '其他类别（未登记）';

/** 单字段 → 类别名（纯映射，不做任何截断/回显） */
export function strippedCategoryOf(field: string): string {
  return STRIPPED_CATEGORY_LABEL[field.trim()] ?? STRIPPED_UNKNOWN_CATEGORY;
}

/** 类别去重（同类别多个字段只出现一次，避免拼出过多信息） */
function strippedCategoriesOf(fields: readonly string[]): string[] {
  const seen = new Set<string>();
  for (const field of fields) seen.add(strippedCategoryOf(field));
  return [...seen];
}

/** 某维度缺失原因码 → 中文文案（只做码到文案映射，不推断原因） */
function missingTextOf(snapshot: HealthProfileSnapshot, dimension: ProfileDimension): string | null {
  const codes = snapshot.missing.filter((item) => item.dimension === dimension).map((item) => item.code);
  if (codes.length === 0) return null;
  return codes.map((code) => `${MISSING_CODE_LABEL[code]}（${code}）`).join('；');
}

function DimensionCard(props: {
  dimension: ProfileDimension;
  completeness: DimensionCompleteness;
  missingText: string | null;
  children: ReactNode;
}): ReactElement {
  const { dimension, completeness, missingText, children } = props;
  return (
    <Card
      size="small"
      title={DIMENSION_LABEL[dimension]}
      style={{ height: '100%' }}
      extra={
        <Tag color={COMPLETENESS_COLOR[completeness]} data-testid={`profile-completeness-${dimension}`}>
          {COMPLETENESS_LABEL[completeness]}
        </Tag>
      }
    >
      {children}
      {missingText !== null && (
        <Text type="secondary" style={{ display: 'block', marginTop: 8 }}>
          缺失原因：{missingText}
        </Text>
      )}
    </Card>
  );
}

/** 纯展示：数据全部来自 props（供测试与复用） */
export function HealthProfileBody({
  payload,
  fieldProvenance,
}: { payload: PatientProfileResponse; fieldProvenance?: FieldProvenanceView }): ReactElement {
  const { snapshot, source, realDataSourceConnected } = payload;
  // 未显式传入时，仅由 snapshot.missing 派生 evidence-bucket 行；其余归属前端不下判
  const provenance = fieldProvenance ?? buildEvidenceBucketProvenance(payload.snapshot);

  return (
    <div style={{ background: VI.bg, padding: 16 }}>
      <Space direction="vertical" size={12} style={{ width: '100%' }}>
        <div>
          <Title level={4} style={{ margin: 0, color: VI.deep }}>
            患者维度画像快照
          </Title>
          <Text type="secondary">
            患者引用：{snapshot.patientRef ?? '—'} · 快照口径时点：{snapshot.asOf} · 契约版本：{snapshot.version} · 数据源：{source}
          </Text>
        </div>

        {!realDataSourceConnected && (
          <Alert
            type="warning"
            showIcon
            data-testid="profile-source-banner"
            message="未接真实数据源"
            description={`realDataSourceConnected=false：当前数据源为 ${source}，仅承载结构与契约演示，不代表院内真实临床数据；真实数据源接入方式待拍板。`}
          />
        )}

        {payload.read?.nearLimit === true && (
          <Alert
            type="warning"
            showIcon
            data-testid="profile-near-limit-banner"
            message="接近单次读取上限：结果可能不完整，请缩小范围"
            description={`本次读取最大行数 ${payload.read.rows} / 上限 ${payload.read.maxRows}（达到 80% 即提示，阈值由服务端判定）：再增长将被拒绝返回截断结果；请缩小患者或时间范围后再查询，勿把当前结果当作完整画像。`}
          />
        )}

        <Row gutter={12}>
          <Col xs={24} md={12} xl={8}>
            <DimensionCard
              dimension="demographics"
              completeness={snapshot.completeness.demographics}
              missingText={missingTextOf(snapshot, 'demographics')}
            >
              {snapshot.demographics === null ? (
                <Text type="warning">
                  人口学信息冲突或缺失：多条 Patient 来源互斥，按契约整维置空，不合并、不取其一。
                </Text>
              ) : (
                <Space direction="vertical" size={2}>
                  <Text>出生日期：{snapshot.demographics.birthDate}</Text>
                  <Text>性别：{GENDER_LABEL[snapshot.demographics.gender] ?? snapshot.demographics.gender}</Text>
                  <Text>年龄：{snapshot.demographics.ageYears} 岁（服务端按 asOf 计算整年，前端不再推算）</Text>
                </Space>
              )}
            </DimensionCard>
          </Col>

          <Col xs={24} md={12} xl={8}>
            <DimensionCard
              dimension="diagnoses"
              completeness={snapshot.completeness.diagnoses}
              missingText={missingTextOf(snapshot, 'diagnoses')}
            >
              {snapshot.diagnoses.length === 0 ? (
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="无诊断记录" />
              ) : (
                <List
                  size="small"
                  dataSource={snapshot.diagnoses}
                  renderItem={(item) => (
                    <List.Item>
                      <Space direction="vertical" size={0}>
                        <Text strong>{item.display ?? item.code}</Text>
                        <Text type="secondary">
                          编码 {item.code}
                          {item.system === null ? '' : ` · 体系 ${item.system}`}
                          {item.onsetDate === null ? '' : ` · 起病 ${item.onsetDate}`}
                          {item.clinicalStatus === null ? '' : ` · 状态 ${item.clinicalStatus}`}
                        </Text>
                      </Space>
                    </List.Item>
                  )}
                />
              )}
            </DimensionCard>
          </Col>

          <Col xs={24} md={12} xl={8}>
            <DimensionCard
              dimension="medications"
              completeness={snapshot.completeness.medications}
              missingText={missingTextOf(snapshot, 'medications')}
            >
              {snapshot.medications.length === 0 ? (
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="无用药记录" />
              ) : (
                <List
                  size="small"
                  dataSource={snapshot.medications}
                  renderItem={(item) => (
                    <List.Item>
                      <Space direction="vertical" size={0}>
                        <Text strong>{item.display ?? item.code}</Text>
                        <Text type="secondary">
                          编码 {item.code}
                          {item.status === null ? '' : ` · 状态 ${item.status}`}
                          {item.authoredOn === null ? '' : ` · 开具 ${item.authoredOn}`}
                        </Text>
                      </Space>
                    </List.Item>
                  )}
                />
              )}
            </DimensionCard>
          </Col>

          <Col xs={24} md={12} xl={8}>
            <DimensionCard
              dimension="labs"
              completeness={snapshot.completeness.labs}
              missingText={missingTextOf(snapshot, 'labs')}
            >
              {snapshot.labs.length === 0 ? (
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="无检验记录" />
              ) : (
                <List
                  size="small"
                  dataSource={snapshot.labs}
                  renderItem={(item) => (
                    <List.Item>
                      <Space direction="vertical" size={0}>
                        <Space size={6} wrap>
                          <Text strong>{item.display ?? item.code}</Text>
                          {item.conflict && <Tag color="red">冲突值</Tag>}
                        </Space>
                        <Text type="secondary">
                          编码 {item.code} · 值 {item.value ?? '—'} {item.unit ?? ''} · 时点 {item.effectiveAt ?? '—'}
                        </Text>
                        {item.conflict && (
                          <Text type="danger">
                            同一编码同一时点存在多个不同取值，按契约两条均保留，不自动取舍。
                          </Text>
                        )}
                      </Space>
                    </List.Item>
                  )}
                />
              )}
            </DimensionCard>
          </Col>

          <Col xs={24} md={12} xl={8}>
            <DimensionCard
              dimension="followups"
              completeness={snapshot.completeness.followups}
              missingText={missingTextOf(snapshot, 'followups')}
            >
              {snapshot.followups.length === 0 ? (
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="无随访记录" />
              ) : (
                <List
                  size="small"
                  dataSource={snapshot.followups}
                  renderItem={(item) => (
                    <List.Item>
                      <Space direction="vertical" size={0}>
                        <Text strong>{item.kind === 'appointment' ? '预约随访' : '就诊随访'}</Text>
                        <Text type="secondary">
                          计划时点 {item.plannedAt ?? '—'}
                          {item.status === null ? '' : ` · 状态 ${item.status}`}
                        </Text>
                      </Space>
                    </List.Item>
                  )}
                />
              )}
            </DimensionCard>
          </Col>

          <Col xs={24} md={12} xl={8}>
            <DimensionCard
              dimension="risk"
              completeness={snapshot.completeness.risk}
              missingText={missingTextOf(snapshot, 'risk')}
            >
              <Space direction="vertical" size={2}>
                {snapshot.risk.level === null ? (
                  <Text type="warning">风险分层未识别（level=null）：不按分值反推分级，待人工确认。</Text>
                ) : (
                  <Text>
                    分级：{RISK_LEVEL_LABEL[snapshot.risk.level] ?? snapshot.risk.level}（{snapshot.risk.level}）
                  </Text>
                )}
                <Text type="secondary">分值：{snapshot.risk.score ?? '—'}（无定量结果时为空，不参与反推）</Text>
                <Text type="secondary">
                  依据：{snapshot.risk.basis.length === 0 ? '无依据来源' : snapshot.risk.basis.join('、')}
                </Text>
              </Space>
            </DimensionCard>
          </Col>
        </Row>

        <Card size="small" title="缺失原因码（服务端下发，前端不改写）">
          {snapshot.missing.length === 0 ? (
            <Text type="secondary">本快照无缺失原因码。</Text>
          ) : (
            <List
              size="small"
              dataSource={snapshot.missing}
              renderItem={(item) => (
                <List.Item>
                  <Text>
                    {DIMENSION_LABEL[item.dimension]}：{MISSING_CODE_LABEL[item.code]}（{item.code}） · 明细 {item.detail}
                  </Text>
                </List.Item>
              )}
            />
          )}
        </Card>

        <Card size="small" title={`标签目录（registry v1，结构登记 ${PROFILE_LABEL_RENDER_MAP.length} 条）`}>
          <Space direction="vertical" size={6} style={{ width: '100%' }}>
            <Text type="secondary">
              本版仅展示标签结构登记，不做患者级命中计算：reserved 表示判定口径未定义，sensitive 仅作提示、不改变权限。
            </Text>
            <Space size={6} wrap data-testid="profile-label-registry">
              {PROFILE_LABEL_RENDER_MAP.map((label) => (
                <Tag
                  key={label.key}
                  color={label.sensitive ? 'red' : label.status === 'defined' ? 'blue' : 'default'}
                  data-testid={`profile-label-${label.key}`}
                >
                  {label.displayName}（{label.key}）
                  {label.status === 'reserved' ? ' · 结构预留' : ''}
                  {label.sensitive ? ' · 敏感待授权' : ''}
                </Tag>
              ))}
            </Space>
          </Space>
        </Card>

        <Text type="secondary" data-testid="profile-redaction">
          已剥离的直接标识字段类别：{snapshot.redaction.strippedFields.length === 0 ? '无' : strippedCategoriesOf(snapshot.redaction.strippedFields).join('、')}（仅展示类别，不回显任何原值）
        </Text>

        {provenance.rows.length > 0 && (
          <Card size="small" title="字段来源" data-testid="profile-provenance">
            <Space direction="vertical" size={6} style={{ width: '100%' }}>
              <Text type="secondary">
                仅标注字段可证明的来源口径；无法判定来源的字段不出现在本表，不补值、不写「未知」占位。
              </Text>
              <List
                size="small"
                dataSource={provenance.rows}
                renderItem={(row) => (
                  <List.Item data-testid="profile-provenance-row">
                    <Space size={6} wrap>
                      <Tag color={PROVENANCE_SOURCE_COLOR[row.source]}>
                        {PROVENANCE_SOURCE_LABEL[row.source]}
                      </Tag>
                      <Text>
                        {row.dimension === null ? '维度级说明' : DIMENSION_LABEL[row.dimension]}
                        {row.field === null ? '' : ` · ${row.field}`}
                      </Text>
                      <Text type="secondary">原因 {row.reason}</Text>
                      {row.source === 'label-registry' && row.version !== null && row.version !== undefined && (
                        <Text type="secondary">registry {row.version}</Text>
                      )}
                    </Space>
                  </List.Item>
                )}
              />
              {provenance.truncated && (
                <Text type="secondary">来源条目超过上限 {provenance.maxRows}，已截断展示。</Text>
              )}
            </Space>
          </Card>
        )}
      </Space>
    </div>
  );
}

/** 容器：拉取 + 三态（加载 / 失败语义可重试 / 正常） */
export default function HealthProfilePanel({
  patientRef,
  query,
  fieldProvenance,
}: { patientRef: string; query?: PatientProfileReadQuery; fieldProvenance?: FieldProvenanceView }): ReactElement {
  const [payload, setPayload] = useState<PatientProfileResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<ProfileFailure | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setFailure(null);
    // 无 query 时保持既有调用形态（单参），不补 signal / 查询默认值
    const result =
      query === undefined
        ? await loadPatientProfile(patientRef)
        : await loadPatientProfile(patientRef, undefined, query);
    if (result.ok) {
      setPayload(result.payload);
    } else {
      setPayload(null);
      setFailure(result);
    }
    setLoading(false);
  }, [patientRef, query]);

  useEffect(() => {
    void load();
  }, [load]);

  if (loading) {
    return (
      <div style={{ padding: 16, background: VI.bg }}>
        <Skeleton active paragraph={{ rows: 8 }} />
      </div>
    );
  }

  if (failure !== null || payload === null) {
    const reason = failure?.reason ?? 'UNKNOWN';
    // r81/S62-C1：用户可见位置只放**脱敏后**的服务端原始信息；原文与 traceId 仍留给运维按 traceId 定位
    const shownServerMessage = failure === null ? '' : sanitizeProfileServerMessage(failure.message);
    return (
      <div style={{ padding: 16 }}>
        <Alert
          type="error"
          showIcon
          data-testid="profile-load-error"
          data-reason={reason}
          message="画像加载失败"
          description={
            <Space direction="vertical" size={2}>
              <Text>{PROFILE_FAILURE_TEXT[reason]}</Text>
              {shownServerMessage !== '' && (
                <Text type="secondary">服务端/网关原始信息：{shownServerMessage}</Text>
              )}
              {failure?.traceId !== undefined && <Text type="secondary">traceId：{failure.traceId}</Text>}
            </Space>
          }
          action={
            <Button size="small" onClick={() => void load()}>
              重试
            </Button>
          }
        />
      </div>
    );
  }

  return <HealthProfileBody payload={payload} fieldProvenance={fieldProvenance} />;
}
