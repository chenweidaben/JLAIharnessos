/**
 * S12 C3 告警台账纯函数单测（无 IO）
 *
 * 覆盖：固定窗口对齐、窗口参数归一、幂等键与 UNIQUE 一一对应、
 * 快照 → 条目折算（科室×优先级 + 医院级汇总）、动作状态机与升级级别。
 */
import { describe, expect, it } from 'bun:test';

import {
  alertActionOutcome,
  alertLedgerKey,
  alertWindowStart,
  ANCHOR_ALERT_ACTIONS,
  type AnchorAlertAction,
  type AnchorAlertLedgerEntryInput,
  type AnchorAlertLedgerStatus,
  buildAlertLedgerEntries,
  DEFAULT_ALERT_WINDOW_HOURS,
  isAlertActionAllowed,
  LEDGER_HOSPITAL_DEPARTMENT,
  normalizeAlertWindowHours,
  normalizeLedgerDepartment,
} from '../../src/bff/agents/anchorAlertLedger.js';
import type { AnchorAlertSnapshot, AnchorSlaOverdueEntry } from '../../src/bff/agents/anchorQueueQuery.js';

const NOW = new Date('2026-12-12T10:20:00.000Z');

function overdue(
  id: string,
  priority: 'P0' | 'P1' | 'P2',
  department: string | null,
  hours = 30,
): AnchorSlaOverdueEntry {
  return {
    id,
    priority,
    status: 'OPEN',
    department,
    firstSeenAt: new Date(NOW.getTime() - hours * 3_600_000).toISOString(),
    slaHours: 24,
    ageHours: hours,
    overdueHours: hours - 24,
  };
}

function snapshot(rows: AnchorSlaOverdueEntry[], p0Backlog = 0): AnchorAlertSnapshot {
  return {
    generatedAt: NOW.toISOString(),
    slaOverdue: rows,
    slaOverdueByPriority: {
      P0: rows.filter((r) => r.priority === 'P0').length,
      P1: rows.filter((r) => r.priority === 'P1').length,
      P2: rows.filter((r) => r.priority === 'P2').length,
    },
    p0Backlog,
    backlog: rows.length,
    breached: rows.length > 0,
  };
}

describe('alertWindowStart / normalizeAlertWindowHours', () => {
  it('按 epoch 对齐到固定窗口起点（24h 窗口落当天 00:00 UTC）', () => {
    const start = alertWindowStart(NOW, 24);
    expect(start.toISOString()).toBe('2026-12-12T00:00:00.000Z');
    // 同窗口内的不同时刻必须落在同一起点（否则同一次告警会被重复留痕）
    const later = alertWindowStart(new Date('2026-12-12T23:59:59.000Z'), 24);
    expect(later.toISOString()).toBe(start.toISOString());
    const nextWindow = alertWindowStart(new Date('2026-12-13T00:00:00.000Z'), 24);
    expect(nextWindow.toISOString()).toBe('2026-12-13T00:00:00.000Z');
  });

  it('非 24 的窗口同样按倍数对齐（6h 窗口）', () => {
    expect(alertWindowStart(new Date('2026-12-12T10:20:00.000Z'), 6).toISOString()).toBe('2026-12-12T06:00:00.000Z');
    expect(alertWindowStart(new Date('2026-12-12T05:59:00.000Z'), 6).toISOString()).toBe('2026-12-12T00:00:00.000Z');
  });

  it('窗口参数非法一律回落默认 24h，不静默接受脏值', () => {
    expect(normalizeAlertWindowHours(undefined)).toBe(DEFAULT_ALERT_WINDOW_HOURS);
    expect(normalizeAlertWindowHours(Number.NaN)).toBe(DEFAULT_ALERT_WINDOW_HOURS);
    expect(normalizeAlertWindowHours(0)).toBe(DEFAULT_ALERT_WINDOW_HOURS);
    expect(normalizeAlertWindowHours(-1)).toBe(DEFAULT_ALERT_WINDOW_HOURS);
    expect(normalizeAlertWindowHours(721)).toBe(DEFAULT_ALERT_WINDOW_HOURS);
    expect(normalizeAlertWindowHours(24.9)).toBe(24);
    expect(normalizeAlertWindowHours(1)).toBe(1);
    expect(normalizeAlertWindowHours(720)).toBe(720);
  });
});

