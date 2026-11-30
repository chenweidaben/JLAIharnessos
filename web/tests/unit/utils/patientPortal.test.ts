/**
 * 健澜科技 jlmedaios - 患者端门户待办高亮工具测试
 *
 * 覆盖 src/utils/patientPortal.ts：未读通知 / 押金欠费 / 待填问卷任一满足即高亮。
 * 纯内存确定性断言，无 IO / Hook 耦合。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';

import type { PortalView } from '@/types/patientPortal';

import { hasUrgent } from '@/utils/patientPortal';

function buildView(overrides: Partial<PortalView> = {}): PortalView {
  return {
    upcomingAppointments: 0,
    unreadReportsCount: 0,
    unreadNotificationsCount: 0,
    depositBalance: 0,
    pendingFollowups: 0,
    pendingSurveys: 0,
    pending: {
      upcomingAppt: 0,
      unreadReports: 0,
      unreadNotifs: 0,
      depositDue: 0,
      followupDue: 0,
      surveyDue: 0,
    },
    ...overrides,
  };
}

describe('hasUrgent - 待办高亮判定', () => {
  it('三项均无待办时不高亮', () => {
    expect(hasUrgent(buildView())).toBe(false);
  });

  it('存在未读通知时高亮', () => {
    expect(hasUrgent(buildView({ unreadNotificationsCount: 2 }))).toBe(true);
  });

  it('押金为负（欠费）时高亮', () => {
    expect(hasUrgent(buildView({ depositBalance: -50 }))).toBe(true);
  });

  it('存在待填问卷时高亮', () => {
    expect(hasUrgent(buildView({ pendingSurveys: 1 }))).toBe(true);
  });
});
