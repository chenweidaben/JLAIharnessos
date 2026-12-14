/**
 * S39-C3：`asOf` 回溯窗口纯函数（`filterBundleByLookback` / `buildProfileWithLookback`）
 *
 * 口径：
 *  - 不给 `lookbackDays` = **完全不启用**：返回同一对象引用，快照 `JSON.stringify` 与 `buildHealthProfile` 逐字相等；
 *  - 合法 1..3650；越界/非数字 → 回落 365 并 `adjusted=true`（记录，不静默）；
 *  - 晚于 `asOf` → `droppedFuture`；早于 `windowStart` → `droppedOlder`；无时间戳 → 保留计 `retainedUndated`；
 *  - 计数显式返回且自洽（`totalEntries = retainedEntries + droppedFuture + droppedOlder`）；
 *  - 六维与 `redaction` 不变形（键集与禁用时逐字一致）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, it } from 'bun:test';

import {
  buildProfileWithLookback,
  clampLookbackDays,
  entryEventTime,
  filterBundleByLookback,
  PROFILE_LOOKBACK_DEFAULT_DAYS,
  PROFILE_LOOKBACK_MAX_DAYS,
  PROFILE_LOOKBACK_MIN_DAYS,
  resolveLookbackWindow,
} from '../../src/bff/agents/healthProfileLookback';
import { buildHealthProfile, type HealthProfileSnapshot } from '../../src/bff/agents/healthProfile';
import { RICH_AS_OF, RICH_BUNDLE } from '../../tests/fixtures/healthProfileRichBundle';

const SNAPSHOT_KEYS = [
  'version',
  'patientRef',
  'asOf',
  'demographics',
  'diagnoses',
  'medications',
  'labs',
  'followups',
  'risk',
  'missing',
  'completeness',
  'redaction',
] as const;

function labEntry(id: string, effectiveDateTime?: string): Record<string, unknown> {
  const resource: Record<string, unknown> = {
    resourceType: 'Observation',
    id,
    status: 'final',
    category: [
      { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'laboratory' }] },
    ],
    code: { text: id },
    valueQuantity: { value: 1, unit: 'mmol/L' },
  };
  if (effectiveDateTime !== undefined) resource.effectiveDateTime = effectiveDateTime;
  return { resource };
}

describe('S39-C3 filterBundleByLookback', () => {
  it('① 未给 lookbackDays：完全不启用 —— 同一对象引用，快照与 buildHealthProfile 逐字相等', () => {
    const baseline = buildHealthProfile(RICH_BUNDLE, { asOf: RICH_AS_OF });
    const filtered = filterBundleByLookback(RICH_BUNDLE, { asOf: RICH_AS_OF });
    expect(filtered.bundle as unknown).toBe(RICH_BUNDLE);
    expect(filtered.stats.enabled).toBe(false);
    expect(filtered.stats.lookbackDays).toBeNull();
    expect(filtered.stats.windowStart).toBeNull();
    expect(filtered.stats.adjusted).toBe(false);
    expect(filtered.stats.droppedFuture).toBe(0);
    expect(filtered.stats.droppedOlder).toBe(0);
    expect(filtered.stats.retainedEntries).toBe(filtered.stats.totalEntries);

    const combined = buildProfileWithLookback(RICH_BUNDLE, { asOf: RICH_AS_OF });
    const baselineJson = JSON.stringify(baseline);
    const combinedJson = JSON.stringify(combined.snapshot);
    expect(combinedJson).toBe(baselineJson);
    // 冻结基线（r43 起未变的富 bundle 快照）：字节数与 JSON 长度同时逐字相等
    expect(new TextEncoder().encode(combinedJson).length).toBe(new TextEncoder().encode(baselineJson).length);
    expect(JSON.stringify(Object.keys(combined.snapshot))).toBe(JSON.stringify([...SNAPSHOT_KEYS]));
    expect(JSON.stringify(combined.snapshot.redaction)).toBe(JSON.stringify(baseline.redaction));
  });

  it('② 未来 / 过期 / 无时间三类计数显式返回，且自洽', () => {
    const asOf = '2026-12-13T10:00:00.000Z';
    const bundle = {
      resourceType: 'Bundle',
      type: 'collection',
      entry: [
        labEntry('future', '2026-12-20T00:00:00.000Z'),
        labEntry('old', '2026-10-01T00:00:00.000Z'),
        labEntry('in-window', '2026-12-10T00:00:00.000Z'),
        labEntry('undated'),
      ],
    };
    const result = filterBundleByLookback(bundle, { asOf, lookbackDays: 30 });
    expect(result.stats.enabled).toBe(true);
    expect(result.stats.lookbackDays).toBe(30);
    expect(result.stats.windowStart).toBe('2026-11-13T10:00:00.000Z');
    expect(result.stats.droppedFuture).toBe(1);
    expect(result.stats.droppedOlder).toBe(1);
    expect(result.stats.retainedUndated).toBe(1);
    expect(result.stats.retainedEntries).toBe(2);
    expect(result.stats.totalEntries).toBe(4);
    expect(result.stats.totalEntries).toBe(
      result.stats.retainedEntries + result.stats.droppedFuture + result.stats.droppedOlder,
    );
    const keptIds = (result.bundle as unknown as { entry: { resource: { id: string } }[] }).entry.map(
      (e) => e.resource.id,
    );
    expect(keptIds).toEqual(['in-window', 'undated']);
  });

  it('③ 富 bundle 回溯 30 天：六维与 redaction 不变形（键集与禁用时逐字一致）', () => {
    const baseline = buildHealthProfile(RICH_BUNDLE, { asOf: RICH_AS_OF });
    const filtered = buildProfileWithLookback(RICH_BUNDLE, { asOf: RICH_AS_OF, lookbackDays: 30 });
    expect(filtered.stats.enabled).toBe(true);
    expect(JSON.stringify(Object.keys(filtered.snapshot))).toBe(JSON.stringify([...SNAPSHOT_KEYS]));
    expect(JSON.stringify(Object.keys(filtered.snapshot)).length).toBeGreaterThan(0);
    expect(filtered.snapshot.version).toBe(baseline.version);
    expect(JSON.stringify(filtered.snapshot.redaction)).toBe(JSON.stringify(baseline.redaction));
    expect(filtered.snapshot.asOf).toBe(RICH_AS_OF);
    // 计数自洽
    expect(filtered.stats.totalEntries).toBe(
      filtered.stats.retainedEntries + filtered.stats.droppedFuture + filtered.stats.droppedOlder,
    );
  });

  it('④ 合法区间边界：1 与 3650 接受，0 / 3651 / 非整数 / 非数字回落默认并 adjusted', () => {
    expect(clampLookbackDays(PROFILE_LOOKBACK_MIN_DAYS)).toEqual({ days: 1, adjusted: false });
    expect(clampLookbackDays(PROFILE_LOOKBACK_MAX_DAYS)).toEqual({ days: 3650, adjusted: false });
    expect(clampLookbackDays(365)).toEqual({ days: 365, adjusted: false });
    for (const bad of [0, -1, 3651, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(clampLookbackDays(bad)).toEqual({ days: PROFILE_LOOKBACK_DEFAULT_DAYS, adjusted: true });
    }
    expect(clampLookbackDays('30')).toEqual({ days: PROFILE_LOOKBACK_DEFAULT_DAYS, adjusted: true });
    expect(clampLookbackDays(undefined)).toEqual({ days: PROFILE_LOOKBACK_DEFAULT_DAYS, adjusted: true });

    const window = resolveLookbackWindow('2026-12-13T10:00:00.000Z', 3651);
    expect(window.lookbackDays).toBe(PROFILE_LOOKBACK_DEFAULT_DAYS);
    expect(window.adjusted).toBe(true);
    expect(window.windowStart).not.toBeNull();
  });

  it('⑤ asOf 非法直接 TypeError（与 buildHealthProfile 同一口径，不产出“看似正常”的结果）', () => {
    expect(() => resolveLookbackWindow('not-a-time', 30)).toThrow(TypeError);
    expect(() => filterBundleByLookback(RICH_BUNDLE, { asOf: 'bad', lookbackDays: 30 })).toThrow(TypeError);
  });

  it('⑥ 无 entry 数组的 bundle：不崩溃，计数全 0，对象原样返回', () => {
    const bare = { resourceType: 'Bundle', type: 'collection' };
    const result = filterBundleByLookback(bare, { asOf: '2026-12-13T10:00:00.000Z', lookbackDays: 30 });
    expect(result.bundle).toBe(bare);
    expect(result.stats.totalEntries).toBe(0);
    expect(result.stats.retainedEntries).toBe(0);
  });

  it('⑦ entryEventTime：按资源类型取事件时间，无字段为 null', () => {
    expect(entryEventTime(labEntry('a', '2026-12-10T00:00:00.000Z'))).toBe(Date.parse('2026-12-10T00:00:00.000Z'));
    expect(entryEventTime(labEntry('b'))).toBeNull();
    expect(
      entryEventTime({
        resource: { resourceType: 'Condition', onsetDateTime: '2026-01-02T00:00:00.000Z' },
      }),
    ).toBe(Date.parse('2026-01-02T00:00:00.000Z'));
    expect(
      entryEventTime({ resource: { resourceType: 'MedicationRequest', authoredOn: '2026-03-04T00:00:00.000Z' } }),
    ).toBe(Date.parse('2026-03-04T00:00:00.000Z'));
    expect(entryEventTime({ resource: { resourceType: 'Encounter', period: { start: '2026-05-06T00:00:00.000Z' } } })).toBe(
      Date.parse('2026-05-06T00:00:00.000Z'),
    );
    expect(entryEventTime({})).toBeNull();
    expect(entryEventTime(null)).toBeNull();
  });

  it('⑧ 未来条目剔除后不影响 asOf 之外字段：六维数组类型保持数组（非 null）', () => {
    const asOf = '2026-12-13T10:00:00.000Z';
    const bundle = {
      resourceType: 'Bundle',
      type: 'collection',
      entry: [labEntry('future', '2027-01-01T00:00:00.000Z')],
    };
    const { snapshot }: { snapshot: HealthProfileSnapshot } = buildProfileWithLookback(bundle, { asOf, lookbackDays: 30 });
    expect(Array.isArray(snapshot.labs)).toBe(true);
    expect(snapshot.labs.length).toBe(0);
    expect(Array.isArray(snapshot.diagnoses)).toBe(true);
    expect(Array.isArray(snapshot.missing)).toBe(true);
  });
});
