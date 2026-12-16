/**
 * 健澜AI原生医院操作系统OS - r73 / S54-C2：审计链**增量哨兵**判定单测
 *
 * 目标是把"每轮全表重扫 3703 行、刷同样的数字"换成"只判新增 + 核对历史没被动过"：
 *  - 新增行条条可重算 → GREEN；
 *  - 新增行任一不可重算/断链/缺字段/seq 断档 → RED（新债，必须红）；
 *  - 历史区间行数/最大 seq/链头 hash 任一变化 → RED（HistoryDrift）；
 *  - 历史断点是已登记存量：不阻塞，但必须带在 legacy 字段里。
 *
 * 反证（必须红）：把"进程内计数当 seq 参与哈希"的旧写法造出来的新行喂进去，判定必须 RED。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { describe, expect, test } from 'bun:test';
import {
  BASELINE_SCHEMA, buildBaseline, buildReport, canonical, computeHash,
  judgeIncrement, parseBaseline, type ChainBaseline, type ChainRow, type VerifyReport,
} from '../../scripts/audit/verify-chain';

type Row = ChainRow & { hash: string };

function row(seq: number, prevHash: string, opts: { occurredAt?: string; hashOverride?: string; seqForHash?: number } = {}): Row {
  const base: Omit<ChainRow, 'hash'> = {
    seq,
    eventId: `evt-${seq}`,
    occurredAt: new Date(opts.occurredAt ?? `2026-12-16T00:00:0${seq % 10}Z`),
    actorId: 'D1',
    actorRole: 'doctor',
    action: 'view',
    module: 'emr',
    resourceType: 'note',
    resourceId: `N-${seq}`,
    patientId: 'P1',
    result: 'success',
    errorCode: null,
    ip: '127.0.0.1',
    userAgent: 'ua',
    prevHash,
  };
  // seqForHash：造"旧写法"时用进程内计数替代真实 seq（反证用）
  const hashInput = opts.seqForHash === undefined ? base : { ...base, seq: opts.seqForHash };
  const hash = opts.hashOverride ?? computeHash(prevHash, canonical(hashInput));
  return { ...base, hash } as Row;
}

function chain(count: number, from = 1, startPrev = 'GENESIS'): Row[] {
  const out: Row[] = [];
  let prev = startPrev;
  for (let i = 0; i < count; i += 1) {
    const r = row(from + i, prev);
    out.push(r);
    prev = r.hash;
  }
  return out;
}

function report(rows: ChainRow[]): VerifyReport {
  return buildReport(rows, { headSeq: null, headHash: null, present: false });
}

function baselineOf(rows: ChainRow[]): ChainBaseline {
  const base = buildBaseline(report(rows));
  const last = rows[rows.length - 1];
  base.headHash = last.hash;
  base.headOccurredAt = last.occurredAt ? last.occurredAt.toISOString() : null;
  return base;
}

describe('C2-A 基线快照', () => {
  test('基线只记数字与接续点，不写任何内容', () => {
    const rows = chain(5);
    const base = baselineOf(rows);
    expect(base.schema).toBe(BASELINE_SCHEMA);
    expect(base.maxSeq).toBe(5);
    expect(base.rowCount).toBe(5);
    expect(base.headHash).toBe(rows[4].hash);
    expect(base.breakpointsTotal).toBe(0);
    expect(base.legacyVerdict).toBe('registered-legacy-debt');
  });

  test('基线文件缺字段/错 schema 直接抛，不静默退化', () => {
    expect(() => parseBaseline('{"schema":"other"}')).toThrow();
    expect(() => parseBaseline('{"schema":"audit-chain-baseline/v1"}')).toThrow(/maxSeq/);
    const ok = parseBaseline(JSON.stringify(baselineOf(chain(2))));
    expect(ok.maxSeq).toBe(2);
  });
});

describe('C2-B 增量判定', () => {
  test('新增行条条可重算 → GREEN（历史断点照旧带出，不阻塞）', () => {
    const hist = chain(3);
    const base = baselineOf(hist);
    base.breakpointsTotal = 9;
    base.selfConsistentTotal = 1;
    const added = chain(2, 4, hist[2].hash);
    const v = judgeIncrement(base, {
      histCount: 3, histMaxSeq: 3, histHeadHash: hist[2].hash, newRows: added,
    });
    expect(v.verdict).toBe('GREEN');
    expect(v.newRows).toBe(2);
    expect(v.newBreaks).toBe(0);
    expect(v.newDebt).toEqual([]);
    expect(v.legacy.breakpointsTotal).toBe(9);
    expect(v.continuity.ok).toBe(true);
  });

  test('新增行 hash 不可重算 → RED（新债）', () => {
    const hist = chain(3);
    const base = baselineOf(hist);
    const bad = { ...row(4, hist[2].hash ?? ''), hash: 'f'.repeat(64) };
    const v = judgeIncrement(base, {
      histCount: 3, histMaxSeq: 3, histHeadHash: hist[2].hash, newRows: [bad],
    });
    expect(v.verdict).toBe('RED');
    expect(v.newDebt).toEqual([4]);
    expect(v.reasons.join('\n')).toContain('hash_recompute');
  });

  test('新增行 prev 不接 → RED', () => {
    const hist = chain(3);
    const base = baselineOf(hist);
    const disconnected = row(4, 'd'.repeat(64));
    const v = judgeIncrement(base, {
      histCount: 3, histMaxSeq: 3, histHeadHash: hist[2].hash, newRows: [disconnected],
    });
    expect(v.verdict).toBe('RED');
    expect(v.reasons.join('\n')).toContain('prev_mismatch');
  });

  test('新增行 seq 断档 → RED（断档段无法验证）', () => {
    const hist = chain(3);
    const base = baselineOf(hist);
    const gap = row(5, hist[2].hash ?? '');
    const v = judgeIncrement(base, {
      histCount: 3, histMaxSeq: 3, histHeadHash: hist[2].hash, newRows: [gap],
    });
    expect(v.verdict).toBe('RED');
    expect(v.continuity.ok).toBe(false);
    expect(v.continuity.gapSeqs).toEqual([5]);
    expect(v.reasons.join('\n')).toContain('断档');
  });

  test('历史行数/最大 seq/链头任一变化 → RED（HistoryDrift）', () => {
    const hist = chain(3);
    const base = baselineOf(hist);
    const v = judgeIncrement(base, {
      histCount: 2, histMaxSeq: 3, histHeadHash: hist[2].hash, newRows: [],
    });
    expect(v.verdict).toBe('RED');
    expect(v.history.drift).toBe(true);
    expect(v.history.countOk).toBe(false);
  });

  test('没有新增行 → GREEN，但明确说"无新增内容"', () => {
    const hist = chain(3);
    const base = baselineOf(hist);
    const v = judgeIncrement(base, {
      histCount: 3, histMaxSeq: 3, histHeadHash: hist[2].hash, newRows: [],
    });
    expect(v.verdict).toBe('GREEN');
    expect(v.newRows).toBe(0);
    expect(v.reasons.join('\n')).toContain('没有新增行');
  });
});

describe('C2-C 反证：旧写法（进程内计数当 seq）产生的新行必须判 RED', () => {
  test('落库 seq=4、哈希按进程内计数 3 算 → 新债', () => {
    const hist = chain(3);
    const base = baselineOf(hist);
    // 修复前的形态：哈希输入里的 seq 是"进程内已读条数"（3），而落库 seq 是 4
    const oldStyle = row(4, hist[2].hash, { seqForHash: 3 });
    const v = judgeIncrement(base, {
      histCount: 3, histMaxSeq: 3, histHeadHash: hist[2].hash, newRows: [oldStyle],
    });
    expect(v.verdict).toBe('RED');
    expect(v.newDebt).toEqual([4]);
    expect(v.newBreaks).toBe(1);
  });

  test('同一批里第二条用旧写法 → 只有那一条是债，第一条仍判对', () => {
    const hist = chain(3);
    const base = baselineOf(hist);
    const good = row(4, hist[2].hash ?? '');
    const badSeq = row(5, good.hash ?? '', { seqForHash: 4 });
    const v = judgeIncrement(base, {
      histCount: 3, histMaxSeq: 3, histHeadHash: hist[2].hash, newRows: [good, badSeq],
    });
    expect(v.verdict).toBe('RED');
    expect(v.newRows).toBe(2);
    expect(v.newDebt).toEqual([5]);
  });

  test('r74：空基线（maxSeq=0/rowCount=0）历史区读到 null → 不算 HistoryDrift，首行仍从 seq=1 起判', () => {
    // 空表上建的基线是 legitimité 状态（新部署首跑）。历史区永远读不到行，调用方按约定给 null，
    // 不能因此每轮误判"历史被动过"。
    const empty: ChainBaseline = {
      schema: BASELINE_SCHEMA,
      capturedAt: '2026-12-16T00:00:00.000Z',
      table: 'audit.events',
      maxSeq: 0,
      rowCount: 0,
      headHash: null,
      headOccurredAt: null,
      breakpointsTotal: 0,
      selfConsistentTotal: 0,
      genesisRestarts: 0,
      accidentWindow: { from: 2895, to: 3703 },
      accidentBreaks: 0,
      preAccidentBreaks: 0,
      breakSeqs: [],
      legacyVerdict: 'registered-legacy-debt',
    };
    const first = row(1, 'GENESIS');
    const v = judgeIncrement(empty, { histCount: 0, histMaxSeq: null, histHeadHash: null, newRows: [first] });
    expect(v.history.drift).toBe(false);
    expect(v.history.maxSeqOk).toBe(true);
    expect(v.verdict).toBe('GREEN');
    expect(v.continuity.firstSeq).toBe(1);
    expect(v.newDebt).toEqual([]);
  });

  test('r74：非空基线被掏空（histCount=0 / histMaxSeq=null）→ 仍判 HistoryDrift RED（这条钉住"没放宽"）', () => {
    const hist = chain(3);
    const base = baselineOf(hist);
    const v = judgeIncrement(base, { histCount: 0, histMaxSeq: null, histHeadHash: null, newRows: [] });
    expect(v.history.countOk).toBe(false);
    expect(v.history.maxSeqOk).toBe(false);
    expect(v.history.drift).toBe(true);
    expect(v.verdict).toBe('RED');
  });
});
