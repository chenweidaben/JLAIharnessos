/**
 * 健澜AI原生医院操作系统OS - r75 / S56-C1：跨进程重启链连续性判定单测
 *
 * 45 天事故的真实机制是"每次起进程另起一链"（622 处 prev_hash=GENESIS）：
 * 同进程内 seq 连续、hash 可重算都能成立，但冷启的新进程把 prev_hash 从内存队尾
 * 取成 null → GENESIS，于是每重启一次就断一次链。
 *
 * 本单测只锁 `judgeContinuity` 的判定口径（不连库、不写库）：
 *  - 正常形态：B 首条 seq = A 末条 +1、prev_hash = A 链头、非 GENESIS、全表 GENESIS 计数=1 → 三条判据全 true；
 *  - 事故形态：B 首条 prev_hash=GENESIS（即使 seq 连续）→ `prevLinksHead`/`prevNotGenesis` 必须 false；
 *  - seq 断档（B 首条 = A 末条 +2）→ `seqContinues` 必须 false；
 *  - GENESIS 计数 >1（多次重启、多链并存）→ `genesisCountOk` 必须 false。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { describe, expect, test } from 'bun:test';
import { judgeContinuity, type WrittenRow } from '../../scripts/audit/restart-continuity-proof';

function row(seq: number, prevHash: string, hash?: string): WrittenRow {
  return {
    seq,
    occurredAt: `2026-12-16T03:08:${String(seq).padStart(2, '0')}.000Z`,
    prevHash,
    hash: hash ?? `h${seq}`,
    eventId: `evt-${seq}`,
    persisted: true,
  };
}

const GENESIS = 'GENESIS';

describe('judgeContinuity：跨进程重启后的链连续性判定', () => {
  test('正常形态：A 3 条 → 新进程 B 首条 seq=4、prev=A 链头 → 三条判据全 true', () => {
    const a = [row(1, GENESIS), row(2, 'h1'), row(3, 'h2')];
    const b = [row(4, 'h3'), row(5, 'h4')];
    const v = judgeContinuity(a, b, 1);
    expect(v.seqContinues).toBe(true);
    expect(v.prevLinksHead).toBe(true);
    expect(v.prevNotGenesis).toBe(true);
    expect(v.genesisCount).toBe(1);
    expect(v.genesisCountOk).toBe(true);
  });

  test('事故形态：seq 仍连续但 prev_hash 重置为 GENESIS → 接链与去 GENESIS 判据必须 false', () => {
    const a = [row(1, GENESIS), row(2, 'h1'), row(3, 'h2')];
    const b = [row(4, GENESIS, 'hB1'), row(5, 'hB1')];
    const v = judgeContinuity(a, b, 2);
    expect(v.seqContinues).toBe(true);
    expect(v.prevLinksHead).toBe(false);
    expect(v.prevNotGenesis).toBe(false);
    expect(v.genesisCount).toBe(2);
    expect(v.genesisCountOk).toBe(false);
  });

  test('seq 断档：新进程 B 首条跳到 A 末条 +2 → seqContinues 必须 false', () => {
    const a = [row(1, GENESIS), row(3, 'h1')];
    const b = [row(5, 'h3')];
    const v = judgeContinuity(a, b, 1);
    expect(v.seqContinues).toBe(false);
  });

  test('空输入：A 或 B 为空时不得误判为连续（必须 false，不得因为 undefined 比较成 true）', () => {
    const v1 = judgeContinuity([], [row(1, GENESIS)], 1);
    expect(v1.seqContinues).toBe(false);
    expect(v1.prevLinksHead).toBe(false);
    expect(v1.prevNotGenesis).toBe(false);
    const v2 = judgeContinuity([row(1, GENESIS), row(2, 'h1')], [], 1);
    expect(v2.seqContinues).toBe(false);
    expect(v2.prevLinksHead).toBe(false);
    expect(v2.prevNotGenesis).toBe(false);
  });

  test('全表 GENESIS 计数=0（连起点都没有）也不算通过 → genesisCountOk 必须 false', () => {
    const v = judgeContinuity([row(1, 'hZ')], [row(2, 'h1')], 0);
    expect(v.genesisCountOk).toBe(false);
  });
});
