/**
 * S10 C2 集成测试：证据锚定缺口复核队列（真实 PostgreSQL，无 mock）
 *
 * 验证：
 *  - 幂等入队：同一 dedupe_key 只累加 occurrence_count，优先级只升不降，原因码取并集；
 *  - 并发认领：同一版本并发两路认领，必有一方 CONFLICT，不出现双认领；
 *  - 全生命周期：ENQUEUED → CLAIMED → REVIEWED → CLOSED，事件留痕与 audit 哈希链同事务落库；
 *  - 策略拒绝：越级迁移 POLICY_VIOLATION、结论与关闭原因不一致 OUTCOME_MISMATCH；
 *  - 批量取件：FOR UPDATE SKIP LOCKED 且 P0 > P1 > P2；
 *  - 审计不可用时（如本机 pgcrypto.dll 被 Application Control 拦截）反向证明
 *    「业务变更与审计同事务」：入队必须整体失败，且队列里不留下任何行（绝不静默降级）。
 *
 * 隔离口径：本文件使用随机指纹（每次运行不撞既有数据），afterAll 删除本次创建的队列行与事件行；
 * audit.audit_logs 是 append-only 哈希链，**不删除**（删除会破坏链完整性），测试操作者使用固定 uuid。
 * DATABASE_URL 缺失时整个套件跳过（CI integration-test 作业与环境自带 .env 均会设置）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import './_entry';

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';

import { buildEnqueueSeed } from '../../src/bff/agents/anchorReviewQueue.js';
import type { AnchorGap, AnchorGapReport } from '../../src/bff/agents/evidenceAnchorPolicy.js';
import { closeDbForTest, execTestCleanup, getDb } from '../../src/db/pool.js';
import {
  AnchorQueueError,
  anchorQueueTableReady,
  claimAnchorItem,
  claimNextAnchorItems,
  closeAnchorItem,
  enqueueAnchorGap,
  listAnchorQueue,
  releaseAnchorItem,
  reopenAnchorItem,
  reviewAnchorItem,
} from '../../src/db/repositories/anchorReviewRepo.js';

// 基座 tests/integration/_entry 在 import 阶段强制校验显式测试库：无库/主库即抛错，不做 skip
const HAS_DB = true;
// audit.audit_logs.actor_id 是 uuid，测试操作者必须用合法 uuid（固定值便于按 actor 检索）
const ACTOR = '00000000-0000-4000-8000-0000000000a1';
const OTHER = '00000000-0000-4000-8000-0000000000a2';

/** 每次运行独立的指纹前缀，避免与历史数据串味 */
function newFingerprint(): string {
  return Math.random().toString(16).slice(2).padEnd(16, '0').slice(0, 16);
}

function gap(severity: 'P0' | 'P1' | 'P2', code: AnchorGap['code'] = 'MISSING_EVIDENCE'): AnchorGap {
  return {
    code,
    severity,
    detail: `${code} 测试缺口`,
    locator: { department: '院感科', clausePath: '第3.2条', sourceName: '多重耐药菌隔离制度' },
    remedy: '请补充院内现行制度原文命中。',
  };
}

function reportFor(fingerprint: string, gaps: AnchorGap[]): AnchorGapReport {
  const p0 = gaps.filter((g) => g.severity === 'P0').length;
  const p1 = gaps.filter((g) => g.severity === 'P1').length;
  const p2 = gaps.filter((g) => g.severity === 'P2').length;
  return {
    decision: p0 > 0 ? 'REFUSE' : p1 + p2 > 0 ? 'CAUTION' : 'PASS',
    level: 'none',
    gaps,
    locators: [{ department: '院感科', clausePath: '第3.2条', sourceName: '多重耐药菌隔离制度' }],
    refusal: p0 > 0 ? '依据不足，无法回答；不得作为处方、医嘱或质控判定依据。' : null,
    fingerprint,
    stats: { p0, p1, p2 },
  };
}

const createdIds: string[] = [];
/** 审计链可写性：由 beforeAll 探测（不用顶层 await，Bun 1.2.0 在测试模块顶层 await 会卡住加载） */
let chain: { ok: boolean; reason: string } = { ok: false, reason: '未探测' };

/**
 * 探测审计哈希链是否可写：触发函数依赖 pgcrypto，若被系统策略拦截（58P01）则链不可用。
 * 可用时留下一条 action=probe.s10_chain_probe 的取证性审计行（append-only，不删除）。
 */
