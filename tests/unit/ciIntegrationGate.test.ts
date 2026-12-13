/**
 * CI 集成作业硬化棘轮（S17-C3）
 *
 * 只读解析 `.github/workflows/ci.yml` 并断言结构约束，防止以下回退：
 *  - 集成作业缺少「测试库预检」独立 step，或预检被排到 bun test 之后（等于没拦）；
 *  - 预检 step 指向真实主库 / 缺少显式测试库 URL（会与 _guard 口径分裂）；
 *  - 作业缺少 timeout-minutes（挂死会白占 runner）；
 *  - 集成作业缺少作业级并发组（两个 run 抢同一个测试库互相污染）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'bun:test';
import { parse } from 'yaml';

import { checkCiGateSteps, GATE_STEPS } from '../../scripts/ci/ciWorkflowPolicy.js';

interface CiStep {
  name?: string;
  run?: string;
  env?: Record<string, string>;
  uses?: string;
}

interface CiJob {
  name?: string;
  'runs-on'?: string;
  'timeout-minutes'?: number;
  concurrency?: { group?: string; 'cancel-in-progress'?: boolean };
  needs?: string | string[];
  steps?: CiStep[];
}

interface CiWorkflow {
  on?: unknown;
  concurrency?: { group?: string; 'cancel-in-progress'?: boolean };
  jobs?: Record<string, CiJob>;
}

const REPO_ROOT = join(import.meta.dir, '..', '..');
const CI_PATH = join(REPO_ROOT, '.github', 'workflows', 'ci.yml');

function loadCi(): { text: string; doc: CiWorkflow } {
  const text = readFileSync(CI_PATH, 'utf8');
  const doc = parse(text) as CiWorkflow;
  return { text, doc };
}

function stepsOf(job: CiJob | undefined): CiStep[] {
  return job?.steps ?? [];
}

/** 找到第一个 run 命中给定正则的步骤下标（找不到返回 -1） */
function indexOfStep(steps: CiStep[], pattern: RegExp): number {
  return steps.findIndex((step) => typeof step.run === 'string' && pattern.test(step.run));
}

describe('CI 集成作业硬化（S17-C3）', () => {
  it('工作流级并发：同一分支新推送取消旧流水线', () => {
    const { doc } = loadCi();
    expect(doc.concurrency?.group).toBe('ci-${{ github.ref }}');
    expect(doc.concurrency?.['cancel-in-progress']).toBe(true);
  });

  it('集成作业：预检 step 必须存在且严格排在 bun test 之前', () => {
    const { doc } = loadCi();
    const job = doc.jobs?.['integration-test'];
    const steps = stepsOf(job);

    const preflight = indexOfStep(steps, /scripts\/ci\/check-test-db\.ts/);
    const runTests = indexOfStep(steps, /bun run test:integration/);

    expect(preflight).toBeGreaterThanOrEqual(0);
    expect(runTests).toBeGreaterThanOrEqual(0);
    // 预检必须在跑测试之前：否则失败也已经开始 bun test，拦不住
    expect(preflight).toBeLessThan(runTests);
  });

  it('预检 step：显式测试库 URL（jl_ci_it），绝不指向 jlmedaios，且只读', () => {
    const { doc } = loadCi();
    const steps = stepsOf(doc.jobs?.['integration-test']);
    const step = steps.find((s) => /scripts\/ci\/check-test-db\.ts/.test(s.run ?? ''));

    expect(step).toBeDefined();
    expect(step?.env?.TEST_DATABASE_URL).toContain('/jl_ci_it');
    expect(step?.env?.TEST_DATABASE_URL).not.toContain('/jlmedaios');
    expect(step?.env?.PGSSLMODE).toBe('disable');
    // 预检不得夹带写库/建表语句（DDL/DML 一律禁止）
    expect(step?.run ?? '').not.toMatch(/CREATE\s+(TABLE|VIEW|DATABASE)|INSERT\s+INTO|DELETE\s+FROM|ALTER\s+TABLE/);
  });

  it('集成作业：作业级并发组排队而非取消，避免两个 run 抢同一个测试库', () => {
    const { doc } = loadCi();
    const job = doc.jobs?.['integration-test'];
    expect(job?.concurrency?.group).toBe('ci-integration-${{ github.ref }}');
    expect(job?.concurrency?.['cancel-in-progress']).toBe(false);
  });

  it('全部作业都有正整数 timeout-minutes（挂死不吃满 runner 上限）', () => {
    const { doc } = loadCi();
    const jobs = doc.jobs ?? {};
    const names = Object.keys(jobs);
    expect(names.length).toBeGreaterThanOrEqual(8);
    for (const name of names) {
      const minutes = jobs[name]?.['timeout-minutes'];
      expect(minutes, `作业 ${name} 缺少 timeout-minutes`).toBeTypeOf('number');
      expect(minutes ?? 0).toBeGreaterThan(0);
    }
  });

  it('集成作业仍需 typecheck 作为前置，且通知作业覆盖集成结果', () => {
    const { doc } = loadCi();
    const integration = doc.jobs?.['integration-test'];
    const needs = integration?.needs;
    const list = Array.isArray(needs) ? needs : needs === undefined ? [] : [needs];
    expect(list).toContain('typecheck');

    const notifyNeeds = doc.jobs?.notify?.needs;
    const notifyList = Array.isArray(notifyNeeds) ? notifyNeeds : notifyNeeds === undefined ? [] : [notifyNeeds];
    expect(notifyList).toContain('integration-test');
  });

  it('预检失败即中止：结构规则与旁路扫描共用同一份 ciWorkflowPolicy（S20-C3）', () => {
    const result = checkCiGateSteps(REPO_ROOT);
    expect(result.problems).toEqual([]);
    expect(result.ok).toBe(true);

    const preflight = result.positions.find((p) => p.rule.run.includes('scripts/ci/check-test-db.ts'));
    expect(preflight).toBeDefined();
    expect(preflight?.rule.job).toBe('integration-test');
    // 预检必须排在 bun run test:integration 之前，且依赖链在它前面
    expect(preflight?.precedeIndexes.length).toBe(1);
    expect(preflight?.precedeIndexes[0]).toBeGreaterThan(preflight?.index ?? -1);

    // 所有登记的前置门禁 step 都不得缺少位置约束
    for (const rule of GATE_STEPS) {
      expect(rule.mustPrecede.length, `gate step ${rule.name} 缺少 mustPrecede`).toBeGreaterThan(0);
    }

    // 反向断言：预检 step 的 run 不得夹带 `|| true` / `continue-on-error`（失败必须中止）
    const { doc } = loadCi();
    const step = (doc.jobs?.['integration-test']?.steps ?? []).find((s) =>
      /scripts\/ci\/check-test-db\.ts/.test(s.run ?? ''),
    );
    expect(step?.run ?? '').not.toContain('|| true');
    expect((step as { 'continue-on-error'?: unknown } | undefined)?.['continue-on-error']).toBeUndefined();
    expect((step as { if?: unknown } | undefined)?.if).toBeUndefined();
  });
});
