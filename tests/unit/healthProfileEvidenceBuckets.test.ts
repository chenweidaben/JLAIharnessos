/**
 * S40-C2：传输证据码有界分桶（进程内、不持久化、不写 `audit.*`）
 *
 * 覆盖：空桶为 null / 只含真实观测码 / 未知码归 `OTHER` 且原文不外传 / 32 键上限 /
 * 清零 / `/transport` 第 9 键与既有 8 键逐字不变。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import {
  FHIR_TRANSPORT_REPORT_KEYS,
  getFhirTransportReport,
  markFhirTransportAssembled,
  recordFhirTransportOperationOutcome,
  recordFhirTransportRequestStarted,
  resetFhirTransportMetrics,
} from '../../src/bff/agents/healthProfileFhirTransportMetrics';
import {
  PROFILE_EVIDENCE_BUCKET_MAX_KEYS,
  PROFILE_EVIDENCE_BUCKET_OTHER,
  getProfileEvidenceBucketReport,
  profileEvidenceBucketCodes,
  profileEvidencePaginationCodes,
  recordProfileEvidenceBucket,
  resetProfileEvidenceBuckets,
} from '../../src/bff/agents/healthProfileEvidenceBuckets';
import { OPERATION_OUTCOME_EVIDENCE_CODES } from '../../src/bff/agents/healthProfileOperationOutcome';

beforeEach(() => {
  resetFhirTransportMetrics();
});

afterEach(() => {
  resetFhirTransportMetrics();
});

describe('S40-C2 空桶与真实观测', () => {
  it('零样本 → 桶为 null，`/transport.evidenceBuckets` 为 null，既有 8 键逐字不变', () => {
    markFhirTransportAssembled();
    expect(getProfileEvidenceBucketReport()).toBeNull();
    const report = getFhirTransportReport();
    expect(report.evidenceBuckets).toBeNull();
    // 第 9 键之前的前 8 键顺序与语义不动（只追加）
    expect(JSON.stringify(Object.keys(report).slice(0, 8))).toBe(
      JSON.stringify([...FHIR_TRANSPORT_REPORT_KEYS].slice(0, 8)),
    );
    expect([...FHIR_TRANSPORT_REPORT_KEYS]).toEqual([
      'available',
      'reason',
      'window',
      'breakerOpen',
      'breakerOpenedAt',
      'breakerOpenCount',
      'breakerHalfOpenSuccess',
      'lastOperationOutcomeCode',
      'evidenceBuckets',
    ]);
    // 空桶不渲染成 `{}`：序列化里没有 codes 段
    expect(JSON.stringify(report).includes('"codes"')).toBe(false);
  });

  it('同一码观测两次 → 计数 2；另一码各记各的（不推算、不合并）', () => {
    markFhirTransportAssembled();
    recordProfileEvidenceBucket('invalid');
    recordProfileEvidenceBucket('invalid');
    recordProfileEvidenceBucket('not-found');
    const report = getProfileEvidenceBucketReport();
    expect(report).not.toBeNull();
    expect(report?.codes).toEqual({ invalid: 2, 'not-found': 1 });
    expect(report?.keyCount).toBe(2);
    expect(report?.otherCount).toBe(0);
  });

  it('经唯一入口 `recordFhirTransportOperationOutcome` 观测：单值与桶同步，且同一次观测只计 1 次', () => {
    markFhirTransportAssembled();
    recordFhirTransportRequestStarted(0);
    recordFhirTransportOperationOutcome('forbidden');
    recordFhirTransportOperationOutcome('UNPARSEABLE');
    const report = getFhirTransportReport();
    expect(report.lastOperationOutcomeCode).toBe('UNPARSEABLE');
    expect(report.evidenceBuckets?.codes).toEqual({ forbidden: 1, UNPARSEABLE: 1 });
  });

  it('未登记码（含自由文本/未来上游码）不原样入库：只计入 OTHER，原文绝不出现', () => {
    markFhirTransportAssembled();
    const hostile = 'TOKEN-SECRET-abc123-张三';
    recordProfileEvidenceBucket(hostile);
    recordProfileEvidenceBucket('future-code-xyz');
    const report = getProfileEvidenceBucketReport();
    expect(report?.codes).toEqual({ OTHER: 2 });
    expect(JSON.stringify(report).includes('TOKEN-SECRET')).toBe(false);
    expect(JSON.stringify(report).includes('future-code-xyz')).toBe(false);
    expect(JSON.stringify(getFhirTransportReport()).includes('张三')).toBe(false);
  });

  it('空白/非字符串入参被忽略（不产生桶键）', () => {
    recordProfileEvidenceBucket('');
    recordProfileEvidenceBucket('   ');
    expect(getProfileEvidenceBucketReport()).toBeNull();
  });
});

describe('S40-C2 键数上限 32（溢出并入 OTHER，OTHER 占上限内一席）', () => {
  it('全集 35 个码 > 上限 32 → 前 31 个真实码保留，其余并入 OTHER，总键数恒 = 32', () => {
    const all = profileEvidenceBucketCodes();
    expect(all.length).toBe(OPERATION_OUTCOME_EVIDENCE_CODES.length + profileEvidencePaginationCodes().length);
    expect(all.length).toBeGreaterThan(PROFILE_EVIDENCE_BUCKET_MAX_KEYS);

    for (const code of all) recordProfileEvidenceBucket(code);
    const report = getProfileEvidenceBucketReport();
    expect(report?.keyCount).toBe(PROFILE_EVIDENCE_BUCKET_MAX_KEYS);
    expect(Object.keys(report?.codes ?? {})).toHaveLength(PROFILE_EVIDENCE_BUCKET_MAX_KEYS);
    // 前 31 个按首次观测顺序保留；第 32 个起折叠进 OTHER（OTHER 自身占第 32 席）
    expect(report?.codes[all[0]]).toBe(1);
    expect(report?.codes[all[30]]).toBe(1);
    expect(report?.codes[all[31]]).toBeUndefined();
    expect(report?.otherCount).toBe(all.length - (PROFILE_EVIDENCE_BUCKET_MAX_KEYS - 1));
  });

  it('已存在键在达上限后仍可继续累加（上限只挡新键，不挡计数）', () => {
    const all = profileEvidenceBucketCodes().slice(0, PROFILE_EVIDENCE_BUCKET_MAX_KEYS - 1);
    for (const code of all) recordProfileEvidenceBucket(code);
    recordProfileEvidenceBucket(all[0]);
    const report = getProfileEvidenceBucketReport();
    expect(report?.codes[all[0]]).toBe(2);
    expect(report?.keyCount).toBe(PROFILE_EVIDENCE_BUCKET_MAX_KEYS - 1);
  });
});

describe('S40-C2 清零（进程重启语义）', () => {
  it('`resetFhirTransportMetrics()` 一并清空桶（与熔断计数同一时机）', () => {
    markFhirTransportAssembled();
    recordProfileEvidenceBucket('invalid');
    resetFhirTransportMetrics();
    expect(getProfileEvidenceBucketReport()).toBeNull();
    expect(getFhirTransportReport().evidenceBuckets).toBeNull();
  });

  it('单独 `resetProfileEvidenceBuckets()` 亦可清零（测试装置可独立使用）', () => {
    recordProfileEvidenceBucket('throttled');
    resetProfileEvidenceBuckets();
    expect(getProfileEvidenceBucketReport()).toBeNull();
  });

  it('`PROFILE_EVIDENCE_BUCKET_OTHER` 是固定桶名，不是错误码，也不在证据码白名单里', () => {
    expect(PROFILE_EVIDENCE_BUCKET_OTHER).toBe('OTHER');
    expect((OPERATION_OUTCOME_EVIDENCE_CODES as readonly string[]).includes('OTHER')).toBe(false);
  });
});
