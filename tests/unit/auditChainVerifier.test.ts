/**
 * r72 / S53-C1：审计链只读校验器（scripts/audit/verify-chain.ts）的用例
 *
 * 覆盖四件事：
 *  1) canonical / computeHash 的字段顺序与公式被钉死（与 auditEventAggregator 逐字一致）；
 *  2) 四类断点各自可判：prev_hash 不匹配 / hash 重算不符 / 时间倒序 / 缺字段；
 *  3) 分段统计：事故窗口（默认 2895–3703）与事故前（≤2894）分别计数，链重启点单独计；
 *  4) 反证：干净链必须零断点；把内容改掉、把 prev 改掉、把时间调早，都必须判出来——
 *     不许"什么都没查出来"也算通过。
 *
 * 与既有 `tests/unit/auditChainVerify.test.ts`（P5-22 内存链 verifyChainSync）用途不同：
 * 那份测内存实现，这份测"从库里读出来的行能不能被独立重算"。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';

import {
  DEFAULT_ACCIDENT_FROM,
  DEFAULT_ACCIDENT_TO,
  GENESIS,
  buildReport,
  canonical,
  checkRow,
  computeHash,
  formatReport,
  type ChainRow,
} from '../../scripts/audit/verify-chain';

/** 造一行"按本仓公式自洽"的记录：hash 由 prev + canonical 真算出来 */
function row(seq: number, prevHash: string, patch: Partial<ChainRow> = {}): ChainRow {
  const base: ChainRow = {
    seq,
    eventId: `e-${seq}`,
    occurredAt: new Date(Date.UTC(2026, 11, 15, 0, 0, seq)),
    actorId: 'u-1',
    actorRole: 'doctor',
    action: 'create',
    module: 'm',
    resourceType: 'order',
    resourceId: `O-${seq}`,
    patientId: null,
    result: 'success',
    errorCode: null,
    ip: '127.0.0.1',
    userAgent: 'ua',
    prevHash,
    hash: null,
    ...patch,
  };
  const hash = computeHash(base.prevHash as string, canonical(base));
  return { ...base, hash };
}

describe('canonical / computeHash 口径', () => {
  it('canonical 是固定字段顺序的 JSON，不含 hash 自身，patientId/errorCode 用 null', () => {
    const r = row(1, GENESIS);
    const text = canonical(r);
    expect(text.startsWith('{"eventId":"e-1","seq":1,"occurredAt":"2026-12-15T00:00:01.000Z"')).toBe(true);
    expect(text).toContain('"patientId":null');
    expect(text).toContain('"errorCode":null');
    expect(text).toContain(`"prevHash":"${GENESIS}"}`);
    expect(text).not.toContain('"hash"');
  });

  it('computeHash = sha256(prevHash + "|" + canonical)', () => {
    const prev = 'a'.repeat(64);
    const payload = '{"x":1}';
    const expected = createHash('sha256').update(`${prev}|${payload}`, 'utf8').digest('hex');
    expect(computeHash(prev, payload)).toBe(expected);
    expect(computeHash(prev, payload)).toHaveLength(64);
  });
});

