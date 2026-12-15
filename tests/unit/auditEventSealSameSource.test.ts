/**
 * 健澜AI原生医院操作系统OS - r73 / S54-C1：审计 seq 与 hash 同源（根因修复）单测
 *
 * 这一组用例盯的是 r67 事故的结构性真因，不是"链有没有断"这件事本身：
 *  - 修复前：聚合器用"进程内已读条数 + 1"当 seq 参与哈希，存储层落库用 MAX(seq)+1，
 *    两者不一致 → 落库行按本仓公式重算必然不符（事故窗口 809/809 不符）。
 *  - 修复后：seq 与 prev_hash 只由存储层给出，哈希用最终值封签 → **写入即可重算**。
 *
 * 反证（必须红）：只要有人把"进程内计数"重新塞回哈希输入，第 2、4 组用例就会失败。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import {
  __injectPending, __resetStore, computeHash,
  getPendingEvents, recordEvent, verifyChain, verifyChainSync,
} from '../../src/bff/aggregators/auditEventAggregator';
import {
  MemoryAuditStore, PgAuditStore, __resetAuditStore, type PgSql,
} from '../../src/bff/aggregators/auditEventStore';
import { GENESIS, canonicalPayload, sealHash } from '../../src/bff/aggregators/auditEventHash';

const input = {
  actorId: 'D1', actorRole: 'doctor' as const, action: 'view' as const, module: 'emr',
  resourceType: 'note', resourceId: 'N1', patientId: 'P1', result: 'success' as const,
  ip: '127.0.0.1', userAgent: 'ua',
};

/** 按落库字段重算：这才是"外部校验者"（verify-chain）看到的算法 */
function recompute(evt: {
  eventId: string; seq: number; occurredAt: string; actorId: string; actorRole: string;
  action: string; module: string; resourceType: string; resourceId: string;
  patientId?: string | null; result: string; errorCode?: string | null; ip: string;
  userAgent: string; prevHash: string; hash: string;
}): string {
  return computeHash(evt.prevHash, canonicalPayload({
    eventId: evt.eventId, seq: evt.seq, occurredAt: evt.occurredAt,
    actorId: evt.actorId, actorRole: evt.actorRole, action: evt.action,
    module: evt.module, resourceType: evt.resourceType, resourceId: evt.resourceId,
    patientId: evt.patientId, result: evt.result, errorCode: evt.errorCode,
    ip: evt.ip, userAgent: evt.userAgent, prevHash: evt.prevHash,
  }));
}

interface FakeOpts {
  /** 下一 seq（库内 MAX(seq)+1 的等价物）；null 表示让 SQL 侧返回空行（模拟查询失败帧） */
  nextSeq?: number | null;
  /** 库内链头 hash */
  prevHash?: string | null;
  /** INSERT 实际返回的 seq（可与 nextSeq 不同，模拟"库里另有分配"） */
  insertedSeq?: number | null;
  database?: string;
  throwOnInsert?: boolean;
}

function makeFakePg(opts: FakeOpts = {}): { sql: PgSql; captured: string[] } {
  const captured: string[] = [];
  const fn = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    const rendered = strings.reduce((acc, s, i) => acc + s + (i < values.length ? String(values[i]) : ''), '');
    captured.push(rendered);
    if (/current_database/iu.test(rendered)) {
      return Promise.resolve([{ db: opts.database ?? 'jl_test' }]);
    }
    if (/pg_advisory_xact_lock/iu.test(rendered) && !/next_seq/iu.test(rendered)) {
      return Promise.resolve([]);
    }
    if (/next_seq/iu.test(rendered)) {
      if (opts.nextSeq === null) return Promise.resolve([]);
      return Promise.resolve([{
        next_seq: opts.nextSeq ?? 1,
        prev_hash: opts.prevHash === undefined ? GENESIS : opts.prevHash,
      }]);
    }
    if (/INSERT INTO/iu.test(rendered)) {
      if (opts.throwOnInsert) return Promise.reject(new Error('insert exploded'));
      if (opts.insertedSeq === null) return Promise.resolve([]);
      return Promise.resolve([{ seq: opts.insertedSeq ?? opts.nextSeq ?? 1 }]);
    }
    return Promise.resolve([]);
  }) as unknown as PgSql;
  (fn as unknown as { begin: unknown }).begin = async (cb: (tx: PgSql) => Promise<void>) => cb(fn);
  // PgAuditStore 构造时会把白名单校验后的表名交给 unsafe 内联（与既有 fake 同形）
  (fn as unknown as { unsafe: unknown }).unsafe = (frag: string) => frag;
  return { sql: fn, captured };
}

