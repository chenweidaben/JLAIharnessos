/**
 * 健澜科技 jlmedaios - S44-C1 切换闸值班分流（triage）纯函数单测
 *
 * 只测纯函数本身（不连网、不连库、不读环境变量）：reason 全覆盖、分工/SLA、配置类补挂、去重、纯函数性。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, it } from 'bun:test';

import {
  planHealthProfileSwitch,
  SWITCH_PLAN_EVIDENCE_MAX_AGE_MS,
  SWITCH_PLAN_ITEM_IDS,
  SWITCH_PLAN_LOOPBACK_HOSTS,
  SWITCH_PLAN_REASON_CODES,
  SWITCH_PLAN_REQUIRED_STATUSES,
  type SwitchPlanInput,
  type SwitchPlanItemId,
  type SwitchPlanReasonCode,
} from '../../src/bff/agents/healthProfileSwitchPlan.js';
import {
  dispatchAssignmentFor,
  dispatchSwitchPlan,
  SWITCH_DISPATCH_OWNERS,
  SWITCH_DISPATCH_SLAS,
  type SwitchDispatchOwner,
  type SwitchDispatchSla,
} from '../../src/bff/agents/healthProfileSwitchTriage.js';

const NOW = '2026-12-15T05:00:00.000Z';
const FRESH = '2026-12-15T04:30:00.000Z';

function base(overrides: Partial<SwitchPlanInput> = {}): SwitchPlanInput {
  return {
    current: 'memory',
    target: 'fhir-gateway',
    now: NOW,
    limits: { timeoutMs: 20000, maxRows: 200, maxBodyBytes: 8 * 1024 * 1024, paginationHops: 3 },
    fhir: { baseUrl: 'https://fhir.example.org/r4', tokenPresent: true },
    evidence: {
      constructFailClosedProven: true,
      readOnlyDualProofProven: true,
      loopbackProbeHosts: [...SWITCH_PLAN_LOOPBACK_HOSTS],
      classifiedStatuses: [...SWITCH_PLAN_REQUIRED_STATUSES],
      unclassifiedStatuses: [],
      rollbackToMemoryProven: true,
      evidenceAt: FRESH,
    },
    ...overrides,
  };
}

describe('S44-C1 切换闸值班分流映射（纯函数）', () => {
  it('全覆盖：每个阻断码都有固定 owner / SLA / 动作；ALLOW / NOOP 为非阻断', () => {
    const blockingCodes = SWITCH_PLAN_REASON_CODES.filter(
      (code) => code !== 'PLAN_ALLOW' && code !== 'PLAN_NOOP',
    );
    for (const code of blockingCodes) {
      const assignment = dispatchAssignmentFor(code);
      expect(SWITCH_DISPATCH_OWNERS).toContain(assignment.owner);
      expect(SWITCH_DISPATCH_SLAS).toContain(assignment.sla);
      expect(assignment.action.length).toBeGreaterThan(0);
      expect(assignment.action).not.toContain('token');
    }
    expect(dispatchAssignmentFor('PLAN_ALLOW').action).toBe('');
    expect(dispatchAssignmentFor('PLAN_NOOP').action).toBe('');
  });

  it('allow / noop 不产生分流记录，allResolved=true', () => {
    const allowed = dispatchSwitchPlan(planHealthProfileSwitch(base()));
    expect(allowed.decision).toBe('allow');
    expect(allowed.assignments).toHaveLength(0);
    expect(allowed.allResolved).toBe(true);

    const noop = dispatchSwitchPlan(planHealthProfileSwitch(base({ target: 'memory', fhir: undefined })));
    expect(noop.decision).toBe('noop');
    expect(noop.assignments).toHaveLength(0);
    expect(noop.allResolved).toBe(true);
  });

  it('阻断项按码分流：红线类 P1、当班类 P2，且挂上对应证据条目', () => {
    const cases: Array<[SwitchPlanInput, SwitchPlanReasonCode, SwitchDispatchOwner, SwitchDispatchSla, SwitchPlanItemId]> = [
      // 输入, 期望 reason, 期望 owner, 期望 SLA, 期望 itemId
      [
        base({ evidence: { ...base().evidence, loopbackProbeHosts: ['127.0.0.1', 'example.org'] } }),
        'PROBE_NON_LOOPBACK',
        'security',
        'P1',
        'probe-loopback-only',
      ],
      [
        base({ evidence: { ...base().evidence, rollbackToMemoryProven: false } }),
        'ROLLBACK_UNPROVEN',
        'platform-ops',
        'P1',
        'rollback-one-line',
      ],
      [
        base({ evidence: { ...base().evidence, constructFailClosedProven: false } }),
        'EVIDENCE_MISSING',
        'data-governance',
        'P2',
        'construct-fail-closed',
      ],
      [
        base({ limits: { ...base().limits, timeoutMs: 30001 } }),
        'LIMIT_TIMEOUT_OUT_OF_RANGE',
        'platform-ops',
        'P2',
        'read-limits-bounded',
      ],
      [
        base({ evidence: { ...base().evidence, unclassifiedStatuses: [418] } }),
        'STATUS_UNCLASSIFIED',
        'backend-ops',
        'P2',
        'error-classification-complete',
      ],
    ];

    for (const [input, reason, owner, sla, itemId] of cases) {
      const plan = planHealthProfileSwitch(input);
      const dispatch = dispatchSwitchPlan(plan);
      const hit = dispatch.assignments.find((assignment) => assignment.reason === reason);
      expect(hit).toBeDefined();
      expect(hit?.owner).toBe(owner);
      expect(hit?.sla).toBe(sla);
      expect(hit?.itemId).toBe(itemId);
    }
  });

  it('配置类硬阻断（令牌缺失 / 基址非法）不在六项 items 内，分流补挂 itemId=null', () => {
    const tokenMissing = dispatchSwitchPlan(
      planHealthProfileSwitch(base({ fhir: { baseUrl: 'https://fhir.example.org/r4', tokenPresent: false } })),
    );
    expect(tokenMissing.blockingReason).toBe('FHIR_TOKEN_MISSING');
    const tokenAssignment = tokenMissing.assignments.find((a) => a.reason === 'FHIR_TOKEN_MISSING');
    expect(tokenAssignment).toBeDefined();
    expect(tokenAssignment?.itemId).toBeNull();
    expect(tokenAssignment?.owner).toBe('security');
    expect(tokenAssignment?.sla).toBe('P1');

    const baseUrlInvalid = dispatchSwitchPlan(
      planHealthProfileSwitch(base({ fhir: { baseUrl: 'http://fhir.example.org/r4', tokenPresent: true } })),
    );
    expect(baseUrlInvalid.blockingReason).toBe('FHIR_BASE_URL_INVALID');
    const urlAssignment = baseUrlInvalid.assignments.find((a) => a.reason === 'FHIR_BASE_URL_INVALID');
    expect(urlAssignment).toBeDefined();
    expect(urlAssignment?.itemId).toBeNull();
    expect(urlAssignment?.owner).toBe('security');
    expect(urlAssignment?.sla).toBe('P1');
  });

  it('同一 reason 只保留一条（按码去重）', () => {
    const plan = planHealthProfileSwitch(base({ evidence: { ...base().evidence, unclassifiedStatuses: [418] } }));
    const dispatch = dispatchSwitchPlan(plan);
    const reasons = dispatch.assignments.map((a) => a.reason);
    expect(new Set(reasons).size).toBe(reasons.length);
  });

  it('纯函数性：同计划两次调用逐字相等；不触网', () => {
    const plan = planHealthProfileSwitch(base({ evidence: { ...base().evidence, rollbackToMemoryProven: false } }));
    const a = JSON.stringify(dispatchSwitchPlan(plan));
    const b = JSON.stringify(dispatchSwitchPlan(plan));
    expect(a).toBe(b);
    expect(plan.networkUsed).toBe(false);
  });

  it('证据时效常量与决策层一致（24h）', () => {
    expect(SWITCH_PLAN_EVIDENCE_MAX_AGE_MS).toBe(24 * 60 * 60 * 1000);
    expect(SWITCH_PLAN_ITEM_IDS).toHaveLength(6);
  });
});
