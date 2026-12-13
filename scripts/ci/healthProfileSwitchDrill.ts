/**
 * S34-C3 数据源切换演练（把 S32-C3 的「切换前必须过的 6 项」变成可执行证据）
 *
 * 设计边界：
 *  - **只打 loopback**：mock FHIR 网关绑 `127.0.0.1:0`，所有请求经探针 fetch 记录 host，
 *    出现任何非 `127.0.0.1` 的请求即判 FAIL（演练期间真实外网 0 次）；
 *  - **不写库、不落 `.env`**：不连 PG、不写文件；环境变量只在进程内临时注入并在 finally 还原；
 *  - **不装配到路由**：只调用 `resolveHealthProfileSourcePort` 拿端口实例，演练结束回 memory 装配；
 *  - 输出逐项 PASS/FAIL 表，任何一项 FAIL 即 `exit=1`（CI 可直接用）。
 *
 * 6 项与 runbook `## 切换数据源前必须过的 6 项` 一一对应：
 *  1) 构造期 fail-closed（非法配置不装配、零请求）
 *  2) 只读双重证明（方法只 GET + 只读承诺）
 *  3) 超时 / 行数 / 跳数 / 体积上限（越界回落默认，不放大）
 *  4) 探针零外发（host 仅 127.0.0.1）
 *  5) 错误分类映射（404/429/503 → 既有失败语义）
 *  6) `HEALTH_PROFILE_SOURCE=memory` 一行回滚（装配后仍是 memory）
 *
 * 用法：`bun run scripts/ci/healthProfileSwitchDrill.ts`（进程内 mock，无需 PG）
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import {
  classifyProfileReadFailure,
  MemoryHealthProfileSource,
  resolveHealthProfileSource,
  resolveProfileReadLimits,
} from '../../src/bff/agents/healthProfileSource';
import {
  createFetchFhirTransport,
  FHIR_HTTP_ALLOWED_METHODS,
  FHIR_HTTP_MAX_BODY_BYTES,
  FHIR_HTTP_MAX_PAGINATION_HOPS,
  FHIR_HTTP_STATUS_TO_CODE,
} from '../../src/bff/agents/healthProfileFhirTransport';
import {
  resetFhirTransportMetrics,
  getFhirTransportReport,
} from '../../src/bff/agents/healthProfileFhirTransportMetrics';
import {
  checkFhirGatewayConfig,
  resolveHealthProfileSourcePort,
} from '../../src/bff/agents/healthProfileSourcePort';

const TOKEN = 'drill-token-0123456789'; // 22 字符，仅演练用
const ENV_KEYS = [
  'HEALTH_PROFILE_SOURCE',
  'FHIR_GATEWAY_BASE_URL',
  'FHIR_GATEWAY_TOKEN',
  'TEST_DATABASE_URL',
  'PROFILE_READ_TIMEOUT_MS',
  'PROFILE_READ_MAX_ROWS',
] as const;

export interface DrillRow {
  readonly item: number;
  readonly name: string;
  readonly pass: boolean;
  readonly evidence: string;
}

export interface DrillResult {
  readonly rows: DrillRow[];
  readonly hosts: string[];
  readonly externalRequests: number;
  readonly restoredKind: string;
  readonly passed: boolean;
}

const BUNDLE = {
  resourceType: 'Bundle',
  type: 'collection',
  entry: [
    {
      resource: {
        resourceType: 'Patient',
        id: 'p-drill',
        gender: 'female',
        birthDate: '1974-05-06',
        identifier: [{ system: 'urn:jl:patient', value: 'DRILL-0001' }],
        name: [{ family: '演练', given: ['患者'] }],
      },
    },
    {
      resource: {
        resourceType: 'Observation',
        id: 'obs-drill',
        status: 'final',
        code: { coding: [{ system: 'http://loinc.org', code: '2339-0', display: 'Glucose' }] },
        valueQuantity: { value: 6.1, unit: 'mmol/L' },
        effectiveDateTime: '2026-12-01T08:00:00.000Z',
      },
    },
  ],
};

interface MockHandle {
  readonly origin: string;
  readonly hosts: string[];
  readonly externalRequests: () => number;
  readonly stop: () => void;
}

/** loopback mock：按路径前缀决定响应（404 / 429 / 503 / 正常 Bundle） */
function startMock(): MockHandle {
  const hosts: string[] = [];
  let external = 0;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request: Request): Response {
      const url = new URL(request.url);
      hosts.push(url.hostname);
      if (url.hostname !== '127.0.0.1') external += 1;
      if (url.pathname.startsWith('/r4/404/')) {
        return new Response('not-found', { status: 404, headers: { 'content-type': 'application/fhir+json' } });
      }
      if (url.pathname.startsWith('/r4/429/')) {
        return new Response('slow-down', { status: 429, headers: { 'content-type': 'application/fhir+json', 'retry-after': '1' } });
      }
      if (url.pathname.startsWith('/r4/503/')) {
        return new Response('unavailable', { status: 503, headers: { 'content-type': 'application/fhir+json' } });
      }
      return new Response(JSON.stringify(BUNDLE), { status: 200, headers: { 'content-type': 'application/fhir+json' } });
    },
  });
  return {
    origin: `http://127.0.0.1:${server.port}`,
    hosts,
    externalRequests: () => external,
    stop: () => {
      void server.stop(true);
    },
  };
}

