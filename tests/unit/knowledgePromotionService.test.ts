/**
 * 健澜科技 jlmedaios - S3 知识晋升服务编排单测（注入内存 Store）
 *
 * 覆盖：科室知识回流医院层、幂等跳过、无可晋升条目 fail-closed、
 *       入职基线装配、链路追溯查询。
 * 不依赖 PostgreSQL。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { describe, expect, it } from 'bun:test';

import {
  KnowledgePromotionError,
  listPromotionLineage,
  loadHospitalBaseline,
  promoteDeptKnowledge,
  type KnowledgeActor,
  type KnowledgePromotionStore,
  type PromotionCommit,
} from '../../src/bff/services/knowledgePromotionService';
import {
  mergeHospitalEntry,
  type DeptKnowledgeSource,
  type HospitalKnowledgeRow,
  type LineageTraceItem,
} from '../../src/bff/aggregators/knowledgePromotionAggregator';

const ACTOR: KnowledgeActor = {
  id: '11111111-1111-4111-8111-111111111111',
  name: '管理员',
  roles: ['admin'],
  traceId: 'trc-test',
};

function deptEntry(overrides: Partial<DeptKnowledgeSource> = {}): DeptKnowledgeSource {
  return {
    id: 'e-1',
    deptCode: 'cardiology',
    knowledgeType: 'pathway',
    title: 'CAP 路径',
    content: '经验性抗感染 + 48~72h 复评。',
    sourceRole: 'doctor',
    isLesson: false,
    successRate: 0.92,
    usageCount: 30,
    originEntryId: 'decision-1',
    authorId: 'staff-1',
    updatedAt: '2026-12-09T00:00:00.000Z',
    ...overrides,
  };
}

/** 内存 Store：模拟事务写入与留痕 append-only */
class MemoryStore implements KnowledgePromotionStore {
  deptEntries: DeptKnowledgeSource[] = [];
  hospital: HospitalKnowledgeRow[] = [];
  lineage: LineageTraceItem[] = [];
  commits: PromotionCommit[] = [];

  async listDeptKnowledge(): Promise<DeptKnowledgeSource[]> {
    return this.deptEntries.map((e) => ({ ...e }));
  }

  async listHospitalKnowledge(): Promise<HospitalKnowledgeRow[]> {
    return this.hospital.map((e) => ({ ...e }));
  }

  async listPromotedEntryIds(): Promise<Set<string>> {
    return new Set(
      this.lineage
        .filter((l) => l.action === 'promoted' || l.action === 'merged')
        .map((l) => l.sourceEntryId),
    );
  }

  async commitPromotion(commit: PromotionCommit) {
    this.commits.push(commit);
    for (const { item, source } of commit.accepted) {
      const title = item.targetTitle ?? item.sourceTitle;
      const existing = this.hospital.find((h) => h.title === title);
      if (existing) {
        const merged = mergeHospitalEntry({
          successRate: existing.successRate,
          usageCount: existing.usageCount,
          isLesson: existing.isLesson,
          content: existing.content,
          incomingSuccessRate: source.successRate,
          incomingUsageCount: source.usageCount,
          incomingIsLesson: source.isLesson,
          incomingContent: source.content,
        });
        existing.successRate = merged.successRate;
        existing.usageCount = merged.usageCount;
        existing.isLesson = merged.isLesson;
        existing.content = merged.content;
      } else {
        this.hospital.push({
          id: `h-${this.hospital.length + 1}`,
          title,
          content: source.content,
          knowledgeType: source.knowledgeType,
          sourceRole: source.sourceRole,
          isLesson: source.isLesson,
          priority: source.isLesson ? 1 : 2,
          successRate: source.successRate,
          usageCount: source.usageCount,
          sourceDeptCode: source.deptCode,
          sourceEntryId: source.id,
          promotedAt: '2026-12-09T00:00:00.000Z',
        });
      }
      this.lineage.push({
        deptCode: commit.deptCode,
        sourceEntryId: source.id,
        sourceTitle: source.title,
        hospitalTitle: title,
        action: item.action,
        originEntryId: source.originEntryId,
        originRole: source.sourceRole,
        actorRole: commit.actor.roles.join(','),
        promotedAt: '2026-12-09T00:00:00.000Z',
      });
    }
    return {
      deptCode: commit.deptCode,
      promoted: commit.plan.counts.promoted,
      merged: commit.plan.counts.merged,
      skipped: commit.plan.counts.skipped,
      hospitalTotal: this.hospital.length,
      noop: commit.plan.counts.promoted === 0 && commit.plan.counts.merged === 0,
    };
  }

