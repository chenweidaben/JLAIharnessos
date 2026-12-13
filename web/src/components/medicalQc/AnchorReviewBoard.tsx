/**
 * 健澜科技 jlmedaios - S11 证据锚定缺口复核看板
 *
 * 能力：
 *  - 四桶指标卡（P0 / P1 / P2 / ALL）：未关闭积压 + SLA 超期（口径全部来自服务端；
 *    组件不本地重算滞留时长，避免两套口径漂移）；
 *  - 队列分页表：状态 / 优先级 / 科室 / SLA 超期筛选，backlog / recent 排序；
 *  - 行内动作：认领、释放、复核、关闭、重开（乐观锁 version 由服务端行数据携带）；
 *  - 三态齐全：加载骨架、空态（含筛选提示）、错误态（可原地重试）；
 *  - 批量取件与告警扫描（告警只写事件总线；通知开关默认关闭，不会擅自外发）。
 *
 * 医疗安全：本看板只驱动「补证据 / 人工复核」作业，不改变医嘱、处方或质控结论，
 * 不展示患者标识符；复核与关闭必须填写说明，便于审计追溯。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { useCallback, useMemo, useState } from 'react';
import {
  Alert,
  Button,
  Card,
  Col,
  Empty,
  Form,
  Input,
  message,
  Modal,
  Row,
  Select,
  Skeleton,
  Space,
  Statistic,
  Switch,
  Table,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import type { ColumnsType } from 'antd/es/table';

import type {
  AnchorAlertAction,
  AnchorAlertDeliveryView,
  AnchorAlertLedgerRow,
  AnchorAlertLedgerStatus,
  AnchorCloseReason,
  AnchorDeliveryMode,
  AnchorOutcome,
  AnchorPriority,
  AnchorQueueItem,
  AnchorSlaThresholds,
  AnchorStatus,
} from '@/api/anchorReview';
import { useAnchorReviewBoard } from '@/hooks/useAnchorReviewBoard';

const { Title, Text } = Typography;
const VI = { deep: '#0A2540', mid: '#1E5F8C', accent: '#4A90D9', bg: '#f5f7fa' };

/** 冷却时长只做单位换算（数值本身来自服务端快照，前端不推算冷却） */
function formatCooldown(ms: number): string {
  if (ms <= 0) return '0';
  if (ms < 60_000) return `${Math.round(ms / 1000)} 秒`;
  return `${Math.round(ms / 60_000)} 分钟`;
}

