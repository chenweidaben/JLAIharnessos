/**
 * 健澜AI原生医院操作系统OS - 危急值告警总线单元测试
 *
 * 覆盖 src/bff/alertBus.ts：
 * - buildCriticalAlertPayload 纯映射：值/单位拼接、参考范围缺侧补 '-'、空值回退项目名、
 *   固定契约字段（type/level/title/acknowledged）；
 * - sink 注入后事件名与 payload 透传；未注入 sink 静默丢弃；sink 抛错不影响主流程；
 * - critical:status 状态广播字段与时间戳存在性。
 * 不触达真实 WebSocket / DB。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import {
  buildCriticalAlertPayload,
  type CriticalValueEventInput,
  emitCriticalStatus,
  emitCriticalValueAlert,
  setCriticalAlertSink,
} from '@/bff/alertBus.js';

function makeInput(overrides: Partial<CriticalValueEventInput> = {}): CriticalValueEventInput {
  return {
    id: 'alert-001',
    visitId: 'visit-001',
    patientId: 'pat-001',
    patientName: '张三',
    department: '放射科',
    itemName: '肌钙蛋白',
    value: '2.4',
    unit: 'ng/mL',
    refLow: '0.00',
    refHigh: '0.04',
    status: 'raised',
    raisedAt: '2026-11-30T10:00:00.000Z',
    ...overrides,
  };
}

describe('buildCriticalAlertPayload - 纯映射', () => {
  it('完整输入：值带单位、参考范围双侧齐全，固定契约字段就位', () => {
    const payload = buildCriticalAlertPayload(makeInput());
    expect(payload.id).toBe('alert-001');
    expect(payload.type).toBe('critical-value');
    expect(payload.level).toBe('critical');
    expect(payload.title).toBe('肌钙蛋白危急值');
    expect(payload.acknowledged).toBe(false);
    expect(payload.createdAt).toBe('2026-11-30T10:00:00.000Z');
    expect(payload.content).toContain('2.4ng/mL');
    expect(payload.content).toContain('参考范围 0.00 ~ 0.04');
    expect(payload.patientId).toBe('pat-001');
    expect(payload.patientName).toBe('张三');
    expect(payload.visitId).toBe('visit-001');
    expect(payload.department).toBe('放射科');
    expect(payload.itemName).toBe('肌钙蛋白');
    expect(payload.status).toBe('raised');
  });

  it('value 为 null 时值文本回退项目名；参考范围双侧为空时不输出范围段', () => {
    const payload = buildCriticalAlertPayload(
      makeInput({ value: null, unit: null, refLow: null, refHigh: null }),
    );
    expect(payload.content).toContain('肌钙蛋白 肌钙蛋白 达危急值');
    expect(payload.content).not.toContain('参考范围');
    expect(payload.value).toBeNull();
    expect(payload.unit).toBeNull();
  });

  it('仅 refHigh 非空时缺侧补 "-"', () => {
    const payload = buildCriticalAlertPayload(makeInput({ refLow: null, refHigh: '200' }));
    expect(payload.content).toContain('参考范围 - ~ 200');
  });

  it('缺省 patientName 时字段为 undefined', () => {
    const payload = buildCriticalAlertPayload(makeInput({ patientName: undefined }));
    expect(payload.patientName).toBeUndefined();
  });
});

describe('emit - sink 注入与容错', () => {
  it('注入 sink 后危急值告警按 critical:alert 事件透传稳定 id', () => {
    const events: { event: string; payload: unknown }[] = [];
    setCriticalAlertSink((event, payload) => {
      events.push({ event, payload });
    });
    emitCriticalValueAlert(makeInput());
    expect(events).toHaveLength(1);
    expect(events[0]?.event).toBe('critical:alert');
    const payload = events[0]?.payload as Record<string, unknown>;
    expect(payload.id).toBe('alert-001');
    expect(payload.type).toBe('critical-value');
    setCriticalAlertSink(null);
  });

  it('未注入 sink 时静默丢弃，不抛错', () => {
    setCriticalAlertSink(null);
    expect(() => emitCriticalValueAlert(makeInput())).not.toThrow();
  });

  it('sink 抛错时总线静默吞掉，不向上抛出', () => {
    setCriticalAlertSink(() => {
      throw new Error('boom');
    });
    expect(() => emitCriticalValueAlert(makeInput())).not.toThrow();
    setCriticalAlertSink(null);
  });

  it('critical:status 广播携带 id/status/操作人/备注与 ISO 时间戳', () => {
    const events: { event: string; payload: unknown }[] = [];
    setCriticalAlertSink((event, payload) => {
      events.push({ event, payload });
    });
    emitCriticalStatus('alert-001', 'acked', { actedBy: 'dr-chen', note: '已复核' });
    expect(events).toHaveLength(1);
    expect(events[0]?.event).toBe('critical:status');
    const payload = events[0]?.payload as Record<string, unknown>;
    expect(payload.id).toBe('alert-001');
    expect(payload.status).toBe('acked');
    expect(payload.actedBy).toBe('dr-chen');
    expect(payload.note).toBe('已复核');
    expect(typeof payload.at).toBe('string');
    expect(() => new Date(payload.at as string).toISOString()).not.toThrow();
    setCriticalAlertSink(null);
  });

  it('status 广播缺省 extra 时 actedBy/note 为 null', () => {
    const events: { event: string; payload: unknown }[] = [];
    setCriticalAlertSink((event, payload) => {
      events.push({ event, payload });
    });
    emitCriticalStatus('alert-002', 'resolved');
    const payload = events[0]?.payload as Record<string, unknown>;
    expect(payload.actedBy).toBeNull();
    expect(payload.note).toBeNull();
    setCriticalAlertSink(null);
  });
});
