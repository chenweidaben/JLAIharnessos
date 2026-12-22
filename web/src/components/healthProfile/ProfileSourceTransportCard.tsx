/**
 * 健澜科技 jlmedaios - S35-C1 数据源与传输健康卡（值班用）
 *
 * 定位：一个卡片两段，把 `GET /api/v1/patient-profile/source` 与
 * `GET /api/v1/patient-profile/transport` 的服务端结果**原样展示**。
 *
 * 硬约束（前端零重算零求和）：
 *  - 左段数据源：`kind/configured/servingReads/writePolicy/limitsEnforced/baseOrigin/reasonCode`；
 *    以及 `tokenPresent` 的**布尔语义**（只显示「已配置 / 未配置」，绝不显示令牌、长度或原文）；
 *  - 右段传输：`requests/hops/status429/status5xx/timeouts/redirectRejected/bodyTooLarge/responseBytes/
 *    lastErrorCode/lastRequestAt` 十个字段逐个原样渲染，不做合计、不做比率、不做单位换算后的再计算；
 *  - 三态文案严格区分「未装配」「暂无样本」「有样本」：前两种**不得出现任何 0 计数块**（
 *    `window=null` 时连时间窗也不渲染），只有 `available=true && window!==null` 才渲染计数；
 *  - `baseOrigin` 展示前做**形态守卫**：出现 userinfo（`@`）、查询串或片段时一律不展示（只留提示），
 *    避免前端成为凭据出口；该守卫只是「显示与否」，不改写服务端值、不重算。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { Alert, Card, Col, Row, Space, Spin, Tag, Typography } from 'antd';

import type {
  ProfileFailureReason,
  ProfileFhirTransportReport,
  ProfileSourceDescriptorView,
  ProfileSourceKindView,
  ProfileSourceLoadResult,
  ProfileTransportLoadResult,
} from '@/api/healthProfile';
import { PROFILE_FAILURE_TEXT, sanitizeProfileServerMessage } from '@/api/healthProfile';
import { formatTime } from '@/utils/format';

const { Text, Title } = Typography;

/** 数据源类别展示名（键集合与后端 `kind` 取值逐字对齐，缺键即 tsc 报错） */
const KIND_LABEL: Record<ProfileSourceKindView, string> = {
  memory: '内存演示源（零 IO）',
  'test-db-readonly': '测试库只读源',
  'fhir-gateway': 'FHIR 网关',
  unknown: '未识别的数据源',
};

/** 传输层不可用原因展示名（只两种，绝不虚构第三种） */
const TRANSPORT_REASON_LABEL: Record<string, string> = {
  'transport-not-assembled': '传输层未装配',
  'no-transport-samples': '暂无传输样本',
};

/**
 * `baseOrigin` 形态守卫：只接受 `协议//host:port`，含 `@`（userinfo）、`?`、`#` 或路径的一律判为不合规。
 * 不合规时**不展示该值**（页面只给一句固定提示），保证 UI 内不出现任何凭据或完整连接串。
 */
