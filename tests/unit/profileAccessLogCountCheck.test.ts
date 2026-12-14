/**
 * S37-C3 比对工具单测：口径、登记差异、fail-closed（不连库、零真实出网）
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, it } from 'bun:test';

import {
  buildFixture,
  compareProfileAccessCounts,
  countRejectionEvidence,
  extractMetricsInput,
  parseArgs,
  proveZeroWriteOnTestDatabase,
  REGISTERED_DIFFERENCES,
  FIXTURE_EXPECTED,
  ProfileAccessCountCheckInputError,
} from '../../scripts/ci/profileAccessLogCountCheck';

function eventLine(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    event: 'profile_access',
    patientRefHash: 'sha256:' + 'a'.repeat(64),
    hashAlgorithm: 'sha256',
    actorId: 'doc-1',
    permissionCode: 'patient_profile:read',
    outcome: 'OK',
    occurredAt: '2026-12-14T00:00:00.000Z',
    asOf: '2026-12-14T00:00:00.000Z',
    source: 'fhir-gateway',
    mappingMode: 'off',
    labelRegistryVersion: 'v1',
    ...overrides,
  });
}

function endpointLine(outcome: string): string {
  return JSON.stringify({
    event: 'profile_access',
    patientRefHash: 'not-applicable',
    hashAlgorithm: 'not-applicable',
    actorId: 'doc-1',
    permissionCode: 'patient_profile:read',
    outcome,
    occurredAt: '2026-12-14T00:00:00.000Z',
    asOf: 'not-applicable',
    source: 'endpoint:/api/v1/patient-profile/source',
    mappingMode: 'off',
    labelRegistryVersion: 'v1',
  });
}

describe('S37-C3 compareProfileAccessCounts', () => {
  it('对齐：OK + INTERNAL_ERROR 的读事件条数 = 指标 reads；成功条数逐一对上', () => {
    const result = compareProfileAccessCounts({
      eventLines: [eventLine(), eventLine(), eventLine({ outcome: 'INTERNAL_ERROR', source: 'unknown' })],
      metrics: { reads: 3, successes: 2, failures: 1 },
    });
    expect(result.ok).toBe(true);
    expect(result.patientEvents).toBe(3);
    expect(result.countedReadEvents).toBe(3);
    expect(result.diff).toBe(0);
    expect(result.codes).toEqual([]);
    expect(result.byOutcome).toEqual({ OK: 2, PERMISSION_DENIED: 0, BAD_REQUEST: 0, INTERNAL_ERROR: 1 });
  });

  it('端点事件（/source、/transport）登记 ENDPOINT_SCOPE 扣除，不参与患者读对齐', () => {
    const result = compareProfileAccessCounts({
      eventLines: [eventLine(), eventLine(), endpointLine('OK'), endpointLine('OK')],
      metrics: { reads: 2, successes: 2, failures: 0 },
    });
    expect(result.ok).toBe(true);
    expect(result.endpointEvents).toBe(2);
    expect(result.patientEvents).toBe(2);
    expect(result.adjustments).toEqual([{ reason: 'ENDPOINT_SCOPE', count: 2 }]);
  });

  it('PERMISSION_DENIED / BAD_REQUEST 登记 NOT_A_READ 扣除（发生在读之前）', () => {
    const result = compareProfileAccessCounts({
      eventLines: [
        eventLine(),
        eventLine(),
        eventLine({ outcome: 'PERMISSION_DENIED' }),
        eventLine({ outcome: 'BAD_REQUEST' }),
      ],
      metrics: { reads: 2, successes: 2, failures: 0 },
    });
    expect(result.ok).toBe(true);
    expect(result.adjustments).toEqual([{ reason: 'NOT_A_READ', count: 2 }]);
    expect(result.countedReadEvents).toBe(2);
  });

  it('BUSY / BREAKER_OPEN 拒绝：有事件不计读，凭应用日志证据登记 REJECTION_NOT_COUNTED', () => {
    const result = compareProfileAccessCounts({
      eventLines: [
        eventLine(),
        eventLine(),
        eventLine({ outcome: 'INTERNAL_ERROR', source: 'unknown' }),
        eventLine({ outcome: 'INTERNAL_ERROR', source: 'unknown' }),
        eventLine({ outcome: 'INTERNAL_ERROR', source: 'unknown' }),
      ],
      metrics: { reads: 3, successes: 2, failures: 1 },
      rejectionEvidence: { busy: 1, breakerOpen: 1 },
    });
    expect(result.ok).toBe(true);
    expect(result.adjustments).toContainEqual({ reason: 'REJECTION_NOT_COUNTED', count: 2 });
    expect(result.countedReadEvents).toBe(3);
  });

  it('事件多于指标且无证据 → EVENTS_EXCEED_METRICS（未登记差异，不得通过）', () => {
    const result = compareProfileAccessCounts({
      eventLines: [eventLine(), eventLine(), eventLine(), eventLine({ outcome: 'INTERNAL_ERROR', source: 'unknown' })],
      metrics: { reads: 3, successes: 3, failures: 0 },
    });
    expect(result.ok).toBe(false);
    expect(result.diff).toBe(1);
    expect(result.codes).toEqual(['EVENTS_EXCEED_METRICS']);
  });

  it('成功条数对不上（OK 事件 ≠ successes）单独成码', () => {
    const result = compareProfileAccessCounts({
      eventLines: [eventLine(), eventLine({ outcome: 'INTERNAL_ERROR', source: 'unknown' })],
      metrics: { reads: 2, successes: 2, failures: 0 },
    });
    expect(result.ok).toBe(false);
    expect(result.patientSuccessEvents).toBe(1);
    expect(result.codes).toContain('SUCCESS_COUNT_MISMATCH');
  });

  it('指标多于事件 → METRICS_EXCEED_EVENTS（漏审计同样是未登记差异）', () => {
    const result = compareProfileAccessCounts({
      eventLines: [eventLine(), eventLine()],
      metrics: { reads: 3, successes: 2, failures: 1 },
    });
    expect(result.ok).toBe(false);
    expect(result.codes).toContain('METRICS_EXCEED_EVENTS');
  });

  it('指标自相矛盾（successes+failures ≠ reads）单独成码', () => {
    const result = compareProfileAccessCounts({
      eventLines: [eventLine(), eventLine()],
      metrics: { reads: 3, successes: 2, failures: 0 },
    });
    expect(result.ok).toBe(false);
    expect(result.codes).toContain('METRICS_INTERNALLY_INCONSISTENT');
  });

  it('拒绝证据多于 INTERNAL_ERROR 事件 → 输入错误（时间窗不同批，口径不可信）', () => {
    expect(() =>
      compareProfileAccessCounts({
        eventLines: [eventLine(), eventLine({ outcome: 'INTERNAL_ERROR', source: 'unknown' })],
        metrics: { reads: 2, successes: 1, failures: 1 },
        rejectionEvidence: { busy: 2, breakerOpen: 1 },
      }),
    ).toThrow(ProfileAccessCountCheckInputError);
  });

  it('坏行/未知结果码/非本事件一律抛输入错误，绝不静默放过', () => {
    const lines = ['not-json', eventLine({ event: 'other_event' }), eventLine({ outcome: 'UNKNOWN' })];
    expect(() => compareProfileAccessCounts({ eventLines: [lines[0]], metrics: { reads: 0, successes: 0, failures: 0 } })).toThrow(
      /不是合法 JSON/,
    );
    expect(() => compareProfileAccessCounts({ eventLines: [lines[1]], metrics: { reads: 0, successes: 0, failures: 0 } })).toThrow(
      /只认 profile_access/,
    );
    expect(() => compareProfileAccessCounts({ eventLines: [lines[2]], metrics: { reads: 0, successes: 0, failures: 0 } })).toThrow(
      /未登记的结果码/,
    );
  });

  it('空事件 + 空指标（开关 off 窗口）视为一致', () => {
    const result = compareProfileAccessCounts({ eventLines: ['', '  '], metrics: { reads: 0, successes: 0, failures: 0 } });
    expect(result.ok).toBe(true);
    expect(result.patientEvents).toBe(0);
    expect(result.diff).toBe(0);
  });

  it('登记表覆盖五类差异，且只有前三类可扣除', () => {
    expect(REGISTERED_DIFFERENCES.map((d) => d.reason)).toEqual([
      'ENDPOINT_SCOPE',
      'NOT_A_READ',
      'REJECTION_NOT_COUNTED',
      'UNAUTHENTICATED_NOT_AUDITED',
      'LOG_OFF_WINDOW',
    ]);
    expect(REGISTERED_DIFFERENCES.filter((d) => d.deductible).map((d) => d.reason)).toEqual([
      'ENDPOINT_SCOPE',
      'NOT_A_READ',
      'REJECTION_NOT_COUNTED',
    ]);
  });
});

describe('S37-C3 输入解析与拒绝证据', () => {
  it('extractMetricsInput 兼容 report 包裹 / 裸 window / no-reads-yet 三态', () => {
    expect(extractMetricsInput({ available: true, reason: null, window: { reads: 5, successes: 4, failures: 1 } })).toEqual({
      reads: 5,
      successes: 4,
      failures: 1,
    });
    expect(extractMetricsInput({ reads: 2, successes: 2, failures: 0 })).toEqual({ reads: 2, successes: 2, failures: 0 });
    expect(extractMetricsInput({ available: false, reason: 'no-reads-yet', window: null })).toEqual({
      reads: 0,
      successes: 0,
      failures: 0,
    });
    expect(() => extractMetricsInput({ window: { reads: -1, successes: 0, failures: 0 } })).toThrow(/非负整数/);
  });

  it('countRejectionEvidence 只数 [BUSY] / [BREAKER_OPEN] 标记', () => {
    const log = [
      'INFO profile 画像快照生成失败[BUSY]：画像读取并发已达上限 1',
      'INFO profile 画像快照生成失败[BREAKER_OPEN]：画像读取熔断已打开',
      'INFO profile 画像快照生成失败[BREAKER_OPEN]：再次拒绝',
      'INFO profile 正常读',
    ].join('\n');
    expect(countRejectionEvidence(log)).toEqual({ busy: 1, breakerOpen: 2 });
  });
});

describe('S37-C3 只读取证 fail-closed（不建立连接）', () => {
  it('jlmedaios 主库在连接前即拒', async () => {
    await expect(proveZeroWriteOnTestDatabase('postgres://postgres@127.0.0.1:5433/jlmedaios')).rejects.toThrow(/主库 jlmedaios/);
  });

  it('非测试库名（无 _it/_test/test 后缀）在连接前即拒', async () => {
    await expect(proveZeroWriteOnTestDatabase('postgres://postgres@127.0.0.1:5433/postgres')).rejects.toThrow(/不是测试库/);
  });
});

describe('S38-C3 进程内固定夹具（CI 门禁形态）', () => {
  it('夹具自身对齐：事件计入 3 条 = 期望 reads 3（患者 OK×2 + INTERNAL_ERROR×1；端点与 PERMISSION_DENIED 不计数）', () => {
    const fixture = buildFixture();
    const result = compareProfileAccessCounts({ eventLines: fixture.eventLines, metrics: fixture.metrics });
    expect(result.ok).toBe(true);
    expect(result.codes).toEqual([]);
    expect(result.countedReadEvents).toBe(FIXTURE_EXPECTED.reads);
    expect(result.patientSuccessEvents).toBe(FIXTURE_EXPECTED.successes);
    expect(result.patientEvents).toBe(4);
    expect(result.endpointEvents).toBe(1);
    expect(result.adjustments.map((a) => a.reason)).toEqual(['ENDPOINT_SCOPE', 'NOT_A_READ']);
    // 夹具完全确定性：两次构造逐字相等（否则 CI 会出现幻影差异）
    expect(JSON.stringify(buildFixture())).toBe(JSON.stringify(fixture));
  });

  it('反证：期望值被改错（reads 4 / successes 3）必然判失败（exit=1 的纯函数对应物）', () => {
    const fixture = buildFixture();
    const wrongReads = compareProfileAccessCounts({ eventLines: fixture.eventLines, metrics: { ...FIXTURE_EXPECTED, reads: 4 } });
    expect(wrongReads.ok).toBe(false);
    // reads 被改大同时破坏「successes+failures=reads」，因此两码并存
    expect(wrongReads.codes).toEqual(['METRICS_INTERNALLY_INCONSISTENT', 'METRICS_EXCEED_EVENTS']);
    const wrongSuccess = compareProfileAccessCounts({ eventLines: fixture.eventLines, metrics: { ...FIXTURE_EXPECTED, successes: 3 } });
    expect(wrongSuccess.codes).toContain('SUCCESS_COUNT_MISMATCH');
  });

  it('参数模式互斥：--fixture 单独可用；与文件/库参数混用、或缺失 / 同时给 --real 一律用法错误', () => {
    expect(parseArgs(['--fixture'])).toEqual({ mode: 'fixture' });
    expect(parseArgs([])).toBeNull();
    expect(parseArgs(['--events', 'e.jsonl', '--metrics', 'm.json'])).toBeNull();
    expect(parseArgs(['--fixture', '--events', 'e.jsonl'])).toBeNull();
    expect(parseArgs(['--fixture', '--database-url', 'postgres://x@127.0.0.1:5433/jl_s10_it'])).toBeNull();
    expect(parseArgs(['--fixture', '--real'])).toBeNull();
    expect(parseArgs(['--real'])).toBeNull();
  });

  it('--real 模式：必须事件 + 指标；--database-url 只在 --real 下被接受（真实 PG 手动执行，不进 CI）', () => {
    const real = parseArgs(['--real', '--events', 'e.jsonl', '--metrics', 'm.json']);
    expect(real).toMatchObject({ mode: 'real', events: 'e.jsonl', metrics: 'm.json', appLog: null, databaseUrl: null });
    const withDb = parseArgs(['--real', '--events', 'e.jsonl', '--metrics', 'm.json', '--database-url', 'postgres://x@127.0.0.1:5433/jl_s10_it']);
    expect(withDb).toMatchObject({ mode: 'real', databaseUrl: 'postgres://x@127.0.0.1:5433/jl_s10_it' });
  });
});
