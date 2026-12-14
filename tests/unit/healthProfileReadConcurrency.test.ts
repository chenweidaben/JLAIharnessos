/**
 * S36-C1 读路径有界并发与背压（端口/源两层装饰器，零 IO 纯内存驱动）
 *
 * 三条硬不变量逐条断言：
 *  1) 槽位必归还：成功 / 异常 / 超时三条路径都归还，连续 20 次超时后仍能正常读；
 *  2) 有界背压：默认容量 0（达到上限立即拒绝），显式容量 2 时排队数恒 ≤ 2，不随请求数增长；
 *  3) 计数解耦：闸拒绝不触达数据源、不污染传输层计数（`requests` 恒 0）。
 *
 * 配置钳制：`PROFILE_READ_MAX_CONCURRENCY` 只接受 1..8 整数，越界一律回落默认 2（不放大上限）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { afterEach, describe, expect, it } from 'bun:test';

import {
  gateHealthProfileSource,
  gateHealthProfileSourcePort,
  getDefaultProfileReadGate,
  isProfileReadBusyError,
  PROFILE_READ_BUSY_REASON,
  PROFILE_READ_CONCURRENCY_DEFAULT,
  PROFILE_READ_CONCURRENCY_HARD_MAX,
  PROFILE_READ_QUEUE_CAPACITY,
  PROFILE_READ_QUEUE_HARD_MAX,
  ProfileReadBusyError,
  ProfileReadConcurrencyGate,
  _resetDefaultProfileReadGateForTest,
  resolveProfileReadConcurrency,
} from '../../src/bff/agents/healthProfileReadConcurrency';
import {
  HealthProfileSourceError,
  MemoryHealthProfileSource,
  type HealthProfileBundleRead,
  type HealthProfileSource,
} from '../../src/bff/agents/healthProfileSource';
import {
  asHealthProfileSourcePort,
  FhirGatewayHealthProfileSource,
  type HealthProfileSourcePort,
} from '../../src/bff/agents/healthProfileSourcePort';
import { getFhirTransportReport, markFhirTransportAssembled, resetFhirTransportMetrics } from '../../src/bff/agents/healthProfileFhirTransportMetrics';
import { getProfileReadMetricsReport, resetProfileReadMetrics } from '../../src/bff/agents/profileReadMetrics';

const AS_OF = '2026-12-14T00:00:00.000Z';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function emptyRead(kind: 'memory' | 'fhir-gateway' = 'memory'): HealthProfileBundleRead {
  return {
    kind,
    bundle: { resourceType: 'Bundle', type: 'collection', entry: [] },
    statements: [],
    realDataSourceConnected: false,
    stats: null,
  };
}

/** 计数源：记录「真正被闸放行」的读次数与并发峰值 */
function countingSource(options: { delayMs?: number; error?: unknown } = {}): {
  source: HealthProfileSource;
  calls: number;
} {
  const state = { calls: 0 };
  const source: HealthProfileSource = {
    kind: 'memory',
    async read(): Promise<HealthProfileBundleRead> {
      state.calls += 1;
      if (options.delayMs !== undefined) await delay(options.delayMs);
      if (options.error !== undefined) throw options.error;
      return emptyRead();
    },
  };
  return {
    source,
    get calls(): number {
      return state.calls;
    },
  } as { source: HealthProfileSource; calls: number };
}

afterEach(() => {
  resetFhirTransportMetrics();
  resetProfileReadMetrics();
  _resetDefaultProfileReadGateForTest();
});

