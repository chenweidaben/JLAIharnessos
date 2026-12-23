/**
 * 健澜科技数智医院智能体
 * Copyright (c) 2026 杭州健澜科技有限公司. All Rights Reserved.
 *
 * `fetchAbsoluteLiterals` 单调不增棘轮的正负单测（r81/S62 第 8 批 P0-a）。
 *
 * 判据必须做到两件事才可信：
 *  ① **会红**：新增一处直连、基线缺失/损坏、history 回抬、两处数值不一致 —— 任一都必须判红；
 *  ② **不恒真**：合规状态（实测等于或低于基线）必须判绿，且不制造假红。
 * 另加两条「防洗白」反证：基线数值不得在代码里复制成常数；现网基线文件本身必须过结构校验。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'bun:test';

import {
  evaluateFetchAbsoluteRatchet,
  FETCH_ABSOLUTE_BASELINE_PATH,
  FETCH_ABSOLUTE_BASELINE_SCHEMA,
  type FetchAbsoluteBaseline,
  loadFetchAbsoluteBaseline,
  planFetchAbsoluteBaselineUpdate,
  validateFetchAbsoluteBaseline,
} from '../../scripts/ci/fetchAbsoluteRatchet';

const REPO_ROOT = join(import.meta.dir, '..', '..');

function baseline(over: Partial<FetchAbsoluteBaseline> = {}): FetchAbsoluteBaseline {
  return {
    schema: FETCH_ABSOLUTE_BASELINE_SCHEMA,
    baseline: 100,
    updatedAt: '2026-12-23T00:00:00.000Z',
    scope: 'web/src 里 raw fetch 直连 /api/v1 的字面量个数',
    evidence: { measuredBy: 'bun run scripts/ci/legacyApiPrefixCodemod.ts --gate' },
    history: [{ batch: 'b', value: 120, at: '2026-12-23', note: '初始' }, { batch: 'b2', value: 100, at: '2026-12-23', note: '迁移后下调' }],
    ...over,
  };
}

describe('棘轮判定：只许降不许升', () => {
  it('负向：实测超过基线 → 红，且报出新增量与「只许降不许升」', () => {
    const v = evaluateFetchAbsoluteRatchet(103, baseline());
    expect(v.ok).toBe(false);
    expect(v.delta).toBe(3);
    expect(v.problems.join('\n')).toContain('只许降不许升');
    expect(v.problems.join('\n')).toContain('103');
  });

  it('正向：实测等于基线 → 绿，无建议', () => {
    const v = evaluateFetchAbsoluteRatchet(100, baseline());
    expect(v.ok).toBe(true);
    expect(v.delta).toBe(0);
    expect(v.advice).toBeNull();
  });

  it('正向：实测低于基线 → 绿，并给出「可下调基线」建议（不自动改）', () => {
    const v = evaluateFetchAbsoluteRatchet(96, baseline());
    expect(v.ok).toBe(true);
    expect(v.delta).toBe(-4);
    expect(v.advice).toContain('96');
  });

  it('负向：基线缺失 → 红（不许把「没有基线」当成零违规）', () => {
    const v = evaluateFetchAbsoluteRatchet(100, null, ['基线文件不存在']);
    expect(v.ok).toBe(false);
    expect(v.problems.join('\n')).toContain('没有基线');
    expect(v.problems.join('\n')).toContain('基线文件不存在');
  });

  it('负向：实测值本身非法（负数 / 小数）→ 红（判据失效也要红，不许 silent pass）', () => {
    expect(evaluateFetchAbsoluteRatchet(-1, baseline()).ok).toBe(false);
    expect(evaluateFetchAbsoluteRatchet(1.5, baseline()).ok).toBe(false);
    expect(evaluateFetchAbsoluteRatchet(Number.NaN, baseline()).ok).toBe(false);
  });
});

describe('基线文件结构校验：损坏即红', () => {
  it('负向：schema 不对 / baseline 负数 / history 为空 全部报出', () => {
    const problems = validateFetchAbsoluteBaseline({
      schema: 'other@1',
      baseline: -3,
      updatedAt: '',
      scope: '',
      evidence: null,
      history: [],
    });
    expect(problems.join('\n')).toContain('schema');
    expect(problems.join('\n')).toContain('baseline 必须是非负整数');
    expect(problems.join('\n')).toContain('updatedAt');
    expect(problems.join('\n')).toContain('scope');
    expect(problems.join('\n')).toContain('evidence');
    expect(problems.join('\n')).toContain('history');
  });

  it('负向：history 回抬（100 → 130）→ 红（防「悄悄把基线改大」洗白棘轮）', () => {
    const problems = validateFetchAbsoluteBaseline(
      baseline({
        baseline: 130,
        history: [
          { batch: 'a', value: 100, at: '2026-12-23', note: '初始' },
          { batch: 'b', value: 130, at: '2026-12-23', note: '偷偷抬高' },
        ],
      }),
    );
    expect(problems.join('\n')).toContain('回抬');
  });

  it('负向：baseline 与 history 末条不一致 → 红（两处数值必须同源）', () => {
    const problems = validateFetchAbsoluteBaseline(baseline({ baseline: 99 }));
    expect(problems.join('\n')).toContain('不一致');
  });

  it('负向：非对象 / 缺 note 的历史条目 → 红', () => {
    expect(validateFetchAbsoluteBaseline(null).join('\n')).toContain('不是对象');
    const missingNote = validateFetchAbsoluteBaseline({
      ...baseline(),
      history: [{ batch: 'a', value: 100, at: '2026-12-23' }],
    });
    expect(missingNote.join('\n')).toContain('note');
  });
});

describe('基线下调计算：拒绝抬升', () => {
  const entry = { batch: 'r81/S62 第 8 批', at: '2026-12-23', note: '首批迁移 31 文件' };

  it('负向：要求抬基线 → 拒绝并说明原因', () => {
    const r = planFetchAbsoluteBaselineUpdate(baseline(), 108, entry);
    expect(r.ok).toBe(false);
    expect(r.problems.join('\n')).toContain('拒绝抬基线');
    expect(r.next).toBeUndefined();
  });

  it('正向：实测低于基线 → 接受，history 追加一条且值等于实测', () => {
    const r = planFetchAbsoluteBaselineUpdate(baseline(), 88, entry);
    expect(r.ok).toBe(true);
    const last = r.next!.history[r.next!.history.length - 1];
    expect(last.value).toBe(88);
    expect(last.batch).toBe('r81/S62 第 8 批');
    expect(r.next!.baseline).toBe(88);
  });

  it('负向：实测值非法（负数）→ 拒绝', () => {
    const r = planFetchAbsoluteBaselineUpdate(baseline(), -1, entry);
    expect(r.ok).toBe(false);
    expect(r.problems.join('\n')).toContain('非法');
  });

  it('负向：追加值高于 history 末条（等于从历史里「抬回去」）→ 拒绝', () => {
    const dirty = baseline({
      baseline: 100,
      history: [
        { batch: 'a', value: 120, at: '2026-12-23', note: '初始' },
        { batch: 'b', value: 95, at: '2026-12-23', note: '下调' },
      ],
    });
    // 98 虽然低于 baseline(100)，但高于 history 末条(95)：追加进去就是一次回抬，必须拒绝
    const r = planFetchAbsoluteBaselineUpdate(dirty, 98, entry);
    expect(r.ok).toBe(false);
    expect(r.problems.join('\n')).toContain('回抬');
  });
});

describe('防洗白反证 + 现网棘轮', () => {
  it('基线数值不得在代码里复制成常数（单一来源只在 JSON 里）', () => {
    const src = readFileSync(join(REPO_ROOT, 'scripts', 'ci', 'fetchAbsoluteRatchet.ts'), 'utf8');
    // 模块源码里不应出现 `= <某个四位数>` 形式的基线常数；数值只能来自 JSON
    expect(/baseline\s*:\s*\d{3,}/.test(src)).toBe(false);
    expect(src).not.toContain('1783');
  });

  it('现网基线文件必须存在且通过结构校验（含 history 单调性）', () => {
    const load = loadFetchAbsoluteBaseline(REPO_ROOT);
    expect(load.problems).toEqual([]);
    expect(load.baseline).not.toBeNull();
    expect(load.baseline!.schema).toBe(FETCH_ABSOLUTE_BASELINE_SCHEMA);
    expect(FETCH_ABSOLUTE_BASELINE_PATH).toBe('reports/ci/fetch-absolute-baseline.json');
    // 基线必须是历史的最后一条（同源）
    const last = load.baseline!.history[load.baseline!.history.length - 1];
    expect(last.value).toBe(load.baseline!.baseline);
  });
});