export function isRenderableBaseOrigin(value: string | null): value is string {
  if (value === null) return false;
  return /^(?:[a-z][a-z0-9+.-]*:\/\/)?[^@/?#\s]+$/i.test(value);
}

export interface ProfileSourceTransportCardProps {
  /** 数据源 descriptor 加载结果；null 表示尚未返回 */
  source: ProfileSourceLoadResult | null;
  /** 传输可观测加载结果；null 表示尚未返回 */
  transport: ProfileTransportLoadResult | null;
  loading?: boolean;
}

function failureAlert(testId: string, reason: ProfileFailureReason, message: string) {
  const shown = sanitizeProfileServerMessage(message);
  return (
    <Alert
      type={reason === 'SERVICE_NOT_READY' ? 'warning' : 'error'}
      showIcon
      data-testid={testId}
      message={reason === 'SERVICE_NOT_READY' ? '画像服务未就绪' : '健康信息不可用'}
      description={`${PROFILE_FAILURE_TEXT[reason]}${shown === '' || shown === PROFILE_FAILURE_TEXT[reason] ? '' : `（服务端原始信息：${shown}）`}`}
    />
  );
}

/** 左段：数据源 descriptor（服务端恒定 200，字段原样展示） */
function SourceSegment({ result }: { result: ProfileSourceLoadResult }) {
  if (result.ok === false) return failureAlert('profile-source-failed', result.reason, result.message);
  const report: ProfileSourceDescriptorView = result.report;

  return (
    <Space direction="vertical" size={6} style={{ width: '100%' }} data-testid="profile-source-segment">
      <Space size={12} wrap>
        <Text data-testid="profile-source-kind">
          数据源：<Text strong>{KIND_LABEL[report.kind] ?? report.kind}</Text>
          <Text type="secondary">（{report.kind}）</Text>
        </Text>
        <Tag
          color={report.configured ? 'green' : 'red'}
          data-testid="profile-source-configured"
          data-configured={report.configured ? 'true' : 'false'}
        >
          {report.configured ? '已配置' : '未配置'}
        </Tag>
        <Tag color={report.servingReads ? 'blue' : 'default'} data-testid="profile-source-serving">
          {report.servingReads ? '正在承载读流量' : '未承载读流量'}
        </Tag>
      </Space>
      <Space size={16} wrap>
        <Text data-testid="profile-source-write-policy">
          写策略：<Text strong>{report.writePolicy === 'read-only' ? '只读' : report.writePolicy}</Text>
        </Text>
        <Text data-testid="profile-source-limits">
          读取护栏：
          <Text strong>{report.limitsEnforced ? '已应用' : '未应用'}</Text>
          <Text type="secondary">
            （超时 {report.timeoutMs}ms / 行数上限 {report.maxRows}
            {report.limitsEnforced ? '' : '；该源零 IO，护栏不落'}）
          </Text>
        </Text>
      </Space>
      <Text data-testid="profile-source-base-origin">
        连接串来源：
        {report.baseOrigin === null ? (
          <Text type="secondary">—（无连接串 / 未配置）</Text>
        ) : isRenderableBaseOrigin(report.baseOrigin) ? (
          <Text code strong data-testid="profile-source-base-origin-value">
            {report.baseOrigin}
          </Text>
        ) : (
          <Text type="warning" data-testid="profile-source-base-origin-unrenderable">
            —（连接串形态异常：含凭据/查询/片段或路径，本页不展示，请到服务端日志按 reasonCode 排查）
          </Text>
        )}
      </Text>
      <Space size={12} wrap>
        <Text data-testid="profile-source-reason-code">
          配置原因码：
          {report.reasonCode === null ? (
            <Text type="secondary">—（无异常）</Text>
          ) : (
            <Text code strong>
              {report.reasonCode}
            </Text>
          )}
        </Text>
        <Text data-testid="profile-source-token">
          网关令牌：
          {report.tokenPresent ? (
            <Tag color="blue" data-testid="profile-source-token-configured">
              已配置
            </Tag>
          ) : (
            <Text type="secondary" data-testid="profile-source-token-absent">
              未配置
            </Text>
          )}
        </Text>
      </Space>
      <Text type="secondary">
        口径：以上全部为服务端返回值，前端不推断、不补零；令牌只呈现「有无」布尔，本页不出现长度、原文或任何请求头。
      </Text>
    </Space>
  );
}

/** 右段：FHIR 传输可观测（三态严格分离，不可用时零计数） */
function TransportSegment({ result }: { result: ProfileTransportLoadResult }) {
  if (result.ok === false) return failureAlert('profile-transport-failed', result.reason, result.message);
  const report: ProfileFhirTransportReport = result.report;

  if (report.available === false || report.window === null) {
    const reasonText = TRANSPORT_REASON_LABEL[report.reason ?? ''] ?? '传输层不可用（原因未登记）';
    const isNotAssembled = report.reason === 'transport-not-assembled';
    return (
      <Alert
        type={isNotAssembled ? 'info' : 'warning'}
        showIcon
        data-testid="profile-transport-unavailable"
        data-reason={report.reason ?? 'unknown'}
        message={reasonText}
        description={
          isNotAssembled
            ? 'available=false（reason=transport-not-assembled，window=null）：当前路由未装配 FHIR 传输层（默认走内存源）。本段不展示任何计数与时间窗，也不补 0。'
            : 'available=false（reason=no-transport-samples，window=null）：传输层已装配但尚未发出请求。本段不展示任何计数与时间窗，也不补 0；产生首个样本后自动可用。'
        }
      />
    );
  }

  const window = report.window;
  return (
    <Space direction="vertical" size={6} style={{ width: '100%' }} data-testid="profile-transport-segment">
      <Tag color="blue" data-testid="profile-transport-state">
        有样本（available=true）
      </Tag>
      <Space size={16} wrap data-testid="profile-transport-counts">
        <Text data-testid="profile-transport-requests">
          请求 <Text strong>{window.requests}</Text> 次
        </Text>
        <Text data-testid="profile-transport-hops">
          分页跳数 <Text strong>{window.hops}</Text>
        </Text>
        <Text data-testid="profile-transport-429">
          限流(429) <Text strong>{window.status429}</Text>
        </Text>
        <Text data-testid="profile-transport-5xx">
          服务端错误(5xx) <Text strong>{window.status5xx}</Text>
        </Text>
        <Text data-testid="profile-transport-timeouts">
          超时 <Text strong>{window.timeouts}</Text>
        </Text>
        <Text data-testid="profile-transport-redirect">
          重定向拒绝 <Text strong>{window.redirectRejected}</Text>
        </Text>
        <Text data-testid="profile-transport-body-too-large">
          体积超限 <Text strong>{window.bodyTooLarge}</Text>
        </Text>
        <Text data-testid="profile-transport-bytes">
          响应字节 <Text strong>{window.responseBytes}</Text>
        </Text>
      </Space>
      <Space size={16} wrap>
        <Text data-testid="profile-transport-last-error">
          最近错误码：
          {window.lastErrorCode === null ? (
            <Text type="secondary">尚无记录</Text>
          ) : (
            <Text code strong>
              {window.lastErrorCode}
            </Text>
          )}
        </Text>
        <Text data-testid="profile-transport-last-request">
          最近请求时点：
          {window.lastRequestAt === null ? '尚无记录' : formatTime(window.lastRequestAt)}
        </Text>
      </Space>
      {(report.breakerOpenCount > 0 || report.breakerHalfOpenSuccess > 0) && (
        <Space size={16} wrap data-testid="profile-transport-breaker-counts">
          {report.breakerOpenCount > 0 && (
            <Text data-testid="profile-transport-breaker-open-count">
              熔断累计打开 <Text strong>{report.breakerOpenCount}</Text> 次
            </Text>
          )}
          {report.breakerHalfOpenSuccess > 0 && (
            <Text data-testid="profile-transport-breaker-half-open-success">
              半开探测成功 <Text strong>{report.breakerHalfOpenSuccess}</Text> 次
            </Text>
          )}
        </Space>
      )}
      <EvidenceSegment report={report} />
      <Text type="secondary">
        口径：十个传输计数均由传输层真实路径累加（分页后续页计入 hops 与 requests），前端只展示、不求和、不换算；进程重启后清零（内存态），不做持久化。熔断累计两项与证据码仅在真实发生后追加展示，未启用/未发生时整行不渲染，不用 0 占位。
      </Text>
    </Space>
  );
}

/** 证据码桶里允许直接上屏的条目（过滤 0/非正计数；被判空的对象整体不渲染） */
function visibleEvidenceEntries(report: ProfileFhirTransportReport): [string, number][] {
  const buckets = report.evidenceBuckets ?? null;
  if (buckets === null) return [];
  return Object.entries(buckets.codes ?? {}).filter(([, count]) => Number.isFinite(count) && count > 0);
}

/**
 * S40-C2：证据码只读段（最近一次证据 + 有界分桶）。
 *
 * 硬约束：
 *  - 只**格式化**服务端返回的码与计数，不重算、不求和、不推断；
 *  - `lastOperationOutcomeCode` 为 null 且分桶为空 → **整段不渲染**（页面不出现「0 次」「无证据」占位）；
 *  - 计数为 0 的桶被过滤，绝不渲染「0 次」；`evidenceBuckets` 缺失/为 null 视作空。
 */
function EvidenceSegment({ report }: { report: ProfileFhirTransportReport }) {
  const lastCode = report.lastOperationOutcomeCode;
  const entries = visibleEvidenceEntries(report);
  if ((lastCode === null || lastCode === '') && entries.length === 0) return null;

  return (
    <Space direction="vertical" size={4} style={{ width: '100%' }} data-testid="profile-transport-evidence">
      {(lastCode !== null && lastCode !== '') && (
        <Text data-testid="profile-transport-last-evidence">
          最近失败证据码：
          <Text code strong data-testid="profile-transport-last-evidence-code">
            {lastCode}
          </Text>
          <Text type="secondary">（服务端白名单枚举，不含诊断原文）</Text>
        </Text>
      )}
      {entries.length > 0 && (
        <Text data-testid="profile-transport-evidence-buckets">
          证据码分布：
          <Space size={12} wrap>
            {entries.map(([code, count]) => (
              <Text key={code} data-testid="profile-transport-evidence-entry" data-code={code}>
                <Text code strong>
                  {code}
                </Text>
                <Text strong> {count}</Text>
                <Text type="secondary"> 次</Text>
              </Text>
            ))}
          </Space>
        </Text>
      )}
    </Space>
  );
}

export default function ProfileSourceTransportCard({ source, transport, loading = false }: ProfileSourceTransportCardProps) {
  const extra = loading ? '读取中' : source === null || transport === null ? '尚未加载' : '服务端返回 · 前端不重算';

  return (
    <Card
      style={{ marginBottom: 16 }}
      title="数据源与传输健康（服务端返回 · 前端不重算）"
      extra={<Text type="secondary">{extra}</Text>}
      data-testid="profile-source-transport"
    >
      <Spin spinning={loading}>
        <Row gutter={16}>
          <Col xs={24} xl={12}>
            <Title level={5} style={{ marginTop: 0 }} data-testid="profile-source-title">
              数据源（/source）
            </Title>
            {source === null ? (
              <Text type="secondary" data-testid="profile-source-pending">
                尚未取得数据源 descriptor；本段不展示任何配置状态。
              </Text>
            ) : (
              <SourceSegment result={source} />
            )}
          </Col>
          <Col xs={24} xl={12}>
            <Title level={5} style={{ marginTop: 0 }} data-testid="profile-transport-title">
              传输（/transport）
            </Title>
            {transport === null ? (
              <Text type="secondary" data-testid="profile-transport-pending">
                尚未取得传输层报告；本段不展示任何计数。
              </Text>
            ) : (
              <TransportSegment result={transport} />
            )}
          </Col>
        </Row>
      </Spin>
    </Card>
  );
}
