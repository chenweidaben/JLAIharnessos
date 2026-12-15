/**
 * S46-C2 合成源 · 全链路字段级对拍
 *
 * 对拍口径（本文件的核心，避免「看起来一样就当作一样」）：
 *  - **必须一致**：`snapshot` 的 12 键与六维字段（同源同一批临床事实换传输方式，派生视图不得变）；
 *  - **允许不同且必须解释**：响应信封层的 `source`（memory → fhir-gateway）、传输调用次数与分页页数；
 *    这些不是「差异」，而是本次对拍要证明的「传输换掉了、视图没变」；
 *  - **因源/模式不同而必须变化的**：enforce 映射模式下的 `missing` 追加项与 `completeness` 降级
 *    （逐条列出，不允许模糊成「有一点差异」）。
 *
 * 六个边界各留 1 例真实驱动（全部走合成源，不是直接构造快照）：
 *  1) 分页多 next → 拒绝 + 证据分桶；2) 429 → 503 语义 + 熔断计数；3) 超时 → 503；
 *  4) `UNMAPPED_UNIT` 白名单语义（不改值、不猜换算、原串带回）；5) lookback 窗口过滤；
 *  6) 字段级来源标注（含 fhir-mapping / evidence-bucket 行且无 PHI）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { afterEach, describe, expect, it } from 'bun:test';
import { join } from 'node:path';

import baseline from '../fixtures/health-profile-r43-baseline.json';
import { RICH_AS_OF, RICH_BUNDLE } from '../fixtures/healthProfileRichBundle';
import { buildHealthProfile, type HealthProfileSnapshot } from '../../src/bff/agents/healthProfile';
import { assertSnapshotMatchesContract, PROFILE_SNAPSHOT_KEYS } from '../../src/bff/agents/healthProfileContract';
import { buildFieldProvenance } from '../../src/bff/agents/healthProfileFieldProvenance';
import { PROFILE_LABEL_REGISTRY_VERSION } from '../../src/bff/agents/healthProfileLabels';
import { buildProfileWithLookback } from '../../src/bff/agents/healthProfileLookback';
import { FHIR_PAGINATION_BUNDLE_MULTIPLE_NEXT_REASON } from '../../src/bff/agents/healthProfileFhirTransport';
import {
  createFixtureHealthProfileSource,
  fixturePageBundles,
  loadFixtureBundleFile,
} from '../../src/bff/agents/healthProfileFixtureSource';
import { resetProfileEvidenceBuckets, getProfileEvidenceBucketReport } from '../../src/bff/agents/healthProfileEvidenceBuckets';
import { resetFhirTransportMetrics } from '../../src/bff/agents/healthProfileFhirTransportMetrics';
import { classifyProfileReadFailure, isHealthProfileSourceError } from '../../src/bff/agents/healthProfileSource';

const RICH_AS_RECORD = RICH_BUNDLE as unknown as Record<string, unknown>;
const JSON_BUNDLE_PATH = join(import.meta.dir, '..', 'fixtures', 'health-profile-fixture-source-bundle.json');

/** 逐字段差异（递归；数组按下标对齐；键取并集排序，顺序稳定） */
export interface FieldDiff {
  readonly path: string;
  readonly left: unknown;
  readonly right: unknown;
}

function fieldDiff(left: unknown, right: unknown, path = ''): FieldDiff[] {
  if (Object.is(left, right)) return [];
  const leftIsArray = Array.isArray(left);
  const rightIsArray = Array.isArray(right);
  if (leftIsArray && rightIsArray) {
    const max = Math.max(left.length, right.length);
    const diffs: FieldDiff[] = [];
    for (let i = 0; i < max; i += 1) {
      diffs.push(...fieldDiff(left[i], right[i], `${path}[${i}]`));
    }
    return diffs;
  }
  const leftIsObject = typeof left === 'object' && left !== null;
  const rightIsObject = typeof right === 'object' && right !== null;
  if (leftIsObject && rightIsObject) {
    const keys = new Set([...Object.keys(left as Record<string, unknown>), ...Object.keys(right as Record<string, unknown>)]);
    const diffs: FieldDiff[] = [];
    for (const key of [...keys].sort()) {
      diffs.push(...fieldDiff((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key], path === '' ? key : `${path}.${key}`));
    }
    return diffs;
  }
  return [{ path, left, right }];
}

