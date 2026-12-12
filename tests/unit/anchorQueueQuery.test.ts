/**
 * S11 复核队列查询口径单测（纯函数，不碰数据库）
 *
 * 覆盖：query 解析与拒绝、SLA 超期边界（24/72/168h）、backlog/recent 排序、
 * 分页归一、告警快照与文案（不含患者标识符）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, it } from 'bun:test';

import {
  ANCHOR_QUEUE_SORTS,
  buildAnchorAlertMessage,
  buildAnchorAlertSnapshot,
  compareBacklogOrder,
  compareBySort,
  compareRecentOrder,
  isSlaOverdue,
  overdueHoursOf,
  parseAnchorQueueQuery,
  QUEUE_DEFAULT_PAGE_SIZE,
  QUEUE_MAX_PAGE_SIZE,
  slaHoursForPriority,
  toAnchorQueuePage,
  type AnchorSlaCandidate,
  ageAnchorOf,
  ageHoursOf,
} from '../../src/bff/agents/anchorQueueQuery.js';

function qs(pairs: Record<string, string>): URLSearchParams {
  return new URLSearchParams(pairs);
}

function row(over: Partial<AnchorSlaCandidate> & { id: string }): AnchorSlaCandidate {
  return {
    priority: 'P1',
    status: 'OPEN',
    department: '心内科',
    firstSeenAt: '2026-12-01T00:00:00.000Z',
    lastSeenAt: '2026-12-01T00:00:00.000Z',
    ...over,
  };
}

const NOW = new Date('2026-12-12T00:00:00.000Z');

describe('parseAnchorQueueQuery - 默认与归一', () => {
  it('空 query 给出默认分页与 backlog 排序、全院范围', () => {
    const r = parseAnchorQueueQuery(qs({}));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.query.page).toBe(1);
    expect(r.query.pageSize).toBe(QUEUE_DEFAULT_PAGE_SIZE);
    expect(r.query.sort).toBe('backlog');
    expect(r.query.slaOverdue).toBe(false);
    expect(r.query.status).toBeUndefined();
    expect(r.query.priority).toBeUndefined();
    expect(r.query.department).toBeUndefined();
  });

  it('完整合法参数被接受，department 去空白', () => {
    const r = parseAnchorQueueQuery(
      qs({ page: '3', pageSize: '50', status: 'CLAIMED', priority: 'P0', department: '  心内科 ', slaOverdue: 'true' }),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.query).toMatchObject({
      page: 3,
      pageSize: 50,
      status: 'CLAIMED',
      priority: 'P0',
      department: '心内科',
      slaOverdue: true,
      sort: 'backlog',
    });
  });

  it('sort=recent 生效，slaOverdue=1 / 0 与 true / false 等价', () => {
    const on = parseAnchorQueueQuery(qs({ sort: 'recent', slaOverdue: '1' }));
    const off = parseAnchorQueueQuery(qs({ slaOverdue: '0' }));
    expect(on.ok && on.query.sort).toBe('recent');
    expect(on.ok && on.query.slaOverdue).toBe(true);
    expect(off.ok && off.query.slaOverdue).toBe(false);
  });

  it('page=0 / 负数 / 非整数被拒绝（不静默纠偏）', () => {
    for (const page of ['0', '-1', '1.5', 'abc']) {
      const r = parseAnchorQueueQuery(qs({ page }));
      expect(r.ok).toBe(false);
    }
  });

  it('pageSize 超过上限被拒绝', () => {
    const r = parseAnchorQueueQuery(qs({ pageSize: String(QUEUE_MAX_PAGE_SIZE + 1) }));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors[0]?.field).toBe('pageSize');
  });

  it('非法枚举值被拒绝并给出字段', () => {
    const cases: [string, string][] = [
      ['status', 'OPENED'],
      ['priority', 'P3'],
      ['sort', 'newest'],
      ['slaOverdue', 'yes'],
    ];
    for (const [field, value] of cases) {
      const r = parseAnchorQueueQuery(qs({ [field]: value }));
      expect(r.ok).toBe(false);
      if (r.ok) continue;
      expect(r.errors.some((e) => e.field === field)).toBe(true);
    }
  });

  it('多个非法参数一次性全部返回', () => {
    const r = parseAnchorQueueQuery(qs({ page: '0', priority: 'PX', sort: 'latest' }));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.map((e) => e.field).sort()).toEqual(['page', 'priority', 'sort']);
  });

  it('department 超长被拒绝', () => {
    const r = parseAnchorQueueQuery(qs({ department: '科'.repeat(65) }));
    expect(r.ok).toBe(false);
  });

  it('排序枚举常量与契约一致', () => {
    expect(ANCHOR_QUEUE_SORTS).toEqual(['backlog', 'recent']);
  });
});

describe('SLA 超期口径', () => {
  it('阈值：P0 24h / P1 72h / P2 168h', () => {
    expect(slaHoursForPriority('P0')).toBe(24);
    expect(slaHoursForPriority('P1')).toBe(72);
    expect(slaHoursForPriority('P2')).toBe(168);
  });

  it('恰好等于阈值不算超期，超过 1 秒才算', () => {
    const p0AtEdge = row({ id: 'a', priority: 'P0', firstSeenAt: new Date(NOW.getTime() - 24 * 3_600_000).toISOString() });
    const p0Over = row({
      id: 'b',
      priority: 'P0',
      firstSeenAt: new Date(NOW.getTime() - 24 * 3_600_000 - 1_000).toISOString(),
    });
    expect(isSlaOverdue(p0AtEdge, NOW)).toBe(false);
    expect(isSlaOverdue(p0Over, NOW)).toBe(true);
  });

  it('P1 72h、P2 168h 各自按阈值判定', () => {
    const p1 = row({
      id: 'c',
      priority: 'P1',
      firstSeenAt: new Date(NOW.getTime() - 73 * 3_600_000).toISOString(),
    });
    const p2StillOk = row({
      id: 'd',
      priority: 'P2',
      firstSeenAt: new Date(NOW.getTime() - 100 * 3_600_000).toISOString(),
    });
    expect(isSlaOverdue(p1, NOW)).toBe(true);
    expect(isSlaOverdue(p2StillOk, NOW)).toBe(false);
  });

  it('CLOSED 永不超期（终态不参与 SLA）', () => {
    const closed = row({
      id: 'e',
      priority: 'P0',
      status: 'CLOSED',
      firstSeenAt: '2020-01-01T00:00:00.000Z',
    });
    expect(isSlaOverdue(closed, NOW)).toBe(false);
    expect(overdueHoursOf(closed, NOW)).toBe(0);
  });

  it('非法时间不抛异常、按未超期处理', () => {
    const bad = row({ id: 'f', priority: 'P0', firstSeenAt: 'not-a-date' });
    expect(isSlaOverdue(bad, NOW)).toBe(false);
    expect(overdueHoursOf(bad, NOW)).toBe(0);
  });

  it('overdueHoursOf 保留两位小数', () => {
    const item = row({
      id: 'g',
      priority: 'P0',
      firstSeenAt: new Date(NOW.getTime() - 30 * 3_600_000 - 1_000).toISOString(),
    });
    expect(overdueHoursOf(item, NOW)).toBeCloseTo(6, 2);
  });
});

describe('排序口径', () => {
  it('backlog：P0 优先，同级越早越前，再按 id', () => {
    const p2Old = row({ id: 'z', priority: 'P2', firstSeenAt: '2026-11-01T00:00:00.000Z' });
    const p0New = row({ id: 'a', priority: 'P0', firstSeenAt: '2026-12-10T00:00:00.000Z' });
    const p0Old = row({ id: 'b', priority: 'P0', firstSeenAt: '2026-11-20T00:00:00.000Z' });
    const p0OldTwin = row({ id: 'c', priority: 'P0', firstSeenAt: '2026-11-20T00:00:00.000Z' });
    const sorted = [p2Old, p0New, p0OldTwin, p0Old].sort(compareBacklogOrder);
    expect(sorted.map((r) => r.id)).toEqual(['b', 'c', 'a', 'z']);
  });

  it('recent：last_seen_at 降序，缺省回退 first_seen_at', () => {
    const a = row({ id: 'a', priority: 'P2', lastSeenAt: '2026-12-11T00:00:00.000Z' });
    const b = row({ id: 'b', priority: 'P0', lastSeenAt: '2026-12-12T00:00:00.000Z' });
    const c = row({ id: 'c', priority: 'P1', lastSeenAt: undefined, firstSeenAt: '2026-12-10T00:00:00.000Z' });
    const sorted = [a, b, c].sort(compareRecentOrder);
    expect(sorted.map((r) => r.id)).toEqual(['b', 'a', 'c']);
  });

  it('compareBySort 分派到对应口径', () => {
    const early = row({ id: 'a', priority: 'P1', firstSeenAt: '2026-11-01T00:00:00.000Z', lastSeenAt: '2026-11-01T00:00:00.000Z' });
    const late = row({ id: 'b', priority: 'P1', firstSeenAt: '2026-12-01T00:00:00.000Z', lastSeenAt: '2026-12-11T00:00:00.000Z' });
    expect(compareBySort('backlog', early, late)).toBeLessThan(0);
    expect(compareBySort('recent', early, late)).toBeGreaterThan(0);
  });
});

describe('分页归一', () => {
  it('total=0 时 totalPages=0 且不造出空页', () => {
    const page = toAnchorQueuePage([], 0, 1, 20);
    expect(page).toMatchObject({ page: 1, pageSize: 20, total: 0, totalPages: 0 });
    expect(page.items).toEqual([]);
  });

  it('45 条 / 每页 20 → 3 页；末页只有 5 条由库侧 LIMIT 保证', () => {
    const page = toAnchorQueuePage(['x'], 45, 3, 20);
    expect(page.totalPages).toBe(3);
  });

  it('非法 total 归一为 0，items 为浅拷贝', () => {
    const src = [{ id: 'a' }];
    const page = toAnchorQueuePage(src, Number.NaN, 1, 10);
    expect(page.total).toBe(0);
    expect(page.items).not.toBe(src);
  });
});

describe('告警快照与文案', () => {
  it('超期计数按优先级分桶，P0 未关闭计入 p0Backlog', () => {
    const items: AnchorSlaCandidate[] = [
      row({ id: 'p0-1', priority: 'P0', firstSeenAt: '2026-12-10T00:00:00.000Z' }),
      row({ id: 'p0-2', priority: 'P0', status: 'CLAIMED', firstSeenAt: '2026-12-11T22:00:00.000Z' }),
      row({ id: 'p1-1', priority: 'P1', firstSeenAt: '2026-12-05T00:00:00.000Z' }),
      row({ id: 'p2-1', priority: 'P2', firstSeenAt: '2026-12-11T00:00:00.000Z' }),
      row({ id: 'closed', priority: 'P0', status: 'CLOSED', firstSeenAt: '2020-01-01T00:00:00.000Z' }),
    ];
    const snap = buildAnchorAlertSnapshot(items, NOW);
    expect(snap.p0Backlog).toBe(2);
    expect(snap.backlog).toBe(4);
    expect(snap.slaOverdueByPriority).toEqual({ P0: 1, P1: 1, P2: 0 });
    expect(snap.slaOverdue.map((e) => e.id)).toEqual(['p0-1', 'p1-1']);
    expect(snap.breached).toBe(true);
  });

  it('全部按时完成则不告警（breached=false）', () => {
    const snap = buildAnchorAlertSnapshot([row({ id: 'fresh', firstSeenAt: '2026-12-11T23:00:00.000Z' })], NOW);
    expect(snap.breached).toBe(false);
    expect(snap.slaOverdue).toEqual([]);
  });

  it('空队列：计数全 0、不告警', () => {
    const snap = buildAnchorAlertSnapshot([], NOW);
    expect(snap).toMatchObject({ p0Backlog: 0, backlog: 0, breached: false });
    expect(snap.generatedAt).toBe(NOW.toISOString());
  });

  it('只积压 P0（未超期）也会触发告警出口', () => {
    const snap = buildAnchorAlertSnapshot(
      [row({ id: 'p0', priority: 'P0', firstSeenAt: '2026-12-11T20:00:00.000Z' })],
      NOW,
    );
    expect(snap.slaOverdue).toEqual([]);
    expect(snap.p0Backlog).toBe(1);
    expect(snap.breached).toBe(true);
  });

  it('告警文案包含积压与超期数字，且不含患者标识符字段', () => {
    const snap = buildAnchorAlertSnapshot(
      [row({ id: 'p0', priority: 'P0', department: '心内科', firstSeenAt: '2026-12-10T00:00:00.000Z' })],
      NOW,
    );
    const msg = buildAnchorAlertMessage(snap);
    expect(msg.title).toContain('证据锚定缺口');
    expect(msg.text).toContain('未关闭积压');
    expect(msg.text).toContain('心内科');
    expect(msg.text).not.toContain('患者');
  });
});

describe('S12-C1 status_since 滞留口径', () => {
  it('重开后按 status_since 起算：首次出现 200h 前、2h 前重开 → 不超期（旧口径会误报）', () => {
    const reopened = row({
      id: 'reopened',
      priority: 'P1',
      firstSeenAt: new Date(NOW.getTime() - 200 * 3_600_000).toISOString(),
      statusSince: new Date(NOW.getTime() - 2 * 3_600_000).toISOString(),
    });
    expect(ageHoursOf(reopened, NOW)).toBeCloseTo(2, 5);
    expect(isSlaOverdue(reopened, NOW)).toBe(false);
    expect(overdueHoursOf(reopened, NOW)).toBe(0);
    // 对照：同一行若仍按 first_seen_at 计，P1 阈值 72h 必然超期
    const legacy: AnchorSlaCandidate = { ...reopened, statusSince: null };
    expect(ageHoursOf(legacy, NOW)).toBeCloseTo(200, 5);
    expect(isSlaOverdue(legacy, NOW)).toBe(true);
  });

  it('重开后又超期：status_since 已被库侧推进到 100h 前 → 再次判超期', () => {
    const stuck = row({
      id: 'stuck',
      priority: 'P1',
      firstSeenAt: new Date(NOW.getTime() - 400 * 3_600_000).toISOString(),
      statusSince: new Date(NOW.getTime() - 100 * 3_600_000).toISOString(),
    });
    expect(isSlaOverdue(stuck, NOW)).toBe(true);
    expect(overdueHoursOf(stuck, NOW)).toBe(28);
  });

  it('status_since 缺失或不可解析时回退 first_seen_at（旧库/旧夹具兼容）', () => {
    const legacyMissing = row({ id: 'legacy', firstSeenAt: new Date(NOW.getTime() - 80 * 3_600_000).toISOString() });
    expect(isSlaOverdue(legacyMissing, NOW)).toBe(true);
    const badSince = row({
      id: 'bad',
      priority: 'P1',
      firstSeenAt: new Date(NOW.getTime() - 80 * 3_600_000).toISOString(),
      statusSince: 'not-a-date',
    });
    expect(ageHoursOf(badSince, NOW)).toBeCloseTo(80, 5);
    expect(ageAnchorOf(badSince).basis).toBe('first_seen_at');
  });

  it('告警快照里的 ageHours 同样用 status_since（同批行新旧口径对比）', () => {
    const items: AnchorSlaCandidate[] = [
      row({ id: 'new', priority: 'P1', firstSeenAt: new Date(NOW.getTime() - 200 * 3_600_000).toISOString(), statusSince: new Date(NOW.getTime() - 2 * 3_600_000).toISOString() }),
      row({ id: 'old', priority: 'P1', firstSeenAt: new Date(NOW.getTime() - 190 * 3_600_000).toISOString() }),
      row({ id: 'closed', priority: 'P0', status: 'CLOSED', firstSeenAt: '2020-01-01T00:00:00.000Z' }),
    ];
    const snap = buildAnchorAlertSnapshot(items, NOW);
    expect(snap.slaOverdue.map((e) => e.id)).toEqual(['old']);
    expect(snap.slaOverdue[0].ageHours).toBeCloseTo(190, 5);
    expect(snap.slaOverdueByPriority).toEqual({ P0: 0, P1: 1, P2: 0 });
    expect(snap.backlog).toBe(2);
  });
});