async function probeAuditChain(): Promise<{ ok: boolean; reason: string }> {
  if (!HAS_DB) return { ok: false, reason: 'DATABASE_URL 未设置' };
  const db = getDb();
  try {
    await db`
      INSERT INTO audit.audit_logs (actor_id, actor_name, action, resource_type, result, detail)
      VALUES (
        ${ACTOR}, 's10_chain_probe', 'probe.s10_chain_probe', 'audit_chain_probe', 'success',
        ${db.json({ note: 'S10 集成测试的审计链可写性探针' } as unknown as import('postgres').JSONValue)}
      )
    `;
    return { ok: true, reason: '审计哈希链可写' };
  } catch (e) {
    const code = (e as { code?: string }).code;
    return { ok: false, reason: `审计链不可用（${code ?? 'unknown'}）：${(e as Error).message.split('\n')[0]}` };
  }
}

/**
 * 审计链可用性守卫：链不可用时**显式登记环境阻塞**并跳过依赖断言，
 * 断言理由文案存在以证明这是已知阻塞（不是漏测），同时由下方「同事务回滚」用例反向补证。
 */
function requireChain(): boolean {
  if (chain.ok) return true;
  console.warn(`[S10] 跳过审计链相关断言：${chain.reason}`);
  expect(chain.reason).toContain('审计链不可用');
  return false;
}

/**
 * 断言「以指定领域错误码失败」。不用 `expect(promise).rejects`：Bun 1.2.0 下该写法在
 * 事务回滚尚未完全释放时会让后续用例卡在连接上（实测 30s 超时），改为显式 try/catch 更可控。
 */
async function expectCode(fn: () => Promise<unknown>, code: string): Promise<void> {
  try {
    await fn();
    throw new Error(`期望以 ${code} 失败，但调用成功了`);
  } catch (e) {
    const actual = (e as { code?: string }).code;
    if (actual !== code) throw e;
  }
}

