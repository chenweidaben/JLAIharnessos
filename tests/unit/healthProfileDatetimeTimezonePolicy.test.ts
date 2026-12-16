import { describe, expect, it } from 'bun:test';
import {
  PROFILE_DATETIME_POLICY,
  buildHealthProfile,
  missingCodesFor,
} from '../../src/bff/agents/healthProfile';

/**
 * r80 / S61-C3 反证：**无时区时间串的口径是显式选择（拒绝），不是默认解释**。
 *
 * 三路输入各判一次：
 *  ① 带 `+08:00` → 接受且**原样保留**（不改写成 UTC，偏移是数据的一部分）；
 *  ② 带 `Z`      → 接受且原样；
 *  ③ **无时区**  → 拒绝：字段 `null` + `missing` 有 `INVALID_FIELD` + `datetime-without-timezone:<字段>`，
 *     该维度降 `partial`。绝不静默当 UTC 或当 +08 处理（否则随访时间差 8 小时，临床后果）。
 * 反向（全绿不算验收）：同一段串若被"静默当 UTC"，输出会非 null 且无缺失码 —— 本用例断言它必须是 null + 有码。
 */

const AS_OF = '2026-12-16T00:00:00.000Z';

function bundleWith(body: (helper: {
  encounter: (start: unknown) => unknown;
  lab: (effective: unknown) => unknown;
  condition: (onset: unknown) => unknown;
  medication: (effective: unknown) => unknown;
}) => unknown[]): unknown {
  const helpers = {
    encounter: (start: unknown) => ({ resource: { resourceType: 'Encounter', status: 'planned', period: { start } } }),
    lab: (effective: unknown) => ({
      resource: {
        resourceType: 'Observation',
        status: 'final',
        category: [{ coding: [{ code: 'laboratory' }] }],
        code: { coding: [{ system: 'http://loinc.org', code: '2160-0' }], text: '肌酐' },
        effectiveDateTime: effective,
        valueQuantity: { value: 88, unit: 'umol/L' },
      },
    }),
    condition: (onset: unknown) => ({
      resource: {
        resourceType: 'Condition',
        code: { coding: [{ system: 'http://hl7.org/fhir/sid/icd-10', code: 'E11.9' }], text: '2型糖尿病' },
        clinicalStatus: { coding: [{ code: 'active' }] },
        onsetDateTime: onset,
      },
    }),
    medication: (effective: unknown) => ({
      resource: {
        resourceType: 'MedicationRequest',
        status: 'active',
        medicationCodeableConcept: { coding: [{ system: 'http://www.whocc.no/atc', code: 'A10BA02' }], text: '二甲双胍' },
        effectiveDateTime: effective,
      },
    }),
  };
  return {
    resourceType: 'Bundle',
    type: 'searchset',
    entry: [{ resource: { resourceType: 'Patient', id: 'P100001', gender: 'male', birthDate: '1977-02-15' } }, ...body(helpers)],
  };
}

describe('S61-C3 策略声明：三条规则写死（改口径必须先改这里，再看单测红）', () => {
  it('dateOnly / withOffsetOrZ / withoutTimezone 三个判定显式可见', () => {
    expect(PROFILE_DATETIME_POLICY).toEqual({
      dateOnly: 'keep-as-is',
      withOffsetOrZ: 'keep-as-is',
      withoutTimezone: 'reject',
    });
  });
});

describe('S61-C3 随访 plannedAt 三路输入', () => {
  it('① 带 +08:00 → 接受并**原样**输出（不折算成 UTC）', () => {
    const snapshot = buildHealthProfile(bundleWith((h) => [h.encounter('2024-03-12T09:00:00+08:00')]), { asOf: AS_OF });
    expect(snapshot.followups[0]?.plannedAt).toBe('2024-03-12T09:00:00+08:00');
    expect(snapshot.completeness.followups).toBe('present');
    expect(missingCodesFor(snapshot, 'followups')).not.toContain('INVALID_FIELD');
  });

  it('② 带 Z → 接受并原样输出', () => {
    const snapshot = buildHealthProfile(bundleWith((h) => [h.encounter('2024-03-12T09:00:00Z')]), { asOf: AS_OF });
    expect(snapshot.followups[0]?.plannedAt).toBe('2024-03-12T09:00:00Z');
    expect(snapshot.completeness.followups).toBe('present');
    expect(missingCodesFor(snapshot, 'followups')).not.toContain('INVALID_FIELD');
  });

  it('③ 无时区 → 拒绝：字段 null + INVALID_FIELD(datetime-without-timezone:plannedAt) + 维度 partial', () => {
    const snapshot = buildHealthProfile(bundleWith((h) => [h.encounter('2024-03-12T09:00:00')]), { asOf: AS_OF });
    expect(snapshot.followups[0]?.plannedAt).toBeNull();
    expect(missingCodesFor(snapshot, 'followups')).toContain('INVALID_FIELD');
    const hit = snapshot.missing.find((m) => m.dimension === 'followups' && m.code === 'INVALID_FIELD');
    expect(hit?.detail).toBe('datetime-without-timezone:plannedAt');
    expect(snapshot.completeness.followups).toBe('partial');
  });

  it('反向：无时区串**绝不会**被静默当成 UTC（输出不得是 09:00:00Z 这类补全值）', () => {
    const snapshot = buildHealthProfile(bundleWith((h) => [h.encounter('2024-03-12T09:00:00')]), { asOf: AS_OF });
    expect(snapshot.followups[0]?.plannedAt).not.toBe('2024-03-12T09:00:00Z');
    expect(snapshot.followups[0]?.plannedAt).not.toBe('2024-03-12T01:00:00Z');
    expect(snapshot.followups[0]?.plannedAt).toBeNull();
  });

  it('Appointment.start 无时区同样被拒（两处取值点都走同一策略）', () => {
    const snapshot = buildHealthProfile(
      bundleWith(() => [{ resource: { resourceType: 'Appointment', status: 'booked', start: '2024-03-12T09:00:00' } }]),
      { asOf: AS_OF },
    );
    expect(snapshot.followups[0]?.plannedAt).toBeNull();
    expect(snapshot.followups[0]?.kind).toBe('appointment');
    expect(snapshot.missing.some((m) => m.dimension === 'followups' && m.detail === 'datetime-without-timezone:plannedAt')).toBe(true);
  });
});