describe('S36-C1 配置钳制：PROFILE_READ_MAX_CONCURRENCY 越界回落默认', () => {
  it('缺省 → 默认 2；合法 1..8 原样生效', () => {
    expect(resolveProfileReadConcurrency({})).toBe(PROFILE_READ_CONCURRENCY_DEFAULT);
    for (const value of [1, 2, 3, 5, 8]) {
      expect(resolveProfileReadConcurrency({ PROFILE_READ_MAX_CONCURRENCY: String(value) })).toBe(value);
    }
  });

  it('越界（0 / 负数 / 小数 / 非数字 / 空串 / >8）一律回落默认 2，不放大上限', () => {
    for (const raw of ['0', '-3', '2.5', 'abc', '', '   ', String(PROFILE_READ_CONCURRENCY_HARD_MAX + 1), '100']) {
      expect(resolveProfileReadConcurrency({ PROFILE_READ_MAX_CONCURRENCY: raw })).toBe(PROFILE_READ_CONCURRENCY_DEFAULT);
    }
    // 构造期再兜一层：非法 options 同样回落，绝不放行 9+
    expect(new ProfileReadConcurrencyGate({ maxConcurrent: 0 }).maxConcurrent).toBe(PROFILE_READ_CONCURRENCY_DEFAULT);
    expect(new ProfileReadConcurrencyGate({ maxConcurrent: 99 }).maxConcurrent).toBe(PROFILE_READ_CONCURRENCY_DEFAULT);
    expect(new ProfileReadConcurrencyGate({ maxConcurrent: 8 }).maxConcurrent).toBe(PROFILE_READ_CONCURRENCY_HARD_MAX);
  });

  it('队列容量固定常量：默认 0；非法容量回落 0，超过硬上限回落 0', () => {
    expect(PROFILE_READ_QUEUE_CAPACITY).toBe(0);
    expect(new ProfileReadConcurrencyGate().queueCapacity).toBe(0);
    expect(new ProfileReadConcurrencyGate({ queueCapacity: -1 }).queueCapacity).toBe(0);
    expect(new ProfileReadConcurrencyGate({ queueCapacity: 2 }).queueCapacity).toBe(2);
    expect(new ProfileReadConcurrencyGate({ queueCapacity: PROFILE_READ_QUEUE_HARD_MAX + 1 }).queueCapacity).toBe(0);
  });
});

describe('S36-C1 有界并发：N 并发 + 2 闸 → 恰好 2 在途、其余立即 BUSY', () => {
  it('5 并发：峰值在途恰为 2，其余 3 个立即抛固定原因码（语义 503）', async () => {
    const gate = new ProfileReadConcurrencyGate(); // 默认上限 2、容量 0
    const counter = countingSource({ delayMs: 20 });
    const gated = gateHealthProfileSource(counter.source, gate);

    const settled = await Promise.allSettled([1, 2, 3, 4, 5].map((n) => gated.read(`p-${n}`)));
    const rejected = settled.filter((r) => r.status === 'rejected');
    const fulfilled = settled.filter((r) => r.status === 'fulfilled');

    expect(fulfilled).toHaveLength(2);
    expect(rejected).toHaveLength(3);
    for (const r of rejected) {
      const reason = (r as PromiseRejectedResult).reason;
      expect(isProfileReadBusyError(reason)).toBe(true);
      const busy = reason as ProfileReadBusyError;
      expect(busy.code).toBe('PROFILE_READ_BUSY');
      expect(busy.reason).toBe(PROFILE_READ_BUSY_REASON);
      expect(busy.httpStatus).toBe(503);
      expect(busy.businessCode).toBe('SERVICE_NOT_READY');
      // 固定文案：给得出上限与队列口径，且不含任何主机/令牌
      expect(busy.detail).toContain('并发已达上限 2');
      expect(busy.detail).not.toContain('127.0.0.1');
    }

    const snapshot = gate.snapshot();
    expect(snapshot.peakActive).toBe(2);
    expect(snapshot.maxConcurrent).toBe(2);
    expect(snapshot.rejected).toBe(3);
    expect(snapshot.queued).toBe(0);
    // 只有拿到槽位的 2 次真正到达源
    expect(counter.calls).toBe(2);
  });

  it('容量为 0 时队列长度恒为 0：40 并发下排队数不随请求数增长', async () => {
    const gate = new ProfileReadConcurrencyGate();
    const counter = countingSource({ delayMs: 15 });
    const gated = gateHealthProfileSource(counter.source, gate);

    const settled = await Promise.allSettled(Array.from({ length: 40 }, (_, i) => gated.read(`p-${i}`)));
    const fulfilled = settled.filter((r) => r.status === 'fulfilled');

    expect(fulfilled).toHaveLength(2);
    expect(settled.filter((r) => r.status === 'rejected')).toHaveLength(38);
    const snapshot = gate.snapshot();
    expect(snapshot.peakQueued).toBe(0);
    expect(snapshot.queued).toBe(0);
    expect(snapshot.rejected).toBe(38);
    expect(counter.calls).toBe(2);
  });

  it('显式容量 2：排队数恒 ≤ 2（超限即拒），完成后槽位与队列都归零', async () => {
    const gate = new ProfileReadConcurrencyGate({ maxConcurrent: 2, queueCapacity: 2 });
    const counter = countingSource({ delayMs: 20 });
    const gated = gateHealthProfileSource(counter.source, gate);

    const settled = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => gated.read(`p-${i}`)));
    expect(settled.filter((r) => r.status === 'fulfilled')).toHaveLength(4); // 2 在途 + 2 排队
    expect(settled.filter((r) => r.status === 'rejected')).toHaveLength(6);

    const snapshot = gate.snapshot();
    expect(snapshot.peakQueued).toBeLessThanOrEqual(2);
    expect(snapshot.peakQueued).toBe(2);
    expect(snapshot.queued).toBe(0);
    expect(snapshot.active).toBe(0);
    expect(counter.calls).toBe(4);
  });
});