describe('checkRow 四类断点', () => {
  it('自洽行零断点', () => {
    const res = checkRow(row(2, GENESIS), GENESIS, null);
    expect(res.kinds).toEqual([]);
    expect(res.computed).toBe(row(2, GENESIS).hash);
  });

  it('prev_hash 不匹配即判 prev_mismatch（链重启点亦然）', () => {
    const res = checkRow(row(2, GENESIS), 'c'.repeat(64), null);
    expect(res.kinds).toContain('prev_mismatch');
    expect(res.detail).toContain('prev_hash≠上一行 hash');
  });

  it('内容被改一行 → hash_recompute（反证：不许静默通过）', () => {
    const r = row(3, 'd'.repeat(64));
    const res = checkRow({ ...r, result: 'failure' }, 'd'.repeat(64), null);
    expect(res.kinds).toContain('hash_recompute');
    expect(res.detail).toContain('可能是写入时字段口径不同');
  });

  it('时间倒序即判 time_regression', () => {
    const r = row(4, 'e'.repeat(64), { occurredAt: new Date(Date.UTC(2026, 10, 1)) });
    const res = checkRow(r, 'e'.repeat(64), new Date(Date.UTC(2026, 11, 1)));
    expect(res.kinds).toContain('time_regression');
    expect(res.detail).toContain('时间倒序');
  });

  it('hash 非 64 位小写 hex 或必填字段为空 → missing_fields', () => {
    const r = row(5, 'f'.repeat(64));
    const res = checkRow({ ...r, hash: 'ABC' }, 'f'.repeat(64), null);
    expect(res.kinds).toContain('missing_fields');
    expect(res.detail).toContain('hash 非 64 位小写 hex');
    const res2 = checkRow({ ...r, actorId: null }, 'f'.repeat(64), null);
    expect(res2.kinds).toContain('missing_fields');
    expect(res2.detail).toContain('缺字段：actor_id');
  });
});

describe('buildReport 分段统计', () => {
  it('干净单链：零断点、链头一致、结论写"链完整"', () => {
    const r1 = row(1, GENESIS);
    const r2 = row(2, r1.hash as string);
    const r3 = row(3, r2.hash as string);
    const report = buildReport([r1, r2, r3], { headSeq: 3, headHash: r3.hash, present: true }, {
      auditLogs: { rows: 0, maxSeq: null, headHash: null },
    });
    expect(report.breakpoints).toHaveLength(0);
    expect(report.total.breaks).toBe(0);
    expect(report.selfConsistent.total).toBe(3);
    expect(report.genesisRestarts.total).toBe(1);
    expect(report.chainStateConsistent).toBe(true);
    expect(report.conclusion).toContain('链完整');
  });

  it('事故窗口与事故前的断点分开计数（窗口口径 2895–3703，可覆盖）', () => {
    const p1 = row(2893, GENESIS);
    const p2 = row(2894, p1.hash as string);
    const tamperedPre: ChainRow = { ...p2, result: 'failure' };
    const a1 = row(2895, GENESIS);
    const tamperedAcc: ChainRow = { ...a1, action: 'login' };
    const a2 = row(3703, `${(a1.hash as string).slice(0, 63)}0`, {
      occurredAt: new Date(Date.UTC(2026, 0, 1)),
    });

    const report = buildReport([p1, tamperedPre, tamperedAcc, a2], { headSeq: 0, headHash: GENESIS, present: true }, {
      auditLogs: { rows: 10, maxSeq: 11, headHash: 'x' },
    });

    expect(report.preAccident.rows).toBe(2);
    expect(report.accident.rows).toBe(2);
    expect(report.preAccident.breaks).toBe(1);
    expect(report.accident.breaks).toBe(2);
    expect(report.genesisRestarts).toEqual({ total: 2, pre: 1, accident: 1 });
    expect(report.selfConsistent.total).toBe(2);
    expect(report.chainStateStale).toBe(true);
    expect(report.chainStateConsistent).toBe(false);
    expect(report.conclusion).toContain(String(DEFAULT_ACCIDENT_FROM));
    expect(report.conclusion).toContain('滞后于 audit.audit_logs');
  });

  it('formatReport 把关键读数逐条打出来（人可读）', () => {
    const r1 = row(1, GENESIS);
    const report = buildReport([r1], { headSeq: 1, headHash: r1.hash, present: true }, {
      accidentFrom: DEFAULT_ACCIDENT_FROM,
      accidentTo: DEFAULT_ACCIDENT_TO,
    });
    const text = formatReport(report).join('\n');
    expect(text).toContain('断点：总=0');
    expect(text).toContain('GENESIS 重启=1');
    expect(text).toContain('结论：');
  });
});
