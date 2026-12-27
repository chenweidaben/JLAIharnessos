/**
 * 健澜科技 jlmedaios - 来源可信度趋势 / 时间轴卡片
 *
 * 定位：把 `GET /api/v1/patient-profile/provenance-trend` 的逐窗结果原样展示。
 * 三态口径（与服务端 `projectTrendWindow` 对齐，前端不另立判定、不补零）：
 *  - `present`：账本与档位原样带出；
 *  - `absent`：如实显示「无数据」，数值位留空 / 占位符 `—`，绝不渲染 0；
 *  - `degraded`：显示「降级：<上游原因码>」，账本与档位为 null，不读成 0；
 *  - 加载中 / 请求失败：可辨识状态，失败不渲染成成功态、不出假零。
 *
 * 零 PHI：卡片只含窗口时点、状态、计数、档位与原因码。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import type { ReactElement } from 'react';
import { Alert, Card, List, Space, Spin, Tag, Typography } from 'antd';

import type {
  ProfileFailure,
  TrendReport,
  TrendWindowView,
} from '@/api/healthProfile';
import { PROFILE_FAILURE_TEXT, sanitizeProfileServerMessage } from '@/api/healthProfile';

const { Text } = Typography;

/** 趋势加载结果（与主画像卡片同一范式：null = 尚未加载完成） */
export type ProfileTrendCardResult =
  | { ok: true; payload: { source: string; realDataSourceConnected: boolean; trend: TrendReport } }
  | ProfileFailure
  | null;

const STATUS_LABEL: Record<TrendWindowView['status'], string> = {
  present: '有数据',
  absent: '无数据',
  degraded: '降级',
};

const STATUS_COLOR: Record<TrendWindowView['status'], string> = {
  present: 'green',
  absent: 'default',
  degraded: 'red',
};

const TRUST_LEVEL_LABEL: Record<string, string> = {
  confirmed: '已确认',
  partial: '部分可信',
  unattributed: '未归因',
  degraded: '降级',
};

function WindowBlock({ window: windowView }: { window: TrendWindowView }): ReactElement {
  const { status } = windowView;
  return (
    <List.Item
      data-testid={`profile-trend-window-${windowView.windowIndex}`}
      aria-label={`窗口 ${windowView.windowIndex + 1}：${STATUS_LABEL[status]}`}
    >
      <Space direction="vertical" size={4} style={{ width: '100%' }}>
        <Space size={8} wrap>
          <Tag color={STATUS_COLOR[status]}>{STATUS_LABEL[status]}</Tag>
          <Text type="secondary">
            窗口 {windowView.startAt} ~ {windowView.endAt}
          </Text>
        </Space>

        {status === 'absent' ? (
          <Text type="secondary" data-testid="profile-trend-absent">
            无数据：该时段内没有可归因的画像记录；覆盖数与字段账本留空，不补读数。
          </Text>
        ) : status === 'degraded' ? (
          <Space direction="vertical" size={2}>
            <Text type="danger" data-testid="profile-trend-degraded">
              降级：{windowView.degradedReason ?? 'UNKNOWN'}
            </Text>
            <Text type="secondary">该窗口读取失败，账本与档位置空，不计入趋势覆盖。</Text>
          </Space>
        ) : (
          <Space size={16} wrap>
            <Text data-testid="profile-trend-coverage">
              覆盖 <Text strong>{windowView.coverage?.present ?? '—'}</Text> /{' '}
              {windowView.coverage?.total ?? '—'}
            </Text>
            <Text data-testid="profile-trend-fields">
              字段 {windowView.fields?.present ?? '—'} · 归因{' '}
              {windowView.fields?.attributed ?? '—'} · 未归因 {windowView.fields?.unattributed ?? '—'}
            </Text>
            <Text data-testid="profile-trend-trust">
              档位{' '}
              {windowView.trustLevel === null
                ? '—'
                : `${TRUST_LEVEL_LABEL[windowView.trustLevel] ?? windowView.trustLevel}（${windowView.trustLevel}）`}
            </Text>
          </Space>
        )}

        {windowView.reasonCodes.length > 0 && (
          <Space size={6} wrap data-testid="profile-trend-reason-codes">
            <Text type="secondary">原因码：</Text>
            {windowView.reasonCodes.map((code) => (
              <Tag key={code}>{code}</Tag>
            ))}
          </Space>
        )}
      </Space>
    </List.Item>
  );
}

