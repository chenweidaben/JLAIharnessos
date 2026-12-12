/**
 * S10 C3 集成测试：看板指标落库与查询口径（真实 PG）
 *
 * 隔离口径：
 * - 队列行用随机指纹创建，afterAll 清理；
 * - 日快照写到固定历史日期 2000-01-01，afterAll 删除该日期的快照行，
 *   不覆盖任何「今天」的真实快照（PK 为 日期+范围+科室+优先级）。
 */
import './_entry';

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';

import { buildEnqueueSeed } from '../../src/bff/agents/anchorReviewQueue.js';
import type { AnchorGap, AnchorGapReport } from '../../src/bff/agents/evidenceAnchorPolicy.js';
import { closeDbForTest, execTestCleanup, getDb } from '../../src/db/pool.js';
import {
  anchorGapMetricsTablesReady,
  readAnchorGapMetricsDaily,
  readAnchorGapMetricsLive,
  recomputeAnchorGapMetricsFromQueue,
  snapshotAnchorGapMetricsDaily,
} from '../../src/db/repositories/anchorGapMetricsRepo.js';
import {
  anchorQueueTableReady,
  claimAnchorItem,
  closeAnchorItem,
  enqueueAnchorGap,
  reviewAnchorItem,
} from '../../src/db/repositories/anchorReviewRepo.js';

// 基座 tests/integration/_entry 在 import 阶段强制校验显式测试库：无库/主库即抛错，不做 skip
const HAS_DB = true;
const ACTOR = '00000000-0000-4000-8000-0000000000a1';
const SNAPSHOT_DATE = '2000-01-01';
const createdIds: string[] = [];

function newFingerprint(): string {
  return Math.random().toString(16).slice(2, 10).padEnd(8, '0').slice(0, 8) +
    Math.random().toString(16).slice(2, 10).padEnd(8, '0').slice(0, 8);
}

function gap(severity: 'P0' | 'P1' | 'P2'): AnchorGap {
  return {
    code: 'MISSING_LOCATOR',
    severity,
    detail: 'C3 指标测试缺口',
    locator: { department: '院感科', clausePath: '第4.1条', sourceName: 'C3 指标测试制度' },
    remedy: '补证据',
  };
}

function reportFor(fingerprint: string, gaps: AnchorGap[]): AnchorGapReport {
  return {
    decision: 'CAUTION',
    level: 'none',
    gaps,
    locators: gaps.map((g) => g.locator),
    refusal: null,
    fingerprint,
    stats: {
      p0: gaps.filter((g) => g.severity === 'P0').length,
      p1: gaps.filter((g) => g.severity === 'P1').length,
      p2: gaps.filter((g) => g.severity === 'P2').length,
    },
  };
}

/** 表缺失时用仓库自带的迁移拆分器应用 388（与复核队列测试同一策略） */
async function ensureMetricsTables(): Promise<boolean> {
  if (await anchorGapMetricsTablesReady()) return true;
  if (!(await anchorQueueTableReady())) {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { splitSqlStatements } = await import('../../src/db/migrate.js');
    const path = join(process.cwd(), 'deploy', 'postgres', 'init', '388-evidence-anchor-review-queue.sql');
    const statements = splitSqlStatements(readFileSync(path, 'utf8'));
    const db = getDb();
    for (const statement of statements) await db.unsafe(statement);
  }
  return anchorGapMetricsTablesReady();
}

