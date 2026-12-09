/**
 * 健澜科技 jlmedaios - S2 策略服务编排单测（注入内存 Store）
 *
 * 覆盖：版本创建 / 周进化 / 发布 / 灰度 / 转正 / 一键回滚 / 命中解析 / 审计，
 * 以及非法参数 fail-closed。不依赖 PostgreSQL。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { describe, expect, it } from 'bun:test';

import {
  createStrategyVersion,
  evolveWeeklyStrategy,
  listStrategyAudit,
  promoteStrategyCanary,
  publishStrategy,
  resolveStrategyForSubject,
  rollbackStrategy,
  startStrategyCanary,
  StrategyRolloutError,
  type StrategyActor,
  type StrategyAuditEvent,
  type StrategyCommitInput,
  type StrategyRolloutStore,
} from '../../src/bff/services/strategyRolloutService';
import type {
  FeedbackCountRow,
  StrategyRolloutState,
  StrategyVersionRow,
} from '../../src/bff/aggregators/strategyRolloutAggregator';

const ACTOR: StrategyActor = {
  id: '11111111-1111-4111-8111-111111111111',
  name: '测试管理员',
  roles: ['admin'],
  traceId: 'trc-test',
};

/** 内存 Store：模拟事务内 active 唯一切换与审计写入 */
class MemoryStore implements StrategyRolloutStore {
  readonly versions = new Map<string, StrategyVersionRow[]>();
  readonly rollouts = new Map<string, StrategyRolloutState>();
  readonly commits: StrategyCommitInput[] = [];
  feedback: FeedbackCountRow[] = [];
  auditEvents: (StrategyAuditEvent & { strategyName: string })[] = [];

  async listVersions(name: string): Promise<StrategyVersionRow[]> {
    return (this.versions.get(name) ?? [])
      .map((v) => ({ ...v, weights: { ...v.weights } }))
      .sort((a, b) => b.version - a.version);
  }

  async getRollout(name: string): Promise<StrategyRolloutState | null> {
    const state = this.rollouts.get(name);
    return state ? { ...state } : null;
  }

  async feedbackCounts(): Promise<FeedbackCountRow[]> {
    return this.feedback;
  }

  async commit(input: StrategyCommitInput): Promise<void> {
    const list = this.versions.get(input.strategyName) ?? [];
    if (input.insertVersion) {
      if (list.some((v) => v.version === input.insertVersion?.version)) {
        throw new Error('duplicate version');
      }
      list.push({ ...input.insertVersion, id: `id-${input.insertVersion.version}` });
    }
    // 模拟唯一 active 索引
    list.forEach((v) => {
      v.active = v.version === input.next.activeVersion;
    });
    this.versions.set(input.strategyName, list);
    this.rollouts.set(input.strategyName, { ...input.next });
    this.commits.push(input);
    this.auditEvents.push({
      seq: this.auditEvents.length + 1,
      action: input.audit.action,
      actorName: input.audit.actor.name,
      result: 'success',
      detail: input.audit.detail,
      createdAt: '2026-12-09T00:00:00.000Z',
      strategyName: input.strategyName,
    });
  }

  async listAudit(name: string, limit: number): Promise<StrategyAuditEvent[]> {
    return this.auditEvents
      .filter((e) => e.strategyName === name)
      .slice()
      .reverse()
      .slice(0, limit)
      .map(({ strategyName: _ignored, ...event }) => event);
  }
}

async function seed(store: MemoryStore): Promise<void> {
  await createStrategyVersion(store, ACTOR, {
    strategyName: 'default-mix',
    weights: { diagnosis: 0.6, drug: 0.4 },
  });
  await createStrategyVersion(store, ACTOR, {
    strategyName: 'default-mix',
    weights: { diagnosis: 0.4, drug: 0.6 },
  });
}

describe('S2 版本写入与周进化', () => {
  it('新建版本递增版本号，非白名单权重被拒绝', async () => {
    const store = new MemoryStore();
    await seed(store);
    expect((await store.listVersions('default-mix')).map((v) => v.version)).toEqual([2, 1]);

    await expect(
      createStrategyVersion(store, ACTOR, {
        strategyName: 'default-mix',
        weights: { '<script>': 1 },
      }),
    ).rejects.toBeInstanceOf(StrategyRolloutError);
  });

  it('周进化读取 7 天反馈，生成新版本且审计带窗口', async () => {
    const store = new MemoryStore();
    await seed(store);
    store.feedback = [
      { suggestionType: 'diagnosis', doctorDecision: 'adopted', count: 80 },
      { suggestionType: 'drug', doctorDecision: 'rejected', count: 20 },
    ];

    const result = await evolveWeeklyStrategy(store, ACTOR, {
      strategyName: 'default-mix',
      now: new Date('2026-12-09T00:00:00.000Z'),
    });
    expect(result.version.version).toBe(3);
    expect(result.feedback).toBe(100);
    expect(result.window.from).toBe('2026-12-02T00:00:00.000Z');
    expect((result.version.weights.diagnosis ?? 0)).toBeGreaterThan(0.6);
    const audit = store.commits.at(-1)?.audit;
    expect(audit?.action).toBe('strategy.evolve');
    expect(audit?.detail.window).toEqual(result.window);

    store.feedback = [];
    await expect(
      evolveWeeklyStrategy(store, ACTOR, { strategyName: 'default-mix' }),
    ).rejects.toMatchObject({ code: 'NO_FEEDBACK' });
  });
});

