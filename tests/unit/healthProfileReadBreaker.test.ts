/**
 * S37-C2 读路径熔断 · 状态机与装配（不触网，纯内存 + 注入时钟）
 *
 * 覆盖：
 *  1) 配置钳制：开关只认 `on`；阈值/冷却越界回落默认（不放大）；
 *  2) 默认 off：直通、状态恒 disabled、`/transport` 视图恒 false/null；
 *  3) 连续可用性失败达阈值 → 打开；QUERY/TRUNCATED 既不累加也不清零；
 *  4) 冷却期内拒绝（零调用）；冷却结束半开**恰好 1 次**；探测成功闭合、失败重开；
 *  5) 包装器：off 行为逐字不变；打开时数据源零调用、错误为独立类型（503 / BREAKER_OPEN）；
 *  6) 端口包装 descriptor 原样透传。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, it } from 'bun:test';

import {
  _resetDefaultProfileReadBreakerForTest,
  breakerHealthProfileSource,
  breakerHealthProfileSourcePort,
  breakerOpenDetail,
  getDefaultProfileReadBreakerView,
  isProfileReadBreakerOpenError,
  PROFILE_READ_BREAKER_COOLDOWN_MS_DEFAULT,
  PROFILE_READ_BREAKER_FAILURE_CODES,
  PROFILE_READ_BREAKER_FAILURES_DEFAULT,
  PROFILE_READ_BREAKER_REASON,
  ProfileReadBreaker,
  ProfileReadBreakerOpenError,
  resolveProfileReadBreakerConfig,
  shouldCountBreakerFailure,
} from '../../src/bff/agents/healthProfileReadBreaker';
import { HealthProfileSourceError, type HealthProfileBundleRead, type HealthProfileSource } from '../../src/bff/agents/healthProfileSource';
import type { HealthProfileSourcePort } from '../../src/bff/agents/healthProfileSourcePort';

function fakeClock(start = 1_000_000): { now: () => number; advance: (ms: number) => void } {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
  };
}

const TIMEOUT = (): HealthProfileSourceError => new HealthProfileSourceError('PROFILE_READ_TIMEOUT', '读取超过 200ms 未返回');
const QUERY = (): HealthProfileSourceError => new HealthProfileSourceError('PROFILE_READ_QUERY', '响应不是 FHIR Bundle');
const TRUNCATED = (): HealthProfileSourceError =>
  new HealthProfileSourceError('PROFILE_READ_LIMIT_EXCEEDED', '单条查询返回 6 行，超过上限 5');

function enabledBreaker(clock: () => number, threshold = 3, cooldownMs = 60_000): ProfileReadBreaker {
  return new ProfileReadBreaker({ enabled: true, failureThreshold: threshold, cooldownMs }, clock);
}

describe('S37-C2 熔断配置钳制', () => {
  it('默认 off；只有逐字 on（去空白/大小写）才启用；其它取值一律 off', () => {
    expect(resolveProfileReadBreakerConfig({})).toEqual({
      enabled: false,
      failureThreshold: PROFILE_READ_BREAKER_FAILURES_DEFAULT,
      cooldownMs: PROFILE_READ_BREAKER_COOLDOWN_MS_DEFAULT,
    });
    for (const raw of ['', 'off', 'true', '1', 'yes', 'ONX', ' enable']) {
      expect(resolveProfileReadBreakerConfig({ PROFILE_READ_BREAKER: raw }).enabled).toBe(false);
    }
    expect(resolveProfileReadBreakerConfig({ PROFILE_READ_BREAKER: 'on' }).enabled).toBe(true);
    expect(resolveProfileReadBreakerConfig({ PROFILE_READ_BREAKER: ' On ' }).enabled).toBe(true);
  });

  it('阈值/冷却仅接受合法整数；越界（0 / 负数 / 小数 / 非数字 / 超硬上限）回落默认', () => {
    const defaults = resolveProfileReadBreakerConfig({ PROFILE_READ_BREAKER: 'on' });
    for (const raw of ['0', '-3', '2.5', 'abc', '', '21', '100']) {
      expect(resolveProfileReadBreakerConfig({ PROFILE_READ_BREAKER: 'on', PROFILE_READ_BREAKER_FAILURES: raw }).failureThreshold).toBe(
        defaults.failureThreshold,
      );
    }
    for (const raw of ['0', '-1', '1.5', 'x', '', '3600001', '99999999']) {
      expect(resolveProfileReadBreakerConfig({ PROFILE_READ_BREAKER: 'on', PROFILE_READ_BREAKER_COOLDOWN_MS: raw }).cooldownMs).toBe(
        defaults.cooldownMs,
      );
    }
    expect(resolveProfileReadBreakerConfig({ PROFILE_READ_BREAKER: 'on', PROFILE_READ_BREAKER_FAILURES: '5' }).failureThreshold).toBe(5);
    expect(resolveProfileReadBreakerConfig({ PROFILE_READ_BREAKER: 'on', PROFILE_READ_BREAKER_COOLDOWN_MS: '1500' }).cooldownMs).toBe(1500);
  });

  it('只计可用性失败：TIMEOUT/CONNECTION/CLOSE/SOURCE_CLOSED；QUERY/TRUNCATED 不算', () => {
    expect([...PROFILE_READ_BREAKER_FAILURE_CODES]).toEqual([
      'PROFILE_READ_TIMEOUT',
      'PROFILE_READ_CONNECTION',
      'PROFILE_READ_CLOSE',
      'PROFILE_READ_SOURCE_CLOSED',
    ]);
    for (const code of PROFILE_READ_BREAKER_FAILURE_CODES) {
      expect(shouldCountBreakerFailure(new HealthProfileSourceError(code, 'x'))).toBe(true);
    }
    expect(shouldCountBreakerFailure(QUERY())).toBe(false);
    expect(shouldCountBreakerFailure(TRUNCATED())).toBe(false);
    expect(shouldCountBreakerFailure(new Error('boom'))).toBe(false);
    expect(shouldCountBreakerFailure(null)).toBe(false);
  });
});

describe('S37-C2 熔断状态机', () => {
  it('默认 off：直通、状态恒 disabled、连续失败不改变状态', () => {
    const b = new ProfileReadBreaker({ enabled: false, failureThreshold: 3, cooldownMs: 60_000 });
    expect(b.snapshot().state).toBe('disabled');
    for (let i = 0; i < 10; i += 1) b.recordFailure();
    expect(b.snapshot()).toMatchObject({ state: 'disabled', consecutiveFailures: 0, openedAt: null });
    expect(b.tryAcquire().allowed).toBe(true);
    expect(b.tryAcquire().probe).toBe(false);
  });

  it('连续 3 次超时 → open；打开后拒绝；第 3 次之前保持 closed', () => {
    const clock = fakeClock();
    const b = enabledBreaker(clock.now);
    b.recordFailure();
    b.recordFailure();
    expect(b.snapshot()).toMatchObject({ state: 'closed', consecutiveFailures: 2, openedAt: null });
    expect(b.tryAcquire().allowed).toBe(true);

    b.recordFailure();
    const snapshot = b.snapshot();
    expect(snapshot.state).toBe('open');
    expect(snapshot.consecutiveFailures).toBe(3);
    expect(snapshot.openedAt).toBe(new Date(1_000_000).toISOString());
    expect(b.tryAcquire().allowed).toBe(false);
    expect(b.tryAcquire().allowed).toBe(false);
  });

  it('QUERY/TRUNCATED 既不累加也不清零：两条超时 + 一条 QUERY + 一条超时 → 打开', () => {
    const clock = fakeClock();
    const b = enabledBreaker(clock.now);
    b.recordFailure();
    b.recordFailure();
    expect(b.snapshot().consecutiveFailures).toBe(2);
    // 数据问题不是可用性失败：不累加，也不把前面的连击清零
    expect(shouldCountBreakerFailure(QUERY())).toBe(false);
    expect(shouldCountBreakerFailure(TRUNCATED())).toBe(false);
    expect(b.snapshot().consecutiveFailures).toBe(2);
    b.recordFailure();
    expect(b.snapshot().state).toBe('open');
  });

  it('成功清零连续失败：两次超时 + 一次成功 + 两次超时仍 closed', () => {
    const clock = fakeClock();
    const b = enabledBreaker(clock.now);
    b.recordFailure();
    b.recordFailure();
    b.recordSuccess();
    expect(b.snapshot().consecutiveFailures).toBe(0);
    b.recordFailure();
    b.recordFailure();
    expect(b.snapshot().state).toBe('closed');
    expect(b.snapshot().consecutiveFailures).toBe(2);
  });

  it('冷却期内拒绝（零许可）；冷却结束半开恰好 1 次探测；并发第二个请求被拒', () => {
    const clock = fakeClock();
    const b = enabledBreaker(clock.now, 3, 60_000);
    b.recordFailure();
    b.recordFailure();
    b.recordFailure();
    expect(b.snapshot().state).toBe('open');

    clock.advance(59_999);
    expect(b.tryAcquire().allowed).toBe(false);
    expect(b.snapshot().state).toBe('open');

    clock.advance(1);
    const probe = b.tryAcquire();
    expect(probe.allowed).toBe(true);
    expect(probe.probe).toBe(true);
    expect(b.snapshot()).toMatchObject({ state: 'half-open', probesInFlight: 1 });
    // 半开期第二个请求不排队、立即拒绝
    expect(b.tryAcquire().allowed).toBe(false);

    // 探测成功 → 闭合，openedAt 清空，后续请求正常
    probe.release();
    b.recordSuccess();
    expect(b.snapshot()).toMatchObject({ state: 'closed', openedAt: null, consecutiveFailures: 0, probesInFlight: 0 });
    expect(b.tryAcquire().allowed).toBe(true);
    expect(b.tryAcquire().probe).toBe(false);
  });

  it('半开探测失败 → 重新打开并重新计时（冷却从头算）', () => {
    const clock = fakeClock();
    const b = enabledBreaker(clock.now, 3, 60_000);
    b.recordFailure();
    b.recordFailure();
    b.recordFailure();
    clock.advance(60_000);
    const probe = b.tryAcquire();
    expect(probe.probe).toBe(true);
    b.recordFailure();
    probe.release();
    const reopened = b.snapshot();
    expect(reopened.state).toBe('open');
    expect(reopened.openedAt).toBe(new Date(1_060_000).toISOString());
    clock.advance(59_000);
    expect(b.tryAcquire().allowed).toBe(false);
    clock.advance(1_000);
    expect(b.tryAcquire().allowed).toBe(true);
  });

  it('探测未 release 时半开恒拒绝（占位不泄漏，但也不会被第二个请求绕开）', () => {
    const clock = fakeClock();
    const b = enabledBreaker(clock.now, 3, 60_000);
    b.recordFailure();
    b.recordFailure();
    b.recordFailure();
    clock.advance(60_000);
    const first = b.tryAcquire();
    expect(first.allowed).toBe(true);
    // 不 release：后续请求全部拒绝（既不重复放行，也不会把占位错误清零）
    for (let i = 0; i < 5; i += 1) expect(b.tryAcquire().allowed).toBe(false);
    first.release();
    expect(b.tryAcquire().probe).toBe(true);
  });

  it('拒绝文案含阈值与冷却秒数，不含任何配置原文/主机/令牌', () => {
    const b = enabledBreaker(fakeClock().now);
    const detail = breakerOpenDetail(b);
    expect(detail).toContain(`连续可用性失败 ${PROFILE_READ_BREAKER_FAILURES_DEFAULT} 次`);
    expect(detail).toContain('冷却 60s');
    expect(detail).not.toContain('127.0.0.1');
    expect(detail).not.toContain('http');
  });

  it('错误类型独立：code/reason/httpStatus/businessCode 与 busy 范式一致但不并入六类', () => {
    const err = new ProfileReadBreakerOpenError('冷却中');
    expect(err.code).toBe('PROFILE_READ_BREAKER_OPEN');
    expect(err.reason).toBe(PROFILE_READ_BREAKER_REASON);
    expect(err.httpStatus).toBe(503);
    expect(err.businessCode).toBe('SERVICE_NOT_READY');
    expect(err.message).toContain('[health-profile-read-breaker]');
    expect(isProfileReadBreakerOpenError(err)).toBe(true);
    expect(isProfileReadBreakerOpenError(new Error('x'))).toBe(false);
  });
});

function countingSource(behaviour: () => Promise<HealthProfileBundleRead>): { source: HealthProfileSource; calls: () => number } {
  let calls = 0;
  return {
    calls: () => calls,
    source: {
      kind: 'memory',
      read: (): Promise<HealthProfileBundleRead> => {
        calls += 1;
        return behaviour();
      },
    },
  };
}

const OK_BUNDLE: HealthProfileBundleRead = {
  kind: 'memory',
  bundle: { resourceType: 'Bundle', type: 'collection', entry: [] },
  statements: [],
  realDataSourceConnected: false,
  stats: null,
};

describe('S37-C2 熔断包装器', () => {
  it('off：包装层零行为变化——不拦截、不计数、错误原样透传', async () => {
    const clock = fakeClock();
    const breaker = new ProfileReadBreaker({ enabled: false, failureThreshold: 3, cooldownMs: 60_000 }, clock.now);
    const ok = countingSource(async () => OK_BUNDLE);
    const wrapped = breakerHealthProfileSource(ok.source, breaker);
    expect(wrapped.kind).toBe('memory');
    for (let i = 0; i < 5; i += 1) await expect(wrapped.read('p-1')).resolves.toEqual(OK_BUNDLE);
    expect(ok.calls()).toBe(5);
    expect(breaker.snapshot().state).toBe('disabled');

    const fail = countingSource(async () => {
      throw TIMEOUT();
    });
    const wrappedFail = breakerHealthProfileSource(fail.source, breaker);
    for (let i = 0; i < 5; i += 1) {
      await expect(wrappedFail.read('p-1')).rejects.toBeInstanceOf(HealthProfileSourceError);
    }
    expect(fail.calls()).toBe(5);
    expect(breaker.snapshot().state).toBe('disabled');
  });

  it('on：打开后数据源零调用、错误独立类型（503/BREAKER_OPEN）', async () => {
    const clock = fakeClock();
    const breaker = enabledBreaker(clock.now);
    const fail = countingSource(async () => {
      throw TIMEOUT();
    });
    const wrapped = breakerHealthProfileSource(fail.source, breaker);
    for (let i = 0; i < 3; i += 1) {
      await expect(wrapped.read('p-1')).rejects.toBeInstanceOf(HealthProfileSourceError);
    }
    expect(fail.calls()).toBe(3);
    expect(breaker.snapshot().state).toBe('open');

    const before = fail.calls();
    for (let i = 0; i < 5; i += 1) {
      const error = await wrapped.read('p-1').catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ProfileReadBreakerOpenError);
      const typed = error as ProfileReadBreakerOpenError;
      expect(typed.httpStatus).toBe(503);
      expect(typed.reason).toBe('BREAKER_OPEN');
    }
    expect(fail.calls()).toBe(before);
  });

  it('on：QUERY/TRUNCATED 不触发熔断（连打 5 次不打开）', async () => {
    const clock = fakeClock();
    const breaker = enabledBreaker(clock.now);
    const fail = countingSource(async () => {
      throw QUERY();
    });
    const wrapped = breakerHealthProfileSource(fail.source, breaker);
    for (let i = 0; i < 5; i += 1) {
      await expect(wrapped.read('p-1')).rejects.toBeInstanceOf(HealthProfileSourceError);
    }
    expect(breaker.snapshot().state).toBe('closed');
    expect(fail.calls()).toBe(5);
  });

  it('on：混合口径——2 超时 + 1 QUERY + 再 1 超时后打开', async () => {
    const clock = fakeClock();
    const breaker = enabledBreaker(clock.now);
    const sequence = [TIMEOUT(), TIMEOUT(), QUERY(), TIMEOUT()];
    let i = 0;
    const src = countingSource(async () => {
      const next = sequence[i];
      i += 1;
      throw next;
    });
    const wrapped = breakerHealthProfileSource(src.source, breaker);
    for (let k = 0; k < 4; k += 1) await expect(wrapped.read('p-1')).rejects.toBeInstanceOf(HealthProfileSourceError);
    expect(breaker.snapshot().state).toBe('open');
  });

  it('端口包装：descriptor 原样透传，读成功不改变状态', async () => {
    const breaker = enabledBreaker(fakeClock().now);
    const descriptor = {
      kind: 'fhir-gateway' as const,
      configured: true,
      transport: 'http-fhir' as const,
      authMode: 'bearer-token' as const,
      timeoutMs: 3000,
      maxRows: 500,
      writePolicy: 'read-only' as const,
    };
    let calls = 0;
    const port: HealthProfileSourcePort = {
      descriptor,
      async read(): Promise<HealthProfileBundleRead> {
        calls += 1;
        return OK_BUNDLE;
      },
    };
    const wrapped = breakerHealthProfileSourcePort(port, breaker);
    expect(wrapped.descriptor).toEqual(descriptor);
    await expect(wrapped.read('p-1', '2026-12-14')).resolves.toEqual(OK_BUNDLE);
    expect(calls).toBe(1);
    expect(breaker.snapshot().state).toBe('closed');
  });
});

describe('S38-C2 熔断累计计数（打开次数 / 半开成功）', () => {
  it('off：连打失败不累计，两个计数恒为 0', () => {
    const b = new ProfileReadBreaker({ enabled: false, failureThreshold: 3, cooldownMs: 60_000 }, fakeClock().now);
    for (let i = 0; i < 5; i += 1) b.recordFailure();
    expect(b.snapshot()).toMatchObject({ state: 'disabled', openCount: 0, halfOpenSuccessCount: 0 });
  });

  it('closed→open 计 1 次；打开期间再失败不重复计数', () => {
    const clock = fakeClock();
    const b = enabledBreaker(clock.now, 3, 60_000);
    b.recordFailure();
    b.recordFailure();
    expect(b.snapshot().openCount).toBe(0);
    b.recordFailure();
    expect(b.snapshot()).toMatchObject({ state: 'open', openCount: 1 });
    b.recordFailure();
    expect(b.snapshot().openCount).toBe(1);
  });

  it('半开成功闭合：halfOpenSuccess +1、openCount 不变；再开一次才 +1', () => {
    const clock = fakeClock();
    const b = enabledBreaker(clock.now, 3, 60_000);
    b.recordFailure();
    b.recordFailure();
    b.recordFailure();
    clock.advance(60_000);
    const probe = b.tryAcquire();
    expect(probe.probe).toBe(true);
    b.recordSuccess();
    probe.release();
    expect(b.snapshot()).toMatchObject({ state: 'closed', openCount: 1, halfOpenSuccessCount: 1 });

    b.recordFailure();
    b.recordFailure();
    b.recordFailure();
    expect(b.snapshot()).toMatchObject({ state: 'open', openCount: 2, halfOpenSuccessCount: 1 });
  });

  it('半开探测失败重开：openCount +1、halfOpenSuccess 不变', () => {
    const clock = fakeClock();
    const b = enabledBreaker(clock.now, 3, 60_000);
    b.recordFailure();
    b.recordFailure();
    b.recordFailure();
    clock.advance(60_000);
    const probe = b.tryAcquire();
    b.recordFailure();
    probe.release();
    expect(b.snapshot()).toMatchObject({ state: 'open', openCount: 2, halfOpenSuccessCount: 0 });
  });

  it('/transport 视图四键：布尔/时刻/两计数，off 时计数为 0（实测 0，不是占位）', () => {
    _resetDefaultProfileReadBreakerForTest();
    delete process.env.PROFILE_READ_BREAKER;
    const view = getDefaultProfileReadBreakerView();
    expect(Object.keys(view)).toEqual(['breakerOpen', 'breakerOpenedAt', 'breakerOpenCount', 'breakerHalfOpenSuccess']);
    expect(view).toEqual({ breakerOpen: false, breakerOpenedAt: null, breakerOpenCount: 0, breakerHalfOpenSuccess: 0 });
  });
});
