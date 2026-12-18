/**
 * 健澜科技 jlmedaios - S30-C3 画像读取健康度卡片
 *
 * 定位：把 `GET /api/v1/patient-profile/metrics` 的服务端近窗聚合结果**原样展示**。
 * 三分支（与 `medicalQc` 值班健康度卡同一范式，不另造第二套版式）：
 *   1) `available=true` → 结局码分布 + 窗口 + 成功率（服务端算好，前端只格式化）；
 *   2) `available=false`（`reason=no-reads-yet`）→ 「尚无读取样本」，不展示任何计数与百分比；
 *   3) 端点 503 / 其它失败 → 「服务未就绪」/ 失败原因，同样不展示假零。
 *
 * 硬约束：**永不显示假零或假成功率**。`reads=0`、`successRate=null`、`available=false`、
 * 请求失败四种情形一律走文案分支，不渲染 0% / 0 次。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { Alert, Card, Space, Spin, Typography } from 'antd';

import type { ProfileReadMetricsReport, ProfileReadOutcome } from '@/api/healthProfile';
import { PROFILE_FAILURE_TEXT, sanitizeProfileServerMessage } from '@/api/healthProfile';
import { formatPercent, formatTime } from '@/utils/format';

const { Text } = Typography;

/** 结局码展示名（键集合与后端 `PROFILE_READ_METRICS_OUTCOMES` 逐字对齐，缺键即 tsc 报错） */
const OUTCOME_LABEL: Record<ProfileReadOutcome, string> = {
  OK: '成功',
  TIMEOUT: '超时',
  CONNECTION: '连接失败',
  QUERY: '查询失败',
  TRUNCATED: '超限（拒绝截断）',
  CLOSE: '关闭异常',
  SOURCE_CLOSED: '数据源已关闭',
};

/** 失败结局码展示顺序（成功在前，其余按服务端字典序） */
const FAILURE_OUTCOMES: readonly Exclude<ProfileReadOutcome, 'OK'>[] = [
  'TIMEOUT',
  'CONNECTION',
  'QUERY',
  'TRUNCATED',
  'CLOSE',
  'SOURCE_CLOSED',
];

export interface ProfileReadHealthCardProps {
  /** 加载结果；null 表示尚未加载完成（展示加载态，不展示任何数字） */
  result: { ok: true; report: ProfileReadMetricsReport } | { ok: false; reason: keyof typeof PROFILE_FAILURE_TEXT; message: string } | null;
  loading?: boolean;
}

export default function ProfileReadHealthCard({ result, loading = false }: ProfileReadHealthCardProps) {
  const extra = loading
    ? '读取中'
    : result === null
      ? '尚未加载'
      : result.ok && result.report.available && result.report.window !== null
        ? `窗口 ${result.report.window.reads}/${result.report.window.windowSize} 次读`
        : '暂无可信样本';

  return (
    <Card
      style={{ marginBottom: 16 }}
      title="画像读取健康度（服务端返回 · 前端不重算）"
      extra={<Text type="secondary">{extra}</Text>}
      data-testid="profile-read-health"
    >
      <Spin spinning={loading}>
        {result === null ? (
          <Alert
            type="info"
            showIcon
            message="正在读取读路径健康度"
            description="尚未取得服务端聚合结果；本区块不展示任何计数与百分比。"
          />
        ) : result.ok === false ? (
          <Alert
            type={result.reason === 'SERVICE_NOT_READY' ? 'warning' : 'error'}
            showIcon
            data-testid="profile-read-health-not-ready"
            message={result.reason === 'SERVICE_NOT_READY' ? '画像服务未就绪' : '读路径健康度不可用'}
            description={`${PROFILE_FAILURE_TEXT[result.reason]}${(() => {
              const shown = sanitizeProfileServerMessage(result.message);
              return shown === '' || shown === PROFILE_FAILURE_TEXT[result.reason]
                ? ''
                : `（服务端原始信息：${shown}）`;
            })()}`}
          />
        ) : result.report.available === false || result.report.window === null ? (
          <Alert
            type="info"
            showIcon
            data-testid="profile-read-health-no-samples"
            message="尚无读取样本"
            description={`服务端返回 available=false（reason=${result.report.reason}，window=null）：进程启动后尚未发生画像读取，或近窗已被清空。本区块不展示任何计数，不补 0%/100%；完成一次读取后自动可用。`}
          />
        ) : (
          <Space direction="vertical" size={10} style={{ width: '100%' }}>
            <Space size={24} wrap>
              <Text data-testid="profile-read-health-window">
                近窗读取：<Text strong>{result.report.window.reads}</Text> 次（容量 {result.report.window.windowSize}）
              </Text>
              <Text data-testid="profile-read-health-counts">
                成功 <Text strong>{result.report.window.successes}</Text> / 失败 <Text strong>{result.report.window.failures}</Text>
              </Text>
              <Text data-testid="profile-read-health-rate">
                近窗成功率：
                {result.report.window.successRate === null ? (
                  <Text type="secondary">本轮无读取（服务端返回 null，不补百分比）</Text>
                ) : (
                  <Text strong>{formatPercent(result.report.window.successRate)}</Text>
                )}
              </Text>
            </Space>
            <Space size={16} wrap data-testid="profile-read-health-by-reason">
              <Text type="secondary">结局码分布：</Text>
              {FAILURE_OUTCOMES.map((reason) => (
                <Text key={reason}>
                  {OUTCOME_LABEL[reason]} <Text strong>{result.report.window?.byReason[reason] ?? 0}</Text>
                </Text>
              ))}
            </Space>
            <Space size={24} wrap>
              <Text>
                最近一次读取：{result.report.window.lastReadAt === null ? '尚无记录' : formatTime(result.report.window.lastReadAt)}
              </Text>
              <Text>
                最近结局：
                {result.report.window.lastOutcome === null ? (
                  '尚无记录'
                ) : (
                  <Text strong data-testid="profile-read-health-last-outcome">
                    {OUTCOME_LABEL[result.report.window.lastOutcome]}
                  </Text>
                )}
              </Text>
            </Space>
            <Text type="secondary">
              口径：窗口容量与结局码分布均为服务端按读次数滚动聚合（reads=0 时 successRate 返回 null），前端只展示、不重算；
              `400`（patientRef 非法）与 `401/403`（无 patient_profile:read）不计入读失败；进程重启后计数清零（内存态），不做持久化。
            </Text>
          </Space>
        )}
      </Spin>
    </Card>
  );
}