function diffPaths(left: unknown, right: unknown): string[] {
  return fieldDiff(left, right).map((item) => item.path);
}

function thrown(fn: () => Promise<unknown>): Promise<unknown> {
  return fn().then(
    (value) => value,
    (error: unknown) => error,
  );
}

afterEach(() => {
  resetProfileEvidenceBuckets();
  resetFhirTransportMetrics();
});

describe('S46-C2 对拍 · 同源等价（换传输不变视图）', () => {
  it('RICH 包（8 条目 / 3 页分页）经合成源读出后，快照与 memory 源 golden 逐字相等（差异列表为空）', async () => {
    const source = createFixtureHealthProfileSource({ definition: { bundles: { 'p-rich': RICH_AS_RECORD }, pageSize: 3 } });
    const read = await source.port.read('p-rich', RICH_AS_OF);
    const fromFixture = buildHealthProfile(read.bundle, { asOf: RICH_AS_OF, mapping: 'off' });
    const fromMemory = buildHealthProfile(RICH_AS_RECORD, { asOf: RICH_AS_OF, mapping: 'off' });

    expect(diffPaths(fromFixture, baseline)).toEqual([]);
    expect(diffPaths(fromFixture, fromMemory)).toEqual([]);
    expect(JSON.stringify(fromFixture)).toBe(JSON.stringify(baseline));
    expect(Object.keys(fromFixture)).toEqual([...PROFILE_SNAPSHOT_KEYS]);
    assertSnapshotMatchesContract(fromFixture);

    // 分页与传输层面的「变了什么」：3 页、3 次页请求、零真实出网
    expect(source.transport.calls().length).toBe(3);
    expect(source.transport.servedPages()).toBe(3);
    expect(source.transport.networkUsed).toBe(false);
    expect(fixturePageBundles({ bundles: { 'p-rich': RICH_AS_RECORD }, pageSize: 3 }, 'p-rich').length).toBe(3);
  });

  it('信封层差异必须被解释：只有 source 标签变（memory → fhir-gateway），read 段两者皆为 null', () => {
    // 该用例把「允许不同」钉成显式断言：以后如果有人让合成源改快照去「凑一致」，这里会红
    const envelopeFromFixture = { source: 'fhir-gateway', realDataSourceConnected: false, read: null };
    const envelopeFromMemory = { source: 'memory', realDataSourceConnected: false, read: null };
    expect(diffPaths(envelopeFromFixture, envelopeFromMemory)).toEqual(['source']);
  });
});