describe('normalizeLedgerDepartment / alertLedgerKey', () => {
  it('空科室统一成医院级占位，其余去空白', () => {
    expect(normalizeLedgerDepartment(null)).toBe(LEDGER_HOSPITAL_DEPARTMENT);
    expect(normalizeLedgerDepartment(undefined)).toBe(LEDGER_HOSPITAL_DEPARTMENT);
    expect(normalizeLedgerDepartment('   ')).toBe(LEDGER_HOSPITAL_DEPARTMENT);
    expect(normalizeLedgerDepartment(' 心内科 ')).toBe('心内科');
  });

  it('幂等键逐段拼接，任一维度不同即不同键', () => {
    const base: Pick<AnchorAlertLedgerEntryInput, 'kind' | 'priority' | 'department' | 'windowStart' | 'windowHours'> = {
      kind: 'SLA_OVERDUE',
      priority: 'P0',
      department: '心内科',
      windowStart: '2026-12-12T00:00:00.000Z',
      windowHours: 24,
    };
    expect(alertLedgerKey(base)).toBe('SLA_OVERDUE|P0|心内科|2026-12-12T00:00:00.000Z|24');
    expect(alertLedgerKey({ ...base, department: '-' })).not.toBe(alertLedgerKey(base));
    expect(alertLedgerKey({ ...base, windowHours: 6 })).not.toBe(alertLedgerKey(base));
    expect(alertLedgerKey({ ...base, kind: 'P0_BACKLOG' })).not.toBe(alertLedgerKey(base));
  });
});