/** S19-C3：成功率展示（只做百分比格式化，服务端已算好比值；null 不在这里兜底） */
function formatRate(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

const DELIVERY_MODE_LABEL: Record<AnchorDeliveryMode, string> = {
  off: 'off（默认关闭 · 零外发）',
  'dry-run': 'dry-run（演练 · 零外发）',
  webhook: 'webhook（真实出口）',
};

/** SLA 阈值文案：数字与单位均直接取服务端 `thresholds`，前端不硬编码、不换算单位、不重算 */
function slaThresholdsText(thresholds: AnchorSlaThresholds): string {
  return `P0 ${thresholds.P0}h · P1 ${thresholds.P1}h · P2 ${thresholds.P2}h`;
}

/**
 * 投递出口状态横幅：分支条件全部取自服务端字段（fallback / breaker / mode），
 * 前端只决定「用哪种颜色与文案呈现」，不重算熔断、不推算剩余冷却。
 */
function deliveryBanner(view: AnchorAlertDeliveryView): {
  type: 'error' | 'warning' | 'success' | 'info';
  message: string;
  description: string;
} {
  if (view.fallback === 'circuit-open') {
    return {
      type: 'error',
      message: '通道熔断：已自动回落 off',
      description:
        `连续失败 ${view.breaker.consecutiveFailures} 次达阈值 ${view.breaker.threshold}；`
        + `扫描时刻剩余冷却 ${formatCooldown(view.breaker.cooldownRemainingMs)}；`
        + `本轮跳过 ${view.skippedByBreaker} 条，未发起任何请求（请求计数 ${view.transport?.calls ?? 0} 次，熔断期间不增长）。`,
    };
  }
  if (view.fallback === 'target-not-ready') {
    return {
      type: 'warning',
      message: '出口未就绪：已回落 off',
      description: `声明模式为 webhook 但目标未通过校验（缺地址或指向非回环地址），本轮 ${view.attempted} 条全部未外发。`,
    };
  }
  if (view.breaker.tripped) {
    return {
      type: 'error',
      message: '通道熔断中',
      description:
        `连续失败 ${view.breaker.consecutiveFailures}/${view.breaker.threshold}，`
        + `剩余冷却 ${formatCooldown(view.breaker.cooldownRemainingMs)}；`
        + '扫描会持续跳过，直到冷却结束的半开试探成功。',
    };
  }
  // 半开恢复：服务端已把失败计数清零且留有失败/成功时间戳（前端不做额外判定）
  if (
    view.breaker.lastFailureAt !== null
    && view.breaker.lastSuccessAt !== null
    && view.breaker.consecutiveFailures === 0
  ) {
    return {
      type: 'success',
      message: '投递已恢复：服务端失败计数已清零',
      description: `最近一次成功 ${view.breaker.lastSuccessAt}；此前最后失败 ${view.breaker.lastFailureAt}。`,
    };
  }
  if (view.mode === 'off') {
    return {
      type: 'info',
      message: '投递出口关闭（默认 off）',
      description: 'ANCHOR_ALERT_DELIVERY 未开启：扫描只写事件总线与留痕台账，不外发任何通知。',
    };
  }
  return {
    type: 'success',
    message: '投递正常',
    description: `本轮投放 ${view.attempted} 条：成功 ${view.delivered}、去重 ${view.deduped}、失败 ${view.failed}。`,
  };
}

const LEDGER_KIND_LABEL: Record<AnchorAlertLedgerRow['kind'], string> = {
  SLA_OVERDUE: 'SLA 超期',
  P0_BACKLOG: 'P0 积压',
};
const LEDGER_STATUS_COLOR: Record<AnchorAlertLedgerStatus, string> = {
  OPEN: 'gold',
  ACKED: 'processing',
  ESCALATED: 'red',
  RESOLVED: 'default',
};
const LEDGER_STATUS_LABEL: Record<AnchorAlertLedgerStatus, string> = {
  OPEN: '待处置',
  ACKED: '已确认',
  ESCALATED: '已升级',
  RESOLVED: '已关闭',
};

const PRIORITY_COLOR: Record<AnchorPriority, string> = { P0: 'red', P1: 'orange', P2: 'blue' };
const STATUS_COLOR: Record<AnchorStatus, string> = {
  OPEN: 'gold',
  CLAIMED: 'processing',
  REVIEWED: 'purple',
  CLOSED: 'default',
};
const STATUS_LABEL: Record<AnchorStatus, string> = {
  OPEN: '待认领',
  CLAIMED: '复核中',
  REVIEWED: '待关闭',
  CLOSED: '已关闭',
};
const OUTCOME_OPTIONS: { value: AnchorOutcome; label: string }[] = [
  { value: 'ACCEPTED', label: '缺口确认（需补证据）' },
  { value: 'REMEDIATED', label: '已补证据' },
  { value: 'ESCALATED', label: '升级处理' },
  { value: 'WAIVED', label: '确认豁免' },
];
const CLOSE_REASON_OPTIONS: { value: AnchorCloseReason; label: string }[] = [
  { value: 'REMEDIATED', label: '已补证据关闭' },
  { value: 'ESCALATED', label: '升级后关闭' },
  { value: 'DUPLICATE', label: '重复缺口清理' },
  { value: 'SUPERSEDED', label: '被新缺口替代' },
  { value: 'WAIVED', label: '豁免关闭' },
];

/** 时间展示：只做格式化，不做口径计算 */
function formatTime(value: string | null): string {
  if (!value) return '-';
  const ts = Date.parse(value);
  if (!Number.isFinite(ts)) return value;
  return new Date(ts).toLocaleString('zh-CN', { hour12: false });
}

/** 指标卡：未关闭积压 = open + claimed + reviewed（三桶之和，服务端已分桶） */
interface MetricCardData {
  priority: AnchorPriority | 'ALL';
  backlog: number;
  slaOverdue: number;
  medianAgeHours: number | null;
}

/** 科室维度行（由服务端 dept 视图聚合后按科室摊平，前端只求和服务端桶值，不重算滞留） */
interface DeptRowData {
  department: string;
  backlog: number;
  byPriority: Record<AnchorPriority, number>;
  medianAgeHours: number | null;
}

function buildDeptRows(
  metrics: { department: string; priority: AnchorPriority | 'ALL'; openCount: number; claimedCount: number; reviewedCount: number; medianAgeHours: number | null }[],
): DeptRowData[] {
  const byDept = new Map<string, DeptRowData>();
  for (const row of metrics) {
    const current = byDept.get(row.department) ?? {
      department: row.department,
      backlog: 0,
      byPriority: { P0: 0, P1: 0, P2: 0 },
      medianAgeHours: null,
    };
    const backlog = row.openCount + row.claimedCount + row.reviewedCount;
    if (row.priority === 'ALL') {
      current.backlog = backlog;
      current.medianAgeHours = row.medianAgeHours;
    } else {
      current.byPriority[row.priority] = backlog;
    }
    byDept.set(row.department, current);
  }
  return Array.from(byDept.values()).sort((a, b) => b.backlog - a.backlog || a.department.localeCompare(b.department));
}

/** 科室 SLA 超期：只做「服务端超期清单按科室过滤再计数」，不重新判超期 */
function slaCountsForDepartment(
  alerts: { slaOverdue: { department: string | null; priority: AnchorPriority }[] } | null,
  department: string,
): Record<AnchorPriority, number> | undefined {
  if (!alerts || department === '') return undefined;
  const counts: Record<AnchorPriority, number> = { P0: 0, P1: 0, P2: 0 };
  for (const entry of alerts.slaOverdue) {
    if (entry.department === department) counts[entry.priority] += 1;
  }
  return counts;
}

function buildMetricCards(
  metrics: { priority: AnchorPriority | 'ALL'; openCount: number; claimedCount: number; reviewedCount: number; medianAgeHours: number | null }[],
  slaByPriority: Record<AnchorPriority, number> | undefined,
  slaTotal: number | undefined,
): MetricCardData[] {
  return metrics.map((row) => {
    const backlog = row.openCount + row.claimedCount + row.reviewedCount;
    const slaOverdue = row.priority === 'ALL' ? (slaTotal ?? 0) : (slaByPriority?.[row.priority] ?? 0);
    return { priority: row.priority, backlog, slaOverdue, medianAgeHours: row.medianAgeHours };
  });
}

export default function AnchorReviewBoard() {
  const board = useAnchorReviewBoard();
  const [messageApi, contextHolder] = message.useMessage();
  const [reviewTarget, setReviewTarget] = useState<AnchorQueueItem | null>(null);
  const [closeTarget, setCloseTarget] = useState<AnchorQueueItem | null>(null);
  const [reviewForm] = Form.useForm<{ outcome: AnchorOutcome; note: string }>();
  const [closeForm] = Form.useForm<{ closeReason: AnchorCloseReason; note?: string }>();

  const { rows, filters, alerts, metrics, live, deliveryHealth, deptMetrics, ledger, ledgerTotal, ledgerUnavailable, lastDelivery, scanAlertReceivedAt, loading, refreshing, error, pendingAction, sla } = board;

  /** SLA 超期 id 集合：标记由服务端告警快照给出，前端不重算 */
  const overdueIds = useMemo(
    () => new Set((alerts?.slaOverdue ?? []).map((entry) => entry.id)),
    [alerts],
  );

  /** 科室下钻：选定科室后指标卡改用科室视图该科室的行（口径仍来自服务端视图） */
  const scopedMetrics = useMemo(() => {
    const dept = filters.department.trim();
    if (dept === '') return metrics;
    const scoped = deptMetrics.filter((row) => row.department === dept);
    return scoped.length === 0 ? [] : scoped;
  }, [metrics, deptMetrics, filters.department]);

  const cards = useMemo(() => {
    const deptSla = slaCountsForDepartment(alerts, filters.department.trim());
    const slaByPriority = deptSla ?? alerts?.slaOverdueByPriority;
    const slaTotal = deptSla
      ? deptSla.P0 + deptSla.P1 + deptSla.P2
      : alerts?.slaOverdue.length;
    return buildMetricCards(scopedMetrics, slaByPriority, slaTotal);
  }, [scopedMetrics, alerts, filters.department]);

  const deptRows = useMemo(() => buildDeptRows(deptMetrics), [deptMetrics]);
  const cardScopeLabel = filters.department.trim() === '' ? '' : `${filters.department.trim()} · `;

  const notifyResult = useCallback(
    (result: { ok: boolean; message?: string; conflict?: boolean }, successText: string) => {
      if (result.ok) {
        void messageApi.success(successText);
        return;
      }
      if (result.conflict) {
        void messageApi.warning('该条目已被他人处理（版本冲突），已刷新，请重试');
        return;
      }
      void messageApi.error(result.message ?? '操作失败，请稍后重试');
    },
    [messageApi],
  );

  const handleClaim = useCallback(
    async (item: AnchorQueueItem) => {
      notifyResult(await board.claim(item), '已认领，开始复核');
    },
    [board, notifyResult],
  );

  const handleRelease = useCallback(
    async (item: AnchorQueueItem) => {
      notifyResult(await board.release(item), '已释放回待认领');
    },
    [board, notifyResult],
  );

  const handleReopen = useCallback(
    async (item: AnchorQueueItem) => {
      notifyResult(await board.reopen(item, '复核结论需重新评估'), '已重开为待认领');
    },
    [board, notifyResult],
  );

  const submitReview = useCallback(async () => {
    if (!reviewTarget) return;
    const values = await reviewForm.validateFields();
    const result = await board.review(reviewTarget, values.outcome, values.note.trim());
    notifyResult(result, '复核结论已提交');
    if (result.ok) {
      setReviewTarget(null);
      reviewForm.resetFields();
    }
  }, [board, notifyResult, reviewForm, reviewTarget]);

  const submitClose = useCallback(async () => {
    if (!closeTarget) return;
    const values = await closeForm.validateFields();
    const result = await board.close(closeTarget, values.closeReason, values.note?.trim() || undefined);
    notifyResult(result, '条目已关闭');
    if (result.ok) {
      setCloseTarget(null);
      closeForm.resetFields();
    }
  }, [board, closeForm, closeTarget, notifyResult]);

  const handleClaimNext = useCallback(async () => {
    notifyResult(await board.claimNext(5), '已按 backlog 顺序取件 5 条');
  }, [board, notifyResult]);

  const handleScanAlerts = useCallback(async () => {
    const result = await board.scanAlerts();
    notifyResult(result, '告警扫描完成（事件已入总线；通知开关默认关闭）');
  }, [board, notifyResult]);

  const LEDGER_ACTION_LABEL: Record<AnchorAlertAction, string> = {
    ACK: '确认',
    ESCALATE: '升级',
    RESOLVE: '关闭',
  };

  const handleLedgerAction = useCallback(
    async (row: AnchorAlertLedgerRow, action: AnchorAlertAction) => {
      notifyResult(
        await board.actOnLedger(row, action),
        `台账已${LEDGER_ACTION_LABEL[action]}：${LEDGER_KIND_LABEL[row.kind]} · ${row.priority} · ${row.department}`,
      );
    },
    [board, notifyResult],
  );

  const columns: ColumnsType<AnchorQueueItem> = [
    {
      title: '优先级',
      dataIndex: 'priority',
      width: 92,
      render: (priority: AnchorPriority) => <Tag color={PRIORITY_COLOR[priority]}>{priority}</Tag>,
    },
    {
      title: '状态',
      dataIndex: 'status',
      width: 108,
      render: (status: AnchorStatus, row) => (
        <Space size={4} wrap>
          <Tag color={STATUS_COLOR[status]}>{STATUS_LABEL[status]}</Tag>
          {overdueIds.has(row.id) ? <Tag color="volcano">SLA 超期</Tag> : null}
        </Space>
      ),
    },
    {
      title: '责任科室',
      dataIndex: 'department',
      width: 140,
      render: (department: string | null) => department ?? <Text type="secondary">全院</Text>,
    },
    {
      title: '缺口原因码',
      dataIndex: 'reasonCodes',
      render: (codes: string[]) => (
        <Space size={4} wrap>
          {codes.length === 0 ? <Text type="secondary">-</Text> : codes.map((code) => <Tag key={code}>{code}</Tag>)}
        </Space>
      ),
    },
    {
      title: '命中次数',
      dataIndex: 'occurrenceCount',
      width: 92,
      align: 'right',
    },
    {
      title: '首次出现',
      dataIndex: 'firstSeenAt',
      width: 176,
      render: (value: string) => formatTime(value),
    },
    {
      title: '指纹',
      dataIndex: 'fingerprint',
      width: 140,
      render: (fingerprint: string) => (
        <Tooltip title={fingerprint}>
          <Text code>{fingerprint}</Text>
        </Tooltip>
      ),
    },
    {
      title: '版本',
      dataIndex: 'version',
      width: 68,
      align: 'right',
    },
    {
      title: '操作',
      key: 'actions',
      width: 200,
      render: (_: unknown, row) => {
        const busy = pendingAction !== null;
        return (
          <Space size={4} wrap>
            {row.status === 'OPEN' ? (
              <Button
                size="small"
                type="primary"
                disabled={busy}
                loading={pendingAction === `claim:${row.id}`}
                onClick={() => void handleClaim(row)}
              >
                认领
              </Button>
            ) : null}
            {row.status === 'CLAIMED' ? (
              <>
                <Button size="small" disabled={busy} loading={pendingAction === `release:${row.id}`} onClick={() => void handleRelease(row)}>
                  释放
                </Button>
                <Button
                  size="small"
                  type="primary"
                  disabled={busy}
                  onClick={() => {
                    setReviewTarget(row);
                    reviewForm.setFieldsValue({ outcome: 'ACCEPTED', note: '' });
                  }}
                >
                  复核
                </Button>
              </>
            ) : null}
            {row.status === 'REVIEWED' ? (
              <>
                <Button size="small" disabled={busy} onClick={() => void handleReopen(row)}>
                  重开
                </Button>
                <Button
                  size="small"
                  type="primary"
                  disabled={busy}
                  onClick={() => {
                    setCloseTarget(row);
                    closeForm.setFieldsValue({ closeReason: 'REMEDIATED', note: '' });
                  }}
                >
                  关闭
                </Button>
              </>
            ) : null}
            {row.status === 'CLOSED' ? <Text type="secondary">已封闭</Text> : null}
          </Space>
        );
      },
    },
  ];

  const ledgerColumns: ColumnsType<AnchorAlertLedgerRow> = [
    {
      title: '窗口',
      dataIndex: 'windowStart',
      width: 200,
      render: (value: string, row) => (
        <Space direction="vertical" size={0}>
          <Text>{formatTime(value)}</Text>
          <Text type="secondary">{row.windowHours}h 去重窗口</Text>
        </Space>
      ),
    },
    {
      title: '类型',
      dataIndex: 'kind',
      width: 110,
      render: (kind: AnchorAlertLedgerRow['kind']) => <Tag>{LEDGER_KIND_LABEL[kind]}</Tag>,
    },
    {
      title: '优先级',
      dataIndex: 'priority',
      width: 88,
      render: (priority: AnchorAlertLedgerRow['priority']) =>
        priority === 'ALL' ? <Tag>ALL</Tag> : <Tag color={PRIORITY_COLOR[priority]}>{priority}</Tag>,
    },
    { title: '科室', dataIndex: 'department', width: 140 },
    {
      title: '窗口内峰值',
      dataIndex: 'triggerCount',
      width: 110,
      align: 'right',
      render: (value: number) => <Text strong>{value}</Text>,
    },
    { title: '探测次数', dataIndex: 'detections', width: 100, align: 'right' },
    {
      title: '状态',
      dataIndex: 'status',
      width: 140,
      render: (status: AnchorAlertLedgerStatus, row) => (
        <Space direction="vertical" size={0}>
          <Tag color={LEDGER_STATUS_COLOR[status]}>{LEDGER_STATUS_LABEL[status]}</Tag>
          {row.escalationLevel > 0 ? <Text type="secondary">升级 L{row.escalationLevel}</Text> : null}
        </Space>
      ),
    },
    {
      title: '最近探测',
      dataIndex: 'lastDetectedAt',
      width: 170,
      render: (value: string) => formatTime(value),
    },
    {
      title: '处置',
      key: 'ledgerActions',
      width: 200,
      render: (_: unknown, row) => {
        const busy = pendingAction !== null;
        if (row.status === 'RESOLVED') return <Text type="secondary">已关闭（下一窗口重扫可重开）</Text>;
        return (
          <Space size={4} wrap>
            {row.status !== 'ACKED' ? (
              <Button
                size="small"
                disabled={busy}
                loading={pendingAction === `ledger:ACK:${row.id}`}
                onClick={() => void handleLedgerAction(row, 'ACK')}
              >
                确认
              </Button>
            ) : null}
            <Button
              size="small"
              danger
              disabled={busy}
              loading={pendingAction === `ledger:ESCALATE:${row.id}`}
              onClick={() => void handleLedgerAction(row, 'ESCALATE')}
            >
              升级
            </Button>
            <Button
              size="small"
              type="primary"
              disabled={busy}
              loading={pendingAction === `ledger:RESOLVE:${row.id}`}
              onClick={() => void handleLedgerAction(row, 'RESOLVE')}
            >
              关闭
            </Button>
          </Space>
        );
      },
    },
  ];

  return (
    <div style={{ background: VI.bg, minHeight: '100vh', padding: 24 }}>
      {contextHolder}
      <div style={{ maxWidth: 1440, margin: '0 auto' }}>
        <Row justify="space-between" align="middle" style={{ marginBottom: 16 }}>
          <Col>
            <Title level={3} style={{ color: VI.deep, margin: 0 }}>
              证据锚定缺口复核看板
            </Title>
            <Text type="secondary">
              口径唯一来源为服务端；SLA 阈值 P0 24h / P1 72h / P2 168h；告警只写事件总线，通知默认不外发。
            </Text>
          </Col>
          <Col>
            <Space wrap>
              <Button onClick={board.refresh} loading={refreshing}>
                刷新
              </Button>
              <Button disabled={pendingAction !== null} loading={pendingAction === 'claim-next'} onClick={() => void handleClaimNext()}>
                批量取件 5 条
              </Button>
              <Button disabled={pendingAction !== null} loading={pendingAction === 'scan-alerts'} onClick={() => void handleScanAlerts()}>
                扫描 SLA / P0 告警
              </Button>
            </Space>
          </Col>
        </Row>

        {error ? (
          <Alert
            type="error"
            showIcon
            style={{ marginBottom: 16 }}
            message="看板数据加载失败"
            description={error}
            action={
              <Button size="small" onClick={board.refresh}>
                重试
              </Button>
            }
          />
        ) : null}

        {loading ? (
          <Card>
            <Skeleton active paragraph={{ rows: 6 }} />
          </Card>
        ) : (
          <>
            {live.available === false || live.view === null ? (
              <Card style={{ marginBottom: 16 }}>
                <Alert
                  type="warning"
                  showIcon
                  message="实时指标暂不可用"
                  description={live.reason ? `服务端原因：${live.reason}` : '服务端未返回实时指标视图'}
                />
              </Card>
            ) : (
              <Row gutter={16} style={{ marginBottom: 16 }}>
                {(cards.length === 0
                  ? (['P0', 'P1', 'P2', 'ALL'] as const).map((priority) => ({ priority, backlog: 0, slaOverdue: 0, medianAgeHours: null }))
                  : cards
                ).map((card) => (
                  <Col key={card.priority} xs={12} md={6}>
                    <Card>
                      <Statistic
                        title={`${cardScopeLabel}${card.priority === 'ALL' ? '合计' : card.priority} · 未关闭积压`}
                        value={card.backlog}
                        valueStyle={{ color: card.priority === 'P0' && card.backlog > 0 ? '#cf1322' : VI.mid }}
                      />
                      <Space size={16} style={{ marginTop: 8 }}>
                        {alerts !== null ? (
                          <Text type={card.slaOverdue > 0 ? 'danger' : 'secondary'}>SLA 超期 {card.slaOverdue}</Text>
                        ) : null}
                        <Text type="secondary">滞留中位数 {card.medianAgeHours === null ? '-' : `${card.medianAgeHours}h`}</Text>
                      </Space>
                      <Text type="secondary" style={{ marginTop: 8, display: 'block' }}>
                        阈值见 SLA 快照：P0 {sla.thresholds.P0}h / P1 {sla.thresholds.P1}h / P2 {sla.thresholds.P2}h（服务端下发）
                      </Text>
                    </Card>
                  </Col>
                ))}
              </Row>
            )}

            <Card style={{ marginBottom: 16 }} title="SLA 快照（超期 / P0 积压 · 服务端返回 · 前端不重算）">
              <Space direction="vertical" size={10} style={{ width: '100%' }}>
                <Text type="secondary">
                  SLA 阈值（服务端下发）：{slaThresholdsText(sla.thresholds)}
                </Text>
                {sla.available === false || sla.snapshot === null ? (
                  <Alert
                    type="warning"
                    showIcon
                    message="SLA 快照暂不可用"
                    description={sla.reason ? `服务端原因：${sla.reason}` : '服务端未返回 SLA 快照'}
                  />
                ) : (
                  <>
                    <Space size={24} wrap>
                      <Text>
                        未关闭积压：<Text strong>{sla.snapshot.backlog}</Text> 条（其中 P0 <Text strong>{sla.snapshot.p0Backlog}</Text> 条）
                      </Text>
                      <Text>
                        SLA 超期：P0 <Text strong>{sla.snapshot.slaOverdueByPriority.P0}</Text>
                        {' / P1 '}{sla.snapshot.slaOverdueByPriority.P1}
                        {' / P2 '}{sla.snapshot.slaOverdueByPriority.P2}
                        （共 <Text strong>{sla.snapshot.slaOverdue.length}</Text> 条）
                      </Text>
                    </Space>
                    {sla.snapshot.slaOverdue.length > 0 ? (
                      <Space size={8} wrap>
                        {sla.snapshot.slaOverdue.map((entry) => (
                          <Tag key={entry.id} color={PRIORITY_COLOR[entry.priority]}>
                            {entry.priority} · {entry.department ?? '全院'} · 超期 {entry.overdueHours}h
                          </Tag>
                        ))}
                      </Space>
                    ) : (
                      <Text type="secondary">当前无 SLA 超期条目</Text>
                    )}
                  </>
                )}
              </Space>
            </Card>

            <Card
              style={{ marginBottom: 16 }}
              title="科室维度（科室 × 四桶 × 滞留）"
              extra={
                <Text type="secondary">
                  口径来自服务端 dept 视图；点击科室即下钻（同时作为队列科室筛选）
                </Text>
              }
            >
              <Table<DeptRowData>
                rowKey="department"
                size="small"
                columns={[
                  { title: '责任科室', dataIndex: 'department', width: 180 },
                  { title: '未关闭积压', dataIndex: 'backlog', width: 120, align: 'right' },
                  {
                    title: 'P0',
                    dataIndex: 'byPriority',
                    width: 80,
                    align: 'right',
                    render: (value: Record<AnchorPriority, number>) => (
                      <Text type={value.P0 > 0 ? 'danger' : 'secondary'}>{value.P0}</Text>
                    ),
                  },
                  { title: 'P1', dataIndex: 'byPriority', width: 80, align: 'right', render: (value: Record<AnchorPriority, number>) => value.P1 },
                  { title: 'P2', dataIndex: 'byPriority', width: 80, align: 'right', render: (value: Record<AnchorPriority, number>) => value.P2 },
                  {
                    title: '滞留中位数',
                    dataIndex: 'medianAgeHours',
                    width: 130,
                    align: 'right',
                    render: (value: number | null) => (value === null ? '-' : `${value}h`),
                  },
                  {
                    title: '下钻',
                    key: 'drilldown',
                    width: 96,
                    render: (_: unknown, row: DeptRowData) => (
                      <Button size="small" type="link" onClick={() => board.setFilters({ department: row.department })}>
                        查看该科室
                      </Button>
                    ),
                  },
                ]}
                dataSource={deptRows}
                pagination={false}
                scroll={{ x: 860, y: 240 }}
                locale={{
                  emptyText: <Empty description="暂无科室维度数据：队列尚无带科室归属的缺口" image={Empty.PRESENTED_IMAGE_SIMPLE} />,
                }}
              />
            </Card>

            <Card
              style={{ marginBottom: 16 }}
              title="告警投递出口可观测（服务端返回 · 前端不重算）"
              extra={
                <Text type="secondary">
                  {scanAlertReceivedAt === null
                    ? '尚未扫描'
                    : `最近一次扫描接收于 ${formatTime(scanAlertReceivedAt)}`}
                </Text>
              }
            >
              {lastDelivery === null ? (
                <Text type="secondary">
                  尚未执行扫描：点击「扫描 SLA / P0 告警」后，这里展示 `/alerts/scan` 返回的投递模式、熔断状态、剩余冷却与脱敏后的最近一次请求。
                </Text>
              ) : (
                <Space direction="vertical" size={10} style={{ width: '100%' }}>
                  <Alert
                    type={deliveryBanner(lastDelivery).type}
                    showIcon
                    message={deliveryBanner(lastDelivery).message}
                    description={deliveryBanner(lastDelivery).description}
                  />
                  <Space size={24} wrap>
                    <Text>
                      投递模式：<Text strong>{DELIVERY_MODE_LABEL[lastDelivery.mode]}</Text>
                    </Text>
                    <Text>
                      渠道：<Text code>{lastDelivery.channel}</Text>
                    </Text>
                    <Text>
                      投放 {lastDelivery.attempted} / 成功 {lastDelivery.delivered} / 去重 {lastDelivery.deduped} / 失败 {lastDelivery.failed}
                    </Text>
                    <Text>
                      熔断：{lastDelivery.breaker.tripped
                        ? `已跳闸（${lastDelivery.breaker.consecutiveFailures}/${lastDelivery.breaker.threshold}）`
                        : `未跳闸（连续失败 ${lastDelivery.breaker.consecutiveFailures}/${lastDelivery.breaker.threshold}）`}
                    </Text>
                    <Text>剩余冷却（服务端返回）：{formatCooldown(lastDelivery.breaker.cooldownRemainingMs)}</Text>
                    <Text>一次性熔断告警：{lastDelivery.breakerAlerted ? '本次已发出（同一跳闸仅一次）' : '未发出'}</Text>
                    <Text>因熔断跳过：{lastDelivery.skippedByBreaker} 条</Text>
                  </Space>
                  <Text type="secondary">
                    最近一次投递（脱敏）：
                    {lastDelivery.transport === null
                      ? '未触达出口（本轮无 HTTP 请求）'
                      : lastDelivery.transport.lastRequest === null
                        ? `尚未发起请求（累计 ${lastDelivery.transport.calls} 次）`
                        : `${lastDelivery.transport.lastRequest.url} · ${lastDelivery.transport.lastRequest.bodyBytes}B · ${formatTime(lastDelivery.transport.lastRequest.at)}（累计 ${lastDelivery.transport.calls} 次）`}
                  </Text>
                </Space>
              )}
            </Card>

            <Card
              style={{ marginBottom: 16 }}
              title="值班健康度（近窗聚合 · 服务端返回 · 前端不重算）"
              extra={
                <Text type="secondary">
                  {deliveryHealth === null
                    ? '投递健康度不可用'
                    : deliveryHealth.window === null
                      ? '暂无可信近窗数据'
                      : `最近扫描 ${formatTime(deliveryHealth.window.lastScanAt ?? '')} · 窗口 ${deliveryHealth.window.scans}/${deliveryHealth.window.windowSize} 轮`}
                </Text>
              }
            >
              {deliveryHealth === null ? (
                <Alert
                  type="warning"
                  showIcon
                  message="投递健康度暂不可用"
                  description="服务端未返回投递健康度视图；本区块不补零、不推算，请先执行一次「扫描 SLA / P0 告警」。"
                />
              ) : deliveryHealth.available === false || deliveryHealth.window === null ? (
                <Alert
                  type="info"
                  showIcon
                  message="进程启动后尚未执行 /alerts/scan，暂无可信近窗数据"
                  description="聚合端点内 delivery 段为 B 态（available=false，reason=no-scans-yet，window=null）：本区块不展示任何计数，不补 0%/100%；扫描一次后本区块自动可用。"
                />
              ) : (
                <Space direction="vertical" size={10} style={{ width: '100%' }}>
                  <Alert
                    type={deliveryHealth.breaker.tripped ? 'error' : 'success'}
                    showIcon
                    message={deliveryHealth.breaker.tripped
                      ? `通道熔断中：连续失败 ${deliveryHealth.breaker.consecutiveFailures}/${deliveryHealth.breaker.threshold}，剩余冷却 ${formatCooldown(deliveryHealth.breaker.cooldownRemainingMs)}`
                      : `通道正常：连续失败 ${deliveryHealth.breaker.consecutiveFailures}/${deliveryHealth.breaker.threshold}，未跳闸`}
                    description={`近 ${deliveryHealth.window.scans} 轮：投放 ${deliveryHealth.window.attempted} / 成功 ${deliveryHealth.window.delivered} / 去重 ${deliveryHealth.window.deduped} / 失败 ${deliveryHealth.window.failed} / 因熔断跳过 ${deliveryHealth.window.skippedByBreaker}`}
                  />
                  <Space size={24} wrap>
                    <Text>
                      当前模式：<Text strong>{deliveryHealth.mode === null ? '-' : DELIVERY_MODE_LABEL[deliveryHealth.mode]}</Text>
                    </Text>
                    <Text>
                      近窗成功率：{deliveryHealth.window.successRate === null
                        ? <Text type="secondary">本轮无投放尝试（服务端返回 null，不补百分比）</Text>
                        : <Text strong>{formatRate(deliveryHealth.window.successRate)}</Text>}
                    </Text>
                    <Text>
                      跳闸：<Text strong>{deliveryHealth.window.tripEvents}</Text> 次 / 一次性告警发出 <Text strong>{deliveryHealth.window.breakerAlerted}</Text> 次
                      <Text type="secondary">（同一跳闸只发一次告警）</Text>
                    </Text>
                    <Text>降级轮数：{deliveryHealth.window.degradedScans} 轮（回落 off：出口未就绪 {deliveryHealth.window.fallbackTargetNotReady} / 熔断打开 {deliveryHealth.window.fallbackCircuitOpen}）</Text>
                    <Text>
                      最近成功：{deliveryHealth.breaker.lastSuccessAt === null ? '尚未成功' : formatTime(deliveryHealth.breaker.lastSuccessAt)}
                    </Text>
                    <Text>
                      最近失败：{deliveryHealth.breaker.lastFailureAt === null ? '无' : formatTime(deliveryHealth.breaker.lastFailureAt)}
                    </Text>
                  </Space>
                  <Text type="secondary">
                    口径：熔断态与冷却剩余取服务端熔断器快照；成功率/跳闸/降级均为服务端按轮求和与求比（attempted=0 时返回 null），前端只展示、不重算；进程重启后计数清零（内存态），不做持久化。
                  </Text>
                </Space>
              )}
            </Card>

            <Card
              style={{ marginBottom: 16 }}
              title="告警留痕台账（独立表 · 幂等窗口 · 不写审计链）"
              extra={
                <Text type="secondary">
                  同窗口重复扫描只累加探测次数，不新增行；审计链挂钩待「seq1647 备份授权」拍板后接入
                </Text>
              }
            >
              {ledgerUnavailable ? (
                <Alert
                  type="warning"
                  showIcon
                  message="台账表未迁移，告警扫描不会留痕"
                  description="请先执行 deploy/postgres/init/390-anchor-alert-ledger.sql，再重新扫描告警。"
                />
              ) : (
                <Table<AnchorAlertLedgerRow>
                  rowKey="id"
                  size="small"
                  loading={refreshing}
                  columns={ledgerColumns}
                  dataSource={ledger ?? []}
                  pagination={false}
                  scroll={{ x: 1180, y: 260 }}
                  locale={{
                    emptyText: (
                      <Empty
                        description={
                          ledgerTotal > 0
                            ? '台账已按 20 条上限展示，请用扫描口径复核更多历史'
                            : '暂无留痕：执行一次「扫描 SLA / P0 告警」后，本窗口的命中会落到台账'
                        }
                        image={Empty.PRESENTED_IMAGE_SIMPLE}
                      />
                    ),
                  }}
                />
              )}
            </Card>

            <Card style={{ marginBottom: 16 }}>
              <Space wrap size={12}>
                <Select
                  allowClear
                  placeholder="状态"
                  style={{ width: 132 }}                  value={filters.status}
                  onChange={(value?: AnchorStatus) => board.setFilters({ status: value })}
                  options={(['OPEN', 'CLAIMED', 'REVIEWED', 'CLOSED'] as AnchorStatus[]).map((status) => ({
                    value: status,
                    label: STATUS_LABEL[status],
                  }))}
                />
                <Select
                  allowClear
                  placeholder="优先级"
                  style={{ width: 120 }}
                  value={filters.priority}
                  onChange={(value?: AnchorPriority) => board.setFilters({ priority: value })}
                  options={(['P0', 'P1', 'P2'] as AnchorPriority[]).map((priority) => ({ value: priority, label: priority }))}
                />
                <Input
                  allowClear
                  placeholder="责任科室（精确匹配）"
                  style={{ width: 200 }}
                  value={filters.department}
                  onChange={(event) => board.setFilters({ department: event.target.value })}
                />
                <Space size={4}>
                  <Switch checked={filters.slaOverdue} onChange={(checked) => board.setFilters({ slaOverdue: checked })} />
                  <Text>只看 SLA 超期</Text>
                </Space>
                <Select
                  style={{ width: 150 }}
                  value={filters.sort}
                  onChange={(value: 'backlog' | 'recent') => board.setFilters({ sort: value })}
                  options={[
                    { value: 'backlog', label: '积压优先（P0 先）' },
                    { value: 'recent', label: '最近命中优先' },
                  ]}
                />
                <Button
                  onClick={() =>
                    board.setFilters({ status: undefined, priority: undefined, department: '', slaOverdue: false, sort: 'backlog' })
                  }
                >
                  重置筛选
                </Button>
              </Space>
            </Card>

            <Table<AnchorQueueItem>
              rowKey="id"
              size="middle"
              loading={refreshing}
              columns={columns}
              dataSource={rows}
              scroll={{ x: 1180 }}
              locale={{
                emptyText: (
                  <Empty
                    description={
                      filters.status || filters.priority || filters.department || filters.slaOverdue
                        ? '当前筛选条件下没有缺口条目，可重置筛选查看全院待办'
                        : '暂无待复核缺口：证据命中正常，或缺口尚未入队'
                    }
                  />
                ),
              }}
              pagination={{
                current: board.page,
                pageSize: board.pageSize,
                total: board.total,
                showSizeChanger: true,
                pageSizeOptions: ['10', '20', '50', '100'],
                showTotal: (total, range) => `第 ${range[0]}-${range[1]} 条 / 共 ${total} 条`,
                onChange: (page, pageSize) => {
                  if (pageSize !== board.pageSize) board.setPageSize(pageSize);
                  else board.setPage(page);
                },
              }}
            />
          </>
        )}
      </div>

      <Modal
        open={reviewTarget !== null}
        title={`提交复核结论${reviewTarget ? `：${reviewTarget.priority} · ${reviewTarget.department ?? '全院'}` : ''}`}
        okText="提交复核"
        cancelText="取消"
        confirmLoading={pendingAction !== null}
        onOk={() => void submitReview()}
        onCancel={() => {
          setReviewTarget(null);
          reviewForm.resetFields();
        }}
        destroyOnClose
      >
        <Form form={reviewForm} layout="vertical" preserve={false}>
          <Form.Item name="outcome" label="复核结论" rules={[{ required: true, message: '请选择复核结论' }]}>
            <Select options={OUTCOME_OPTIONS} />
          </Form.Item>
          <Form.Item
            name="note"
            label="复核说明"
            rules={[
              { required: true, whitespace: true, message: '复核说明必填（用于审计追溯）' },
              { max: 2000, message: '不超过 2000 字' },
            ]}
          >
            <Input.TextArea rows={4} placeholder="写明证据补充情况、责任人与结论依据" />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        open={closeTarget !== null}
        title={`关闭条目${closeTarget ? `：${closeTarget.priority} · ${closeTarget.department ?? '全院'}` : ''}`}
        okText="确认关闭"
        cancelText="取消"
        confirmLoading={pendingAction !== null}
        onOk={() => void submitClose()}
        onCancel={() => {
          setCloseTarget(null);
          closeForm.resetFields();
        }}
        destroyOnClose
      >
        <Form form={closeForm} layout="vertical" preserve={false}>
          <Form.Item name="closeReason" label="关闭原因" rules={[{ required: true, message: '请选择关闭原因' }]}>
            <Select options={CLOSE_REASON_OPTIONS} />
          </Form.Item>
          <Form.Item name="note" label="关闭备注（可选）" rules={[{ max: 2000, message: '不超过 2000 字' }]}>
            <Input.TextArea rows={3} placeholder="补充关闭依据或后续跟进计划" />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
