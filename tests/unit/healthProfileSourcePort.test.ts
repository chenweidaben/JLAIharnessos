/**
 * S31-C1 数据源端口契约测试：三个实现（memory / test-db-readonly / fhir-gateway 桩）
 *
 * 同一组不变量，任一实现不满足即失败：
 *  1) fail-closed：非法配置构造期抛错、未配置显式抛 `SOURCE_NOT_CONFIGURED`，绝不静默降级；
 *  2) 零写入：只读事务 + 语句白名单 → 读出的 `statements` 无写动词；HTTP 只允许 GET；
 *  3) 超时上限：`descriptor.timeoutMs ∈ (0, PROFILE_READ_TIMEOUT_MAX_MS]`，越界即回落默认；
 *  4) 错误分类一致：任何失败都是 `HealthProfileSourceError` 且 `classifyProfileReadFailure`
 *     能归入既有六类原因码（不新增「未分类」通道）。
 * 另有零外发探针（S32-C1）：未配置 read() 不发任何请求；已配置时只走注入的传输通道，全局 `fetch` 0 次。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { afterEach, describe, expect, it } from 'bun:test';

import {
  assertNoWriteStatements,
  classifyProfileReadFailure,
  HealthProfileSourceError,
  MemoryHealthProfileSource,
  PROFILE_READ_DEFAULTS,
  PROFILE_READ_FAILURE_REASONS,
  PROFILE_READ_TIMEOUT_MAX_MS,
  resolveProfileReadLimits,
  TestDbReadOnlyHealthProfileSource,
  type ReadOnlyExecutor,
} from '../../src/bff/agents/healthProfileSource';
import {
  assertPortPatientRef,
  asHealthProfileSourcePort,
  FHIR_GATEWAY_HTTP_CONTRACT,
  FHIR_GATEWAY_STATUS_TO_CODE,
  FhirGatewayHealthProfileSource,
  isPortFailure,
  mapFhirGatewayStatus,
  resolveHealthProfileSourcePort,
  type HealthProfileSourcePort,
} from '../../src/bff/agents/healthProfileSourcePort';

const AS_OF = '2026-12-13T12:00:00.000Z';
const TEST_DB_URL = 'postgres://postgres@127.0.0.1:5433/jl_s10_it';
const SAFE_LIMITS = { timeoutMs: PROFILE_READ_DEFAULTS.timeoutMs, maxRows: PROFILE_READ_DEFAULTS.maxRows };

function healthyExecutor(): ReadOnlyExecutor {
  return {
    beginReadOnly: async (fn) =>
      fn(async (text: string) => {
        if (text.includes('to_regclass')) return [{ reg: 'health_profile_bundles' }];
        return [{ bundle: { resourceType: 'Bundle', type: 'collection', entry: [] } }];
      }),
    close: async () => {},
  };
}

function memoryPort(): HealthProfileSourcePort {
  return asHealthProfileSourcePort(new MemoryHealthProfileSource(), SAFE_LIMITS);
}

function testDbPort(): HealthProfileSourcePort {
  const source = new TestDbReadOnlyHealthProfileSource({
    url: TEST_DB_URL,
    envFileText: null,
    executor: healthyExecutor(),
    ownsExecutor: false,
    limits: SAFE_LIMITS,
  });
  return asHealthProfileSourcePort(source, SAFE_LIMITS);
}

/** 记录型传输：默认回一页空 Bundle（不触网）；可注入失败 */
interface RecordingTransport {
  calls: { url: string; method: string; headers: Record<string, string> }[];
  get(request: { method: 'GET'; url: string; headers: Readonly<Record<string, string>>; timeoutMs: number; hopIndex: number }): Promise<{
    status: number;
    contentType: string | null;
    bodyText: string;
    retryAfterMs: number | null;
    finalUrl: string;
  }>;
}

function recordingTransport(
  respond?: () => { status: number; contentType?: string | null; bodyText?: string; retryAfterMs?: number | null },
): RecordingTransport {
  const transport: RecordingTransport = {
    calls: [],
    async get(request) {
      transport.calls.push({ url: request.url, method: request.method, headers: { ...request.headers } });
      const reply = respond === undefined
        ? { status: 200, contentType: 'application/fhir+json', bodyText: JSON.stringify({ resourceType: 'Bundle', type: 'collection', entry: [] }) }
        : respond();
      return {
        status: reply.status,
        contentType: reply.contentType === undefined ? 'application/fhir+json' : reply.contentType,
        bodyText: reply.bodyText ?? '',
        retryAfterMs: reply.retryAfterMs ?? null,
        finalUrl: request.url,
      };
    },
  };
  return transport;
}