describe('buildAlertLedgerEntries', () => {
  it('按科室×优先级折算 SLA_OVERDUE，并产出与科室行同源的医院级汇总', () => {
    const entries = buildAlertLedgerEntries(
      snapshot([
        overdue('a1', 'P0', '心内科'),
        overdue('a2', 'P0', '心内科'),
        overdue('b1', 'P1', '神经内科'),
      ]),
      NOW,
      24,
    );
    const sla = entries.filter((e) => e.kind === 'SLA_OVERDUE');
    // 科室行 2 条（心内科 P0、神经内科 P1）+ 医院级汇总 2 条（P0、P1）
    expect(sla).toHaveLength(4);
    const deptRow = sla.find((e) => e.department === '心内科')!;
    expect(deptRow.priority).toBe('P0');
    expect(deptRow.triggerCount).toBe(2);
    expect(deptRow.sampleIds.sort()).toEqual(['a1', 'a2']);
    expect(deptRow.windowStart).toBe('2026-12-12T00:00:00.000Z');
    const hospitalP0 = sla.find((e) => e.department === LEDGER_HOSPITAL_DEPARTMENT && e.priority === 'P0')!;
    // 科室求和 == 全院同优先级计数（口径一致，不重判超期）
    expect(hospitalP0.triggerCount).toBe(deptRow.triggerCount);
    expect(hospitalP0.sampleIds.sort()).toEqual(['a1', 'a2']);
  });

  it('科室为空/空串归到医院级，不与医院级汇总行重复计行', () => {
    const entries = buildAlertLedgerEntries(snapshot([overdue('h1', 'P2', null), overdue('h2', 'P2', '  ')]), NOW, 24);
    const sla = entries.filter((e) => e.kind === 'SLA_OVERDUE');
    // 两个数据源描述同一批行 → 合并成一行，计数不重复相加
    expect(sla).toHaveLength(1);
    expect(sla[0].department).toBe(LEDGER_HOSPITAL_DEPARTMENT);
    expect(sla[0].priority).toBe('P2');
    expect(sla[0].triggerCount).toBe(2);
    expect(sla[0].sampleIds.sort()).toEqual(['h1', 'h2']);
  });

  it('每个输出条目的幂等键唯一（否则同窗口写库会撞 UNIQUE 约束）', () => {
    const entries = buildAlertLedgerEntries(
      snapshot([overdue('a1', 'P0', '心内科'), overdue('a2', 'P0', null), overdue('a3', 'P1', '心内科')], 2),
      NOW,
      24,
    );
    const keys = entries.map((e) => alertLedgerKey(e));
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('无超期不产 SLA 行；P0 积压 > 0 才产 P0_BACKLOG 医院级行', () => {
    expect(buildAlertLedgerEntries(snapshot([]), NOW, 24)).toHaveLength(0);
    const withBacklog = buildAlertLedgerEntries(snapshot([], 3), NOW, 24);
    expect(withBacklog).toHaveLength(1);
    expect(withBacklog[0].kind).toBe('P0_BACKLOG');
    expect(withBacklog[0].priority).toBe('P0');
    expect(withBacklog[0].department).toBe(LEDGER_HOSPITAL_DEPARTMENT);
    expect(withBacklog[0].triggerCount).toBe(3);
    expect(withBacklog[0].sampleIds).toEqual([]);
  });

  it('sampleIds 最多保留 20 条，triggerCount 仍是真实命中数', () => {
    const rows = Array.from({ length: 25 }, (_, i) => overdue(`id-${i}`, 'P0', '心内科'));
    const entry = buildAlertLedgerEntries(snapshot(rows), NOW, 24).find((e) => e.department === '心内科')!;
    expect(entry.triggerCount).toBe(25);
    expect(entry.sampleIds).toHaveLength(20);
  });

  it('非法窗口值回落 24h，窗口起点与条目一致', () => {
    const entries = buildAlertLedgerEntries(snapshot([overdue('x', 'P1', '急诊科')]), NOW, 0);
    // 科室行 + 医院级汇总行（两条 key 不同，均保留）
    expect(entries).toHaveLength(2);
    for (const entry of entries) {
      expect(entry.windowHours).toBe(DEFAULT_ALERT_WINDOW_HOURS);
      expect(entry.windowStart).toBe('2026-12-12T00:00:00.000Z');
      expect(entry.firstDetectedAt).toBe(NOW.toISOString());
      expect(entry.lastDetectedAt).toBe(NOW.toISOString());
    }
    expect(entries.find((e) => e.department === '急诊科')!.triggerCount).toBe(1);
    expect(entries.find((e) => e.department === LEDGER_HOSPITAL_DEPARTMENT)!.triggerCount).toBe(1);
  });
});

describe('动作状态机', () => {
  const statuses: AnchorAlertLedgerStatus[] = ['OPEN', 'ACKED', 'ESCALATED', 'RESOLVED'];

  it('RESOLVED 之后不再接受任何动作（需下一窗口扫描重开）', () => {
    for (const action of ANCHOR_ALERT_ACTIONS) {
      expect(isAlertActionAllowed('RESOLVED', action)).toBe(false);
    }
  });

  it('ACK 只允许 OPEN/ESCALATED；ESCALATE/RESOLVE 除 RESOLVED 外均可', () => {
    expect(isAlertActionAllowed('OPEN', 'ACK')).toBe(true);
    expect(isAlertActionAllowed('ACKED', 'ACK')).toBe(false);
    expect(isAlertActionAllowed('ESCALATED', 'ACK')).toBe(true);
    for (const status of statuses.filter((s) => s !== 'RESOLVED')) {
      expect(isAlertActionAllowed(status, 'ESCALATE')).toBe(true);
      expect(isAlertActionAllowed(status, 'RESOLVE')).toBe(true);
    }
  });

  it('动作结果：ACK→ACKED 保级；ESCALATE→ESCALATED 升级封顶 5；RESOLVE→RESOLVED', () => {
    expect(alertActionOutcome('OPEN', 0, 'ACK')).toEqual({ status: 'ACKED', escalationLevel: 0 });
    expect(alertActionOutcome('ESCALATED', 2, 'ACK')).toEqual({ status: 'ACKED', escalationLevel: 2 });
    expect(alertActionOutcome('ACKED', 1, 'ESCALATE')).toEqual({ status: 'ESCALATED', escalationLevel: 2 });
    expect(alertActionOutcome('ESCALATED', 5, 'ESCALATE')).toEqual({ status: 'ESCALATED', escalationLevel: 5 });
    expect(alertActionOutcome('ESCALATED', 3, 'RESOLVE')).toEqual({ status: 'RESOLVED', escalationLevel: 3 });
  });

  it('动作常量与路由 schema 对齐（不允许出现未声明的动作）', () => {
    expect([...ANCHOR_ALERT_ACTIONS]).toEqual(['ACK', 'ESCALATE', 'RESOLVE'] satisfies AnchorAlertAction[]);
  });
});
