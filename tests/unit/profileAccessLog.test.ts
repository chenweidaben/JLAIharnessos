/**
 * S27-C3 画像访问审计口径预留（默认 off、零库写入）
 *
 * 棘轮：
 *  - 开关只认 `on`，其余一律 off（默认关闭，未知取值 fail-safe）；
 *  - 事件只含 patientRef 哈希，绝不出现 patientRef 原文与任何直接标识符；
 *  - 输出单行结构化 JSON，键序即字段契约；
 *  - 模块自身不得触库、不得写 `audit.*`（源码级断言）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  PROFILE_ACCESS_ENDPOINT_SOURCE_PREFIX,
  PROFILE_ACCESS_EVENT_FIELDS,
  PROFILE_ACCESS_LOG_MODES,
  PROFILE_ACCESS_OUTCOMES,
  PROFILE_ACCESS_PATIENT_SCOPE_NOT_APPLICABLE,
  buildProfileAccessEndpointEvent,
  buildProfileAccessEvent,
  emitProfileAccessEvent,
  hashPatientRef,
  isNonPatientScopeEvent,
  renderProfileAccessLine,
  resolveProfileAccessLogMode,
  type ProfileAccessSink,
} from '../../src/bff/agents/profileAccessLog';
import { PROFILE_LABEL_REGISTRY_VERSION } from '../../src/bff/agents/healthProfileLabels';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const MODULE_PATH = join(REPO_ROOT, 'src', 'bff', 'agents', 'profileAccessLog.ts');
const MODULE_SOURCE = readFileSync(MODULE_PATH, 'utf-8');

function sampleEvent() {
  return buildProfileAccessEvent({
    patientRef: 'Patient/p-rich',
    actorId: 'u-doctor-01',
    permissionCode: 'patient_profile:read',
    outcome: 'OK',
    occurredAt: '2026-12-13T11:00:00.000Z',
    asOf: '2026-12-13T11:00:01.000Z',
    source: 'test-db-readonly',
    mappingMode: 'off',
    labelRegistryVersion: PROFILE_LABEL_REGISTRY_VERSION,
  });
}

describe('S27-C3 开关解析：默认 off、未知取值 off', () => {
  it('模式集合只有 off / on', () => {
    expect([...PROFILE_ACCESS_LOG_MODES]).toEqual(['off', 'on']);
  });

  it('未设置 / 空串 / 任意未知值 / true / 1 一律 off', () => {
    expect(resolveProfileAccessLogMode({})).toBe('off');
    expect(resolveProfileAccessLogMode({ MEDMUSE_PROFILE_ACCESS_LOG: '' })).toBe('off');
    expect(resolveProfileAccessLogMode({ MEDMUSE_PROFILE_ACCESS_LOG: 'true' })).toBe('off');
    expect(resolveProfileAccessLogMode({ MEDMUSE_PROFILE_ACCESS_LOG: '1' })).toBe('off');
    expect(resolveProfileAccessLogMode({ MEDMUSE_PROFILE_ACCESS_LOG: 'onf' })).toBe('off');
  });

  it('只有 on（大小写/空白不敏感）才开启', () => {
    expect(resolveProfileAccessLogMode({ MEDMUSE_PROFILE_ACCESS_LOG: 'on' })).toBe('on');
    expect(resolveProfileAccessLogMode({ MEDMUSE_PROFILE_ACCESS_LOG: ' ON ' })).toBe('on');
  });
});

describe('S27-C3 患者引用哈希：确定性且不可反查', () => {
  it('同一引用恒等，不同引用不同，形态 sha256:<64 hex>', () => {
    const a = hashPatientRef('Patient/p1');
    const b = hashPatientRef('Patient/p1');
    const c = hashPatientRef('Patient/p2');
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('哈希结果不含原引用片段', () => {
    expect(hashPatientRef('Patient/p-rich')).not.toContain('p-rich');
    expect(hashPatientRef('张三')).not.toContain('张三');
  });
});

describe('S27-C3 事件字段集与脱敏', () => {
  it('键集合与 PROFILE_ACCESS_EVENT_FIELDS 逐字全等且冻结', () => {
    const event = sampleEvent();
    expect(Object.keys(event)).toEqual([...PROFILE_ACCESS_EVENT_FIELDS]);
    expect(Object.isFrozen(event)).toBe(true);
    expect(event.event).toBe('profile_access');
    expect(event.hashAlgorithm).toBe('sha256');
  });

  it('单行输出不含换行，且可被 JSON.parse 还原', () => {
    const line = renderProfileAccessLine(sampleEvent());
    expect(line.includes('\n')).toBe(false);
    const parsed = JSON.parse(line) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual([...PROFILE_ACCESS_EVENT_FIELDS]);
    expect(parsed.patientRefHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(parsed.outcome).toBe('OK');
    expect(parsed.permissionCode).toBe('patient_profile:read');
    expect(parsed.labelRegistryVersion).toBe(PROFILE_LABEL_REGISTRY_VERSION);
  });

  it('输出里绝不出现直接标识符（原引用 / 姓名 / 电话 / 证件号 / 生日）', () => {
    const line = renderProfileAccessLine(sampleEvent());
    for (const direct of ['Patient/p-rich', 'p-rich', '张三', '13800000000', '330100197701020011', '1977-01-02']) {
      expect(line.includes(direct)).toBe(false);
    }
  });

  it('结果码字典固定，新增码必须同步数组', () => {
    expect([...PROFILE_ACCESS_OUTCOMES]).toEqual(['OK', 'PERMISSION_DENIED', 'BAD_REQUEST', 'INTERNAL_ERROR']);
  });

  it('空引用 / 空权限码 / 未登记结果码 → 抛错（不静默记成匿名访问）', () => {
    expect(() =>
      buildProfileAccessEvent({
        patientRef: '   ',
        actorId: null,
        permissionCode: 'patient_profile:read',
        outcome: 'OK',
        occurredAt: '2026-12-13T11:00:00.000Z',
        asOf: '2026-12-13T11:00:00.000Z',
        source: 'memory',
        mappingMode: 'off',
        labelRegistryVersion: PROFILE_LABEL_REGISTRY_VERSION,
      }),
    ).toThrow(/patientRef/);
    expect(() =>
      buildProfileAccessEvent({
        patientRef: 'Patient/p1',
        actorId: null,
        permissionCode: '  ',
        outcome: 'OK',
        occurredAt: '2026-12-13T11:00:00.000Z',
        asOf: '2026-12-13T11:00:00.000Z',
        source: 'memory',
        mappingMode: 'off',
        labelRegistryVersion: PROFILE_LABEL_REGISTRY_VERSION,
      }),
    ).toThrow(/permissionCode/);
    expect(() => buildProfileAccessEvent({ ...({
      patientRef: 'Patient/p1',
      actorId: null,
      permissionCode: 'patient_profile:read',
      occurredAt: '2026-12-13T11:00:00.000Z',
      asOf: '2026-12-13T11:00:00.000Z',
      source: 'memory',
      mappingMode: 'off',
      labelRegistryVersion: PROFILE_LABEL_REGISTRY_VERSION,
    }), outcome: 'UNKNOWN' as never })).toThrow(/结果码/);
  });
});

describe('S27-C3 开关门：off 时零输出', () => {
  it('off → 不调用 sink 并返回 false；on → 恰好写一行', () => {
    const lines: string[] = [];
    const sink: ProfileAccessSink = { write: (line) => lines.push(line) };
    const event = sampleEvent();

    expect(emitProfileAccessEvent('off', event, sink)).toBe(false);
    expect(lines).toHaveLength(0);

    expect(emitProfileAccessEvent('on', event, sink)).toBe(true);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe(renderProfileAccessLine(event));
  });
});

describe('S35-C2 非患者维度事件：/source 与 /transport 不伪造 patientRef', () => {
  function endpointEvent() {
    return buildProfileAccessEndpointEvent({
      endpointPath: '/api/v1/patient-profile/source',
      actorId: 'u-ops-01',
      permissionCode: 'patient_profile:read',
      outcome: 'OK',
      occurredAt: '2026-12-14T05:10:00.000Z',
      mappingMode: 'off',
      labelRegistryVersion: PROFILE_LABEL_REGISTRY_VERSION,
    });
  }

  it('字段集与患者维度事件逐字相同（一字不改、仍然 11 键且冻结）', () => {
    const event = endpointEvent();
    expect(Object.keys(event)).toEqual([...PROFILE_ACCESS_EVENT_FIELDS]);
    expect(Object.isFrozen(event)).toBe(true);
  });

  it('三个患者字段写显式 not-applicable，source 写 endpoint:<path>，绝不塞假哈希', () => {
    const event = endpointEvent();
    expect(event.patientRefHash).toBe(PROFILE_ACCESS_PATIENT_SCOPE_NOT_APPLICABLE);
    expect(event.hashAlgorithm).toBe(PROFILE_ACCESS_PATIENT_SCOPE_NOT_APPLICABLE);
    expect(event.asOf).toBe(PROFILE_ACCESS_PATIENT_SCOPE_NOT_APPLICABLE);
    expect(event.source).toBe(`${PROFILE_ACCESS_ENDPOINT_SOURCE_PREFIX}/api/v1/patient-profile/source`);
    // 反证：不得伪装成 sha256 哈希（那等于凭空造一个「患者」）
    expect(event.patientRefHash).not.toMatch(/^sha256:/);
    expect(isNonPatientScopeEvent(event)).toBe(true);
  });

  it('患者维度事件不会被误判为非患者维度（hashAlgorithm 仍为 sha256）', () => {
    expect(isNonPatientScopeEvent(sampleEvent())).toBe(false);
    expect(sampleEvent().hashAlgorithm).toBe('sha256');
  });

  it('单行输出键序固定、可解析，且不含任何直接标识符', () => {
    const line = renderProfileAccessLine(endpointEvent());
    expect(line.includes('\n')).toBe(false);
    const parsed = JSON.parse(line) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual([...PROFILE_ACCESS_EVENT_FIELDS]);
    expect(parsed.patientRefHash).toBe('not-applicable');
    expect(parsed.outcome).toBe('OK');
    expect(parsed.permissionCode).toBe('patient_profile:read');
    for (const direct of ['Patient/', 'p-rich', '张三', '13800000000', 'Bearer']) {
      expect(line.includes(direct)).toBe(false);
    }
  });

  it('非法输入一律抛错：路径不以 / 开头 / 带查询串 / 空权限码 / 未登记结果码', () => {
    expect(() =>
      buildProfileAccessEndpointEvent({
        endpointPath: 'api/v1/patient-profile/source',
        actorId: null,
        permissionCode: 'patient_profile:read',
        outcome: 'OK',
        occurredAt: '2026-12-14T05:10:00.000Z',
        mappingMode: 'off',
        labelRegistryVersion: PROFILE_LABEL_REGISTRY_VERSION,
      }),
    ).toThrow(/endpointPath/);
    expect(() =>
      buildProfileAccessEndpointEvent({
        endpointPath: '/api/v1/patient-profile/source?token=leak',
        actorId: null,
        permissionCode: 'patient_profile:read',
        outcome: 'OK',
        occurredAt: '2026-12-14T05:10:00.000Z',
        mappingMode: 'off',
        labelRegistryVersion: PROFILE_LABEL_REGISTRY_VERSION,
      }),
    ).toThrow(/endpointPath/);
    expect(() =>
      buildProfileAccessEndpointEvent({
        endpointPath: '/api/v1/patient-profile/transport',
        actorId: null,
        permissionCode: '  ',
        outcome: 'OK',
        occurredAt: '2026-12-14T05:10:00.000Z',
        mappingMode: 'off',
        labelRegistryVersion: PROFILE_LABEL_REGISTRY_VERSION,
      }),
    ).toThrow(/permissionCode/);
    expect(() =>
      buildProfileAccessEndpointEvent({
        endpointPath: '/api/v1/patient-profile/transport',
        actorId: null,
        permissionCode: 'patient_profile:read',
        outcome: 'UNKNOWN' as never,
        occurredAt: '2026-12-14T05:10:00.000Z',
        mappingMode: 'off',
        labelRegistryVersion: PROFILE_LABEL_REGISTRY_VERSION,
      }),
    ).toThrow(/结果码/);
  });

  it('结果码字典复用既有四码，未新增第五码', () => {
    expect([...PROFILE_ACCESS_OUTCOMES]).toEqual(['OK', 'PERMISSION_DENIED', 'BAD_REQUEST', 'INTERNAL_ERROR']);
  });
});

describe('S27-C3 零库写入（源码级棘轮）', () => {
  it('模块不触库、不写审计表、不发通知', () => {
    expect(MODULE_SOURCE.includes("from 'postgres'")).toBe(false);
    expect(MODULE_SOURCE.includes('audit.audit_logs')).toBe(false);
    expect(/insert\s+into/i.test(MODULE_SOURCE)).toBe(false);
    expect(MODULE_SOURCE.includes('fetch(')).toBe(false);
  });
});