function fhirPort(configured: boolean, transport: RecordingTransport = recordingTransport()): HealthProfileSourcePort {
  return new FhirGatewayHealthProfileSource(
    configured
      ? { baseUrl: 'https://fhir.example.internal/r4', token: 'placeholder-token', limits: SAFE_LIMITS, transport }
      : { limits: SAFE_LIMITS, transport },
  );
}

/** 三实现清单（新增实现必须加进来，否则它不会被不变量覆盖） */
function allPorts(): { name: string; port: HealthProfileSourcePort }[] {
  return [
    { name: 'memory', port: memoryPort() },
    { name: 'test-db-readonly', port: testDbPort() },
    { name: 'fhir-gateway（未配置）', port: fhirPort(false) },
    { name: 'fhir-gateway（已配置·注入传输）', port: fhirPort(true) },
  ];
}

const realFetch = globalThis.fetch;
const fetchCalls: string[] = [];

afterEach(() => {
  globalThis.fetch = realFetch;
  fetchCalls.length = 0;
});

function installFetchProbe(): void {
  globalThis.fetch = (async (input: unknown) => {
    fetchCalls.push(String(input));
    throw new Error('网络探针：桩实现不得发起任何请求');
  }) as unknown as typeof fetch;
}

describe('S31-C1 端口契约 · 共同不变量', () => {
  it('descriptor 齐全且只读承诺一致：writePolicy=read-only + 超时 ∈ (0, 上限] + maxRows>0', () => {
    for (const { name, port } of allPorts()) {
      const d = port.descriptor;
      expect(d.writePolicy).toBe('read-only');
      expect(Number.isInteger(d.timeoutMs)).toBe(true);
      expect(d.timeoutMs).toBeGreaterThan(0);
      expect(d.timeoutMs).toBeLessThanOrEqual(PROFILE_READ_TIMEOUT_MAX_MS);
      expect(Number.isInteger(d.maxRows)).toBe(true);
      expect(d.maxRows).toBeGreaterThan(0);
      expect(typeof d.configured).toBe('boolean');
      // 名称仅用于失败时定位，不参与断言
      expect(name.length).toBeGreaterThan(0);
    }
  });

  it('transport / authMode 与实现身份一致（拍板只是换装配，不是改契约）', () => {
    expect(memoryPort().descriptor).toMatchObject({ kind: 'memory', transport: 'none', authMode: 'none' });
    expect(testDbPort().descriptor).toMatchObject({
      kind: 'test-db-readonly',
      transport: 'pg-readonly',
      authMode: 'none',
    });
    expect(fhirPort(false).descriptor).toMatchObject({
      kind: 'fhir-gateway',
      transport: 'http-fhir',
      authMode: 'bearer-token',
      configured: false,
    });
    expect(fhirPort(true).descriptor.configured).toBe(true);
  });

  it('超时上限：PROFILE_READ_TIMEOUT_MS 超过 30000 视为非法并回落默认（不放大上限）', () => {
    expect(resolveProfileReadLimits({ PROFILE_READ_TIMEOUT_MS: '60000' })).toEqual({
      timeoutMs: PROFILE_READ_DEFAULTS.timeoutMs,
      maxRows: PROFILE_READ_DEFAULTS.maxRows,
    });
    expect(resolveProfileReadLimits({ PROFILE_READ_TIMEOUT_MS: String(PROFILE_READ_TIMEOUT_MAX_MS) })).toEqual({
      timeoutMs: PROFILE_READ_TIMEOUT_MAX_MS,
      maxRows: PROFILE_READ_DEFAULTS.maxRows,
    });
    // 构造期再兜一层：越界 limits 直接抛错（不把越界配置带进运行期）
    const source = new MemoryHealthProfileSource();
    expect(() => asHealthProfileSourcePort(source, { timeoutMs: PROFILE_READ_TIMEOUT_MAX_MS + 1, maxRows: 500 })).toThrow(
      /PROFILE_READ_TIMEOUT/,
    );
    expect(() => asHealthProfileSourcePort(source, { timeoutMs: 1, maxRows: 0 })).toThrow(/上限非法/);
  });

  it('零写入：三个实现的读取都不产生写语句（HTTP 只允许 GET）', async () => {
    const memory = await memoryPort().read('p-basic', AS_OF);
    expect(memory.statements).toEqual([]);
    assertNoWriteStatements(memory.statements);

    const db = await testDbPort().read('p-basic', AS_OF);
    expect(db.statements.length).toBeGreaterThan(0);
    assertNoWriteStatements(db.statements);
    for (const statement of db.statements) {
      expect(statement.toLowerCase()).not.toMatch(/\b(insert|update|delete|truncate|copy|merge)\b/);
    }

    expect(FHIR_GATEWAY_HTTP_CONTRACT.allowedMethods).toEqual(['GET']);
    expect(FHIR_GATEWAY_HTTP_CONTRACT.method).toBe('GET');
  });

  it('realDataSourceConnected 恒 false（本轮不得声称已接真实临床数据）', async () => {
    expect((await memoryPort().read('p-basic', AS_OF)).realDataSourceConnected).toBe(false);
    expect((await testDbPort().read('p-basic', AS_OF)).realDataSourceConnected).toBe(false);
    const gateway = await fhirPort(true).read('p-basic', AS_OF);
    expect(gateway.kind).toBe('fhir-gateway');
    expect(gateway.realDataSourceConnected).toBe(false);
    expect(gateway.statements).toEqual([]);
  });
});

