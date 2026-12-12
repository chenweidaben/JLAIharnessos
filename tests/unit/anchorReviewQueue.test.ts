/**
 * S10 C1 单测：证据锚定缺口复核队列的纯策略层。
 *
 * 覆盖：聚合键（指纹 + 科室）、P0>P1>P2 优先级与排序、四态状态机（越级/跳步拒绝）、
 * 关闭原因与复核结论的语义一致性、PASS（无缺口）不入队。
 */
import { describe, expect, it } from 'bun:test';

import {
  buildEnqueueSeed,
  compareQueueOrder,
  dedupeKeyFor,
  highestPriority,
  isCloseReasonConsistentWithOutcome,
  isTransitionAllowed,
  PRIORITY_RANK,
  transitionStatus,
} from '@/bff/agents/anchorReviewQueue.js';
import type { AnchorGap, AnchorGapReport } from '@/bff/agents/evidenceAnchorPolicy.js';

const FP = 'a1b2c3d4e5f60718';

function gap(overrides: Partial<AnchorGap> = {}): AnchorGap {
  return {
    code: 'MISSING_EVIDENCE',
    severity: 'P0',
    detail: '候选结论没有任何可用引用条目。',
    locator: { department: '院感科', clausePath: '第3.2条', sourceName: '多重耐药菌隔离制度' },
    remedy: '请补充院内现行制度原文命中。',
    ...overrides,
  };
}

function report(overrides: Partial<AnchorGapReport> = {}): AnchorGapReport {
  return {
    decision: 'REFUSE',
    level: 'none',
    gaps: [gap()],
    locators: [{ department: '院感科', clausePath: '第3.2条', sourceName: '多重耐药菌隔离制度' }],
    refusal: '依据不足，无法回答；不得作为处方、医嘱或质控判定依据。',
    fingerprint: FP,
    stats: { p0: 1, p1: 0, p2: 0 },
    ...overrides,
  };
}

describe('dedupeKeyFor - 缺口聚合键', () => {
  it('指纹 + 科室构成去重键，科室缺失用 - 占位', () => {
    expect(dedupeKeyFor(FP, '院感科')).toBe(`${FP}:院感科`);
    expect(dedupeKeyFor(FP, null)).toBe(`${FP}:-`);
    expect(dedupeKeyFor(FP, '  ')).toBe(`${FP}:-`);
    expect(dedupeKeyFor(FP.toUpperCase(), '院感科')).toBe(`${FP}:院感科`);
  });

  it('非法指纹直接拒绝，避免脏键入库', () => {
    expect(() => dedupeKeyFor('not-a-fingerprint')).toThrow(/非法缺口指纹/);
    expect(() => dedupeKeyFor('')).toThrow();
  });
});

describe('highestPriority - 只取最高严重度', () => {
  it('P0 压过 P1/P2', () => {
    expect(highestPriority([gap({ severity: 'P2' }), gap({ severity: 'P1' }), gap()])).toBe('P0');
  });

  it('无 P0 时取 P1，只有 P2 时取 P2', () => {
    expect(highestPriority([gap({ severity: 'P2' }), gap({ severity: 'P1' })])).toBe('P1');
    expect(highestPriority([gap({ severity: 'P2' })])).toBe('P2');
  });

  it('空缺口返回 null（PASS 不入队）', () => {
    expect(highestPriority([])).toBeNull();
  });

  it('优先级权重顺序 P0 < P1 < P2', () => {
    expect(PRIORITY_RANK.P0).toBeLessThan(PRIORITY_RANK.P1);
    expect(PRIORITY_RANK.P1).toBeLessThan(PRIORITY_RANK.P2);
  });
});

describe('buildEnqueueSeed - 投影入队种子', () => {
  it('PASS 无缺口 → null，不产生复核工单', () => {
    expect(buildEnqueueSeed(report({ gaps: [], locators: [], decision: 'PASS', refusal: null }))).toBeNull();
  });

  it('按缺口集合生成稳定种子（原因码去重排序、定位去重）', () => {
    const seed = buildEnqueueSeed(
      report({
        gaps: [
          gap({ code: 'MISSING_EVIDENCE', severity: 'P0' }),
          gap({ code: 'MISSING_LOCATOR', severity: 'P1' }),
          gap({ code: 'MISSING_EVIDENCE', severity: 'P0' }),
        ],
        locators: [
          { department: '院感科', clausePath: '第3.2条', sourceName: '多重耐药菌隔离制度' },
          { department: '院感科', clausePath: '第3.2条', sourceName: '多重耐药菌隔离制度' },
          { department: '院感科', clausePath: null, sourceName: null },
        ],
      }),
    );
    expect(seed).not.toBeNull();
    expect(seed!.dedupeKey).toBe(`${FP}:院感科`);
    expect(seed!.priority).toBe('P0');
    expect(seed!.reasonCodes).toEqual(['MISSING_EVIDENCE', 'MISSING_LOCATOR']);
    expect(seed!.gapCount).toBe(3);
    expect(seed!.locators).toHaveLength(2);
    expect(seed!.refusalSnapshot).toContain('不得作为处方');
  });

  it('调用方科室优先于定位科室；无科室时为 null 且键尾为 -', () => {
    const withDeclared = buildEnqueueSeed(report(), { department: '医务处' });
    expect(withDeclared!.department).toBe('医务处');
    expect(withDeclared!.dedupeKey).toBe(`${FP}:医务处`);

    const noDept = buildEnqueueSeed(
      report({ locators: [{ department: null, clausePath: null, sourceName: null }] }),
    );
    expect(noDept!.department).toBeNull();
    expect(noDept!.dedupeKey).toBe(`${FP}:-`);
  });
});