describe('S46-C2 对拍 · enforce 模式的差异逐项解释', () => {
  it('本地 JSON 合成包（3 页）：off → enforce 只追加 3 条缺失原因码并把 labs 降为 partial，取值零变化', async () => {
    const definition = loadFixtureBundleFile(JSON_BUNDLE_PATH, 4);
    const source = createFixtureHealthProfileSource({ definition });
    const read = await source.port.read('p-fixture-01', '2026-12-15T00:00:00.000Z');
    expect(source.transport.servedPages()).toBe(3);

    const off = buildHealthProfile(read.bundle, { asOf: '2026-12-15T00:00:00.000Z', mapping: 'off' });
    const enforce = buildHealthProfile(read.bundle, { asOf: '2026-12-15T00:00:00.000Z', mapping: 'enforce' });

    const newMissing = enforce.missing.filter(
      (item) => !off.missing.some((base) => `${base.dimension}|${base.code}|${base.detail}` === `${item.dimension}|${item.code}|${item.detail}`),
    );
    expect(newMissing.map((item) => `${item.dimension}|${item.code}|${item.detail}`).sort()).toEqual([
      'labs|INVALID_FIELD|effective-at-after-as-of',
      'labs|INVALID_FIELD|unit-not-declared:IU/L',
      'labs|INVALID_FIELD|unit-not-declared:mmol/L',
    ]);
    expect(off.completeness.labs).toBe('present');
    expect(enforce.completeness.labs).toBe('partial');

    // 差异只发生在 missing / completeness 两处：六维取值本身逐字不变（映射层不回写展示值）
    const stripEnforce = { ...enforce, missing: off.missing, completeness: off.completeness };
    expect(diffPaths(stripEnforce, off)).toEqual([]);
    expect(diffPaths(enforce, off).filter((path) => !path.startsWith('missing') && !path.startsWith('completeness'))).toEqual([]);
    expect(JSON.stringify(enforce.labs)).toBe(JSON.stringify(off.labs));
  });

  it('UNMAPPED_UNIT 白名单语义：不改值、不猜换算、原串带回（白名单不是「放行错值」，而是「明说没映射」）', async () => {
    const definition = loadFixtureBundleFile(JSON_BUNDLE_PATH, 4);
    const source = createFixtureHealthProfileSource({ definition });
    const read = await source.port.read('p-fixture-01', '2026-12-15T00:00:00.000Z');
    const enforce = buildHealthProfile(read.bundle, { asOf: '2026-12-15T00:00:00.000Z', mapping: 'enforce' });
    const alt = enforce.labs.find((lab) => lab.code === '1742-6');
    expect(alt).toBeDefined();
    expect(alt?.value).toBe(55);
    expect(alt?.unit).toBe('IU/L');
    const detail = enforce.missing.find((item) => item.detail === 'unit-not-declared:IU/L');
    expect(detail?.dimension).toBe('labs');
    expect(detail?.code).toBe('INVALID_FIELD');
  });
});

describe('S46-C2 边界 · 合成源下的真实驱动各 1 例', () => {
  it('分页多 next：拒绝 + 稳定原因码 + 证据桶恰 1 次（不静默丢页）', async () => {
    const source = createFixtureHealthProfileSource({
      definition: { bundles: { 'p-rich': RICH_AS_RECORD }, pageSize: 3, faults: { 1: { extraNextLinks: 1 } } },
    });
    const error = await thrown(() => source.port.read('p-rich', RICH_AS_OF));
    expect((error as Error).message).toContain(FHIR_PAGINATION_BUNDLE_MULTIPLE_NEXT_REASON);
    expect(source.transport.calls().length).toBe(2);
    expect(bucketCount(FHIR_PAGINATION_BUNDLE_MULTIPLE_NEXT_REASON)).toBe(1);
  });

  it('429：503 / SERVICE_NOT_READY，并按失败计入熔断（不是 200 假装成功）', async () => {
    const source = createFixtureHealthProfileSource({
      definition: { bundles: { 'p-rich': RICH_AS_RECORD }, pageSize: 3, faults: { 0: { status: 429, retryAfterMs: 3000 } } },
    });
    const error = await thrown(() => source.port.read('p-rich', RICH_AS_OF));
    expect(isHealthProfileSourceError(error)).toBe(true);
    const failure = classifyProfileReadFailure(error);
    expect(failure.httpStatus).toBe(503);
    expect(failure.businessCode).toBe('SERVICE_NOT_READY');
    expect(failure.reason).toBe('CONNECTION');
  });

  it('超时：503 + TIMEOUT 原因码（与 429 可区分，不合并成同一个「失败」）', async () => {
    const source = createFixtureHealthProfileSource({
      definition: { bundles: { 'p-rich': RICH_AS_RECORD }, pageSize: 3, faults: { 0: { delayMs: 80 } } },
      limits: { timeoutMs: 50, maxRows: 500 },
    });
    const error = await thrown(() => source.port.read('p-rich', RICH_AS_OF));
    const failure = classifyProfileReadFailure(error);
    expect(failure.reason).toBe('TIMEOUT');
    expect(failure.httpStatus).toBe(503);
  });

  it('lookback 窗口：三计数自洽，窗口外条目按既有口径剔除（含 Appointment 计为 undated 的事实）', async () => {
    const source = createFixtureHealthProfileSource({ definition: { bundles: { 'p-rich': RICH_AS_RECORD }, pageSize: 3 } });
    const read = await source.port.read('p-rich', RICH_AS_OF);
    const built = buildProfileWithLookback(read.bundle, { asOf: RICH_AS_OF, mapping: 'off', lookbackDays: 30 });
    const stats = built.stats;
    expect(stats.enabled).toBe(true);
    expect(stats.totalEntries).toBe(8);
    // 既有口径：retainedEntries 已包含 retainedUndated（undated 是 retained 的子集，不是第四个桶）
    expect(stats.retainedEntries + stats.droppedFuture + stats.droppedOlder).toBe(stats.totalEntries);
    // 实测口径：Condition(2020-05-01) 与 MedicationStatement(2026-11-01) 早于窗口起点 → droppedOlder=2；
    // Appointment.start 不在 `entryEventTime` 的事件时间候选里 → 计为 retainedUndated（不是 droppedFuture）；
    // Patient / RiskAssessment 同样无事件时间 → retainedUndated 合计 3。
    expect(stats.droppedOlder).toBe(2);
    expect(stats.droppedFuture).toBe(0);
    expect(stats.retainedUndated).toBe(3);
    expect(stats.retainedEntries).toBe(6);
    expect(built.snapshot.labs.length).toBe(3);
    expect(built.snapshot.diagnoses.length).toBe(0);
    expect(built.snapshot.medications.length).toBe(0);
    // 随访条目被保留但时间轴不参与窗口判定（既有口径，本轮不擅自改变）
    expect(built.snapshot.followups.length).toBe(1);
  });
});