describe('S2 发布 / 灰度 / 转正 / 回滚', () => {
  it('发布切 active 并写入回滚指针', async () => {
    const store = new MemoryStore();
    await seed(store);
    const next = await publishStrategy(store, ACTOR, { strategyName: 'default-mix', version: 2 });
    expect(next.activeVersion).toBe(2);
    expect(next.previousActiveVersion).toBe(1);
    expect((await store.listVersions('default-mix')).filter((v) => v.active).map((v) => v.version)).toEqual([2]);
    await expect(
      publishStrategy(store, ACTOR, { strategyName: 'default-mix', version: 2 }),
    ).rejects.toMatchObject({ code: 'ALREADY_ACTIVE' });
  });

  it('灰度分流稳定：不同主体可分别命中基线与实验版本', async () => {
    const store = new MemoryStore();
    await seed(store);
    await publishStrategy(store, ACTOR, { strategyName: 'default-mix', version: 2 });
    await startStrategyCanary(store, ACTOR, {
      strategyName: 'default-mix',
      version: 1,
      percent: 50,
    });

    const sources = new Set<string>();
    for (let i = 0; i < 40; i += 1) {
      const resolved = await resolveStrategyForSubject(store, 'default-mix', `doctor-${i}`);
      if (!resolved) continue;
      sources.add(resolved.source);
      expect([1, 2]).toContain(resolved.version);
    }
    expect(sources.has('stable')).toBe(true);
    expect(sources.has('canary')).toBe(true);
  });

  it('转正后一键回滚到上次版本，且灰度被清空', async () => {
    const store = new MemoryStore();
    await seed(store);
    await publishStrategy(store, ACTOR, { strategyName: 'default-mix', version: 2 });
    await startStrategyCanary(store, ACTOR, {
      strategyName: 'default-mix',
      version: 1,
      percent: 30,
    });
    const promoted = await promoteStrategyCanary(store, ACTOR, { strategyName: 'default-mix' });
    expect(promoted.activeVersion).toBe(1);
    expect(promoted.canaryVersion).toBeNull();

    const rolled = await rollbackStrategy(store, ACTOR, { strategyName: 'default-mix' });
    expect(rolled.activeVersion).toBe(2);
    expect(rolled.status).toBe('rolled_back');
    expect(rolled.canaryVersion).toBeNull();
    expect((await resolveStrategyForSubject(store, 'default-mix', 'doctor-1'))?.version).toBe(2);

    const actions = store.commits.map((c) => c.audit.action);
    expect(actions).toContain('strategy.promote');
    expect(actions).toContain('strategy.rollback');
  });

  it('非法灰度比例与缺失灰度转正均 fail-closed', async () => {
    const store = new MemoryStore();
    await seed(store);
    await expect(
      startStrategyCanary(store, ACTOR, { strategyName: 'default-mix', version: 1, percent: 100 }),
    ).rejects.toMatchObject({ code: 'INVALID_PERCENT' });
    await expect(
      promoteStrategyCanary(store, ACTOR, { strategyName: 'default-mix' }),
    ).rejects.toMatchObject({ code: 'NO_CANARY' });
    await expect(
      publishStrategy(store, ACTOR, { strategyName: '<script>', version: 1 }),
    ).rejects.toMatchObject({ code: 'INVALID_STRATEGY', status: 400 });
  });

  it('每次跃迁刷新操作人与时间戳，供灰度状态审计追溯', async () => {
    const store = new MemoryStore();
    await seed(store);
    const otherActor: StrategyActor = {
      ...ACTOR,
      id: '22222222-2222-4222-8222-222222222222',
      name: '值班管理员',
    };
    await publishStrategy(store, otherActor, { strategyName: 'default-mix', version: 2 });
    const after = await store.getRollout('default-mix');
    expect(after?.updatedBy).toBe(otherActor.id);
    expect(after?.updatedAt).not.toBe('');
  });
});

describe('S2 审计查询', () => {
  it('按策略名返回发布链，且限制条数', async () => {
    const store = new MemoryStore();
    await seed(store);
    await publishStrategy(store, ACTOR, { strategyName: 'default-mix', version: 2 });
    const events = await listStrategyAudit(store, 'default-mix', 2);
    expect(events.length).toBe(2);
    expect(events[0].action).toBe('strategy.publish');
    expect(events[0].detail.previousActiveVersion).toBe(1);
  });
});
