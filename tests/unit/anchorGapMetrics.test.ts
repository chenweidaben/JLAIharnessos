/**
 * S10 C3 看板指标口径单测（纯函数，无 IO）
 */
import { describe, expect, it } from 'bun:test';

import {
  aggregateGapMetrics,
  aggregateGapMetricsByDepartment,
  buildDashboardCards,
  type GapDeptMetricInputRow,
  type GapMetricInputRow,
  HOSPITAL_SCOPE_DEPARTMENT,
  medianOfSorted,
  METRIC_PRIORITIES,
  metricRowKey,
  parseInstant,
  round2,
  SLA_HOURS,
} from '../../src/bff/agents/anchorGapMetrics.js';

const NOW = new Date('2026-12-12T10:00:00.000Z');

function row(
  priority: 'P0' | 'P1' | 'P2',
  status: 'OPEN' | 'CLAIMED' | 'REVIEWED' | 'CLOSED',
  hoursAgo: number,
  occurrenceCount = 1,
): GapMetricInputRow {
  return {
    priority,
    status,
    firstSeenAt: new Date(NOW.getTime() - hoursAgo * 3_600_000).toISOString(),
    occurrenceCount,
  };
}

describe('medianOfSorted：percentile_cont(0.5) 口径', () => {
  it('空集返回 null', () => {
    expect(medianOfSorted([])).toBeNull();
  });

  it('单元素返回自身', () => {
    expect(medianOfSorted([7])).toBe(7);
  });

  it('奇数个取中位', () => {
    expect(medianOfSorted([1, 2, 3])).toBe(2);
  });

  it('偶数个取中间两点线性插值', () => {
    expect(medianOfSorted([1, 2, 3, 4])).toBe(2.5);
  });

  it('保留两位小数由 round2 负责', () => {
    expect(round2(2.666)).toBe(2.67);
    expect(round2(null)).toBeNull();
  });
});

describe('parseInstant：坏数据不参与统计', () => {
  it('Date 与 ISO 串都能解析', () => {
    expect(parseInstant(NOW)).toBe(NOW.getTime());
    expect(parseInstant('2026-12-12T10:00:00.000Z')).toBe(NOW.getTime());
  });

  it('不可解析返回 null', () => {
    expect(parseInstant('not-a-date')).toBeNull();
  });
});

describe('aggregateGapMetrics：按 P0/P1/P2/ALL 分桶', () => {
  it('四个优先级桶恒定存在（空队列也是零值不缺席）', () => {
    const buckets = aggregateGapMetrics([], NOW);
    expect(buckets.map((b) => b.priority)).toEqual(['P0', 'P1', 'P2', 'ALL']);
    for (const bucket of buckets) {
      expect(bucket.openCount).toBe(0);
      expect(bucket.avgAgeHours).toBeNull();
      expect(bucket.medianAgeHours).toBeNull();
    }
  });

  it('计数按 status 分桶，occurrences 求和，ALL 为合计', () => {
    const buckets = aggregateGapMetrics(
      [row('P0', 'OPEN', 5, 3), row('P0', 'CLAIMED', 6, 1), row('P1', 'REVIEWED', 30, 2), row('P2', 'CLOSED', 50, 4)],
      NOW,
    );
    const byPriority = new Map(buckets.map((b) => [b.priority, b]));
    expect(byPriority.get('P0')!.openCount).toBe(1);
    expect(byPriority.get('P0')!.claimedCount).toBe(1);
    expect(byPriority.get('P0')!.occurrences).toBe(4);
    expect(byPriority.get('P1')!.reviewedCount).toBe(1);
    expect(byPriority.get('P2')!.closedCount).toBe(1);
    const all = byPriority.get('ALL')!;
    expect(all.openCount).toBe(1);
    expect(all.claimedCount).toBe(1);
    expect(all.reviewedCount).toBe(1);
    expect(all.closedCount).toBe(1);
    expect(all.occurrences).toBe(10);
  });

  it('滞留时长只统计未关闭条目（与 388 视图 FILTER status <> CLOSED 一致）', () => {
    const buckets = aggregateGapMetrics([row('P1', 'OPEN', 10), row('P1', 'CLOSED', 100)], NOW);
    const p1 = buckets.find((b) => b.priority === 'P1')!;
    expect(p1.avgAgeHours).toBe(10);
    expect(p1.medianAgeHours).toBe(10);
  });

  it('同一桶内多条目：平均与中位数分别计算', () => {
    const buckets = aggregateGapMetrics([row('P2', 'OPEN', 10), row('P2', 'OPEN', 20), row('P2', 'OPEN', 40)], NOW);
    const p2 = buckets.find((b) => b.priority === 'P2')!;
    expect(p2.avgAgeHours).toBe(23.33);
    expect(p2.medianAgeHours).toBe(20);
  });

  it('newCount 只数当日 0 点之后首次观测的条目', () => {
    const buckets = aggregateGapMetrics(
      [row('P0', 'OPEN', 0.5), row('P0', 'OPEN', 30)],
      NOW,
      Date.UTC(2026, 11, 12),
    );
    const p0 = buckets.find((b) => b.priority === 'P0')!;
    expect(p0.newCount).toBe(1);
  });

  it('firstSeenAt 在未来的脏数据按 0 小时计，不产生负时长', () => {
    const future = { ...row('P0', 'OPEN', 0), firstSeenAt: new Date(NOW.getTime() + 3_600_000).toISOString() };
    const buckets = aggregateGapMetrics([future], NOW);
    expect(buckets.find((b) => b.priority === 'P0')!.avgAgeHours).toBe(0);
  });

  it('S12-C1：滞留以 statusSince 起算，同批行新旧口径对比（重开不再高估）', () => {
    const reopened = { ...row('P1', 'OPEN', 200), statusSince: new Date(NOW.getTime() - 2 * 3_600_000).toISOString() };
    const legacy = row('P1', 'OPEN', 190);
    const buckets = aggregateGapMetrics([reopened, legacy], NOW);
    const p1 = buckets.find((b) => b.priority === 'P1')!;
    // 新口径：(2 + 190) / 2 = 96；旧口径：(200 + 190) / 2 = 195 → 中位 190
    expect(p1.avgAgeHours).toBe(96);
    expect(p1.medianAgeHours).toBe(96);
  });

  it('S12-C1：statusSince 缺失/非法时回退 firstSeenAt，与旧口径结果一致', () => {
    const missing = row('P2', 'CLAIMED', 48);
    const bad = { ...row('P2', 'CLAIMED', 48), statusSince: 'oops' };
    const buckets = aggregateGapMetrics([missing, bad], NOW);
    const p2 = buckets.find((b) => b.priority === 'P2')!;
    expect(p2.avgAgeHours).toBe(48);
    expect(p2.medianAgeHours).toBe(48);
  });

  it('S12-C1：CLOSED 条目即使有 statusSince 也不计入滞留', () => {
    const closed = { ...row('P0', 'CLOSED', 100), statusSince: new Date(NOW.getTime() - 1 * 3_600_000).toISOString() };
    const buckets = aggregateGapMetrics([closed], NOW);
    const p0 = buckets.find((b) => b.priority === 'P0')!;
    expect(p0.medianAgeHours).toBeNull();
    expect(p0.closedCount).toBe(1);
  });
});