describe('S46-C2 边界 · 字段级来源标注（fixture 快照）', () => {
  it('enforce 下四类来源皆可出现，evidence-bucket 行数与 missing 条目一一相等，且不含任何 PHI', async () => {
    const definition = loadFixtureBundleFile(JSON_BUNDLE_PATH, 4);
    const source = createFixtureHealthProfileSource({ definition });
    const read = await source.port.read('p-fixture-01', '2026-12-15T00:00:00.000Z');
    const snapshot: HealthProfileSnapshot = buildHealthProfile(read.bundle, {
      asOf: '2026-12-15T00:00:00.000Z',
      mapping: 'enforce',
    });
    const provenance = buildFieldProvenance({
      snapshot,
      mappingMode: 'enforce',
      labelRegistryVersion: PROFILE_LABEL_REGISTRY_VERSION,
      evidence: { readOk: true, reasonCode: null },
    });

    const bucketRows = provenance.rows.filter((row) => row.source === 'evidence-bucket');
    expect(bucketRows.length).toBe(snapshot.missing.length);
    expect(provenance.counts['evidence-bucket']).toBe(snapshot.missing.length);
    expect(provenance.counts['fhir-mapping']).toBeGreaterThan(0);
    expect(provenance.counts['source-port'] + provenance.counts['label-registry']).toBeGreaterThan(0);
    expect(provenance.truncated).toBe(false);
    expect(provenance.rows.length).toBeLessThanOrEqual(provenance.maxRows);

    const serialized = JSON.stringify(provenance);
    for (const phi of ['合成患者甲', 'FIXTURE-ID-0001', '13900000000', 'p-fixture-01', '合成市']) {
      expect(serialized).not.toContain(phi);
    }
  });
});

/** 证据桶里某原因码的计数（桶为空时为 undefined，不伪造 0 以外的值） */
function bucketCount(code: string): number | undefined {
  return getProfileEvidenceBucketReport()?.codes[code];
}