export default function ProvenanceTrendCard({
  result,
  loading = false,
}: { result: ProfileTrendCardResult; loading?: boolean }): ReactElement {
  const title = '来源可信度趋势（服务端时间轴 · 前端不重算）';

  if (loading) {
    return (
      <Card
        size="small"
        title={title}
        data-testid="profile-provenance-trend"
        role="region"
        aria-label={title}
        aria-busy="true"
      >
        <Spin spinning>
          <Alert
            type="info"
            showIcon
            data-testid="profile-trend-loading"
            role="status"
            aria-live="polite"
            message="正在读取趋势时间轴"
            description="尚未取得服务端逐窗结果；本区块不展示任何覆盖数与字段账本。"
          />
        </Spin>
      </Card>
    );
  }

  if (result === null || result.ok === false) {
    const reason = result === null ? 'UNKNOWN' : result.reason;
    const shown = result === null ? '' : sanitizeProfileServerMessage(result.message);
    return (
      <Card size="small" title={title} data-testid="profile-provenance-trend" role="region" aria-label={title}>
        <Alert
          type={reason === 'SERVICE_NOT_READY' ? 'warning' : 'error'}
          showIcon
          data-testid="profile-trend-load-error"
          data-reason={reason}
          role="alert"
          message={reason === 'SERVICE_NOT_READY' ? '趋势服务未就绪' : '趋势时间轴不可用'}
          description={
            <Space direction="vertical" size={2}>
              <Text>{PROFILE_FAILURE_TEXT[reason]}</Text>
              {shown !== '' && <Text type="secondary">服务端/网关原始信息：{shown}</Text>}
            </Space>
          }
        />
      </Card>
    );
  }

  const { source, realDataSourceConnected, trend } = result.payload;
  const seriesEmpty = trend.series.length === 0;
  const seriesMismatch = !seriesEmpty && trend.series.length !== trend.windows;
  return (
    <Card
      size="small"
      title={title}
      data-testid="profile-provenance-trend"
      role="region"
      aria-label={title}
      aria-busy="false"
      extra={
        <Text type="secondary">
          窗口 {trend.windows} · 步长 {trend.stepDays} 天 · 时点 {trend.asOf}
        </Text>
      }
    >
      <Space direction="vertical" size={10} style={{ width: '100%' }}>
        <Text type="secondary">
          数据源：{source}
          {realDataSourceConnected ? '' : ' · realDataSourceConnected=false：仅承载结构与契约演示'}
        </Text>
        {seriesEmpty ? (
          <Alert
            type="info"
            showIcon
            data-testid="profile-trend-empty"
            role="status"
            aria-live="polite"
            message="服务端未返回任何窗口"
            description={`请求计划 ${trend.windows} 窗 × ${trend.stepDays} 天，逐窗结果为空；本区块不补零、不推断，也不把「无窗口」渲染成「有数据」。`}
          />
        ) : (
          <>
            {seriesMismatch && (
              <Text type="warning" data-testid="profile-trend-series-mismatch">
                服务端声明 {trend.windows} 个窗口，实际返回 {trend.series.length} 个；按服务端原样展示，前端不补齐也不丢弃。
              </Text>
            )}
            <List
              size="small"
              dataSource={[...trend.series]}
              aria-label="逐窗时间轴"
              renderItem={(windowView) => <WindowBlock window={windowView} />}
            />
          </>
        )}
      </Space>
    </Card>
  );
}