describe('buildDashboardCards：看板卡片排序与告警', () => {
  it('固定输出 P0/P1/P2/ALL 四张卡片', () => {
    const cards = buildDashboardCards(aggregateGapMetrics([], NOW));
    expect(cards.map((c) => c.priority)).toEqual(['P0', 'P1', 'P2', 'ALL']);
  });

  it('backlog = open + claimed + reviewed，closed 不计入积压', () => {
    const cards = buildDashboardCards(aggregateGapMetrics([row('P1', 'OPEN', 1), row('P1', 'CLOSED', 2)], NOW));
    expect(cards.find((c) => c.priority === 'P1')!.backlog).toBe(1);
    expect(cards.find((c) => c.priority === 'ALL')!.backlog).toBe(1);
  });

  it('P0 中位滞留超过 24h 触发告警，P1/P2 阈值更高', () => {
    const cards = buildDashboardCards(
      aggregateGapMetrics([row('P0', 'OPEN', 30), row('P1', 'OPEN', 30), row('P2', 'OPEN', 30)], NOW),
    );
    const byPriority = new Map(cards.map((c) => [c.priority, c]));
    expect(byPriority.get('P0')!.slaBreach).toBe(true);
    expect(byPriority.get('P1')!.slaBreach).toBe(false);
    expect(byPriority.get('P2')!.slaBreach).toBe(false);
    expect(byPriority.get('ALL')!.slaBreach).toBe(false);
  });

  it('阈值口径与 SLA_HOURS 常量一致', () => {
    expect(SLA_HOURS).toEqual({ P0: 24, P1: 72, P2: 168, ALL: null });
  });

  it('缺桶时补零卡片，看板不因某优先级无数据而少卡', () => {
    const cards = buildDashboardCards([
      { ...aggregateGapMetrics([], NOW)[0], openCount: 3 },
    ]);
    expect(cards).toHaveLength(METRIC_PRIORITIES.length);
    expect(cards.filter((c) => c.priority !== 'P0')).toHaveLength(3);
  });
});