describe('S31-C1 端口契约 · fail-closed 与错误分类一致', () => {
  it('直连库实现：指向院内主库 jlmedaios 在构造期抛错（零读写铁律）', () => {
    expect(
      () =>
        new TestDbReadOnlyHealthProfileSource({
          url: 'postgres://postgres@127.0.0.1:5433/jlmedaios',
          envFileText: null,
          executor: healthyExecutor(),
          ownsExecutor: false,
        }),
    ).toThrow(/FORBIDDEN_DATABASE/);
  });

  it('FHIR 桩：未配置 → SOURCE_NOT_CONFIGURED（503/服务未就绪），且分类落在既有六类', async () => {
    const port = fhirPort(false);
    let caught: unknown;
    try {
      await port.read('p-basic', AS_OF);
    } catch (err) {
      caught = err;
    }
    expect(isPortFailure(caught)).toBe(true);
    const failure = classifyProfileReadFailure(caught);
    expect(failure.reason).toBe('CONNECTION');
    expect(failure.httpStatus).toBe(503);
    expect(PROFILE_READ_FAILURE_REASONS).toContain(failure.reason);
  });

  it('FHIR 已配置 + 注入传输：走注入通道成功返回 Bundle（kind=fhir-gateway），令牌只出现在请求头', async () => {
    const transport = recordingTransport();
    const port = fhirPort(true, transport);
    const read = await port.read('p-basic', AS_OF);
    expect(read.kind).toBe('fhir-gateway');
    expect((read.bundle.entry as unknown[]).length).toBe(0);
    expect(transport.calls.length).toBe(1);
    expect(transport.calls[0].method).toBe('GET');
    expect(transport.calls[0].url).toContain('/Patient/p-basic/$everything?asOf=');
    expect(transport.calls[0].headers.Authorization).toBe('Bearer placeholder-token');

    // 令牌只在请求头：任何错误消息/描述里都不得出现
    const failing = fhirPort(true, recordingTransport(() => ({ status: 500, bodyText: '' })));
    let caught: unknown;
    try {
      await failing.read('p-basic', AS_OF);
    } catch (err) {
      caught = err;
    }
    expect(isPortFailure(caught)).toBe(true);
    expect(String(caught)).toContain('HTTP 500');
    expect(String(caught)).not.toContain('placeholder-token');
  });

  it('FHIR 已配置：传输抛出的错误原样收敛（超时→TIMEOUT/503、非 fhir+json→QUERY/500）', async () => {
    const timeoutTransport = recordingTransport(() => ({ status: 200, contentType: 'application/fhir+json', bodyText: '' }));
    timeoutTransport.get = async () => {
      throw new HealthProfileSourceError('PROFILE_READ_TIMEOUT', 'mock 超时');
    };
    const timedOut = fhirPort(true, timeoutTransport);
    let caughtTimeout: unknown;
    try {
      await timedOut.read('p-basic', AS_OF);
    } catch (err) {
      caughtTimeout = err;
    }
    expect(classifyProfileReadFailure(caughtTimeout)).toMatchObject({ reason: 'TIMEOUT', httpStatus: 503 });

    const htmlTransport = recordingTransport(() => ({ status: 200, contentType: 'text/html', bodyText: '<html>' }));
    const wrongType = fhirPort(true, htmlTransport);
    let caughtType: unknown;
    try {
      await wrongType.read('p-basic', AS_OF);
    } catch (err) {
      caughtType = err;
    }
    expect(classifyProfileReadFailure(caughtType)).toMatchObject({ reason: 'QUERY', httpStatus: 500 });
    expect(String(caughtType)).toContain('application/fhir+json');
  });

  it('HTTP 状态映射表：每个状态都归入既有六类原因码（无「未分类」通道）', () => {
    for (const [status, code] of Object.entries(FHIR_GATEWAY_STATUS_TO_CODE)) {
      expect(mapFhirGatewayStatus(Number(status))).toBe(code);
      const failure = classifyProfileReadFailure(new HealthProfileSourceError(code, `HTTP ${status}`));
      expect(PROFILE_READ_FAILURE_REASONS).toContain(failure.reason);
      expect([500, 503]).toContain(failure.httpStatus);
    }
    // 未登记状态一律 QUERY（保守归入内部错误，不伪造 503）
    expect(mapFhirGatewayStatus(418)).toBe('PROFILE_READ_QUERY');
    expect(mapFhirGatewayStatus(504)).toBe('PROFILE_READ_CONNECTION');
    expect(mapFhirGatewayStatus(408)).toBe('PROFILE_READ_TIMEOUT');
    expect(mapFhirGatewayStatus(401)).toBe('SOURCE_NOT_CONFIGURED');
    expect(mapFhirGatewayStatus(409)).toBe('PROFILE_READ_QUERY');
  });

  it('入参校验：非法 patientRef / 非 ISO asOf 一律显式抛错（不把脏参数带进数据源）', async () => {
    expect(() => assertPortPatientRef('p<script>')).toThrow(/patientRef 非法/);
    for (const { port } of allPorts()) {
      await expect(port.read('p<script>', AS_OF)).rejects.toThrow(/patientRef 非法/);
      await expect(port.read('p-basic', 'not-a-date')).rejects.toThrow(/asOf 必须是 ISO-8601/);
    }
  });

  it('装配工厂：未知 kind 抛错、memory 缺注入源抛错（拍板点只换 kind，不隐式兜底）', () => {
    expect(() => resolveHealthProfileSourcePort({ kind: 'fhir-endpoint' })).toThrow(/未知端口 kind/);
    expect(() => resolveHealthProfileSourcePort({ kind: 'memory' })).toThrow(/需要注入内存源实例/);
    expect(() => resolveHealthProfileSourcePort({ kind: 'test-db-readonly', source: new MemoryHealthProfileSource() })).toThrow(
      /需要注入已构造的只读库源实例/,
    );
    expect(resolveHealthProfileSourcePort({ kind: 'memory', source: new MemoryHealthProfileSource() }).descriptor.kind).toBe(
      'memory',
    );
  });
});