describe('S10 看板指标（真实 PG）', () => {
  let ready = false;

  beforeAll(async () => {
    ready = await ensureMetricsTables();
    if (!ready) console.warn('[S10-C3] 指标表不可用，跳过用例');
  });

  afterAll(async () => {
    await execTestCleanup(async (sql) => {
      if (createdIds.length > 0) {
        await sql`DELETE FROM medmuse.anchor_review_events WHERE queue_id = ANY(${sql.array(createdIds)}::uuid[])`;
        await sql`DELETE FROM medmuse.anchor_review_queue WHERE id = ANY(${sql.array(createdIds)}::uuid[])`;
      }
      await sql`DELETE FROM medmuse.anchor_gap_metrics_daily WHERE snapshot_date = ${SNAPSHOT_DATE}::date`;
    });
    await closeDbForTest();
  });

  it('实时口径读数与队列可用；空队列时四桶不缺席', async () => {
    if (!ready) return;
    const live = await readAnchorGapMetricsLive();
    expect(live.length).toBeGreaterThan(0);
    expect(live.map((row) => row.priority)).toEqual(['P0', 'P1', 'P2', 'ALL']);
    expect(live[3].scope).toBe('hospital');
    expect(live[3].department).toBe('-');
  });

  it('代码口径与视图口径一致：recompute 无不一致项', async () => {
    if (!ready) return;
    const fp = newFingerprint();
    const seed = buildEnqueueSeed(reportFor(fp, [gap('P1')]), { department: '院感科' })!;
    const { item } = await enqueueAnchorGap(seed, ACTOR);
    createdIds.push(item.id);

    const { buckets, mismatched } = await recomputeAnchorGapMetricsFromQueue();
    expect(buckets).toHaveLength(4);
    expect(mismatched).toEqual([]);
  });

  it('日快照幂等：同日期重复快照不增行，值与实时视图一致', async () => {
    if (!ready) return;
    // 造出三种状态：OPEN / CLAIMED / CLOSED
    const openSeed = buildEnqueueSeed(reportFor(newFingerprint(), [gap('P0')]), { department: '院感科' })!;
    const openItem = await enqueueAnchorGap(openSeed, ACTOR);
    createdIds.push(openItem.item.id);

    const claimSeed = buildEnqueueSeed(reportFor(newFingerprint(), [gap('P1')]), { department: '院感科' })!;
    const claimItem = await enqueueAnchorGap(claimSeed, ACTOR);
    createdIds.push(claimItem.item.id);
    const claimed = await claimAnchorItem(claimItem.item.id, ACTOR, claimItem.item.version);

    const closeSeed = buildEnqueueSeed(reportFor(newFingerprint(), [gap('P2')]), { department: '院感科' })!;
    const closeItem = await enqueueAnchorGap(closeSeed, ACTOR);
    createdIds.push(closeItem.item.id);
    const closedClaimed = await claimAnchorItem(closeItem.item.id, ACTOR, closeItem.item.version);
    const reviewed = await reviewAnchorItem(closeItem.item.id, ACTOR, closedClaimed.version, 'REMEDIATED', '已整改');
    await closeAnchorItem(closeItem.item.id, ACTOR, reviewed.version, 'REMEDIATED', '整改闭环');

    const live = await readAnchorGapMetricsLive();
    const first = await snapshotAnchorGapMetricsDaily(SNAPSHOT_DATE);
    expect(first.rows).toHaveLength(live.length);
    expect(first.rows.map((row) => row.priority)).toEqual(live.map((row) => row.priority));
    // 值口径：逐桶比对计数
    for (const row of live) {
      const written = first.rows.find((r) => r.priority === row.priority)!;
      expect(written.openCount).toBe(row.openCount);
      expect(written.claimedCount).toBe(row.claimedCount);
      expect(written.reviewedCount).toBe(row.reviewedCount);
      expect(written.closedCount).toBe(row.closedCount);
      expect(written.occurrences).toBe(row.occurrences);
    }

    const second = await snapshotAnchorGapMetricsDaily(SNAPSHOT_DATE);
    expect(second.rows).toHaveLength(first.rows.length);
    expect(second.snapshotDate).toBe(SNAPSHOT_DATE);
    expect(claimed.status).toBe('CLAIMED');

    const daily = await readAnchorGapMetricsDaily({ from: SNAPSHOT_DATE, to: SNAPSHOT_DATE });
    expect(daily).toHaveLength(first.rows.length);
    expect(daily.every((row) => row.snapshotDate === SNAPSHOT_DATE)).toBe(true);
  });

  it('日快照查询按优先级排序，可按优先级过滤', async () => {
    if (!ready) return;
    const p0 = await readAnchorGapMetricsDaily({
      from: SNAPSHOT_DATE,
      to: SNAPSHOT_DATE,
      priority: 'P0',
    });
    expect(p0).toHaveLength(1);
    expect(p0[0].priority).toBe('P0');

    const all = await readAnchorGapMetricsDaily({ from: SNAPSHOT_DATE, to: SNAPSHOT_DATE });
    expect(all.map((row) => row.priority)).toEqual(['P0', 'P1', 'P2', 'ALL']);
  });

  it('空实时视图拒绝写空快照（防看板假零）', async () => {
    if (!ready) return;
    // 用 dept 范围触发「无匹配行」分支：视图只有 hospital 行
    try {
      await snapshotAnchorGapMetricsDaily(SNAPSHOT_DATE, 'dept');
      throw new Error('空实时视图竟然写入了快照');
    } catch (e) {
      expect((e as Error).message).toContain('实时视图无数据，拒绝写入空快照');
    }
  });
});
