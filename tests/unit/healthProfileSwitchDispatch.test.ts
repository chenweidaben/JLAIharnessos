/**
 * 健澜科技 jlmedaios - S44-C1 切换执行器（纯函数状态机）单测
 *
 * 只测纯函数本身：计划未 PASS 拒执行、缺省 dry-run 不改状态、幂等重放、单向可回滚、
 * 端点非回环拒执行、状态损坏 fail-closed、纯函数性。不连网、不连库、不读环境变量。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, it } from 'bun:test';

import {
  dispatchHealthProfileSwitch,
  SWITCH_DISPATCH_INITIAL_STATE,
  SWITCH_DISPATCH_MODE_DEFAULT,
  SWITCH_DISPATCH_PHASES,
  SWITCH_DISPATCH_RESULT_CODES,
  SWITCH_DISPATCH_STEP_ACTIONS,
  SWITCH_DISPATCH_TARGETS,
  type SwitchDispatchInput,
  type SwitchDispatchState,
} from '../../src/bff/agents/healthProfileSwitchDispatch';
import {
  planHealthProfileSwitch,
  SWITCH_PLAN_ITEM_IDS,
  SWITCH_PLAN_LOOPBACK_HOSTS,
  SWITCH_PLAN_REQUIRED_STATUSES,
  type SwitchPlanInput,
} from '../../src/bff/agents/healthProfileSwitchPlan';

const NOW = '2026-12-15T06:00:00.000Z';
const FRESH = '2026-12-15T05:30:00.000Z';

function planInput(overrides: Partial<SwitchPlanInput> = {}): SwitchPlanInput {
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

function dispatchInput(overrides: Partial<SwitchDispatchInput> = {}): SwitchDispatchInput {
  return {
    plan: planHealthProfileSwitch(planInput()),
    target: 'fhir-gateway',
    state: SWITCH_DISPATCH_INITIAL_STATE,
    mode: 'apply',
    attemptId: 'attempt-1',
    endpointHosts: [...SWITCH_PLAN_LOOPBACK_HOSTS],
    ...overrides,
  };
}

const DISPATCHED: SwitchDispatchState = { phase: 'dispatched', appliedTarget: 'fhir-gateway', attemptId: 'attempt-1' };

describe('S44-C1 切换执行器（纯函数状态机）', () => {
  it('默认模式是 dry-run：不传 mode 时不改状态，但给出完整步骤', () => {
    expect(SWITCH_DISPATCH_MODE_DEFAULT).toBe('dry-run');
    const input = dispatchInput({ mode: undefined });
    const result = dispatchHealthProfileSwitch(input);
    expect(result.outcome).toBe('dry-run');
    expect(result.reason).toBe('DISPATCH_DRY_RUN');
    expect(result.state).toEqual(SWITCH_DISPATCH_INITIAL_STATE);
    expect(result.steps.map((s) => s.action)).toEqual([
      'validate-plan',
      'assert-loopback',
      'arm',
      'assemble',
      'verify-read',
    ]);
    expect(result.networkUsed).toBe(false);

    // 同输入再来一次：状态仍未推进（dry-run 不可累积副作用）
    const again = dispatchHealthProfileSwitch(input);
    expect(again.state).toEqual(SWITCH_DISPATCH_INITIAL_STATE);
  });

  it('计划为 block 即拒执行：无 assemble 步骤，状态不变', () => {
    const blocked = planHealthProfileSwitch(
      planInput({ evidence: { ...planInput().evidence, rollbackToMemoryProven: false } }),
    );
    expect(blocked.decision).toBe('block');
    const result = dispatchHealthProfileSwitch(dispatchInput({ plan: blocked }));
    expect(result.outcome).toBe('refused');
    expect(result.reason).toBe('DISPATCH_BLOCKED_BY_PLAN');
    expect(result.state).toEqual(SWITCH_DISPATCH_INITIAL_STATE);
    expect(result.steps.map((s) => s.action)).toEqual(['validate-plan']);
    expect(result.networkUsed).toBe(false);
  });

  it('apply 推进到 dispatched，且步骤里含装配目标源', () => {
    const result = dispatchHealthProfileSwitch(dispatchInput());
    expect(result.outcome).toBe('applied');
    expect(result.reason).toBe('DISPATCH_APPLIED');
    expect(result.state).toEqual({ phase: 'dispatched', appliedTarget: 'fhir-gateway', attemptId: 'attempt-1' });
    const assemble = result.steps.find((s) => s.action === 'assemble');
    expect(assemble?.target).toBe('fhir-gateway');
    for (const s of result.steps) {
      expect(SWITCH_DISPATCH_STEP_ACTIONS).toContain(s.action);
    }
  });

  it('幂等：同 attemptId 在 dispatched 重放 → replayed，零步骤、状态不变', () => {
    const result = dispatchHealthProfileSwitch(
      dispatchInput({ state: DISPATCHED, attemptId: 'attempt-1' }),
    );
    expect(result.outcome).toBe('replayed');
    expect(result.reason).toBe('DISPATCH_REPLAYED');
    expect(result.steps).toEqual([]);
    expect(result.state).toEqual(DISPATCHED);
  });

  it('单向可回滚：已装配到别的目标/换 attempt 不得直连改挂，必须先 rollback', () => {
    const otherAttempt = dispatchHealthProfileSwitch(
      dispatchInput({ state: DISPATCHED, attemptId: 'attempt-2' }),
    );
    expect(otherAttempt.outcome).toBe('refused');
    expect(otherAttempt.reason).toBe('DISPATCH_ILLEGAL_TRANSITION');
    expect(otherAttempt.steps).toEqual([]);

    const otherTarget = dispatchHealthProfileSwitch(
      dispatchInput({ state: DISPATCHED, target: 'test-db-readonly', attemptId: 'attempt-3' }),
    );
    expect(otherTarget.reason).toBe('DISPATCH_ILLEGAL_TRANSITION');

    // 回滚后可以再装配（同一次 attempt 不行，必须换新 attempt）
    const rolled = dispatchHealthProfileSwitch(
      dispatchInput({ state: DISPATCHED, mode: 'rollback', attemptId: undefined }),
    );
    expect(rolled.outcome).toBe('rolled-back');
    expect(rolled.state).toEqual({ phase: 'rolled-back', appliedTarget: 'memory', attemptId: null });
    const reapplied = dispatchHealthProfileSwitch(
      dispatchInput({ state: rolled.state, attemptId: 'attempt-4' }),
    );
    expect(reapplied.outcome).toBe('applied');
  });

  it('armed 相位装配不重复 arm；idle/rolled-back 装配含 arm', () => {
    const armed: SwitchDispatchState = { phase: 'armed', appliedTarget: null, attemptId: null };
    const fromArmed = dispatchHealthProfileSwitch(dispatchInput({ state: armed, mode: 'dry-run' }));
    expect(fromArmed.steps.map((s) => s.action)).toEqual(['assert-loopback', 'assemble', 'verify-read']);

    const fromRolledBack: SwitchDispatchState = { phase: 'rolled-back', appliedTarget: 'memory', attemptId: null };
    const steps = dispatchHealthProfileSwitch(dispatchInput({ state: fromRolledBack, mode: 'dry-run' })).steps;
    expect(steps.map((s) => s.action)).toContain('arm');
  });

  it('rollback 幂等：已 rolled-back 再回滚 → replayed；idle 回滚是非法迁移', () => {
    const rolledBack: SwitchDispatchState = { phase: 'rolled-back', appliedTarget: 'memory', attemptId: null };
    const replay = dispatchHealthProfileSwitch(dispatchInput({ state: rolledBack, mode: 'rollback' }));
    expect(replay.outcome).toBe('replayed');
    expect(replay.steps).toEqual([]);

    const idleRollback = dispatchHealthProfileSwitch(
      dispatchInput({ state: SWITCH_DISPATCH_INITIAL_STATE, mode: 'rollback' }),
    );
    expect(idleRollback.outcome).toBe('refused');
    expect(idleRollback.reason).toBe('DISPATCH_ILLEGAL_TRANSITION');
  });

  it('端点非回环或为空 → 拒执行（与决策层探针口径同源）', () => {
    const publicHost = dispatchHealthProfileSwitch(dispatchInput({ endpointHosts: ['127.0.0.1', 'example.org'] }));
    expect(publicHost.outcome).toBe('refused');
    expect(publicHost.reason).toBe('DISPATCH_ENDPOINT_NOT_LOOPBACK');
    expect(publicHost.steps).toEqual([]);

    const empty = dispatchHealthProfileSwitch(dispatchInput({ endpointHosts: [] }));
    expect(empty.outcome).toBe('refused');
    expect(empty.reason).toBe('DISPATCH_ENDPOINT_EMPTY');
  });

  it('目标源未登记 → 拒执行；plan 为 noop → noop 零步骤', () => {
    const unknownTarget = dispatchHealthProfileSwitch(dispatchInput({ target: 'postgres-direct' }));
    expect(unknownTarget.outcome).toBe('refused');
    expect(unknownTarget.reason).toBe('DISPATCH_TARGET_UNKNOWN');

    const noopPlan = planHealthProfileSwitch(planInput({ target: 'memory', fhir: undefined }));
    expect(noopPlan.decision).toBe('noop');
    const noop = dispatchHealthProfileSwitch(
      dispatchInput({ plan: noopPlan, target: 'memory', attemptId: undefined }),
    );
    expect(noop.outcome).toBe('noop');
    expect(noop.steps).toEqual([]);
  });

  it('apply 缺幂等键 → 拒执行（无法证明重放安全）；dry-run 不强制幂等键', () => {
    const missingKey = dispatchHealthProfileSwitch(dispatchInput({ attemptId: null }));
    expect(missingKey.outcome).toBe('refused');
    expect(missingKey.reason).toBe('DISPATCH_ILLEGAL_TRANSITION');

    const dryRunNoKey = dispatchHealthProfileSwitch(dispatchInput({ mode: 'dry-run', attemptId: null }));
    expect(dryRunNoKey.outcome).toBe('dry-run');
  });

  it('状态损坏 fail-closed：dispatched 缺目标/缺 attempt，或 idle 带目标', () => {
    const corruptStates: unknown[] = [
      { phase: 'dispatched', appliedTarget: null, attemptId: 'attempt-1' },
      { phase: 'dispatched', appliedTarget: 'fhir-gateway', attemptId: null },
      { phase: 'idle', appliedTarget: 'memory', attemptId: null },
      { phase: 'armed', appliedTarget: 'memory', attemptId: null },
      { phase: 'nope', appliedTarget: null, attemptId: null },
    ];
    for (const state of corruptStates) {
      const result = dispatchHealthProfileSwitch(
        dispatchInput({ state: state as SwitchDispatchState }),
      );
      expect(result.outcome).toBe('refused');
      expect(result.reason).toBe('DISPATCH_STATE_CORRUPT');
      expect(result.state).toEqual(SWITCH_DISPATCH_INITIAL_STATE);
    }
  });

  it('纯函数性与枚举完整性：同输入逐字相等；相位/结果码/目标集稳定', () => {
    const a = JSON.stringify(dispatchHealthProfileSwitch(dispatchInput()));
    const b = JSON.stringify(dispatchHealthProfileSwitch(dispatchInput()));
    expect(a).toBe(b);

    expect(SWITCH_DISPATCH_PHASES).toEqual(['idle', 'armed', 'dispatched', 'rolled-back']);
    expect(SWITCH_DISPATCH_TARGETS).toEqual(['memory', 'test-db-readonly', 'fhir-gateway']);
    expect(SWITCH_DISPATCH_RESULT_CODES).toHaveLength(11);
    // 决策层六项 id 未被执行器改写（执行器只消费结论）
    expect(SWITCH_PLAN_ITEM_IDS).toHaveLength(6);
  });
});
