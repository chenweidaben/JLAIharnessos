/**
 * S12 C3 集成测试：告警留痕台账（真实 PostgreSQL）
 *
 * 验证点：
 *  1) 390 迁移幂等：连续两次应用不报错，列/约束齐全；
 *  2) 幂等键：同 kind/priority/department/窗口 重复扫描只更新同一行（detections 累加、
 *     trigger_count 取峰值、version 递增），不产生重复行；
 *  3) 窗口隔离：同一科室不同窗口各留一行；
 *  4) 重开语义：RESOLVED 行被同窗口再次命中回到 OPEN，且 resolved_by/at 清空；
 *  5) 动作状态机：ACK → ESCALATED → RESOLVE；version 不符抛 CONFLICT；
 *     RESOLVED 后再动作抛 POLICY_VIOLATION；
 *  6) 检索：status/kind/department 过滤生效，排序为窗口倒序 + 优先级。
 *
 * 不写审计链（audit.*），不触碰主库 jlmedaios；清理走 execTestCleanup。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import './_entry';

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';

import {
  type AnchorAlertLedgerEntryInput,
  type AnchorAlertLedgerRow,
  buildAlertLedgerEntries,
  LEDGER_HOSPITAL_DEPARTMENT,
} from '../../src/bff/agents/anchorAlertLedger.js';
import type { AnchorAlertSnapshot } from '../../src/bff/agents/anchorQueueQuery.js';
import { splitSqlStatements } from '../../src/db/migrate.js';
import { closeDbForTest, execTestCleanup, getDb } from '../../src/db/pool.js';
import {
  actOnAnchorAlertLedger,
  AnchorAlertLedgerError,
  anchorAlertLedgerReady,
  listAnchorAlertLedger,
  recordAnchorAlertLedger,
} from '../../src/db/repositories/anchorAlertLedgerRepo.js';

// 基座 tests/integration/_entry 在 import 阶段强制校验显式测试库：无库/主库即抛错，不做 skip
const HAS_DB = true;
const SUFFIX = Math.random().toString(36).slice(2, 8);
const DEPT_A = `S12C3甲-${SUFFIX}`;
const DEPT_B = `S12C3乙-${SUFFIX}`;
const ACTOR = '00000000-0000-4000-8000-0000000000c3';

const HOUR = 3_600_000;

function apply390(): void | Promise<void> {
  const sql = readFileSync(join(process.cwd(), 'deploy', 'postgres', 'init', '390-anchor-alert-ledger.sql'), 'utf8');
  const db = getDb();
  const statements = splitSqlStatements(sql);
  return (async () => {
    for (const statement of statements) await db.unsafe(statement);
  })();
}

/** 构造只含指定科室/优先级的平均快照 */
function snapshotOf(rows: { id: string; priority: 'P0' | 'P1' | 'P2'; department: string | null }[], p0Backlog = 0): AnchorAlertSnapshot {
  return {
    generatedAt: new Date().toISOString(),
    slaOverdue: rows.map((r) => ({
      id: r.id,
      priority: r.priority,
      status: 'OPEN' as const,
      department: r.department,
      firstSeenAt: new Date(Date.now() - 48 * HOUR).toISOString(),
      slaHours: 24,
      ageHours: 48,
      overdueHours: 24,
    })),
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

/** 只取本测试科室的行（避免与库中历史台账互相干扰） */
function mine(rows: AnchorAlertLedgerRow[]): AnchorAlertLedgerRow[] {
  return rows.filter((r) => r.department === DEPT_A || r.department === DEPT_B);
}

async function expectLedgerError(fn: () => Promise<unknown>, code: AnchorAlertLedgerError['code']): Promise<void> {
  try {
    await fn();
  } catch (e) {
    if (e instanceof AnchorAlertLedgerError) {
      expect(e.code).toBe(code);
      return;
    }
    throw e;
  }
  throw new Error(`期望抛 AnchorAlertLedgerError(${code})，实际未抛`);
}

const createdKeys: { kind: string; priority: string; department: string; windowStart: string; windowHours: number }[] = [];

function trackEntry(entry: AnchorAlertLedgerEntryInput): AnchorAlertLedgerEntryInput {
  createdKeys.push({
    kind: entry.kind,
    priority: entry.priority,
    department: entry.department,
    windowStart: entry.windowStart,
    windowHours: entry.windowHours,
  });
  return entry;
}

describe('S12-C3 告警台账（真实 PG）', () => {
  beforeAll(async () => {
    await apply390();
  });

  afterAll(async () => {
    await execTestCleanup(async (sql) => {
      if (createdKeys.length === 0) return;
      await sql`
        DELETE FROM medmuse.anchor_alert_ledger
        WHERE department = ANY(${sql.array([DEPT_A, DEPT_B, LEDGER_HOSPITAL_DEPARTMENT])}::text[])
          AND window_hours <= 720
      `;
    });
    await closeDbForTest();
  });

  it('390 迁移幂等：连续两次应用不报错，表可达且关键列齐全', async () => {
    await apply390();
    await apply390();
    expect(await anchorAlertLedgerReady()).toBe(true);
    const db = getDb();
    const cols = await db`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'medmuse' AND table_name = 'anchor_alert_ledger'
    `;
    const names = (cols as unknown as { column_name: string }[]).map((c) => c.column_name);
    for (const col of ['kind', 'priority', 'department', 'window_start', 'window_hours', 'trigger_count', 'detections', 'status', 'escalation_level', 'version']) {
      expect(names).toContain(col);
    }
    const uniq = await db`
      SELECT conname FROM pg_constraint
      WHERE conrelid = 'medmuse.anchor_alert_ledger'::regclass AND contype = 'u'
    `;
    expect((uniq as unknown as { conname: string }[]).map((c) => c.conname)).toContain('uq_anchor_alert_window');
  });

  it('同窗口重复扫描：只更新同一行（detections 累加、trigger_count 取峰值、version 递增）', async () => {
    const now = new Date();
    const first = buildAlertLedgerEntries(snapshotOf([{ id: 'p1', priority: 'P0', department: DEPT_A }]), now, 24)
      .map(trackEntry)
      .filter((e) => e.department !== LEDGER_HOSPITAL_DEPARTMENT);
    expect(first).toHaveLength(1);
    const rows1 = await recordAnchorAlertLedger(first);
    expect(rows1).toHaveLength(1);
    expect(rows1[0].detections).toBe(1);
    expect(rows1[0].triggerCount).toBe(1);
    expect(rows1[0].status).toBe('OPEN');

    // 第二次扫描：命中变多（3 条 P0），同窗口同键
    const second = buildAlertLedgerEntries(
      snapshotOf([
        { id: 'p1', priority: 'P0', department: DEPT_A },
        { id: 'p2', priority: 'P0', department: DEPT_A },
        { id: 'p3', priority: 'P0', department: DEPT_A },
      ]),
      now,
      24,
    )
      .filter((e) => e.department === DEPT_A);
    const rows2 = await recordAnchorAlertLedger(second);
    expect(rows2).toHaveLength(1);
    expect(rows2[0].id).toBe(rows1[0].id); // 幂等：同一行
    expect(rows2[0].detections).toBe(2);
    expect(rows2[0].triggerCount).toBe(3);
    expect(rows2[0].version).toBeGreaterThan(rows1[0].version);

    // 第三次扫描命中回落（1 条）：trigger_count 保留峰值，detections 继续累加
    const third = await recordAnchorAlertLedger(
      buildAlertLedgerEntries(snapshotOf([{ id: 'p1', priority: 'P0', department: DEPT_A }]), now, 24).filter(
        (e) => e.department === DEPT_A,
      ),
    );
    expect(third[0].id).toBe(rows1[0].id);
    expect(third[0].triggerCount).toBe(3);
    expect(third[0].detections).toBe(3);

    const total = mine(await listAnchorAlertLedger({ department: DEPT_A, limit: 50 }));
    expect(total).toHaveLength(1);
  });

  it('窗口隔离：同一科室不同窗口各留一行', async () => {
    const base = new Date('2026-12-01T08:00:00.000Z');
    const w1 = await recordAnchorAlertLedger(
      buildAlertLedgerEntries(snapshotOf([{ id: 'w1', priority: 'P1', department: DEPT_B }]), base, 24).filter(
        (e) => e.department === DEPT_B,
      ),
    );
    const w2 = await recordAnchorAlertLedger(
      buildAlertLedgerEntries(snapshotOf([{ id: 'w2', priority: 'P1', department: DEPT_B }]), new Date('2026-12-02T08:00:00.000Z'), 24).filter(
        (e) => e.department === DEPT_B,
      ),
    );
    expect(w1[0].id).not.toBe(w2[0].id);
    expect(w1[0].windowStart).not.toBe(w2[0].windowStart);
    const rows = await listAnchorAlertLedger({ department: DEPT_B, limit: 50 });
    expect(rows).toHaveLength(2);
    // 排序：窗口倒序
    expect(rows[0].windowStart > rows[1].windowStart).toBe(true);
    // 6h 窗口与 24h 窗口互不冲突（同起点不同 window_hours 也是不同行）
    const sixHour = await recordAnchorAlertLedger(
      buildAlertLedgerEntries(snapshotOf([{ id: 'w3', priority: 'P1', department: DEPT_B }]), base, 6).filter(
        (e) => e.department === DEPT_B,
      ),
    );
    expect(sixHour[0].id).not.toBe(w1[0].id);
    expect(sixHour[0].windowHours).toBe(6);
  });

  it('动作状态机：ACK → ESCALATED → RESOLVE；version 冲突 409；RESOLVED 后再动作被拒', async () => {
    const now = new Date();
    const [row] = await recordAnchorAlertLedger(
      buildAlertLedgerEntries(snapshotOf([{ id: 'act', priority: 'P2', department: DEPT_A }]), now, 24).filter(
        (e) => e.department === DEPT_A,
      ),
    );
    // 已存在同键行（首个用例）→ 这里复用，但动作链仍从当前状态开始
    const acked = await actOnAnchorAlertLedger(row.id, ACTOR, row.version, 'ACK', '已确认，安排复核');
    expect(acked.status).toBe('ACKED');
    expect(acked.ackedBy).toBe(ACTOR);
    expect(acked.ackedAt).not.toBeNull();
    expect(acked.note).toBe('已确认，安排复核');

    // 版本不符 → CONFLICT
    await expectLedgerError(() => actOnAnchorAlertLedger(row.id, ACTOR, row.version, 'ESCALATE', null), 'CONFLICT');

    const escalated = await actOnAnchorAlertLedger(row.id, ACTOR, acked.version, 'ESCALATE', null);
    expect(escalated.status).toBe('ESCALATED');
    expect(escalated.escalationLevel).toBe(acked.escalationLevel + 1);

    const resolved = await actOnAnchorAlertLedger(row.id, ACTOR, escalated.version, 'RESOLVE', '已整改');
    expect(resolved.status).toBe('RESOLVED');
    expect(resolved.resolvedBy).toBe(ACTOR);
    expect(resolved.resolvedAt).not.toBeNull();
    expect(resolved.note).toBe('已整改');

    // RESOLVED 之后任何动作都不允许
    await expectLedgerError(() => actOnAnchorAlertLedger(row.id, ACTOR, resolved.version, 'ACK', null), 'POLICY_VIOLATION');
    // 不存在的 id → NOT_FOUND
    await expectLedgerError(
      () => actOnAnchorAlertLedger('00000000-0000-4000-8000-00000000dead', ACTOR, 0, 'ACK', null),
      'NOT_FOUND',
    );
  });

  it('重开语义：RESOLVED 行被同窗口再次命中 → 回到 OPEN 且清空 resolved_*', async () => {
    const now = new Date();
    const entry = buildAlertLedgerEntries(snapshotOf([{ id: 'reo', priority: 'P0', department: DEPT_B }]), now, 24).filter(
      (e) => e.department === DEPT_B,
    );
    const [created] = await recordAnchorAlertLedger(entry);
    const resolved = await actOnAnchorAlertLedger(created.id, ACTOR, created.version, 'RESOLVE', '窗口内已处置');
    expect(resolved.status).toBe('RESOLVED');
    expect(resolved.resolvedAt).not.toBeNull();

    const [reopened] = await recordAnchorAlertLedger(entry);
    expect(reopened.id).toBe(created.id);
    expect(reopened.status).toBe('OPEN');
    expect(reopened.resolvedBy).toBeNull();
    expect(reopened.resolvedAt).toBeNull();
    expect(reopened.detections).toBe(resolved.detections + 1);
  });

  it('检索：status/kind/department 过滤与排序生效', async () => {
    const open = await listAnchorAlertLedger({ status: 'OPEN', department: DEPT_A, limit: 50 });
    expect(open.length).toBeGreaterThan(0);
    expect(open.every((r) => r.status === 'OPEN' && r.department === DEPT_A)).toBe(true);

    const resolvedRows = await listAnchorAlertLedger({ status: 'RESOLVED', department: DEPT_A, limit: 50 });
    // DEPT_A 的 P2 行在动作用例里被 RESOLVE 且未重开 → 应恰好 1 行
    expect(resolvedRows).toHaveLength(1);
    expect(resolvedRows[0].priority).toBe('P2');

    const slaRows = await listAnchorAlertLedger({ kind: 'SLA_OVERDUE', department: DEPT_A, limit: 50 });
    expect(slaRows.every((r) => r.kind === 'SLA_OVERDUE')).toBe(true);

    // limit 夹取不影响正确性（返回 ≤ limit）
    const limited = await listAnchorAlertLedger({ department: DEPT_A, limit: 2 });
    expect(limited.length).toBeLessThanOrEqual(2);
  });

  it('医院级汇总行与无科室行合并成同一条（不撞 UNIQUE）', async () => {
    const now = new Date();
    const entries = buildAlertLedgerEntries(
      snapshotOf([
        { id: 'np1', priority: 'P0', department: null },
        { id: 'np2', priority: 'P0', department: null },
      ]),
      now,
      1,
    );
    const hospitalP0 = entries.filter((e) => e.kind === 'SLA_OVERDUE' && e.department === LEDGER_HOSPITAL_DEPARTMENT);
    expect(hospitalP0).toHaveLength(1);
    const [row] = await recordAnchorAlertLedger(hospitalP0);
    expect(row.triggerCount).toBe(2);
    expect(row.department).toBe(LEDGER_HOSPITAL_DEPARTMENT);
    // 清理由 afterAll 统一按 department 收口（不在用例内另开连接）
  });
});
