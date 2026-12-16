/**
 * r76 / S57-C3：链完整性门禁「newRows=0 盲区」的棘轮
 *
 * 问题：基线之后没有新增行时，增量段其实什么都没判，但门禁输出还是 pass ——
 * "这次没验到东西"很容易被读成"链完好"。修法两条：
 *   ① 无新增行 → 显式 `NO_NEW_CONTENT` 标记（ok=true，但 detail 写明不构成背书）；
 *   ② 背书改由**全表复算**给出：与登记的行数/断点/GENESIS/自洽/链头逐项比对，任一项漂移即 LIVE_FULL_DRIFT。
 */
import { describe, expect, test } from 'bun:test';

import { judgeFullRecount, judgeIncrementLeg } from '../../scripts/ci/auditChainIntegrityGate';

const guard = {
  schema: 'audit-chain-baseline-guard/v1',
  database: 'jlmedaios',
  baselineSha256: 'X',
  minRowCount: 3703,
  minMaxSeq: 3703,
  headHash: 'de66373098e4b6c586f6bb00cea7037b9987a7dcd185432b442e1edec77effeb',
  breakpointsTotal: 2150,
  genesisRestarts: 622,
  selfConsistentTotal: 1553,
  hashPins: [],
} as unknown as Parameters<typeof judgeFullRecount>[1];

describe('增量段：无新增行必须显式说"没验到东西"', () => {
  test('newRows=0 → 出现 NO_NEW_CONTENT 标记，且 detail 明写不构成链完好背书', () => {
    const j = judgeIncrementLeg({ verdict: 'GREEN', newRows: 0, newBreaks: 0, history: { drift: false }, reasons: [] });
    const marker = j.checks.find((c) => c.code === 'NO_NEW_CONTENT');
    expect(marker).toBeDefined();
    expect(marker!.ok).toBe(true);
    expect(marker!.detail).toContain('不构成"链完好"背书');
    expect(j.noNewContent).toBe(true);
    expect(j.ok).toBe(true);
  });

  test('有新行且 GREEN → 不出现 NO_NEW_CONTENT（有内容就真判）', () => {
    const j = judgeIncrementLeg({ verdict: 'GREEN', newRows: 3, newBreaks: 0, history: { drift: false }, reasons: [] });
    expect(j.checks.some((c) => c.code === 'NO_NEW_CONTENT')).toBe(false);
    expect(j.noNewContent).toBe(false);
    expect(j.ok).toBe(true);
  });

  test('有新行但断裂 → LIVE_CHAIN_RED（红，不因"有内容"而放过）', () => {
    const j = judgeIncrementLeg({ verdict: 'RED', newRows: 2, newBreaks: 1, history: { drift: false }, reasons: ['prev_mismatch'] });
    expect(j.ok).toBe(false);
    expect(j.checks.find((c) => c.code === 'LIVE_CHAIN_RED')?.detail).toContain('prev_mismatch');
  });

  test('drift=true 即红（历史段漂移不许算绿）', () => {
    const j = judgeIncrementLeg({ verdict: 'GREEN', newRows: 1, newBreaks: 0, history: { drift: true }, reasons: [] });
    expect(j.ok).toBe(false);
  });
});

describe('全表复算：把"没验到"换成"整链与登记逐项一致"', () => {
  const goodReport = {
    rowCount: 3703,
    total: { breaks: 2150 },
    selfConsistent: { total: 1553 },
    genesisRestarts: { total: 622 },
    auditLogs: { headHash: guard.headHash },
  };

  test('与登记逐项一致 → OK', () => {
    const j = judgeFullRecount(goodReport, guard, guard.headHash);
    expect(j.ok).toBe(true);
    expect(j.checks[0]!.code).toBe('OK');
    expect(j.checks[0]!.detail).toContain('与登记逐项一致');
  });

  test('断点数漂移 2150→2151 → LIVE_FULL_DRIFT（红，不许"复算跑通即算数"）', () => {
    const j = judgeFullRecount({ ...goodReport, total: { breaks: 2151 } }, guard, guard.headHash);
    expect(j.ok).toBe(false);
    expect(j.checks[0]!.code).toBe('LIVE_FULL_DRIFT');
    expect(j.checks[0]!.detail).toContain('2151');
  });

  test('行数低于下限 → 红（比如有人清过表）', () => {
    const j = judgeFullRecount({ ...goodReport, rowCount: 3000 }, guard, guard.headHash);
    expect(j.ok).toBe(false);
    expect(j.checks[0]!.detail).toContain('下限');
  });

  test('GENESIS 重启数被写小 → 红', () => {
    const j = judgeFullRecount({ ...goodReport, genesisRestarts: { total: 1 } }, guard, guard.headHash);
    expect(j.ok).toBe(false);
  });

  test('链头读数失败（storage head 取不到）→ 红，不许当成一致', () => {
    const j = judgeFullRecount(goodReport, guard, null);
    expect(j.ok).toBe(false);
    expect(j.checks[0]!.detail).toContain('读数失败');
  });

  test('链头不一致 → 红', () => {
    const j = judgeFullRecount(goodReport, guard, 'deadbeef');
    expect(j.ok).toBe(false);
  });

  test('复算报告解析不出来 → LIVE_FULL_UNREADABLE（不许当成"没问题"）', () => {
    const j = judgeFullRecount(null, guard, guard.headHash);
    expect(j.ok).toBe(false);
    expect(j.checks[0]!.code).toBe('LIVE_FULL_UNREADABLE');
  });
});