describe('S36-C1 槽位必归还：20 次超时 / 异常后仍能正常读，不泄漏', () => {
  it('串行 20 次超时（PROFILE_READ_TIMEOUT）：每次槽位归还，之后正常读 200 等价成功', async () => {
    const gate = new ProfileReadConcurrencyGate({ maxConcurrent: 2 });
    const timeout = new HealthProfileSourceError('PROFILE_READ_TIMEOUT', '读取超过 3000ms 未返回');
    const counter = countingSource({ error: timeout }); // 每次调用都立刻拒绝（模拟已超时返回）
    const gated = gateHealthProfileSource(counter.source, gate);

    for (let i = 0; i < 20; i += 1) {
      await expect(gated.read(`p-${i}`)).rejects.toThrow(/PROFILE_READ_TIMEOUT/);
      expect(gate.snapshot().active).toBe(0); // 异常路径也归还槽位
    }
    expect(gate.snapshot().completed).toBe(20);
    expect(gate.snapshot().rejected).toBe(0); // 串行不触发背压

    // 槽位没泄漏：紧接着的正常读照常成功
    const healthy = gateHealthProfileSource(new MemoryHealthProfileSource(), gate);
    const read = await healthy.read('p-ok');
    expect(read.kind).toBe('memory');
  });

  it('20 个并发超时：2 个在途 + 18 个 BUSY，落定后 active=0，正常读仍成功', async () => {
    const gate = new ProfileReadConcurrencyGate({ maxConcurrent: 2 });
    const timeout = new HealthProfileSourceError('PROFILE_READ_TIMEOUT', '读取超过 3000ms 未返回');
    const counter = countingSource({ delayMs: 5, error: timeout });
    const gated = gateHealthProfileSource(counter.source, gate);

    const settled = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => gated.read(`p-${i}`)));
    expect(settled.filter((r) => r.status === 'rejected')).toHaveLength(20); // 20 个全部拒绝（2 超时 + 18 BUSY）
    const snapshot = gate.snapshot();
    expect(snapshot.active).toBe(0);
    expect(snapshot.peakActive).toBe(2);
    expect(snapshot.rejected).toBe(18);

    // 槽位没泄漏：换一个健康源继续读（同一个闸）
    const healthy = gateHealthProfileSource(new MemoryHealthProfileSource(), gate);
    const read = await healthy.read('p-after');
    expect(read.bundle.resourceType).toBe('Bundle');
    expect(gate.snapshot().active).toBe(0);
  });

  it('端口层装饰器同样必归还：连续 20 次端口超时后，端口读仍成功且 descriptor 原样', async () => {
    const gate = new ProfileReadConcurrencyGate({ maxConcurrent: 1 });
    const memoryPort = asHealthProfileSourcePort(new MemoryHealthProfileSource());
    const gatedPort = gateHealthProfileSourcePort(memoryPort, gate);
    expect(JSON.stringify(gatedPort.descriptor)).toBe(JSON.stringify(memoryPort.descriptor));

    const failingPort: HealthProfileSourcePort = {
      descriptor: memoryPort.descriptor,
      read: async () => {
        throw new HealthProfileSourceError('PROFILE_READ_TIMEOUT', 'mock timeout');
      },
    };
    const gatedFailing = gateHealthProfileSourcePort(failingPort, gate);
    for (let i = 0; i < 20; i += 1) {
      await expect(gatedFailing.read(`p-${i}`, AS_OF)).rejects.toThrow(/PROFILE_READ_TIMEOUT/);
      expect(gate.snapshot().active).toBe(0);
    }
    const ok = await gatedPort.read('p-ok', AS_OF);
    expect(ok.kind).toBe('memory');
  });
});