describe('S10 复核队列（真实 PG）', () => {
  let baselineSeq = 0;

  beforeAll(async () => {
    chain = await probeAuditChain();
    const db = getDb();
    if (!(await anchorQueueTableReady())) {
      // 表缺失时自行应用 388 迁移（幂等 DDL），使本套件在任何已连库环境下可自证
      const { readFileSync } = await import('node:fs');
      const { join } = await import('node:path');
      const { splitSqlStatements } = await import('../../src/db/migrate.js');
      const sqlText = readFileSync(
        join(process.cwd(), 'deploy', 'postgres', 'init', '388-evidence-anchor-review-queue.sql'),
        'utf8',
      );
      for (const statement of splitSqlStatements(sqlText)) {
        await db.unsafe(statement);
      }
      expect(await anchorQueueTableReady()).toBe(true);
      chain = await probeAuditChain();
    }
    if (chain.ok) {
      const rows = await db`SELECT coalesce(max(seq), 0)::bigint AS s FROM audit.audit_logs`;
      baselineSeq = Number((rows[0] as { s: string }).s);
    }
  });

  afterAll(async () => {
    // bun 1.2.x / Windows 下 afterAll 阶段主池读循环不再 pump（见 pool.ts 的 M48-A/M49-A 说明），
    // 清理必须走独立短连接，否则 DELETE 已在服务端执行、客户端永远读不到结果，整套件挂死。
    await execTestCleanup(async (sql) => {
      if (createdIds.length === 0) return;
      await sql`DELETE FROM medmuse.anchor_review_events WHERE queue_id = ANY(${sql.array(createdIds)}::uuid[])`;
      await sql`DELETE FROM medmuse.anchor_review_queue WHERE id = ANY(${sql.array(createdIds)}::uuid[])`;
    });
    await closeDbForTest();
  });

  it('幂等入队：同键累加次数，优先级只升不降，原因码取并集', async () => {
    if (!requireChain()) return;
    const fp = newFingerprint();
    const p1Seed = buildEnqueueSeed(reportFor(fp, [gap('P1', 'MISSING_LOCATOR')]), { department: '院感科' });
    const p0Seed = buildEnqueueSeed(reportFor(fp, [gap('P0', 'MISSING_EVIDENCE')]), { department: '院感科' });
    expect(p1Seed && p0Seed).toBeTruthy();

    const first = await enqueueAnchorGap(p1Seed!, ACTOR);
    createdIds.push(first.item.id);
    expect(first.inserted).toBe(true);
    expect(first.item.priority).toBe('P1');
    expect(first.item.occurrenceCount).toBe(1);

    const second = await enqueueAnchorGap(p0Seed!, ACTOR);
    expect(second.inserted).toBe(false);
    expect(second.item.id).toBe(first.item.id);
    expect(second.item.occurrenceCount).toBe(2);
    expect(second.item.priority).toBe('P0'); // P0 升上来后不会被降级
    expect(second.item.reasonCodes.slice().sort()).toEqual(['MISSING_EVIDENCE', 'MISSING_LOCATOR']);

    const downgrade = await enqueueAnchorGap(p1Seed!, ACTOR);
    expect(downgrade.item.priority).toBe('P0');
    expect(downgrade.item.occurrenceCount).toBe(3);
  });

  it('并发认领：同一版本两路认领，恰好一方 CONFLICT', async () => {
    if (!requireChain()) return;
    const fp = newFingerprint();
    const seed = buildEnqueueSeed(reportFor(fp, [gap('P0')]), { department: '院感科' })!;
    const { item } = await enqueueAnchorGap(seed, ACTOR);
    createdIds.push(item.id);

    const results = await Promise.allSettled([
      claimAnchorItem(item.id, ACTOR, item.version),
      claimAnchorItem(item.id, OTHER, item.version),
    ]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    const failed = results.filter((r) => r.status === 'rejected');
    expect(ok).toHaveLength(1);
    expect(failed).toHaveLength(1);
    const reason = (failed[0] as PromiseRejectedResult).reason as AnchorQueueError;
    expect(reason.code).toBe('CONFLICT');

    const winner = (ok[0] as PromiseFulfilledResult<{ claimedBy: string | null; version: number }>).value;
    expect(winner.claimedBy).toBeTruthy();

    // 释放后可再认领（回到 OPEN）
    const released = await releaseAnchorItem(item.id, winner.claimedBy!, winner.version, '测试释放');
    expect(released.status).toBe('OPEN');
    const reclaimed = await claimAnchorItem(item.id, OTHER, released.version, '重新认领');
    expect(reclaimed.status).toBe('CLAIMED');
    expect(reclaimed.claimedBy).toBe(OTHER);
  });

  it('全生命周期：复核 → 关闭，事件留痕与审计哈希链同事务', async () => {
    if (!requireChain()) return;
    const fp = newFingerprint();
    const seed = buildEnqueueSeed(reportFor(fp, [gap('P0')]), { department: '院感科' })!;
    const { item } = await enqueueAnchorGap(seed, ACTOR);
    createdIds.push(item.id);

    const claimed = await claimAnchorItem(item.id, ACTOR, item.version);
    const reviewed = await reviewAnchorItem(
      claimed.id,
      ACTOR,
      claimed.version,
      'REMEDIATED',
      '已补充 2025 版隔离制度原文命中，逐句回链通过。',
    );
    const closed = await closeAnchorItem(reviewed.id, ACTOR, reviewed.version, 'REMEDIATED', '整改完成并验证。');
    expect(closed.status).toBe('CLOSED');
    expect(closed.closeReason).toBe('REMEDIATED');
    expect(closed.closedBy).toBe(ACTOR);

    const db = getDb();
    const events = await db`
      SELECT event FROM medmuse.anchor_review_events WHERE queue_id = ${item.id} ORDER BY seq
    `;
    const sequence = (events as unknown as { event: string }[]).map((e) => e.event);
    expect(sequence).toEqual(['ENQUEUED', 'CLAIMED', 'REVIEWED', 'CLOSED']);

    const audits = await db`
      SELECT seq, action FROM audit.audit_logs
      WHERE resource_id = ${item.id}::text AND action LIKE 'anchor.review.%'
      ORDER BY seq
    `;
    const actions = (audits as unknown as { action: string }[]).map((a) => a.action);
    expect(actions).toEqual([
      'anchor.review.enqueued',
      'anchor.review.claimed',
      'anchor.review.reviewed',
      'anchor.review.closed',
    ]);
    // 哈希链单调递增：本事务写入的审计 seq 必须大于基线
    const seqs = (audits as unknown as { seq: string }[]).map((a) => Number(a.seq));
    expect(Math.min(...seqs)).toBeGreaterThan(baselineSeq);

    // CLOSED 为终态：不可再认领
    await expectCode(() => claimAnchorItem(item.id, ACTOR, closed.version), 'POLICY_VIOLATION');
  });

  it('策略拒绝：越级迁移与结论/原因不一致都被拦在落库前', async () => {
    if (!requireChain()) return;
    const fp = newFingerprint();
    const seed = buildEnqueueSeed(reportFor(fp, [gap('P1')]), { department: '院感科' })!;
    const { item } = await enqueueAnchorGap(seed, ACTOR);
    createdIds.push(item.id);

    // OPEN 直接复核 → POLICY_VIOLATION（未认领）
    await expectCode(
      () => reviewAnchorItem(item.id, ACTOR, item.version, 'REMEDIATED', '越级复核'),
      'POLICY_VIOLATION',
    );
    // OPEN 直接关闭且原因为 REMEDIATED → POLICY_VIOLATION（清理原因只允许 DUP/SUPERSEDED）
    await expectCode(
      () => closeAnchorItem(item.id, ACTOR, item.version, 'REMEDIATED', '越级关闭'),
      'POLICY_VIOLATION',
    );
    // OPEN 以 SUPERSEDED 清理是允许的
    const cleaned = await closeAnchorItem(item.id, ACTOR, item.version, 'SUPERSEDED', '台账清理');
    expect(cleaned.status).toBe('CLOSED');

    // 复核结论 ACCEPTED 不能直接关闭
    const fp2 = newFingerprint();
    const seed2 = buildEnqueueSeed(reportFor(fp2, [gap('P2')]), { department: '院感科' })!;
    const second = await enqueueAnchorGap(seed2, ACTOR);
    createdIds.push(second.item.id);
    const claimed2 = await claimAnchorItem(second.item.id, ACTOR, second.item.version);
    const reviewed2 = await reviewAnchorItem(second.item.id, ACTOR, claimed2.version, 'ACCEPTED', '确认为历史问题');
    await expectCode(
      () => closeAnchorItem(reviewed2.id, ACTOR, reviewed2.version, 'REMEDIATED', '结论不一致关闭'),
      'OUTCOME_MISMATCH',
    );
    // 重开回到待办后仍可继续处理
    const reopened = await reopenAnchorItem(reviewed2.id, ACTOR, reviewed2.version, '整改不到位，重开');
    expect(reopened.status).toBe('OPEN');
  });

  it('批量取件：FOR UPDATE SKIP LOCKED，按 P0 > P1 > P2 取件', async () => {
    if (!requireChain()) return;
    const dept = `测试科-${newFingerprint().slice(0, 6)}`;
    const seeds = [
      buildEnqueueSeed(reportFor(newFingerprint(), [gap('P2')]), { department: dept })!,
      buildEnqueueSeed(reportFor(newFingerprint(), [gap('P0')]), { department: dept })!,
      buildEnqueueSeed(reportFor(newFingerprint(), [gap('P1')]), { department: dept })!,
    ];
    for (const seed of seeds) {
      const { item } = await enqueueAnchorGap(seed, ACTOR);
      createdIds.push(item.id);
    }
    const picked = await claimNextAnchorItems(ACTOR, 2, { department: dept });
    expect(picked).toHaveLength(2);
    expect(picked[0].priority).toBe('P0');
    expect(picked[1].priority).toBe('P1');
    for (const item of picked) expect(item.status).toBe('CLAIMED');

    const rest = await listAnchorQueue({ department: dept, status: 'OPEN' });
    expect(rest).toHaveLength(1);
    expect(rest[0].priority).toBe('P2');
  });

  // 审计链不可用时：反向证明「业务变更与审计同事务、绝不静默降级」
  it('审计不可用时入队整体失败且不留下任何队列行（同事务回滚证明）', async () => {
    if (chain.ok) {
      // 链可用环境不重复验证该反向路径（正向路径已在上面覆盖）
      const fp = newFingerprint();
      const seed = buildEnqueueSeed(reportFor(fp, [gap('P1')]), { department: '院感科' })!;
      const { item } = await enqueueAnchorGap(seed, ACTOR);
      createdIds.push(item.id);
      expect(item.status).toBe('OPEN');
      return;
    }
    const fp = newFingerprint();
    const seed = buildEnqueueSeed(reportFor(fp, [gap('P0')]), { department: '院感科' })!;
    const before = await listAnchorQueue({ limit: 200 });
    try {
      await enqueueAnchorGap(seed, ACTOR);
      throw new Error('审计链不可用时入队必须失败，但入队成功了');
    } catch (e) {
      expect((e as Error).message.length).toBeGreaterThan(0);
    }
    const after = await listAnchorQueue({ limit: 200 });
    expect(after.length).toBe(before.length);
    expect(after.find((row) => row.dedupeKey === seed.dedupeKey)).toBeUndefined();
    console.warn(`[S10] 审计链不可用，已证明同事务回滚：${chain.reason}`);
  });
});