describe('S61-C3 其余三处时间字段（onsetDate / authoredOn / effectiveAt）', () => {
  it('onsetDate：date-only 保留（不误伤），带 Z 的 datetime 也保留', () => {
    const snapshot = buildHealthProfile(
      bundleWith((h) => [h.condition('2020-05-01'), h.condition('2020-05-02T00:00:00Z')]),
      { asOf: AS_OF },
    );
    expect(snapshot.diagnoses.map((d) => d.onsetDate)).toEqual(['2020-05-01', '2020-05-02T00:00:00Z']);
    expect(missingCodesFor(snapshot, 'diagnoses')).not.toContain('INVALID_FIELD');
  });

  it('onsetDate 无时区 → 拒绝 + 维度 partial', () => {
    const snapshot = buildHealthProfile(bundleWith((h) => [h.condition('2020-05-02T00:00:00')]), { asOf: AS_OF });
    expect(snapshot.diagnoses[0]?.onsetDate).toBeNull();
    expect(snapshot.completeness.diagnoses).toBe('partial');
    expect(snapshot.missing.some((m) => m.detail === 'datetime-without-timezone:onsetDate')).toBe(true);
  });

  it('authoredOn 无时区 → 拒绝 + medications 维 partial', () => {
    const snapshot = buildHealthProfile(bundleWith((h) => [h.medication('2026-01-05T08:00:00')]), { asOf: AS_OF });
    expect(snapshot.medications[0]?.authoredOn).toBeNull();
    expect(snapshot.completeness.medications).toBe('partial');
    expect(snapshot.missing.some((m) => m.detail === 'datetime-without-timezone:authoredOn')).toBe(true);
  });

  it('effectiveAt 无时区 → 拒绝 + labs 维 partial；带 Z 原样保留', () => {
    const bad = buildHealthProfile(bundleWith((h) => [h.lab('2026-12-01T02:00:00')]), { asOf: AS_OF });
    expect(bad.labs[0]?.effectiveAt).toBeNull();
    expect(bad.completeness.labs).toBe('partial');
    expect(bad.missing.some((m) => m.detail === 'datetime-without-timezone:effectiveAt')).toBe(true);

    const good = buildHealthProfile(bundleWith((h) => [h.lab('2026-12-01T02:00:00.000Z')]), { asOf: AS_OF });
    expect(good.labs[0]?.effectiveAt).toBe('2026-12-01T02:00:00.000Z');
    expect(good.completeness.labs).toBe('present');
  });

  it('不可解析的时间串另记 `datetime-unparsable`（与缺时区分开，值班可分辨）', () => {
    const snapshot = buildHealthProfile(bundleWith((h) => [h.encounter('not-a-date')]), { asOf: AS_OF });
    expect(snapshot.followups[0]?.plannedAt).toBeNull();
    expect(snapshot.missing.some((m) => m.detail === 'datetime-unparsable:plannedAt')).toBe(true);
    expect(snapshot.missing.some((m) => m.detail === 'datetime-without-timezone:plannedAt')).toBe(false);
  });

  it('反向：全部合规时区 → 该维度 present 且无任何时间类缺失码（不是"凡有日期就降级"）', () => {
    const snapshot = buildHealthProfile(
      bundleWith((h) => [h.encounter('2024-03-12T09:00:00+08:00'), h.lab('2026-12-01T02:00:00.000Z'), h.medication('2026-01-05T08:00:00Z')]),
      { asOf: AS_OF },
    );
    expect(snapshot.completeness.followups).toBe('present');
    expect(snapshot.completeness.labs).toBe('present');
    expect(snapshot.completeness.medications).toBe('present');
    const details = snapshot.missing.map((m) => m.detail ?? '');
    expect(details.some((d) => d.startsWith('datetime-without-timezone:'))).toBe(false);
    expect(details.some((d) => d.startsWith('datetime-unparsable:'))).toBe(false);
  });
});