describe('S36-C1 计数解耦：闸拒绝不触达数据源、不污染传输层与读指标', () => {
  it('闸拒绝时：源调用数不增、/transport 传输计数只记真实发出的请求（requests 恰为 1）', async () => {
    resetFhirTransportMetrics();
    resetProfileReadMetrics();
    // loopback 慢网关：单页 Bundle，延迟 30ms，确保第 1 次读真实在途
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch() {
        await delay(30);
        return new Response(
          JSON.stringify({ resourceType: 'Bundle', type: 'collection', entry: [] }),
          { status: 200, headers: { 'content-type': 'application/fhir+json' } },
        );
      },
    });
    try {
      const port = new FhirGatewayHealthProfileSource({
        baseUrl: `http://127.0.0.1:${server.port}`,
        token: 'placeholder-token-16',
        limits: { timeoutMs: 500, maxRows: 500 },
      });
      markFhirTransportAssembled();
      const gate = new ProfileReadConcurrencyGate({ maxConcurrent: 1 });
      const gated = gateHealthProfileSourcePort(port, gate);

      const first = gated.read('p-1', AS_OF);
      await delay(5); // 第 1 次读已过闸并在途
      const rejected = await gated.read('p-2', AS_OF).catch((e: unknown) => e);
      expect(isProfileReadBusyError(rejected)).toBe(true);
      await first;

      expect(gate.snapshot().rejected).toBe(1);
      const transport = getFhirTransportReport();
      expect(transport.available).toBe(true);
      // 只有被放行的 1 次真实请求；被闸拒的那次 0 请求（不污染 requests / hops）
      expect(transport.window?.requests).toBe(1);
      expect(transport.window?.hops).toBe(0);
      // 读指标由路由层记录：闸层自己**不写**指标，因此这里必须仍是「无样本」，
      // 也就不会出现「BUSY 被算成一次读」的污染（路由层的口径见 healthProfileHttp.test.ts 的 BUSY 用例）。
      const metrics = getProfileReadMetricsReport();
      expect(metrics.available).toBe(false);
      expect(metrics.window).toBeNull();
    } finally {
      server.stop(true);
    }
  });

  it('进程级默认闸惰性构造；重置后按环境变量重新解析（默认 2）', () => {
    _resetDefaultProfileReadGateForTest();
    const gate = getDefaultProfileReadGate();
    expect(gate.maxConcurrent).toBe(PROFILE_READ_CONCURRENCY_DEFAULT);
    expect(getDefaultProfileReadGate()).toBe(gate); // 单例
    _resetDefaultProfileReadGateForTest();
    expect(getDefaultProfileReadGate()).not.toBe(gate);
  });
});