  async listLineage(deptCode: string | null, limit: number): Promise<LineageTraceItem[]> {
    return this.lineage
      .filter((l) => (deptCode ? l.deptCode === deptCode : true))
      .slice(0, limit);
  }
}

describe('S3 知识晋升', () => {
  it('科室知识回流医院层并落留痕（含个人层溯源）', async () => {
    const store = new MemoryStore();
    store.deptEntries = [deptEntry()];

    const summary = await promoteDeptKnowledge(store, ACTOR, { deptCode: 'cardiology' });
    expect(summary.promoted).toBe(1);
    expect(summary.merged).toBe(0);
    expect(summary.skipped).toBe(0);
    expect(summary.hospitalTotal).toBe(1);
    expect(store.hospital[0].title).toBe('CAP 路径');
    expect(store.lineage[0].originEntryId).toBe('decision-1');
    expect(store.lineage[0].action).toBe('promoted');
  });

  it('重复晋升幂等：已晋升条目不再重复计数', async () => {
    const store = new MemoryStore();
    store.deptEntries = [deptEntry()];

    const first = await promoteDeptKnowledge(store, ACTOR, { deptCode: 'cardiology' });
    expect(first.promoted).toBe(1);

    const second = await promoteDeptKnowledge(store, ACTOR, { deptCode: 'cardiology' });
    expect(second.promoted).toBe(0);
    expect(second.merged).toBe(0);
    expect(second.skipped).toBe(1);
    expect(second.noop).toBe(true);
    // 医院层仍只有一条，次数未被翻倍
    expect(store.hospital.length).toBe(1);
    expect(store.hospital[0].usageCount).toBe(30);
  });

  it('同名条目跨科室合并：医院层仍为一条且次数累加', async () => {
    const store = new MemoryStore();
    store.deptEntries = [deptEntry()];
    await promoteDeptKnowledge(store, ACTOR, { deptCode: 'cardiology' });

    store.deptEntries = [deptEntry({ id: 'e-2', deptCode: 'cardiology', usageCount: 10 })];
    const second = await promoteDeptKnowledge(store, ACTOR, { deptCode: 'cardiology' });
    expect(second.merged).toBe(1);
    expect(store.hospital.length).toBe(1);
    expect(store.hospital[0].usageCount).toBe(40);
  });

  it('无科室知识 / 无可晋升条目均 fail-closed', async () => {
    const store = new MemoryStore();
    await expect(
      promoteDeptKnowledge(store, ACTOR, { deptCode: 'cardiology' }),
    ).rejects.toBeInstanceOf(KnowledgePromotionError);

    store.deptEntries = [deptEntry({ successRate: 0.1 })];
    await expect(
      promoteDeptKnowledge(store, ACTOR, { deptCode: 'cardiology' }),
    ).rejects.toMatchObject({ code: 'NOTHING_PROMOTED' });
  });

  it('非法 deptCode 被拒绝', async () => {
    const store = new MemoryStore();
    await expect(
      promoteDeptKnowledge(store, ACTOR, { deptCode: '../etc' }),
    ).rejects.toMatchObject({ code: 'INVALID_DEPT' });
  });
});

describe('S3 入职基线与链路追溯', () => {
  it('入职基线按岗位装配（教训优先 + 岗位经验）', async () => {
    const store = new MemoryStore();
    store.hospital = [
      {
        id: 'h-1',
        title: '教训：双人核对',
        content: '高警示药品须双人核对双签。',
        knowledgeType: 'drug',
        sourceRole: 'nurse',
        isLesson: true,
        priority: 1,
        successRate: 0.5,
        usageCount: 12,
        sourceDeptCode: 'cardiology',
        sourceEntryId: 'e-1',
        promotedAt: '2026-12-09T00:00:00.000Z',
      },
    ];
    const baseline = await loadHospitalBaseline(store, { role: 'nurse', deptCode: 'cardiology' });
    expect(baseline.role).toBe('nurse');
    expect(baseline.entries[0].isLesson).toBe(true);
    expect(baseline.entries[0].title).toBe('教训：双人核对');
  });

  it('链路追溯按科室过滤并裁剪条数', async () => {
    const store = new MemoryStore();
    store.deptEntries = [deptEntry()];
    await promoteDeptKnowledge(store, ACTOR, { deptCode: 'cardiology' });
    const trace = await listPromotionLineage(store, { deptCode: 'cardiology', limit: 10 });
    expect(trace.length).toBe(1);
    expect(trace[0].deptCode).toBe('cardiology');
    expect(trace[0].actorRole).toBe('admin');
  });
});
