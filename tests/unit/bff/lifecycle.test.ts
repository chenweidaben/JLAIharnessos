/**
 * 启动就绪门与优雅停机控制器单测（注入 exit 桩，不触碰真实进程）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { describe, expect, it } from 'bun:test';

import {
  ReadinessGate,
  resolveShutdownGraceMs,
  ShutdownController,
} from '../../../src/bff/lifecycle';

describe('ReadinessGate', () => {
  it('所有必需检查通过前为 starting，全部通过后为 ready', () => {
    const gate = new ReadinessGate(['database', 'audit']);
    expect(gate.phase).toBe('starting');
    gate.mark('database', true);
    expect(gate.phase).toBe('starting');
    expect(gate.snapshot().checks).toEqual({ database: 'ok', audit: 'pending' });
    gate.mark('audit', true);
    expect(gate.phase).toBe('ready');
    expect(gate.snapshot()).toEqual({ phase: 'ready', checks: { database: 'ok', audit: 'ok' } });
  });

  it('任一必需检查失败即 failed，且不被后续成功覆盖为 ready', () => {
    const gate = new ReadinessGate(['database', 'audit']);
    gate.mark('database', false);
    gate.mark('audit', true);
    expect(gate.phase).toBe('failed');
    gate.mark('database', true);
    expect(gate.phase).toBe('ready');
  });

  it('未登记的检查名被忽略；无必需检查时立即 ready', () => {
    const gate = new ReadinessGate(['database']);
    gate.mark('unknown', true);
    expect(gate.phase).toBe('starting');
    expect(new ReadinessGate([]).phase).toBe('ready');
  });
});

describe('resolveShutdownGraceMs', () => {
  it('缺省与非法值回默认 10s（与请求级超时对齐）', () => {
    expect(resolveShutdownGraceMs({})).toBe(10000);
    expect(resolveShutdownGraceMs({ SHUTDOWN_GRACE_MS: '' })).toBe(10000);
    for (const bad of ['abc', '-1', '0', 'NaN']) {
      expect(resolveShutdownGraceMs({ SHUTDOWN_GRACE_MS: bad })).toBe(10000);
    }
  });

  it('合法值夹取到 [500, 30000]', () => {
    expect(resolveShutdownGraceMs({ SHUTDOWN_GRACE_MS: '100' })).toBe(500);
    expect(resolveShutdownGraceMs({ SHUTDOWN_GRACE_MS: '2500' })).toBe(2500);
    expect(resolveShutdownGraceMs({ SHUTDOWN_GRACE_MS: '999999' })).toBe(30000);
  });
});

describe('ShutdownController', () => {
  function harness(graceMs: number, drain?: () => Promise<void>) {
    const exits: number[] = [];
    const logs: string[] = [];
    const controller = new ShutdownController({
      graceMs,
      drain: drain ?? (async () => {}),
      exit: (code) => exits.push(code),
      log: (m) => logs.push(m),
    });
    return { exits, logs, controller };
  }

  const flush = () => new Promise((r) => setTimeout(r, 20));

  it('首次触发后排空并退出码 0；未触发时不退出', async () => {
    const h = harness(5000);
    expect(h.controller.isShuttingDown).toBe(false);
    expect(h.controller.trigger('SIGTERM')).toBe(true);
    expect(h.controller.isShuttingDown).toBe(true);
    expect(h.exits).toEqual([]);
    await flush();
    expect(h.exits).toEqual([0]);
    expect(h.logs.some((l) => l.includes('SIGTERM'))).toBe(true);
  });

  it('排空抛错仍然退出，不悬挂进程', async () => {
    const h = harness(5000, async () => { throw new Error('db close failed'); });
    h.controller.trigger('SIGINT');
    await flush();
    expect(h.exits).toEqual([0]);
    expect(h.logs.some((l) => l.includes('db close failed'))).toBe(true);
  });

  it('排空超时由宽限定时器兜底退出', async () => {
    const h = harness(30, () => new Promise<void>(() => { /* never resolves */ }));
    h.controller.trigger('SIGTERM');
    await new Promise((r) => setTimeout(r, 80));
    expect(h.exits).toEqual([0]);
  });

  it('再次收到信号立即以 130 退出，且只退出一次', async () => {
    const h = harness(5000, () => new Promise<void>(() => { /* never resolves */ }));
    h.controller.trigger('SIGTERM');
    expect(h.controller.trigger('SIGTERM')).toBe(false);
    expect(h.exits).toEqual([130]);
    h.controller.trigger('SIGINT');
    await flush();
    expect(h.exits).toEqual([130]);
  });
});
