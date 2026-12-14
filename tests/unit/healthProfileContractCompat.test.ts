/**
 * S41-C1：画像契约「向后兼容门禁」单测
 *
 * 守护对象：`scripts/ci/healthProfileContractCompat.ts`
 *  - 规则只许加、不许破：新增 surface / 新增键 / 新增参数 / 扩枚举 允许；
 *    删 surface / 删键 / 重排键序 / 改类型 / 收窄枚举 / 改三态语义 一律违规。
 *  - 仓库里的基线 `docs/api/health-profile-contract.baseline.json` 必须逐字等于生成器渲染结果
 *    （否则 `--check` 的第二道字节级锁会红）。
 *
 * 单测只读仓库与自己内存里的快照，不连库、不出网。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import {
  CONTRACT_COMPAT_BASELINE_PATH,
  buildContractSnapshot,
  compareContractSnapshots,
  readBaseline,
  renderContractSnapshotJson,
  type ContractSnapshot,
} from '../../scripts/ci/healthProfileContractCompat';

const REPO_ROOT = resolve(import.meta.dir, '..', '..');

function cloneSnapshot(snapshot: ContractSnapshot): ContractSnapshot {
  return structuredClone(snapshot);
}

function mutated(mutator: (snapshot: ContractSnapshot) => void): ContractSnapshot {
  const next = cloneSnapshot(buildContractSnapshot());
  mutator(next);
  return next;
}

describe('S41-C1 契约向后兼容门禁', () => {
  it('仓库基线自洽：与生成器渲染逐字相等，且与当前代码零不兼容变更', () => {
    const file = join(REPO_ROOT, CONTRACT_COMPAT_BASELINE_PATH);
    const text = readFileSync(file, 'utf8');
    expect(text).toBe(renderContractSnapshotJson(buildContractSnapshot()));

    const baseline = readBaseline(REPO_ROOT);
    expect(baseline).not.toBeNull();
    const current = buildContractSnapshot();
    expect(compareContractSnapshots(baseline as ContractSnapshot, current)).toEqual([]);
  });

  it('基线口径：formatVersion=1、baselineVersion=1、10 个 surface / 15 个枚举 / 19 项语义', () => {
    const snapshot = buildContractSnapshot();
    expect(snapshot.formatVersion).toBe(1);
    expect(snapshot.baselineVersion).toBe(1);
    expect(Object.keys(snapshot.surfaces).length).toBe(10);
    expect(Object.keys(snapshot.enums).length).toBe(15);
    expect(Object.keys(snapshot.semantics).length).toBe(19);
    // 冻结口径：12 键快照与 9 键信封一字不动；/transport 面自 r59 起为 9 键，后续只许加（故用 >=）
    expect(snapshot.surfaces.profileSnapshot.order.length).toBe(12);
    expect(snapshot.surfaces.contractEnvelope.order.length).toBe(9);
    expect(snapshot.surfaces.transportReport.order.length).toBeGreaterThanOrEqual(9);
  });

  it('增键允许：新增键插在任意位置 + 显式声明类型 → 零违规', () => {
    const current = mutated((snapshot) => {
      snapshot.surfaces.profileSnapshot.order.splice(3, 0, 'futureKey');
      snapshot.surfaces.profileSnapshot.types.futureKey = 'string|null';
    });
    expect(compareContractSnapshots(buildContractSnapshot(), current)).toEqual([]);
  });

  it('删键违规：旧键在新代码里消失 → key-removed，且路径指出具体 surface', () => {
    const current = mutated((snapshot) => {
      const order = snapshot.surfaces.profileSnapshot.order;
      order.splice(order.indexOf('redaction'), 1);
      delete snapshot.surfaces.profileSnapshot.types.redaction;
    });
    const problems = compareContractSnapshots(buildContractSnapshot(), current);
    expect(problems.map((p) => p.rule)).toContain('key-removed');
    const removed = problems.find((p) => p.rule === 'key-removed');
    expect(removed?.path).toBe('surfaces.profileSnapshot.keys');
    expect(removed?.oldValue).toBe('redaction');
    expect(removed?.newValue).toBe('缺失');
  });

  it('重排违规：键集合不变但顺序互换 → order-changed（不得用「反正键都在」蒙过）', () => {
    const current = mutated((snapshot) => {
      const order = snapshot.surfaces.profileSnapshot.order;
      const i = order.indexOf('labs');
      const j = order.indexOf('diagnoses');
      const tmp = order[i];
      order[i] = order[j];
      order[j] = tmp;
    });
    const problems = compareContractSnapshots(buildContractSnapshot(), current);
    expect(problems.map((p) => p.rule)).toEqual(['order-changed']);
    expect(problems[0]?.path).toBe('surfaces.profileSnapshot.order');
  });

  it('改类型违规：string → number → type-changed（旧值/新值都要打印）', () => {
    const current = mutated((snapshot) => {
      snapshot.surfaces.profileSnapshot.types.patientRef = 'number';
    });
    const problems = compareContractSnapshots(buildContractSnapshot(), current);
    expect(problems.length).toBe(1);
    expect(problems[0]?.rule).toBe('type-changed');
    expect(problems[0]?.path).toBe('surfaces.profileSnapshot.types.patientRef');
    expect(problems[0]?.oldValue).toBe('string');
    expect(problems[0]?.newValue).toBe('number');
  });

  it('收窄枚举违规：读结果枚举少一个取值 → enum-narrowed', () => {
    const baseline = buildContractSnapshot();
    const dropped = baseline.enums.readOutcomes[0] as string;
    const current = mutated((snapshot) => {
      snapshot.enums.readOutcomes = snapshot.enums.readOutcomes.filter((value) => value !== dropped);
    });
    const problems = compareContractSnapshots(baseline, current);
    expect(problems.map((p) => p.rule)).toContain('enum-narrowed');
    expect(problems.find((p) => p.rule === 'enum-narrowed')?.oldValue).toBe(dropped);
  });

  it('扩枚举允许：新增一个未来取值 → 零违规（只加不破的另一半）', () => {
    const current = mutated((snapshot) => {
      snapshot.enums.readOutcomes = [...snapshot.enums.readOutcomes, 'FUTURE_OUTCOME'];
    });
    expect(compareContractSnapshots(buildContractSnapshot(), current)).toEqual([]);
  });

  it('三态语义变更违规：证据桶空态语义 true → false → semantics-changed', () => {
    const current = mutated((snapshot) => {
      snapshot.semantics.evidenceBucketsNullWhenEmpty = false;
    });
    const problems = compareContractSnapshots(buildContractSnapshot(), current);
    expect(problems.length).toBe(1);
    expect(problems[0]?.rule).toBe('semantics-changed');
    expect(problems[0]?.path).toBe('semantics.evidenceBucketsNullWhenEmpty');
    expect(problems[0]?.oldValue).toBe('true');
    expect(problems[0]?.newValue).toBe('false');
  });

  it('删 surface 违规：整段契约面消失 → surface-removed；新增 surface 允许', () => {
    const removed = mutated((snapshot) => {
      delete (snapshot.surfaces as Record<string, unknown>).transportWindow;
    });
    const removedProblems = compareContractSnapshots(buildContractSnapshot(), removed);
    expect(removedProblems.map((p) => p.rule)).toEqual(['surface-removed']);
    expect(removedProblems[0]?.path).toBe('surfaces.transportWindow');

    const added = mutated((snapshot) => {
      (snapshot.surfaces as Record<string, unknown>).futureSurface = { order: ['k'], types: { k: 'string' } };
    });
    expect(compareContractSnapshots(buildContractSnapshot(), added)).toEqual([]);
  });
});
