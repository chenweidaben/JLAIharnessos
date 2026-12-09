/**
 * 健澜科技 jlmedaios - S3 知识晋升纯函数单测（个人 → 科室 → 医院）
 *
 * 覆盖：晋升门槛（标题 / 正文 / 使用次数 / 成功率，教训豁免）、
 *       晋升计划（promoted / merged / skipped 与幂等）、同名合并口径、
 *       入职基线装配（教训跨岗位优先 + 岗位经验匹配）、
 *       链路追溯裁剪、prompt 段脱敏。
 * 不依赖数据库。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { describe, expect, it } from 'bun:test';

import {
  BASELINE_MAX_LESSONS,
  buildHospitalBaseline,
  buildPromotionLineageTrace,
  gateDeptEntry,
  isSupportedKnowledgeRole,
  mergeHospitalEntry,
  normalizeKnowledgeRole,
  planPromotion,
  PROMOTION_MIN_SUCCESS_RATE,
  renderHospitalKnowledgeSection,
  type DeptKnowledgeSource,
  type HospitalKnowledgeRow,
} from '../../src/bff/aggregators/knowledgePromotionAggregator';

function deptEntry(overrides: Partial<DeptKnowledgeSource> = {}): DeptKnowledgeSource {
  return {
    id: 'e-1',
    deptCode: 'cardiology',
    knowledgeType: 'pathway',
    title: 'CAP 经验性抗感染路径',
    content: '经验性抗感染 + 48~72h 复评。',
    sourceRole: 'doctor',
    isLesson: false,
    successRate: 0.9,
    usageCount: 20,
    originEntryId: 'decision-1',
    authorId: 'staff-1',
    updatedAt: '2026-12-09T00:00:00.000Z',
    ...overrides,
  };
}

function hospitalRow(overrides: Partial<HospitalKnowledgeRow> = {}): HospitalKnowledgeRow {
  return {
    id: 'h-1',
    title: '全院条目',
    content: '正文',
    knowledgeType: 'pathway',
    sourceRole: 'doctor',
    isLesson: false,
    priority: 2,
    successRate: 0.9,
    usageCount: 10,
    sourceDeptCode: 'cardiology',
    sourceEntryId: 'e-1',
    promotedAt: '2026-12-09T00:00:00.000Z',
    ...overrides,
  };
}

describe('角色归一', () => {
  it('iam 角色码映射到知识角色，未知回落 doctor', () => {
    expect(normalizeKnowledgeRole('pharmacist')).toBe('pharma');
    expect(normalizeKnowledgeRole('pharma')).toBe('pharma');
    expect(normalizeKnowledgeRole('nurse')).toBe('nurse');
    expect(normalizeKnowledgeRole('admin')).toBe('admin');
    expect(normalizeKnowledgeRole('doctor')).toBe('doctor');
    expect(normalizeKnowledgeRole('unknown')).toBe('doctor');
    expect(normalizeKnowledgeRole(null)).toBe('doctor');
  });

  it('受支持角色判定与归一口径一致', () => {
    expect(isSupportedKnowledgeRole('pharmacist')).toBe(true);
    expect(isSupportedKnowledgeRole('doctor')).toBe(true);
    expect(isSupportedKnowledgeRole('intern')).toBe(false);
  });
});

describe('晋升门槛 gateDeptEntry', () => {
  it('标题或正文为空不晋升', () => {
    expect(gateDeptEntry(deptEntry({ title: '  ' })).ok).toBe(false);
    expect(gateDeptEntry(deptEntry({ content: '' })).ok).toBe(false);
  });

  it('使用次数不足不晋升（从未被采用的经验不上行）', () => {
    const result = gateDeptEntry(deptEntry({ usageCount: 0 }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('insufficient_usage');
  });

  it('常规知识成功率低于门槛不晋升', () => {
    const result = gateDeptEntry(deptEntry({ successRate: PROMOTION_MIN_SUCCESS_RATE - 0.01 }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('low_success_rate');
  });

  it('失败经验豁免成功率门槛（教训仍要求有真实使用次数）', () => {
    expect(gateDeptEntry(deptEntry({ isLesson: true, successRate: 0.2 })).ok).toBe(true);
    const noUsage = gateDeptEntry(deptEntry({ isLesson: true, successRate: 0.2, usageCount: 0 }));
    expect(noUsage.ok).toBe(false);
  });
});

describe('晋升计划 planPromotion', () => {
  it('新条目 promoted、同名条目 merged、不达标条目 skipped', () => {
    const plan = planPromotion(
      [
        deptEntry({ id: 'e-1', title: '新条目' }),
        deptEntry({ id: 'e-2', title: '既有条目' }),
        deptEntry({ id: 'e-3', title: '低成功率', successRate: 0.2 }),
      ],
      { deptCode: 'cardiology', existingHospitalTitles: new Set(['既有条目']) },
    );
    expect(plan.counts).toEqual({ total: 3, promoted: 1, merged: 1, skipped: 1 });
    expect(plan.items.find((i) => i.sourceEntryId === 'e-2')?.action).toBe('merged');
    expect(plan.items.find((i) => i.sourceEntryId === 'e-3')?.reason).toBe('low_success_rate');
  });

  it('已晋升过的条目幂等跳过，不重复计数', () => {
    const plan = planPromotion([deptEntry({ id: 'e-1' })], {
      deptCode: 'cardiology',
      alreadyPromotedEntryIds: new Set(['e-1']),
    });
    expect(plan.counts.promoted).toBe(0);
    expect(plan.items[0].reason).toBe('already_promoted');
  });

  it('同一批次内同名条目：首条 promoted，后续 merged', () => {
    const plan = planPromotion(
      [deptEntry({ id: 'e-1', title: '同名' }), deptEntry({ id: 'e-2', title: '同名' })],
      { deptCode: 'cardiology' },
    );
    expect(plan.counts.promoted).toBe(1);
    expect(plan.counts.merged).toBe(1);
  });

  it('不修改入参', () => {
    const entries = [deptEntry({ id: 'e-1', title: 'X' })];
    const snapshot = JSON.stringify(entries);
    planPromotion(entries, { deptCode: 'cardiology' });
    expect(JSON.stringify(entries)).toBe(snapshot);
  });
});

describe('同名合并口径 mergeHospitalEntry', () => {
  it('次数累加、成功率按次数加权、教训取或', () => {
    const merged = mergeHospitalEntry({
      successRate: 0.8,
      usageCount: 10,
      isLesson: false,
      content: '旧正文',
      incomingSuccessRate: 0.6,
      incomingUsageCount: 10,
      incomingIsLesson: true,
      incomingContent: '新正文',
    });
    expect(merged.usageCount).toBe(20);
    expect(merged.successRate).toBeCloseTo(0.7, 5);
    expect(merged.isLesson).toBe(true);
    // 新条目成功率更低 → 保留原正文
    expect(merged.content).toBe('旧正文');
  });

  it('新条目成功率更高时采用新正文', () => {
    const merged = mergeHospitalEntry({
      successRate: 0.5,
      usageCount: 10,
      isLesson: false,
      content: '旧正文',
      incomingSuccessRate: 0.9,
      incomingUsageCount: 10,
      incomingIsLesson: false,
      incomingContent: '新正文',
    });
    expect(merged.content).toBe('新正文');
  });
});

describe('入职基线 buildHospitalBaseline', () => {
  const rows = [
    hospitalRow({ id: 'h-1', title: '教训A', isLesson: true, sourceRole: 'nurse', successRate: 0.5 }),
    hospitalRow({ id: 'h-2', title: '教训B', isLesson: true, sourceRole: 'doctor', successRate: 0.3 }),
    hospitalRow({ id: 'h-3', title: '教训C', isLesson: true, sourceRole: 'pharma', successRate: 0.2 }),
    hospitalRow({ id: 'h-4', title: '医生经验', sourceRole: 'doctor', successRate: 0.95 }),
    hospitalRow({ id: 'h-5', title: '护士经验', sourceRole: 'nurse', successRate: 0.93 }),
    hospitalRow({ id: 'h-6', title: '药师经验', sourceRole: 'pharma', successRate: 0.91 }),
  ];

  it('教训跨岗位共享且置顶，岗位经验按角色匹配', () => {
    const baseline = buildHospitalBaseline(rows, { role: 'doctor', deptCode: 'cardiology' });
    const lessons = baseline.entries.filter((e) => e.isLesson);
    const practices = baseline.entries.filter((e) => !e.isLesson);
    expect(lessons.length).toBe(BASELINE_MAX_LESSONS);
    expect(lessons[0].title).toBe('教训A');
    expect(practices.every((e) => e.sourceRole === 'doctor')).toBe(true);
    expect(practices[0].title).toBe('医生经验');
    expect(baseline.role).toBe('doctor');
    expect(baseline.tier).toBe('hospital');
  });

  it('无岗位匹配经验时回落全院通用条目', () => {
    const baseline = buildHospitalBaseline(
      [hospitalRow({ id: 'h-9', title: '通用经验', sourceRole: 'pharma', successRate: 0.9 })],
      { role: 'admin', deptCode: 'x' },
    );
    expect(baseline.entries.map((e) => e.title)).toEqual(['通用经验']);
  });

  it('空库返回空基线（不伪造内容）', () => {
    const baseline = buildHospitalBaseline([], { role: 'doctor', deptCode: 'x' });
    expect(baseline.entries).toEqual([]);
  });
});

describe('链路追溯与 prompt 渲染', () => {
  it('链路视图裁剪条数且只暴露角色不暴露姓名', () => {
    const rows = Array.from({ length: 60 }, (_, i) => ({
      deptCode: 'cardiology',
      sourceEntryId: `e-${i}`,
      sourceTitle: `标题${i}`,
      hospitalTitle: `标题${i}`,
      action: 'promoted' as const,
      originEntryId: `d-${i}`,
      originRole: 'doctor',
      actorRole: 'admin',
      promotedAt: '2026-12-09T00:00:00.000Z',
    }));
    const trace = buildPromotionLineageTrace(rows, 10);
    expect(trace.length).toBe(10);
    expect(trace[0].actorRole).toBe('admin');
    expect(JSON.stringify(trace)).not.toContain('姓名');
  });

  it('prompt 段教训置顶、不含作者与科室标识', () => {
    const text = renderHospitalKnowledgeSection([
      hospitalRow({ id: 'h-1', title: '经验条目', content: '正文', sourceDeptCode: 'cardiology' }),
      hospitalRow({ id: 'h-2', title: '教训条目', content: '教训正文', isLesson: true }),
    ]);
    expect(text).toContain('全院组织记忆');
    expect(text.indexOf('教训条目')).toBeLessThan(text.indexOf('经验条目'));
    expect(text).not.toContain('cardiology');
    expect(text).toContain('执业医师');
    expect(renderHospitalKnowledgeSection([])).toBe('');
  });
});
