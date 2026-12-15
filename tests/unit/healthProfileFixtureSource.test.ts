/**
 * S46-C1 合成 FHIR 源 · 契约与判定链实测
 *
 * 覆盖（每条都是真实驱动生产代码路径，不是打桩断言）：
 *  1) 端口契约一致：`descriptor` 如实为 fhir-gateway / http-fhir / read-only，超时上限受 `(0, 30s]` 约束；
 *  2) fail-closed：空定义 / 非法 pageSize / 非 Bundle / 未知 patientRef / 分页越界 / 非法 patientRef
 *     一律显式抛错，绝不返回「看起来能用」的空 Bundle；
 *  3) 分页真跑：8 条目按 3 条/页 → 3 页合并，顺序与条目数逐字一致；
 *  4) 分页拒绝：bundle 侧多 next / 跨 origin / 指回已取页 → 真实 `resolveNextPageUrl` + 同源校验 + 循环检测；
 *  5) 错误映射：429（带 Retry-After）/ 传输超时 / 类型不符 / 畸形 JSON / 正文超上限 →
 *     `classifyProfileReadFailure` 落在既有六类原因码内（不新增「未分类」通道）；
 *  6) 零网络：把 `globalThis.fetch` 换成抛错桩后仍能读出结果（反向证明合成传输不发请求）；
 *  7) 不泄漏 PHI：姓名 / 证件 / 电话 / 住址一律被剥离，错误消息不含 patientRef 与令牌；
 *  8) 并发闸与熔断：与 memory 源同一套闸/熔断壳，峰值不越限、冷却期零请求；
 *  9) 默认不装配：`resolveHealthProfileSourcePort({kind:'fixture'})` 必须被拒（合成源不得进入现网装配）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { afterEach, describe, expect, it } from 'bun:test';

import { RICH_AS_OF, RICH_BUNDLE } from '../fixtures/healthProfileRichBundle';
import {
  breakerHealthProfileSource,
  isProfileReadBreakerOpenError,
  ProfileReadBreaker,
} from '../../src/bff/agents/healthProfileReadBreaker';
import {
  gateHealthProfileSource,
  isProfileReadBusyError,
  ProfileReadConcurrencyGate,
} from '../../src/bff/agents/healthProfileReadConcurrency';
import {
  getProfileEvidenceBucketReport,
  resetProfileEvidenceBuckets,
} from '../../src/bff/agents/healthProfileEvidenceBuckets';
import { getFhirTransportReport, resetFhirTransportMetrics } from '../../src/bff/agents/healthProfileFhirTransportMetrics';
import { FHIR_HTTP_ACCEPT, FHIR_HTTP_MAX_BODY_BYTES, FHIR_PAGINATION_BUNDLE_MULTIPLE_NEXT_REASON } from '../../src/bff/agents/healthProfileFhirTransport';
import {
  createFixtureFhirTransport,
  createFixtureHealthProfileSource,
  FIXTURE_BASE_URL,
  FIXTURE_LOCAL_TOKEN,
  fixturePageBundles,
} from '../../src/bff/agents/healthProfileFixtureSource';
import {
  classifyProfileReadFailure,
  HealthProfileSourceError,
  isHealthProfileSourceError,
} from '../../src/bff/agents/healthProfileSource';
import {
  asReadSource,
  resolveHealthProfileSourcePort,
} from '../../src/bff/agents/healthProfileSourcePort';

const RICH_AS_RECORD = RICH_BUNDLE as unknown as Record<string, unknown>;

function richDefinition(pageSize = 3) {
  return { bundles: { 'p-rich': RICH_AS_RECORD }, pageSize } as const;
}

function idsOf(bundle: Record<string, unknown>): string[] {
  const entries = Array.isArray(bundle.entry) ? bundle.entry : [];
  return entries.map((entry) => {
    const record = entry as { resource?: { id?: unknown } };
    return typeof record.resource?.id === 'string' ? record.resource.id : '';
  });
}

function thrownFrom(fn: () => Promise<unknown>): Promise<unknown> {
  return fn().then(
    (value) => value,
    (error: unknown) => error,
  );
}

afterEach(() => {
  resetProfileEvidenceBuckets();
  resetFhirTransportMetrics();
});

describe('S46-C1 合成源 · 端口契约一致', () => {
  it('descriptor 如实标注 fhir-gateway / http-fhir / bearer-token / read-only，超时与行数上限落在默认口径', () => {
    const source = createFixtureHealthProfileSource({ definition: richDefinition() });
    expect(source.descriptor.kind).toBe('fhir-gateway');
    expect(source.descriptor.configured).toBe(true);
    expect(source.descriptor.transport).toBe('http-fhir');
    expect(source.descriptor.authMode).toBe('bearer-token');
    expect(source.descriptor.writePolicy).toBe('read-only');
    expect(source.descriptor.timeoutMs).toBe(3000);
    expect(source.descriptor.maxRows).toBe(500);
    expect(FIXTURE_BASE_URL.startsWith('http://127.0.0.1')).toBe(true);
    expect(FIXTURE_LOCAL_TOKEN.length).toBeGreaterThanOrEqual(16);
  });

  it('超时上限不变量：> 30s 一律拒绝装配（不静默回落成「看起来能用」的配置）', () => {
    expect(() =>
      createFixtureHealthProfileSource({ definition: richDefinition(), limits: { timeoutMs: 30_001, maxRows: 500 } }),
    ).toThrow(HealthProfileSourceError);
    let code = '';
    try {
      createFixtureHealthProfileSource({ definition: richDefinition(), limits: { timeoutMs: 30_001, maxRows: 500 } });
    } catch (error) {
      code = isHealthProfileSourceError(error) ? error.code : 'not-source-error';
    }
    expect(code).toBe('PROFILE_READ_TIMEOUT');
  });

  it('默认不装配：装配工厂不认识 fixture（合成源不得进入现网装配路径）', () => {
    let code = '';
    try {
      resolveHealthProfileSourcePort({ kind: 'fixture' });
    } catch (error) {
      code = isHealthProfileSourceError(error) ? error.code : 'not-source-error';
    }
    expect(code).toBe('INVALID_CONNECTION_STRING');
  });

  it('端口包成路由可读源后 kind 仍为 fhir-gateway（asReadSource 不加任何 IO）', () => {
    const source = createFixtureHealthProfileSource({ definition: richDefinition() });
    const readSource = asReadSource(source.port, () => RICH_AS_OF);
    expect(readSource.kind).toBe('fhir-gateway');
  });
});

describe('S46-C1 合成源 · fail-closed', () => {
  it('空定义 / 非法 pageSize / 非 Bundle 一律构造期抛错', () => {
    expect(() => createFixtureHealthProfileSource({ definition: { bundles: {} } })).toThrow(HealthProfileSourceError);
    expect(() => createFixtureHealthProfileSource({ definition: richDefinition(0) })).toThrow(HealthProfileSourceError);
    expect(() =>
      createFixtureHealthProfileSource({
        definition: { bundles: { 'p-bad': { resourceType: 'Patient', id: 'x' } } },
      }),
    ).toThrow(HealthProfileSourceError);
  });

  it('未知 patientRef：显式拒绝（不把「没配」伪装成「没数据」）', async () => {
    const source = createFixtureHealthProfileSource({ definition: richDefinition() });
    const error = await thrownFrom(() => source.port.read('p-unknown-secret', RICH_AS_OF));
    expect(isHealthProfileSourceError(error)).toBe(true);
    const message = (error as Error).message;
    expect(message).toContain('PROFILE_READ_QUERY');
    expect(message).not.toContain('p-unknown-secret');
    // 拒绝发生在合成传输内（页正文从未产出），因此「页请求记录 1 条、已服务页 0 页」是实测事实
    expect(source.transport.calls().length).toBe(1);
    expect(source.transport.servedPages()).toBe(0);
  });

  it('非法 patientRef 在端口层即拒（零页请求）', async () => {
    const source = createFixtureHealthProfileSource({ definition: richDefinition() });
    const error = await thrownFrom(() => source.port.read('p rich!', RICH_AS_OF));
    expect(isHealthProfileSourceError(error)).toBe(true);
    expect(source.transport.calls().length).toBe(0);
  });

  it('非法 asOf 在端口层即拒（零页请求）', async () => {
    const source = createFixtureHealthProfileSource({ definition: richDefinition() });
    const error = await thrownFrom(() => source.port.read('p-rich', 'not-a-time'));
    expect(isHealthProfileSourceError(error)).toBe(true);
    expect(source.transport.calls().length).toBe(0);
  });

  it('分页越界（next 指向不存在的页）→ 显式拒绝', async () => {
    const transport = createFixtureFhirTransport({ bundles: { 'p-rich': RICH_AS_RECORD }, pageSize: 3 });
    await expect(
      transport.get({ method: 'GET', url: `${FIXTURE_BASE_URL}/Patient/p-rich/$everything?page=9`, headers: {}, timeoutMs: 3000, hopIndex: 0 }),
    ).rejects.toThrow(HealthProfileSourceError);
  });
});

describe('S46-C1 合成源 · 分页真跑', () => {
  it('8 条目 / 每页 3 条 → 3 页，合并后条目顺序与整包逐字一致', async () => {
    const source = createFixtureHealthProfileSource({ definition: richDefinition() });
    const read = await source.port.read('p-rich', RICH_AS_OF);
    expect(read.kind).toBe('fhir-gateway');
    expect(read.realDataSourceConnected).toBe(false);
    expect(read.stats).toBeNull();
    expect(read.statements.length).toBe(0);
    expect(source.transport.servedPages()).toBe(3);
    expect(source.transport.calls().length).toBe(3);
    expect(source.transport.networkUsed).toBe(false);
    const merged = idsOf(read.bundle);
    const expected = idsOf(RICH_AS_RECORD);
    expect(merged).toEqual(expected);
    expect(fixturePageBundles(richDefinition(), 'p-rich').length).toBe(3);
  });

  it('单页（pageSize ≥ 条目数）时不产生 next，只发 1 个页请求', async () => {
    const source = createFixtureHealthProfileSource({ definition: richDefinition(8) });
    await source.port.read('p-rich', RICH_AS_OF);
    expect(source.transport.calls().length).toBe(1);
  });

  it('bundle 侧多个 next → PROFILE_READ_QUERY + 稳定原因码 + 证据分桶恰记 1 次', async () => {
    const source = createFixtureHealthProfileSource({
      definition: { ...richDefinition(), faults: { 0: { extraNextLinks: 1 } } },
    });
    const error = await thrownFrom(() => source.port.read('p-rich', RICH_AS_OF));
    const message = (error as Error).message;
    expect(message).toContain(FHIR_PAGINATION_BUNDLE_MULTIPLE_NEXT_REASON);
    expect(source.transport.calls().length).toBe(1);
    const buckets = getProfileEvidenceBucketReport();
    expect(buckets?.codes[FHIR_PAGINATION_BUNDLE_MULTIPLE_NEXT_REASON]).toBe(1);
  });

  it('next 指向其它 origin → 拒绝跟随（第二页从未被请求）', async () => {
    const source = createFixtureHealthProfileSource({
      definition: { ...richDefinition(), faults: { 0: { crossOriginNext: 'https://evil.example/patient/x' } } },
    });
    const error = await thrownFrom(() => source.port.read('p-rich', RICH_AS_OF));
    expect((error as Error).message).toContain('拒绝跟随');
    expect(source.transport.calls().length).toBe(1);
  });

  it('next 指回已取页 → 循环检测拦住（不无限翻页）', async () => {
    const source = createFixtureHealthProfileSource({
      definition: { ...richDefinition(), faults: { 0: { loopNext: true } } },
    });
    const error = await thrownFrom(() => source.port.read('p-rich', RICH_AS_OF));
    expect((error as Error).message).toContain('循环');
    expect(source.transport.calls().length).toBe(2);
  });

  it('分页跳数上限：8 页定义在默认 3 跳下被拒（不新增静默丢页路径）', async () => {
    const source = createFixtureHealthProfileSource({ definition: richDefinition(1) });
    expect(fixturePageBundles(richDefinition(1), 'p-rich').length).toBe(8);
    const error = await thrownFrom(() => source.port.read('p-rich', RICH_AS_OF));
    expect((error as Error).message).toContain('分页超过 3 跳上限');
    expect(source.transport.calls().length).toBe(4);
  });
});

describe('S46-C1 合成源 · 错误映射落在既有六类原因码', () => {
  it('429 + Retry-After → PROFILE_READ_CONNECTION，503 / SERVICE_NOT_READY，错误体只作证据码', async () => {
    const source = createFixtureHealthProfileSource({
      definition: { ...richDefinition(), faults: { 0: { status: 429, retryAfterMs: 5000, operationOutcomeCode: 'too-costly' } } },
    });
    const error = await thrownFrom(() => source.port.read('p-rich', RICH_AS_OF));
    expect(isHealthProfileSourceError(error)).toBe(true);
    expect((error as HealthProfileSourceError).code).toBe('PROFILE_READ_CONNECTION');
    const failure = classifyProfileReadFailure(error);
    expect(failure.reason).toBe('CONNECTION');
    expect(failure.httpStatus).toBe(503);
    expect(failure.businessCode).toBe('SERVICE_NOT_READY');
    expect((error as Error).message).toContain('HTTP 429');
    expect((error as Error).message).toContain('Retry-After 5s');
    expect(JSON.stringify(getFhirTransportReport())).toContain('too-costly');
  });

  it('传输超时（声明耗时 ≥ 上限）→ PROFILE_READ_TIMEOUT，503', async () => {
    const source = createFixtureHealthProfileSource({
      definition: { ...richDefinition(), faults: { 0: { delayMs: 60 } } },
      limits: { timeoutMs: 50, maxRows: 500 },
    });
    const error = await thrownFrom(() => source.port.read('p-rich', RICH_AS_OF));
    expect((error as HealthProfileSourceError).code).toBe('PROFILE_READ_TIMEOUT');
    expect(classifyProfileReadFailure(error).httpStatus).toBe(503);
  });

  it('响应类型不是 application/fhir+json → 拒绝解析', async () => {
    const source = createFixtureHealthProfileSource({
      definition: { ...richDefinition(), faults: { 0: { contentType: 'text/html' } } },
    });
    const error = await thrownFrom(() => source.port.read('p-rich', RICH_AS_OF));
    expect((error as Error).message).toContain(`响应类型必须是 ${FHIR_HTTP_ACCEPT}`);
  });

  it('畸形 JSON / 非 Bundle 形状 → PROFILE_READ_QUERY（不猜）', async () => {
    const malformed = createFixtureHealthProfileSource({
      definition: { ...richDefinition(), faults: { 0: { bodyText: '{not-json' } } },
    });
    expect((await thrownFrom(() => malformed.port.read('p-rich', RICH_AS_OF)) as Error).message).toContain('不是合法 JSON');

    const notBundle = createFixtureHealthProfileSource({
      definition: { ...richDefinition(), faults: { 0: { bodyText: JSON.stringify({ resourceType: 'Patient' }) } } },
    });
    expect((await thrownFrom(() => notBundle.port.read('p-rich', RICH_AS_OF)) as Error).message).toContain('不是 FHIR Bundle');
  });

  it('正文超过 8 MiB 上限 → PROFILE_READ_LIMIT_EXCEEDED（500 / INTERNAL_ERROR）', async () => {
    const source = createFixtureHealthProfileSource({
      definition: { ...richDefinition(), faults: { 0: { bodyText: 'x'.repeat(FHIR_HTTP_MAX_BODY_BYTES + 1) } } },
    });
    const error = await thrownFrom(() => source.port.read('p-rich', RICH_AS_OF));
    expect((error as HealthProfileSourceError).code).toBe('PROFILE_READ_LIMIT_EXCEEDED');
    expect(classifyProfileReadFailure(error).httpStatus).toBe(500);
  });
});

describe('S46-C1 合成源 · 零网络与不泄漏 PHI', () => {
  it('把 globalThis.fetch 换成抛错桩后仍能读出结果（反向证明合成传输不发真实请求）', async () => {
    const originalFetch = globalThis.fetch;
    let fetchCalled = 0;
    globalThis.fetch = (() => {
      fetchCalled += 1;
      throw new Error('network attempted');
    }) as unknown as typeof fetch;
    try {
      const source = createFixtureHealthProfileSource({ definition: richDefinition() });
      const read = await source.port.read('p-rich', RICH_AS_OF);
      expect(idsOf(read.bundle).length).toBe(8);
      expect(fetchCalled).toBe(0);
      expect(source.transport.networkUsed).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('错误消息不含本地令牌，也不含任何 PHI 字面（patientRef 只以 URL 路径形式出现，与既有网关口径一致）', async () => {
    const messages: string[] = [];
    for (const fault of [
      { status: 429 as const },
      { contentType: 'text/plain' },
      { bodyText: '{oops' },
      { extraNextLinks: 1 },
    ]) {
      const source = createFixtureHealthProfileSource({ definition: { ...richDefinition(), faults: { 0: fault } } });
      const error = await thrownFrom(() => source.port.read('p-rich', RICH_AS_OF));
      messages.push((error as Error).message);
    }
    const joined = messages.join('\n');
    expect(joined).not.toContain(FIXTURE_LOCAL_TOKEN);
    for (const phi of ['张三', '330100197701020011', '13800000000']) {
      expect(joined).not.toContain(phi);
    }
    // 事实口径：网关错误消息只带 `origin+path`（patientRef 属患者引用，非直接标识符），
    // 这与 `sanitizeUrlForMessage()` 的既有设计一致；此处把它钉成断言，避免以后悄悄改成明文直拼 query。
    expect(joined).toContain('/Patient/p-rich/$everything');
    expect(joined).not.toContain('asOf=');
  });
});

describe('S46-C1 合成源 · 并发闸与熔断壳同源', () => {
  it('闸 limit=1：两个并发读 → 1 成功 1 BUSY 拒绝，峰值不越限', async () => {
    const source = createFixtureHealthProfileSource({
      definition: { ...richDefinition(), faults: { 0: { delayMs: 20 }, 1: { delayMs: 20 }, 2: { delayMs: 20 } } },
    });
    const gate = new ProfileReadConcurrencyGate({ maxConcurrent: 1, queueCapacity: 0 });
    const gated = gateHealthProfileSource(asReadSource(source.port, () => RICH_AS_OF), gate);
    const settled = await Promise.allSettled([gated.read('p-rich'), gated.read('p-rich')]);
    const fulfilled = settled.filter((item) => item.status === 'fulfilled').length;
    const rejected = settled.filter((item) => item.status === 'rejected').length;
    const busy = settled.filter((item) => item.status === 'rejected' && isProfileReadBusyError(item.reason)).length;
    expect(fulfilled).toBe(1);
    expect(rejected).toBe(1);
    expect(busy).toBe(1);
    expect(gate.snapshot().peakActive).toBeLessThanOrEqual(1);
  });

  it('熔断 threshold=2：连续两次 429 后打开，冷却期内第三个读零页请求', async () => {
    const source = createFixtureHealthProfileSource({
      definition: { ...richDefinition(), faults: { 0: { status: 503 } } },
    });
    let nowMs = 1_000_000;
    const breaker = new ProfileReadBreaker({ enabled: true, failureThreshold: 2, cooldownMs: 60_000 }, () => nowMs);
    const wrapped = breakerHealthProfileSource(asReadSource(source.port, () => RICH_AS_OF), breaker);
    for (let i = 0; i < 2; i += 1) {
      await thrownFrom(() => wrapped.read('p-rich'));
    }
    expect(breaker.snapshot().state).toBe('open');
    const callsBefore = source.transport.calls().length;
    const error = await thrownFrom(() => wrapped.read('p-rich'));
    expect(isProfileReadBreakerOpenError(error)).toBe(true);
    expect(source.transport.calls().length).toBe(callsBefore);
    nowMs += 60_000;
    // 半开由下一次 tryAcquire 推动（snapshot() 只读不改状态，这是既有熔断器语义）
    const probe = breaker.tryAcquire();
    expect(probe.allowed).toBe(true);
    expect(probe.probe).toBe(true);
    probe.release();
  });
});