describe('metricRowKey：日快照主键口径', () => {
  it('hospital 范围科室固定为 -', () => {
    expect(metricRowKey({ snapshotDate: '2026-12-12', scope: 'hospital', priority: 'P0' })).toBe(
      `2026-12-12|hospital|${HOSPITAL_SCOPE_DEPARTMENT}|P0`,
    );
    // 即便误传科室也被忽略，避免同一医院范围出现多条快照
    expect(
      metricRowKey({ snapshotDate: '2026-12-12', scope: 'hospital', department: '院感科', priority: 'P0' }),
    ).toBe(`2026-12-12|hospital|${HOSPITAL_SCOPE_DEPARTMENT}|P0`);
  });

  it('dept 范围必须给科室，否则抛错', () => {
    expect(() => metricRowKey({ snapshotDate: '2026-12-12', scope: 'dept', priority: 'P0' })).toThrow(
      'dept 范围的科室不能为空',
    );
    expect(() => metricRowKey({ snapshotDate: '2026-12-12', scope: 'dept', department: '   ', priority: 'P0' })).toThrow(
      'dept 范围的科室不能为空',
    );
    expect(metricRowKey({ snapshotDate: '2026-12-12', scope: 'dept', department: ' 院感科 ', priority: 'ALL' })).toBe(
      '2026-12-12|dept|院感科|ALL',
    );
  });
});

describe('S12-C2 aggregateGapMetricsByDepartment：科室维度口径', () => {
  it('按科室分组，每个科室恒定输出 P0/P1/P2/ALL 四个桶', () => {
    const rows: GapDeptMetricInputRow[] = [
      { ...row('P0', 'OPEN', 2), department: '心内科' },
      { ...row('P1', 'CLAIMED', 10), department: '心内科' },
      { ...row('P2', 'OPEN', 30), department: '影像科' },
    ];
    const buckets = aggregateGapMetricsByDepartment(rows, NOW);
    expect(buckets.map((b) => `${b.department}|${b.priority}`)).toEqual([
      '影像科|P0', '影像科|P1', '影像科|P2', '影像科|ALL',
      '心内科|P0', '心内科|P1', '心内科|P2', '心内科|ALL',
    ]);
    const xnk = buckets.filter((b) => b.department === '心内科');
    expect(xnk.find((b) => b.priority === 'P0')!.openCount).toBe(1);
    expect(xnk.find((b) => b.priority === 'P1')!.claimedCount).toBe(1);
    expect(xnk.find((b) => b.priority === 'ALL')!.openCount).toBe(1);
    const yxk = buckets.filter((b) => b.department === '影像科');
    expect(yxk.find((b) => b.priority === 'P2')!.openCount).toBe(1);
    expect(yxk.find((b) => b.priority === 'P1')!.openCount).toBe(0);
  });

  it('无科室归属的行不进入科室维度（null / 空串 / "-" 都跳过）', () => {
    const rows: GapDeptMetricInputRow[] = [
      { ...row('P0', 'OPEN', 1), department: null },
      { ...row('P0', 'OPEN', 1), department: '   ' },
      { ...row('P0', 'OPEN', 1), department: HOSPITAL_SCOPE_DEPARTMENT },
      { ...row('P0', 'OPEN', 1), department: ' 呼吸科 ' },
    ];
    const buckets = aggregateGapMetricsByDepartment(rows, NOW);
    expect(Array.from(new Set(buckets.map((b) => b.department))).sort()).toEqual(['呼吸科']);
  });

  it('科室桶与全院桶同口径：把科室桶相加等于全院桶（滞留中位数除外）', () => {
    const rows: GapDeptMetricInputRow[] = [
      { ...row('P0', 'OPEN', 2, 2), department: '心内科' },
      { ...row('P0', 'CLAIMED', 5, 1), department: '影像科' },
      { ...row('P0', 'CLOSED', 50, 3), department: '心内科' },
    ];
    const deptBuckets = aggregateGapMetricsByDepartment(rows, NOW);
    const hospital = aggregateGapMetrics(rows, NOW);
    const p0Dept = deptBuckets.filter((b) => b.priority === 'P0');
    const p0Hospital = hospital.find((b) => b.priority === 'P0')!;
    expect(p0Dept.reduce((sum, b) => sum + b.openCount, 0)).toBe(p0Hospital.openCount);
    expect(p0Dept.reduce((sum, b) => sum + b.claimedCount, 0)).toBe(p0Hospital.claimedCount);
    expect(p0Dept.reduce((sum, b) => sum + b.closedCount, 0)).toBe(p0Hospital.closedCount);
    expect(p0Dept.reduce((sum, b) => sum + b.occurrences, 0)).toBe(p0Hospital.occurrences);
  });

  it('科室滞留仍按 statusSince 起算（与全院口径同一实现）', () => {
    const reopened: GapDeptMetricInputRow = {
      ...row('P1', 'OPEN', 200),
      department: '心内科',
      statusSince: new Date(NOW.getTime() - 3 * 3_600_000).toISOString(),
    };
    const buckets = aggregateGapMetricsByDepartment([reopened], NOW);
    const all = buckets.find((b) => b.department === '心内科' && b.priority === 'ALL')!;
    expect(all.medianAgeHours).toBe(3);
    expect(all.avgAgeHours).toBe(3);
  });

  it('空输入返回空数组（看板据此显示空态，而不是伪造零科室）', () => {
    expect(aggregateGapMetricsByDepartment([], NOW)).toEqual([]);
  });
});
