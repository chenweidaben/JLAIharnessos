/**
 * 健澜AI原生医院操作系统OS - 工具注册表纯函数校验/聚合/排序单元测试
 *
 * 覆盖 src/bff/agents/toolRegistry.ts 不触达 repo 执行链的纯函数：
 *  - normalizeReviewPrescriptionArgs：审方参数校验与规范化（prescriptionId/decision/
 *    reject 意见必填、comment 兼容、decision 枚举映射）；
 *  - summarizeOverspendByGroup：超支病组聚合（仅正超支纳入、分组累计、降序、金额到分）；
 *  - sortFollowupsByDue：随访逾期优先 + 日期升序，不修改入参。
 *
 * 工具执行、repo 查询与默认执行器装配属 IO/装配边界，不在本文件覆盖；断言基于确定性规则。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import {
  type FollowupItem,
  normalizeReviewPrescriptionArgs,
  type OverspendRow,
  sortFollowupsByDue,
  summarizeOverspendByGroup,
} from '@/bff/agents/toolRegistry.js';

async function expectThrow(fn: () => void, code: string): Promise<void> {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught instanceof Error).toBe(true);
  expect((caught as Error).message).toBe(code);
}

describe('normalizeReviewPrescriptionArgs - 审方参数校验', () => {
  it('approve 携带意见时规范化为 approved 并保留意见', () => {
    const result = normalizeReviewPrescriptionArgs({
      prescriptionId: 'rx-1',
      decision: 'approve',
      opinion: '  用药方案合理  ',
    });
    expect(result).toEqual({ prescriptionId: 'rx-1', decision: 'approved', opinion: '用药方案合理' });
  });

  it('approve 缺省时意见兜底为通过审核文案', () => {
    const result = normalizeReviewPrescriptionArgs({ prescriptionId: 'rx-2', decision: 'approve' });
    expect(result.decision).toBe('approved');
    expect(result.opinion).toBe('同意通过前置审核');
  });

  it('reject 优先取 opinion，兼容 comment 入参', () => {
    const byOpinion = normalizeReviewPrescriptionArgs({
      prescriptionId: 'rx-3',
      decision: 'reject',
      opinion: '剂量超限',
    });
    expect(byOpinion.decision).toBe('rejected');
    expect(byOpinion.opinion).toBe('剂量超限');

    const byComment = normalizeReviewPrescriptionArgs({
      prescriptionId: 'rx-4',
      decision: 'reject',
      comment: '配伍禁忌',
    });
    expect(byComment.opinion).toBe('配伍禁忌');
  });

  it('reject 缺意见/备注时抛 OPINION_REQUIRED_ON_REJECT', async () => {
    await expectThrow(
      () => normalizeReviewPrescriptionArgs({ prescriptionId: 'rx-5', decision: 'reject' }),
      'OPINION_REQUIRED_ON_REJECT',
    );
  });

  it('prescriptionId 为空或非字符串时抛 INVALID_ARG:prescriptionId', async () => {
    await expectThrow(
      () => normalizeReviewPrescriptionArgs({ prescriptionId: '', decision: 'approve' }),
      'INVALID_ARG:prescriptionId',
    );
    await expectThrow(
      () => normalizeReviewPrescriptionArgs({ prescriptionId: 7, decision: 'approve' }),
      'INVALID_ARG:prescriptionId',
    );
  });

  it('decision 非 approve/reject 时抛 INVALID_ARG:decision', async () => {
    await expectThrow(
      () => normalizeReviewPrescriptionArgs({ prescriptionId: 'rx-6', decision: 'hold' }),
      'INVALID_ARG:decision',
    );
  });
});

describe('summarizeOverspendByGroup - 超支聚合', () => {
  const rows: OverspendRow[] = [
    { groupCode: 'G1', groupName: '病组一', totalFee: 100, estimatedPayment: 80 },
    { groupCode: 'G1', groupName: '病组一', totalFee: 120, estimatedPayment: 100 },
    { groupCode: 'G2', groupName: '病组二', totalFee: 90, estimatedPayment: 90 },
    { groupCode: 'G3', groupName: '病组三', totalFee: 80, estimatedPayment: 100 },
  ];

  it('仅纳入正超支病例，同组累计金额与例数', () => {
    const summary = summarizeOverspendByGroup(rows);
    expect(summary.groups).toHaveLength(1);
    expect(summary.groups[0]).toMatchObject({ groupCode: 'G1', overspendAmount: 40, caseCount: 2 });
    expect(summary.totalOverspendAmount).toBe(40);
    expect(summary.totalCases).toBe(2);
    expect(summary.currency).toBe('CNY');
  });

  it('多组按超支金额降序排列', () => {
    const multi: OverspendRow[] = [
      { groupCode: 'B', totalFee: 110, estimatedPayment: 100 },
      { groupCode: 'A', totalFee: 150, estimatedPayment: 100 },
    ];
    const summary = summarizeOverspendByGroup(multi);
    expect(summary.groups.map((g) => g.groupCode)).toEqual(['A', 'B']);
  });

  it('空输入返回空汇总', () => {
    const summary = summarizeOverspendByGroup([]);
    expect(summary.groups).toHaveLength(0);
    expect(summary.totalOverspendAmount).toBe(0);
    expect(summary.totalCases).toBe(0);
    expect(summary.currency).toBe('CNY');
  });
});

describe('sortFollowupsByDue - 随访排序', () => {
  const today = '2026-11-30';
  const items: FollowupItem[] = [
    { visitId: 'v-1', patientName: '甲', dueDate: '2026-12-10' },
    { visitId: 'v-2', patientName: '乙', dueDate: '2026-11-20' },
    { visitId: 'v-3', patientName: '丙', dueDate: '2026-12-05' },
  ];

  it('逾期条目排最前，其余按日期升序', () => {
    const sorted = sortFollowupsByDue(items, today);
    expect(sorted.map((item) => item.visitId)).toEqual(['v-2', 'v-3', 'v-1']);
  });

  it('排序不修改入参数组', () => {
    const original = items.map((item) => item.visitId);
    sortFollowupsByDue(items, today);
    expect(items.map((item) => item.visitId)).toEqual(original);
  });
});
