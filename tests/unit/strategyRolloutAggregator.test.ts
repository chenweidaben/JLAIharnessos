/**
 * 健澜科技 jlmedaios - S2 策略发布 / 灰度 / 回滚纯函数单测
 *
 * 覆盖：权重白名单与归一化、稳定分桶、A/B 解析与容错、
 * 发布 / 灰度 / 转正 / 回滚跃迁、周进化、prompt 渲染脱敏。
 * 不依赖数据库。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { describe, expect, it } from 'bun:test';

import {
  bootstrapRollout,
  bucketOf,
  BUCKET_BASE,
  countFeedbackRows,
  percentToBuckets,
  planCanary,
  planEvolveVersion,
  planPromote,
  planPublish,
  planRollback,
  renderStrategySection,
  resolveRollout,
  sanitizeWeights,
  weeklyWindow,
  type StrategyRolloutState,
  type StrategyVersionRow,
} from '../../src/bff/aggregators/strategyRolloutAggregator';

function version(n: number, weights: Record<string, number>, active = false): StrategyVersionRow {
  return {
    id: `v-${n}`,
    strategyName: 'default-mix',
    targetRole: 'physician',
    weights,
    version: n,
    active,
    createdAt: '2026-12-09T00:00:00.000Z',
  };
}

function state(overrides: Partial<StrategyRolloutState> = {}): StrategyRolloutState {
  return {
    strategyName: 'default-mix',
    activeVersion: 1,
    canaryVersion: null,
    canaryBuckets: 0,
    salt: 'test-salt',
    status: 'stable',
    previousActiveVersion: null,
    updatedAt: '2026-12-09T00:00:00.000Z',
    updatedBy: 'actor',
    ...overrides,
  };
}

describe('sanitizeWeights', () => {
  it('归一化到总和 1，且 4 位小数舍入误差由最大项吸收', () => {
    const result = sanitizeWeights({ drug: 1 / 3, diagnosis: 1 / 3, pathway: 1 / 3 });
    expect(result).not.toBeNull();
    const sum = Object.values(result as Record<string, number>).reduce((a, b) => a + b, 0);
    expect(sum).toBeCloseTo(1, 10);
    expect(Object.values(result as Record<string, number>).every((w) => w >= 0)).toBe(true);
  });

  it('拒绝未知类型（防提示注入）与非法数值', () => {
    expect(sanitizeWeights({ 'diagnosis<script>': 1 })).toBeNull();
    expect(sanitizeWeights({ diagnosis: -0.1 })).toBeNull();
    expect(sanitizeWeights({ diagnosis: Number.NaN })).toBeNull();
    expect(sanitizeWeights({})).toBeNull();
    expect(sanitizeWeights(null)).toBeNull();
  });
});

describe('稳定分桶', () => {
  it('同一主体 + 盐恒定分桶，不同盐重新分桶', () => {
    const a = bucketOf('doctor-1', 'salt-a');
    expect(bucketOf('doctor-1', 'salt-a')).toBe(a);
    expect(a).toBeGreaterThanOrEqual(0);
    expect(a).toBeLessThan(BUCKET_BASE);
    expect(bucketOf('doctor-2', 'salt-a')).not.toBe(a);
  });

  it('percentToBuckets 只接受 1..99 的整数', () => {
    expect(percentToBuckets(20)).toBe(2000);
    expect(percentToBuckets(0)).toBeNull();
    expect(percentToBuckets(100)).toBeNull();
    expect(percentToBuckets(20.5)).toBeNull();
    expect(percentToBuckets('20')).toBeNull();
  });
});

describe('resolveRollout A/B 分流', () => {
  const versions = [
    version(1, { diagnosis: 0.6, drug: 0.4 }, true),
    version(2, { diagnosis: 0.4, drug: 0.6 }),
  ];

  it('无灰度时所有主体命中基线', () => {
    const resolved = resolveRollout(state(), versions, 'doctor-1');
    expect(resolved?.source).toBe('stable');
    expect(resolved?.version).toBe(1);
    expect(resolved?.weights.diagnosis).toBe(0.6);
  });

  it('100% 灰度时所有主体命中实验版本，且不修改版本权重', () => {
    const resolved = resolveRollout(
      state({ status: 'canary', canaryVersion: 2, canaryBuckets: 10000 }),
      versions,
      'doctor-1',
    );
    expect(resolved?.source).toBe('canary');
    expect(resolved?.version).toBe(2);
    expect(resolved?.canaryVersion).toBe(2);
    expect(versions[0].weights.diagnosis).toBe(0.6);
  });

  it('灰度目标版本缺失时 fail-safe 回基线', () => {
    const resolved = resolveRollout(
      state({ status: 'canary', canaryVersion: 99, canaryBuckets: 10000 }),
      versions,
      'doctor-1',
    );
    expect(resolved?.source).toBe('stable');
    expect(resolved?.version).toBe(1);
  });

  it('部分灰度按哈希稳定分流：命中集合与空历史降级都可复现', () => {
    const canaryState = state({ status: 'canary', canaryVersion: 2, canaryBuckets: 5000 });
    const subjects = Array.from({ length: 40 }, (_, i) => `doctor-${i}`);
    const hit = subjects.filter(
      (s) => resolveRollout(canaryState, versions, s)?.source === 'canary',
    );
    expect(hit.length).toBeGreaterThan(5);
    expect(hit.length).toBeLessThan(35);
    // 同一主体二次解析结果一致
    expect(resolveRollout(canaryState, versions, subjects[0])?.source).toBe(
      resolveRollout(canaryState, versions, subjects[0])?.source,
    );
    expect(resolveRollout(null, [], 'doctor-1')).toBeNull();
  });
});

describe('状态跃迁', () => {
  const versions = [version(1, { diagnosis: 1 }, true), version(2, { diagnosis: 0.5, drug: 0.5 })];

  it('发布：切换 active、清空灰度并记录回滚指针', () => {
    const result = planPublish(state(), versions, 2);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.next.activeVersion).toBe(2);
      expect(result.next.previousActiveVersion).toBe(1);
      expect(result.next.status).toBe('stable');
    }
    expect(planPublish(state(), versions, 99).ok).toBe(false);
    expect(planPublish(state(), versions, 1).ok).toBe(false);
  });

  it('灰度：校验比例与目标版本，转正后灰度清空', () => {
    const started = planCanary(state(), versions, 2, 30);
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    expect(started.next.canaryBuckets).toBe(3000);
    expect(planCanary(state(), versions, 2, 0).ok).toBe(false);
    expect(planCanary(state(), versions, 1, 30).ok).toBe(false);

    const promoted = planPromote(started.next);
    expect(promoted.ok).toBe(true);
    if (promoted.ok) {
      expect(promoted.next.activeVersion).toBe(2);
      expect(promoted.next.canaryVersion).toBeNull();
    }
    expect(planPromote(state()).ok).toBe(false);
  });

  it('一键回滚：缺省回上次生效版本并清空灰度', () => {
    // 基线为 v2，灰度实验 v1；切换前的 v2 即一键回滚目标
    const rollbackVersions = [version(1, { diagnosis: 1 }), version(2, { drug: 1 }, true)];
    const canary = planCanary(state({ activeVersion: 2 }), rollbackVersions, 1, 30);
    expect(canary.ok).toBe(true);
    if (!canary.ok) return;
    const rolled = planRollback(canary.next, rollbackVersions);
    expect(rolled.ok).toBe(true);
    if (rolled.ok) {
      expect(rolled.next.activeVersion).toBe(2);
      expect(rolled.next.canaryVersion).toBeNull();
      expect(rolled.next.status).toBe('rolled_back');
    }
    expect(planRollback(state(), versions, 99).ok).toBe(false);
  });

  it('空历史懒初始化出稳定基线', () => {
    const initial = bootstrapRollout('default-mix', versions);
    expect(initial?.activeVersion).toBe(1);
    expect(initial?.status).toBe('stable');
    expect(bootstrapRollout('default-mix', [])).toBeNull();
  });
});

describe('周进化与渲染', () => {
  it('反馈计数折算 + 周进化产出更高版本号与归一化权重', () => {
    const from = new Date('2026-12-02T00:00:00.000Z');
    const to = new Date('2026-12-09T00:00:00.000Z');
    expect(weeklyWindow(to)).toEqual({ from: from.toISOString(), to: to.toISOString() });

    const stats = countFeedbackRows([
      { suggestionType: 'diagnosis', doctorDecision: 'adopted', count: 80 },
      { suggestionType: 'diagnosis', doctorDecision: 'rejected', count: 20 },
      { suggestionType: 'drug', doctorDecision: 'rejected', count: 80 },
      { suggestionType: '<script>', doctorDecision: 'adopted', count: 100 },
    ]);
    expect(stats['<script>']).toBeUndefined();

    const plan = planEvolveVersion([version(1, { diagnosis: 0.5, drug: 0.5 }, true)], stats);
    expect(plan?.version).toBe(2);
    expect((plan?.weights.diagnosis ?? 0)).toBeGreaterThan(0.5);
    expect(Object.values(plan?.weights ?? {}).reduce((a, b) => a + b, 0)).toBeCloseTo(1, 3);
    expect(planEvolveVersion([], stats)).toBeNull();
  });

  it('prompt 段只含白名单类型、版本号与安全提示，不含主体标识', () => {
    const text = renderStrategySection({
      strategyName: 'default-mix',
      version: 7,
      versionId: 'v-7',
      weights: { diagnosis: 0.7, drug: 0.3, '<script>': 999 },
      source: 'canary',
      bucket: 42,
      canaryBuckets: 3000,
      canaryVersion: 7,
    });
    expect(text).toContain('v7');
    expect(text).toContain('灰度实验版本');
    expect(text).toContain('诊断建议');
    expect(text).toContain('执业医师');
    expect(text).not.toContain('<script>');
    expect(text).not.toContain('doctor-');
    expect(renderStrategySection(null)).toBe('');
  });
});