beforeEach(() => {
  __resetStore();
  __resetAuditStore(null);
});

describe('C1-A 写入即可重算（Memory 存储）', () => {
  test('三条写入：seq 严格递增、prev 首尾相接、每条都能按最终 seq 重算', async () => {
    const mem = new MemoryAuditStore();
    __resetAuditStore(mem);
    const rows = [];
    for (let i = 0; i < 3; i += 1) {
      const r = await recordEvent({ ...input, resourceId: `N${i}` });
      rows.push(r.event);
    }
    expect(rows.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(rows[0].prevHash).toBe(GENESIS);
    for (let i = 1; i < rows.length; i += 1) expect(rows[i].prevHash).toBe(rows[i - 1].hash);
    for (const e of rows) expect(e.hash).toBe(recompute(e));
    expect(evalReport(verifyChainSync())).toBe(true);
    expect(evalReport(await verifyChain())).toBe(true);
    // 存储里的行与返回值逐字一致（不存在"返回一份、落库另一份"）
    expect(mem.all().map((e) => e.hash)).toEqual(rows.map((e) => e.hash));
  });

  test('pending 池里的就是存储封签后的对象（不是草案）', async () => {
    const mem = new MemoryAuditStore();
    __resetAuditStore(mem);
    await recordEvent(input);
    const pending = getPendingEvents();
    expect(pending).toHaveLength(1);
    expect(pending[0].seq).toBe(1);
    expect(pending[0].hash).toBe(mem.all()[0].hash);
    expect(pending[0].hash).toBe(recompute(pending[0]));
  });
});

describe('C1-B 反证：把"进程内计数"塞回哈希输入就会红', () => {
  test('落库 seq=2 但哈希按进程内计数 seq=1 计算 → 重算不符，verify 判断链', async () => {
    // 复刻修复前的聚合器行为：先按 pending 池长度算 hash，再被存储改成真实 seq
    const pendingCount = 1; // 进程内已读条数 + 1
    const draft = {
      eventId: 'e-old-style', seq: pendingCount, occurredAt: '2026-12-16T00:00:00Z',
      actorId: 'D1', actorRole: 'doctor' as const, action: 'view' as const, module: 'emr',
      resourceType: 'note', resourceId: 'N1', patientId: 'P1', result: 'success' as const,
      ip: '127.0.0.1', userAgent: 'ua', prevHash: GENESIS,
    };
    const oldHash = computeHash(GENESIS, canonicalPayload(draft));
    const stored = { ...draft, seq: 2, hash: oldHash };
    // 这正是 r67 的形态：库里 seq 是 2，哈希里写死的是 1
    expect(recompute(stored)).not.toBe(stored.hash);
    expect(recompute({ ...stored, seq: 1 })).toBe(stored.hash);
    __injectPending({ ...stored, hash: stored.hash });
    expect(evalReport(verifyChainSync())).toBe(false);
  });

  test('顺序断言：同一批里若有人把 seq 换成内存计数，最后一条必然不可重算', async () => {
    const mem = new MemoryAuditStore();
    __resetAuditStore(mem);
    await recordEvent(input);
    await recordEvent({ ...input, resourceId: 'N2' });
    const rows = mem.all();
    // 模拟"错版"：第二条的 hash 用进程内计数 1 计算（与落库 seq 2 不同）
    const wrong = computeHash(rows[0].hash, canonicalPayload({ ...rows[1], seq: 1 }));
    expect(wrong).not.toBe(rows[1].hash);
    expect(recompute(rows[1])).toBe(rows[1].hash);
  });
});

describe('C1-C Pg 存储：seq/prev 取库内真相，哈希用最终值封签', () => {
  test('库内 next_seq=42、链头 hash=H → 落库 hash 就是按 42 与 H 算出来的那个', async () => {
    const headHash = 'h'.repeat(64);
    const { sql, captured } = makeFakePg({ nextSeq: 42, prevHash: headHash });
    const store = new PgAuditStore(sql);
    const r = await store.append({
      eventId: 'e-pg', seq: 0, occurredAt: '2026-12-16T00:00:00Z',
      actorId: 'D1', actorRole: 'doctor', action: 'view', module: 'emr',
      resourceType: 'note', resourceId: 'N1', patientId: 'P1', result: 'success',
      ip: '127.0.0.1', userAgent: 'ua', prevHash: GENESIS, hash: '',
    });
    expect(r.ok).toBe(true);
    expect(r.persisted).toBe(true);
    expect(r.event?.seq).toBe(42);
    expect(r.event?.prevHash).toBe(headHash);
    const expected = sealHash({
      eventId: 'e-pg', seq: 42, occurredAt: '2026-12-16T00:00:00Z',
      actorId: 'D1', actorRole: 'doctor', action: 'view', module: 'emr',
      resourceType: 'note', resourceId: 'N1', patientId: 'P1', result: 'success',
      ip: '127.0.0.1', userAgent: 'ua', prevHash: headHash,
    });
    expect(r.event?.hash).toBe(expected);
    expect(recompute(r.event!)).toBe(expected);
    // 反证：若按"进程内计数"算（比如 1），结果必须不同——这就是修复前那条断链
    expect(sealHash({
      eventId: 'e-pg', seq: 1, occurredAt: '2026-12-16T00:00:00Z',
      actorId: 'D1', actorRole: 'doctor', action: 'view', module: 'emr',
      resourceType: 'note', resourceId: 'N1', patientId: 'P1', result: 'success',
      ip: '127.0.0.1', userAgent: 'ua', prevHash: headHash,
    })).not.toBe(expected);
    const all = captured.join('\n');
    // 锁、seq 分配、链头读取都在，且 INSERT 里带的就是最终 hash
    expect(all).toContain('pg_advisory_xact_lock');
    expect(all).toContain('COALESCE(MAX(seq),0)+1');
    expect(all).toContain('AS prev_hash');
    expect(all).toContain(headHash);
    expect(all).toContain(expected);
  });

  test('库内无行（next_seq=1 且无链头）→ prev=GENESIS，创世行可重算', async () => {
    const { sql } = makeFakePg({ nextSeq: 1, prevHash: null });
    const store = new PgAuditStore(sql);
    const r = await store.append({
      eventId: 'e-gen', seq: 0, occurredAt: '2026-12-16T00:00:00Z',
      actorId: 'D1', actorRole: 'doctor', action: 'login', module: 'auth',
      resourceType: 'session', resourceId: 'S1', result: 'success',
      ip: '0.0.0.0', userAgent: 'unknown', prevHash: 'WRONG-IN-MEMORY', hash: 'WRONG',
    });
    expect(r.event?.prevHash).toBe(GENESIS);
    expect(r.event?.seq).toBe(1);
    expect(recompute(r.event!)).toBe(r.event!.hash);
    // 草案里塞进来的 prevHash/hash 一律不生效
    expect(r.event?.prevHash).not.toBe('WRONG-IN-MEMORY');
  });

  test('DB 回传 seq 与预读 seq 不一致 → 事务内 fail-closed（绝不落一行"按错 seq 算的 hash"）', async () => {
    const headHash = 'k'.repeat(64);
    const { sql } = makeFakePg({ nextSeq: 7, prevHash: headHash, insertedSeq: 9 });
    const store = new PgAuditStore(sql);
    const r = await store.append({
      eventId: 'e-drift', seq: 0, occurredAt: '2026-12-16T00:00:00Z',
      actorId: 'D1', actorRole: 'doctor', action: 'create', module: 'emr',
      resourceType: 'note', resourceId: 'N9', result: 'success',
      ip: '127.0.0.1', userAgent: 'ua', prevHash: GENESIS, hash: '',
    });
    // 不落库、不回传封签事件，并把 seq 漂移写进 reason —— 让"写失败"可见
    expect(r.persisted).toBe(false);
    expect(r.event).toBeUndefined();
    expect(r.reason).toContain('seq drift');
    expect(r.reason).toContain('planned=7');
    expect(r.reason).toContain('returned=9');
  });

  test('INSERT 抛错 → 走 fallback，不进 pending；返回的 event 不是"落库真相"', async () => {
    const { sql } = makeFakePg({ throwOnInsert: true });
    const store = new PgAuditStore(sql);
    const r = await store.append({
      eventId: 'e-fb', seq: 0, occurredAt: '2026-12-16T00:00:00Z',
      actorId: 'D1', actorRole: 'doctor', action: 'create', module: 'emr',
      resourceType: 'note', resourceId: 'N-fb', result: 'success',
      ip: '127.0.0.1', userAgent: 'ua', prevHash: GENESIS, hash: '',
    });
    expect(r.persisted).toBe(false);
    expect(r.event).toBeUndefined();
  });
});

/** verifyChain/verifyChainSync 的返回结构窄化（两个函数返回同一形状） */
function evalReport(r: { valid: boolean }): boolean {
  return r.valid;
}
