/**
 * 健澜科技 jlmedaios - S43-C1 切换闸决策层纯函数单测
 *
 * 只测纯函数本身（不连网、不连库、不读环境变量）：决策、逐项 reason、fail-closed、纯函数性。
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
} from '../../src/bff/agents/healthProfileSwitchPlan.js';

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

describe('S43-C1 切换闸决策层（纯函数）', () => {
  it('六项齐备 + 配置可用 → allow，且逐项 ok、networkUsed=false', () => {
    const plan = planHealthProfileSwitch(base());
    expect(plan.decision).toBe('allow');
    expect(plan.blockingReason).toBeNull();
    expect(plan.allItemsOk).toBe(true);
    expect(plan.items).toHaveLength(SWITCH_PLAN_ITEM_IDS.length);
    expect(plan.items.map((item) => item.id)).toEqual([...SWITCH_PLAN_ITEM_IDS]);
    expect(plan.items.every((item) => item.ok)).toBe(true);
    expect(plan.networkUsed).toBe(false);
  });

  it('目标即当前 → noop（不再重复切）', () => {
    const plan = planHealthProfileSwitch(base({ target: 'memory', fhir: undefined }));
    expect(plan.decision).toBe('noop');
    expect(plan.blockingReason).toBeNull();
    expect(plan.networkUsed).toBe(false);
  });

  it('逐项缺失即 fail-closed，且 blockingReason 指向第一处缺口', () => {
    const cases: Array<[string, SwitchPlanInput, string]> = [
      [
        '构造期未取证',
        base({ evidence: { ...base().evidence, constructFailClosedProven: false } }),
        'EVIDENCE_MISSING',
      ],
      ['只读未证明', base({ evidence: { ...base().evidence, readOnlyDualProofProven: false } }), 'EVIDENCE_MISSING'],
      ['回滚未演练', base({ evidence: { ...base().evidence, rollbackToMemoryProven: false } }), 'ROLLBACK_UNPROVEN'],
      ['未分类状态', base({ evidence: { ...base().evidence, unclassifiedStatuses: [418] } }), 'STATUS_UNCLASSIFIED'],
      [
        '状态集不全',
        base({ evidence: { ...base().evidence, classifiedStatuses: [200, 404] } }),
        'STATUS_SET_INCOMPLETE',
      ],
      ['探针为空', base({ evidence: { ...base().evidence, loopbackProbeHosts: [] } }), 'PROBE_HOST_EMPTY'],
      [
        '探针非回环',
        base({ evidence: { ...base().evidence, loopbackProbeHosts: ['127.0.0.1', 'example.org'] } }),
        'PROBE_NON_LOOPBACK',
      ],
    ];
    for (const [name, input, reason] of cases) {
      const plan = planHealthProfileSwitch(input);
      expect(plan.decision).toBe('block');
      expect(plan.blockingReason).toBe(reason as (typeof SWITCH_PLAN_REASON_CODES)[number]);
      expect(plan.allItemsOk).toBe(false);
      expect(plan.networkUsed).toBe(false);
      // 失败时 items 仍完整（值班表能逐项看到哪项红）
      expect(plan.items).toHaveLength(SWITCH_PLAN_ITEM_IDS.length);
      expect(name.length).toBeGreaterThan(0);
    }
  });

  it('上限越界四类码各自独立（不合并成一条含糊原因）', () => {
    const cases: Array<[SwitchPlanInput, string]> = [
      [base({ limits: { ...base().limits, timeoutMs: 30001 } }), 'LIMIT_TIMEOUT_OUT_OF_RANGE'],
      [base({ limits: { ...base().limits, timeoutMs: 0 } }), 'LIMIT_TIMEOUT_OUT_OF_RANGE'],
      [base({ limits: { ...base().limits, maxRows: 0 } }), 'LIMIT_MAX_ROWS_INVALID'],
      [base({ limits: { ...base().limits, maxBodyBytes: 8 * 1024 * 1024 + 1 } }), 'LIMIT_BODY_BYTES_OUT_OF_RANGE'],
      [base({ limits: { ...base().limits, paginationHops: 4 } }), 'LIMIT_PAGINATION_HOPS_OUT_OF_RANGE'],
    ];
    for (const [input, reason] of cases) {
      const plan = planHealthProfileSwitch(input);
      expect(plan.decision).toBe('block');
      expect(plan.blockingReason).toBe(reason as (typeof SWITCH_PLAN_REASON_CODES)[number]);
      expect(plan.items.find((item) => item.id === 'read-limits-bounded')?.reason).toBe(
        reason as (typeof SWITCH_PLAN_REASON_CODES)[number],
      );
    }
  });

  it('目标种类未知 / 当前源未知 → fail-closed（不猜）', () => {
    const unknownTarget = planHealthProfileSwitch(base({ target: 'postgres' }));
    expect(unknownTarget.decision).toBe('block');
    expect(unknownTarget.blockingReason).toBe('PLAN_TARGET_KIND_UNKNOWN');

    const unknownCurrent = planHealthProfileSwitch(base({ current: 'unknown' }));
    expect(unknownCurrent.decision).toBe('block');
    expect(unknownCurrent.blockingReason).toBe('EVIDENCE_MISSING');
  });

  it('证据时效：缺失时刻 / 非法格式 / 未来时刻 / 超过 24h 全阻断', () => {
    const missing = planHealthProfileSwitch(base({ evidence: { ...base().evidence, evidenceAt: null } }));
    expect(missing.decision).toBe('block');
    expect(missing.blockingReason).toBe('EVIDENCE_TIMESTAMP_MISSING');

    const malformed = planHealthProfileSwitch(base({ evidence: { ...base().evidence, evidenceAt: '2026-12-15 04:30' } }));
    expect(malformed.decision).toBe('block');
    expect(malformed.blockingReason).toBe('EVIDENCE_TIMESTAMP_MISSING');

    const future = planHealthProfileSwitch(base({ evidence: { ...base().evidence, evidenceAt: '2026-12-15T06:00:00.000Z' } }));
    expect(future.decision).toBe('block');
    expect(future.blockingReason).toBe('EVIDENCE_IN_FUTURE');

    const stale = planHealthProfileSwitch(base({ evidence: { ...base().evidence, evidenceAt: '2026-12-14T04:00:00.000Z' } }));
    expect(stale.decision).toBe('block');
    expect(stale.blockingReason).toBe('EVIDENCE_STALE');
    expect(SWITCH_PLAN_EVIDENCE_MAX_AGE_MS).toBe(24 * 60 * 60 * 1000);
  });

  it('无基准时刻（now=null）不做时效判断，但其余六项仍须齐备', () => {
    const plan = planHealthProfileSwitch(base({ now: null }));
    expect(plan.decision).toBe('allow');
    expect(plan.networkUsed).toBe(false);
  });

  it('FHIR 目标配置：baseUrl 非法 / 明文非回环 / 带 userinfo / 带 query / 令牌缺失', () => {
    const cases: Array<[SwitchPlanInput, string]> = [
      [base({ fhir: { baseUrl: null, tokenPresent: true } }), 'FHIR_BASE_URL_INVALID'],
      [base({ fhir: { baseUrl: 'http://fhir.example.org/r4', tokenPresent: true } }), 'FHIR_BASE_URL_INVALID'],
      [base({ fhir: { baseUrl: 'https://user:pass@fhir.example.org/r4', tokenPresent: true } }), 'FHIR_BASE_URL_INVALID'],
      [base({ fhir: { baseUrl: 'https://fhir.example.org/r4?x=1', tokenPresent: true } }), 'FHIR_BASE_URL_INVALID'],
      [base({ fhir: { baseUrl: 'https://fhir.example.org/r4', tokenPresent: false } }), 'FHIR_TOKEN_MISSING'],
    ];
    for (const [input, reason] of cases) {
      const plan = planHealthProfileSwitch(input);
      expect(plan.decision).toBe('block');
      expect(plan.blockingReason).toBe(reason as (typeof SWITCH_PLAN_REASON_CODES)[number]);
    }
    // 回环 http 是允许的（本地演练场景）
    const loopbackHttp = planHealthProfileSwitch(
      base({ fhir: { baseUrl: 'http://127.0.0.1:8080/r4', tokenPresent: true } }),
    );
    expect(loopbackHttp.decision).toBe('allow');
  });

  it('纯函数性：同输入两次调用逐字相等；不同输入互不影响', () => {
    const a = JSON.stringify(planHealthProfileSwitch(base()));
    const b = JSON.stringify(planHealthProfileSwitch(base()));
    expect(a).toBe(b);

    const blocked = planHealthProfileSwitch(base({ evidence: { ...base().evidence, rollbackToMemoryProven: false } }));
    const allowed = planHealthProfileSwitch(base());
    expect(blocked.decision).toBe('block');
    expect(allowed.decision).toBe('allow');
  });
});