describe('S32-C1 端口契约 · 零外发探针（默认未配置 + 注入传输两条路径都不碰全局 fetch）', () => {
  it('未配置 read() 抛 SOURCE_NOT_CONFIGURED；已配置但注入传输时只走注入通道，global fetch 0 次', async () => {
    installFetchProbe();
    const unconfigured = fhirPort(false);
    await expect(unconfigured.read('p-basic', AS_OF)).rejects.toThrow(/SOURCE_NOT_CONFIGURED/);
    const configured = fhirPort(true);
    const read = await configured.read('p-basic', AS_OF);
    expect(read.kind).toBe('fhir-gateway');
    expect(fetchCalls).toEqual([]);
  });

  it('请求计划：GET + $everything + asOf 查询 + Bearer 占位头，且不触发任何网络', () => {
    installFetchProbe();
    const port = new FhirGatewayHealthProfileSource({
      baseUrl: 'https://fhir.example.internal/r4/',
      token: 'placeholder-token',
      limits: SAFE_LIMITS,
    });
    const plan = port.buildRequestPlan('p-basic', AS_OF);
    expect(plan.method).toBe('GET');
    expect(plan.url).toBe(
      `https://fhir.example.internal/r4/Patient/p-basic/$everything?asOf=${encodeURIComponent(AS_OF)}`,
    );
    expect(plan.headers.Accept).toBe('application/fhir+json');
    expect(plan.headers.Authorization).toBe('Bearer ***');
    expect(plan.timeoutMs).toBe(PROFILE_READ_DEFAULTS.timeoutMs);
    expect(fetchCalls).toEqual([]);
  });
});


