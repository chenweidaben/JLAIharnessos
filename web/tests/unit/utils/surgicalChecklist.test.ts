/**
 * 健澜科技 jlmedaios - 手术核查表缺项工具测试
 *
 * 覆盖 src/utils/surgicalChecklist.ts：七项核查确认状态到缺项清单的收集。
 * 纯内存确定性断言，无 IO / Hook 耦合。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';

import type { SurgicalChecklist } from '@/types/surgicalChecklist';

import { missingOf } from '@/utils/surgicalChecklist';

function buildChecklist(confirmed: Partial<Record<
  'patientConfirmed' | 'siteMarked' | 'procedureConfirmed' | 'allergyConfirmed' | 'antibioticGiven' | 'bloodPrepared' | 'instrumentsCounted',
  boolean
>> = {}): SurgicalChecklist {
  return {
    id: 'cl-1',
    surgeryId: 'sx-1',
    signinComplete: true,
    timeoutComplete: true,
    signoutComplete: true,
    patientConfirmed: false,
    siteMarked: false,
    procedureConfirmed: false,
    allergyConfirmed: false,
    antibioticGiven: false,
    bloodPrepared: false,
    instrumentsCounted: false,
    status: 'in_progress',
    ...confirmed,
  };
}

describe('missingOf - 核查缺项收集', () => {
  it('七项全部确认时返回空清单', () => {
    expect(
      missingOf(
        buildChecklist({
          patientConfirmed: true,
          siteMarked: true,
          procedureConfirmed: true,
          allergyConfirmed: true,
          antibioticGiven: true,
          bloodPrepared: true,
          instrumentsCounted: true,
        }),
      ),
    ).toEqual([]);
  });

  it('七项全部未确认时按序收集全部缺项', () => {
    expect(missingOf(buildChecklist())).toEqual([
      'patient',
      'site',
      'procedure',
      'allergy',
      'antibiotic',
      'blood',
      'instruments',
    ]);
  });

  it('仅患者身份确认时收集其余六项', () => {
    expect(missingOf(buildChecklist({ patientConfirmed: true }))).toEqual([
      'site',
      'procedure',
      'allergy',
      'antibiotic',
      'blood',
      'instruments',
    ]);
  });
});