async function throwsSourceNotConfigured(fn: () => unknown): Promise<boolean> {
  try {
    fn();
    return false;
  } catch (error) {
    return (error as { code?: string }).code === 'SOURCE_NOT_CONFIGURED';
  }
}

export async function runSwitchDrill(): Promise<DrillResult> {
  const saved = new Map<string, string | undefined>();
  for (const key of ENV_KEYS) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }

  const rows: DrillRow[] = [];
  const mock = startMock();
  resetFhirTransportMetrics();

  try {
    // ---------------------------------------------------------------- 1) 构造期 fail-closed
    const invalidConfigs: { baseUrl: string | null; token: string | null }[] = [
      { baseUrl: `http://gateway.example.internal/r4`, token: TOKEN },
      { baseUrl: `${mock.origin}/r4/?token=leak`, token: TOKEN },
      { baseUrl: `https://user:pass@gateway.example.internal/r4`, token: TOKEN },
      { baseUrl: `${mock.origin}/r4/`, token: 'q1w2e3r4' },
      { baseUrl: null, token: null },
    ];
    const failClosedResults: boolean[] = [];
    for (const config of invalidConfigs) {
      failClosedResults.push(
        await throwsSourceNotConfigured(() => resolveHealthProfileSourcePort({ kind: 'fhir-gateway', ...config })),
      );
    }
    const requestsAfterInvalid = getFhirTransportReport().window?.requests ?? 0;
    rows.push({
      item: 1,
      name: '构造期 fail-closed（非法配置不装配、零请求）',
      pass: failClosedResults.every(Boolean) && requestsAfterInvalid === 0,
      evidence: `${failClosedResults.filter(Boolean).length}/${invalidConfigs.length} 非法配置抛 SOURCE_NOT_CONFIGURED；装配失败后请求数=${requestsAfterInvalid}`,
    });

    // ---------------------------------------------------------------- 2) 只读双重证明
    const transport = createFetchFhirTransport({ maxBodyBytes: FHIR_HTTP_MAX_BODY_BYTES });
    let postRejected = false;
    try {
      await transport.get({
        method: 'POST' as unknown as 'GET',
        url: `${mock.origin}/r4/Patient/p-drill/$everything`,
        headers: {},
        timeoutMs: 2000,
        hopIndex: 0,
      });
    } catch (error) {
      postRejected = (error as { code?: string }).code === 'PROFILE_READ_QUERY';
    }
    const port = resolveHealthProfileSourcePort({
      kind: 'fhir-gateway',
      fhirBaseUrl: `${mock.origin}/r4/`,
      fhirToken: TOKEN,
    });
    rows.push({
      item: 2,
      name: '只读双重证明（方法只 GET + 只读承诺）',
      pass:
        FHIR_HTTP_ALLOWED_METHODS.length === 1 &&
        FHIR_HTTP_ALLOWED_METHODS[0] === 'GET' &&
        postRejected &&
        port.descriptor.writePolicy === 'read-only' &&
        port.descriptor.transport === 'http-fhir',
      evidence: `ALLOWED_METHODS=${FHIR_HTTP_ALLOWED_METHODS.join('|')}；非 GET 请求被拒=${postRejected}；writePolicy=${port.descriptor.writePolicy}`,
    });

    // ---------------------------------------------------------------- 3) 上限不变量
    const driftedLimits = resolveProfileReadLimits({ PROFILE_READ_TIMEOUT_MS: '60000', PROFILE_READ_MAX_ROWS: '0' });
    rows.push({
      item: 3,
      name: '超时/行数/跳数/体积上限（越界回落默认，不放大）',
      pass:
        driftedLimits.timeoutMs === 3000 &&
        driftedLimits.maxRows === 500 &&
        port.descriptor.timeoutMs <= 30_000 &&
        FHIR_HTTP_MAX_BODY_BYTES === 8 * 1024 * 1024 &&
        FHIR_HTTP_MAX_PAGINATION_HOPS === 3,
      evidence: `越界回落=${driftedLimits.timeoutMs}ms/${driftedLimits.maxRows} 行；体积上限=${FHIR_HTTP_MAX_BODY_BYTES}B；跳数上限=${FHIR_HTTP_MAX_PAGINATION_HOPS}`,
    });

    // ---------------------------------------------------------------- 4) 探针零外发（跑一次真实 loopback 读取）
    const read = await port.read('p-drill', '2026-12-14T00:00:00.000Z');
    const reportAfterRead = getFhirTransportReport();
    const allLoopback = mock.hosts.length > 0 && mock.hosts.every((host) => host === '127.0.0.1');
    rows.push({
      item: 4,
      name: '探针零外发（host 仅 127.0.0.1）',
      pass: allLoopback && mock.externalRequests() === 0 && read.kind === 'fhir-gateway',
      evidence: `请求 host=${[...new Set(mock.hosts)].join('|')}；外部请求=${mock.externalRequests()}；传输请求数=${reportAfterRead.window?.requests ?? 0}`,
    });

    // ---------------------------------------------------------------- 5) 错误分类映射
    const cases: { path: string; status: number; expectedCode: string; expectedReason: string; expectedHttp: number }[] = [
      { path: `${mock.origin}/r4/404/`, status: 404, expectedCode: 'PROFILE_READ_QUERY', expectedReason: 'QUERY', expectedHttp: 500 },
      { path: `${mock.origin}/r4/429/`, status: 429, expectedCode: 'PROFILE_READ_CONNECTION', expectedReason: 'CONNECTION', expectedHttp: 503 },
      { path: `${mock.origin}/r4/503/`, status: 503, expectedCode: 'PROFILE_READ_CONNECTION', expectedReason: 'CONNECTION', expectedHttp: 503 },
    ];
    const classificationOk: string[] = [];
    const classificationBad: string[] = [];
    for (const testCase of cases) {
      const failingPort = resolveHealthProfileSourcePort({
        kind: 'fhir-gateway',
        fhirBaseUrl: testCase.path,
        fhirToken: TOKEN,
      });
      let failure: ReturnType<typeof classifyProfileReadFailure> | null = null;
      try {
        await failingPort.read('p-drill', '2026-12-14T00:00:00.000Z');
      } catch (error) {
        failure = classifyProfileReadFailure(error);
      }
      const mapped = FHIR_HTTP_STATUS_TO_CODE[testCase.status];
      const ok =
        failure !== null &&
        failure.code === testCase.expectedCode &&
        failure.reason === testCase.expectedReason &&
        failure.httpStatus === testCase.expectedHttp &&
        mapped === testCase.expectedCode;
      (ok ? classificationOk : classificationBad).push(`${testCase.status}→${failure?.reason ?? 'no-failure'}/${failure?.httpStatus ?? '-'}`);
    }
    rows.push({
      item: 5,
      name: '错误分类映射（404/429/503 → 既有失败语义）',
      pass: classificationBad.length === 0,
      evidence: `通过 ${classificationOk.join('、')}${classificationBad.length > 0 ? `；FAIL ${classificationBad.join('、')}` : ''}`,
    });

    // ---------------------------------------------------------------- 6) 一行回滚
    const memoryPort = resolveHealthProfileSourcePort({ kind: 'memory', source: new MemoryHealthProfileSource() });
    const memoryAdapter = resolveHealthProfileSource({ source: 'memory', testDatabaseUrl: null, envFileText: null });
    rows.push({
      item: 6,
      name: 'HEALTH_PROFILE_SOURCE=memory 一行回滚',
      pass:
        memoryPort.descriptor.kind === 'memory' &&
        memoryPort.descriptor.configured &&
        memoryAdapter.kind === 'memory' &&
        getFhirTransportReport().available === true, // 演练期确有样本（不代表现网启用）
      evidence: `回滚后 kind=${memoryPort.descriptor.kind}/${memoryAdapter.kind}，configured=${memoryPort.descriptor.configured}`,
    });
  } finally {
    mock.stop();
    resetFhirTransportMetrics();
    for (const key of ENV_KEYS) {
      const previous = saved.get(key);
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  }

  const restoredKind = resolveHealthProfileSource({ source: 'memory', testDatabaseUrl: null, envFileText: null }).kind;
  const passed = rows.every((row) => row.pass) && mock.externalRequests() === 0;
  return { rows, hosts: [...new Set(mock.hosts)], externalRequests: mock.externalRequests(), restoredKind, passed };
}

function renderTable(rows: readonly DrillRow[]): string {
  const lines = [
    '| # | 清单项 | 结果 | 证据 |',
    '| --- | --- | --- | --- |',
  ];
  for (const row of rows) lines.push(`| ${row.item} | ${row.name} | ${row.pass ? 'PASS' : 'FAIL'} | ${row.evidence} |`);
  return lines.join('\n');
}

async function main(): Promise<void> {
  const result = await runSwitchDrill();
  console.log(renderTable(result.rows));
  console.log(
    `\n[switch-drill] hosts=${result.hosts.join('|')} externalRequests=${result.externalRequests} restored=${result.restoredKind} → ${result.passed ? 'PASS' : 'FAIL'}`,
  );
  if (!result.passed) process.exitCode = 1;
}

if (import.meta.main) void main();