describe('compareQueueOrder - P0 > P1 > P2，同级先到先办', () => {
  const early = '2026-12-01T00:00:00.000Z';
  const late = '2026-12-10T00:00:00.000Z';

  it('优先级高的排在前面（与观测时间无关）', () => {
    const p0Late = { priority: 'P0' as const, firstSeenAt: late };
    const p1Early = { priority: 'P1' as const, firstSeenAt: early };
    expect(compareQueueOrder(p0Late, p1Early)).toBeLessThan(0);
    expect(compareQueueOrder(p1Early, p0Late)).toBeGreaterThan(0);
  });

  it('同级按最早观测排序', () => {
    expect(compareQueueOrder({ priority: 'P2', firstSeenAt: early }, { priority: 'P2', firstSeenAt: late })).toBeLessThan(0);
  });

  it('时间无法解析时不抛错（返回 0 保持既有顺序）', () => {
    expect(compareQueueOrder({ priority: 'P0', firstSeenAt: 'bad' }, { priority: 'P0', firstSeenAt: 'bad' })).toBe(0);
  });
});

describe('状态机 - 四态严格迁移', () => {
  it('OPEN 可认领；认领后可释放/复核；复核后可关闭/重开', () => {
    expect(transitionStatus('OPEN', 'CLAIMED')).toBe('CLAIMED');
    expect(transitionStatus('CLAIMED', 'RELEASED')).toBe('OPEN');
    expect(transitionStatus('CLAIMED', 'REVIEWED')).toBe('REVIEWED');
    expect(transitionStatus('REVIEWED', 'REOPENED')).toBe('OPEN');
    expect(transitionStatus('REVIEWED', 'CLOSED', { closeReason: 'REMEDIATED' })).toBe('CLOSED');
  });

  it('越级迁移一律拒绝：未认领不能复核、未复核不能关闭', () => {
    expect(isTransitionAllowed('OPEN', 'REVIEWED')).toBe(false);
    expect(isTransitionAllowed('OPEN', 'REOPENED')).toBe(false);
    expect(isTransitionAllowed('OPEN', 'CLOSED', { closeReason: 'REMEDIATED' })).toBe(false);
    expect(isTransitionAllowed('CLAIMED', 'CLOSED', { closeReason: 'REMEDIATED' })).toBe(false);
    expect(() => transitionStatus('OPEN', 'REVIEWED')).toThrow(/非法状态迁移/);
  });

  it('CLOSED 为终态，任何事件都不再迁移（禁止复活歧义）', () => {
    for (const event of ['CLAIMED', 'RELEASED', 'REVIEWED', 'REOPENED', 'CLOSED'] as const) {
      expect(isTransitionAllowed('CLOSED', event, { closeReason: 'REMEDIATED' })).toBe(false);
    }
  });

  it('OPEN 直接关闭只允许清理原因（DUPLICATE / SUPERSEDED）', () => {
    expect(transitionStatus('OPEN', 'CLOSED', { closeReason: 'DUPLICATE' })).toBe('CLOSED');
    expect(transitionStatus('OPEN', 'CLOSED', { closeReason: 'SUPERSEDED' })).toBe('CLOSED');
    expect(isTransitionAllowed('OPEN', 'CLOSED', { closeReason: 'REMEDIATED' })).toBe(false);
    expect(isTransitionAllowed('OPEN', 'CLOSED', {})).toBe(false);
  });

  it('REVIEWED 关闭必须是复核结论类原因', () => {
    for (const reason of ['REMEDIATED', 'ESCALATED', 'WAIVED'] as const) {
      expect(transitionStatus('REVIEWED', 'CLOSED', { closeReason: reason })).toBe('CLOSED');
    }
    expect(isTransitionAllowed('REVIEWED', 'CLOSED', { closeReason: 'DUPLICATE' })).toBe(false);
  });

  it('ENQUEUED 不是状态迁移事件', () => {
    expect(isTransitionAllowed('OPEN', 'ENQUEUED')).toBe(false);
  });
});

describe('isCloseReasonConsistentWithOutcome - 结论与关闭原因对齐', () => {
  it('REMEDIATED/ESCALATED/WAIVED 必须与同名关闭原因配对', () => {
    expect(isCloseReasonConsistentWithOutcome('REMEDIATED', 'REMEDIATED')).toBe(true);
    expect(isCloseReasonConsistentWithOutcome('ESCALATED', 'ESCALATED')).toBe(true);
    expect(isCloseReasonConsistentWithOutcome('WAIVED', 'WAIVED')).toBe(true);
    expect(isCloseReasonConsistentWithOutcome('REMEDIATED', 'ESCALATED')).toBe(false);
  });

  it('ACCEPTED 不能直接关闭（缺口成立需转办或豁免）', () => {
    expect(isCloseReasonConsistentWithOutcome('ACCEPTED', 'REMEDIATED')).toBe(false);
    expect(isCloseReasonConsistentWithOutcome('ACCEPTED', 'WAIVED')).toBe(false);
  });
});
