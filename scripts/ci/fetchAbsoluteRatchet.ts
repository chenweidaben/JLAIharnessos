/**
 * 健澜科技数智医院智能体
 * Copyright (c) 2026 杭州健澜科技有限公司. All Rights Reserved.
 *
 * `fetchAbsoluteLiterals` 的**单调不增**棘轮（r81/S62 第 8 批 P0-a）。
 *
 * 为什么需要它：第 7 批的台账已经把「统一 API 层被绕过」定量说清了——`web/src` 下有大量页面
 * 用 raw `fetch('/api/v1/…')` 直连，鉴权头 / CSRF / 信封解析 / 401 跳转 / 超时各自重写了一遍
 * （`reports/ci/legacy-prefix-inventory-20261223.json`）。台账本身只是**一次性读数**：
 * 只要没有机器守门，下一批、换个人、换个模型照样能再写一处直连，而且没人会发现总数涨了。
 * 本模块把「只许降不许升」变成每轮 `gate:all` 都会执行的判据。
 *
 * 判据（全部可判定，无「人工判断」口子）：
 *  1) 基线文件必须存在、`schema` 必须是本模块认识的版本、`baseline` 必须是非负整数 —— 缺失/损坏一律判红，
 *     **不许**以「没有基线」冒充「无违规」（那是恒真判据的经典伪装）；
 *  2) `实测 > 基线` → 红（新增直连，必须先把新写的直连迁走或按流程显式申请抬基线——后者本模块**拒绝**）；
 *  3) `实测 < 基线` → 绿，并给出「可下调基线」的提示（不自动改基线：基线变动必须是显式动作，留痕在 git 里）；
 *  4) `实测 === 基线` → 绿。
 *
 * 基线是**单一来源**：只在 `reports/ci/fetch-absolute-baseline.json` 里有一份数值，
 * 代码里不复制常数（单测里有一条反证：模块源码不得出现该数值字面量）。
 * 历史记录 `history` 必须严格递减或持平，出现回抬即判红（防「悄悄把基线改大」把棘轮洗白）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** 基线文件相对仓库根的路径（唯一一份数值来源） */
export const FETCH_ABSOLUTE_BASELINE_PATH = 'reports/ci/fetch-absolute-baseline.json';

/** 本模块认识的基线文件 schema */
export const FETCH_ABSOLUTE_BASELINE_SCHEMA = 'fetch-absolute-ratchet@1';

/** 基线历史条目：每批只许下降（或持平），不许回抬 */
export interface FetchAbsoluteHistoryEntry {
  /** 批次标记，如 `r81/S62 第 7 批` */
  batch: string;
  /** 该批次记录下来的基线值 */
  value: number;
  /** 记录日期（YYYY-MM-DD） */
  at: string;
  /** 变动理由（抬升一律不接受，下降必须写清「迁移了哪些文件」） */
  note: string;
}

export interface FetchAbsoluteBaseline {
  schema: string;
  baseline: number;
  updatedAt: string;
  /** 口径说明：这个数到底数的是什么 */
  scope: string;
  /** 读数出处（可复跑的命令 + 证据文件） */
  evidence: Record<string, string>;
  history: FetchAbsoluteHistoryEntry[];
}

export interface FetchAbsoluteBaselineLoad {
  baseline: FetchAbsoluteBaseline | null;
  problems: string[];
}

export interface FetchAbsoluteRatchetVerdict {
  ok: boolean;
  /** 实测与基线之差（实测 - 基线）：正数=新增，负数=下降，0=持平 */
  delta: number;
  problems: string[];
  /** 非阻断建议（例如「已下降，可下调基线」） */
  advice: string | null;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/** 基线文件的结构校验：字段缺失 / 类型不对一律判红，不做「尽力而为」的宽容解析 */
export function validateFetchAbsoluteBaseline(raw: unknown): string[] {
  const problems: string[] = [];
  if (typeof raw !== 'object' || raw === null) return ['基线文件不是对象'];
  const b = raw as Partial<FetchAbsoluteBaseline>;
  if (b.schema !== FETCH_ABSOLUTE_BASELINE_SCHEMA) {
    problems.push(`schema 不是 ${FETCH_ABSOLUTE_BASELINE_SCHEMA}（实际 ${String(b.schema)}）`);
  }
  if (!isNonNegativeInteger(b.baseline)) problems.push(`baseline 必须是非负整数（实际 ${String(b.baseline)}）`);
  if (typeof b.updatedAt !== 'string' || b.updatedAt.length === 0) problems.push('updatedAt 缺失');
  if (typeof b.scope !== 'string' || b.scope.length === 0) problems.push('scope 缺失（口径说明不能空）');
  if (typeof b.evidence !== 'object' || b.evidence === null) problems.push('evidence 缺失（读数出处必须可复跑）');
  if (!Array.isArray(b.history) || b.history.length === 0) {
    problems.push('history 缺失或为空（基线必须留痕，不许凭空给一个数）');
  } else {
    let prev = Number.POSITIVE_INFINITY;
    for (const [i, entry] of b.history.entries()) {
      if (typeof entry !== 'object' || entry === null) {
        problems.push(`history[${i}] 不是对象`);
        continue;
      }
      if (!isNonNegativeInteger(entry.value)) problems.push(`history[${i}].value 不是非负整数`);
      if (typeof entry.batch !== 'string' || entry.batch.length === 0) problems.push(`history[${i}].batch 缺失`);
      if (typeof entry.at !== 'string' || entry.at.length === 0) problems.push(`history[${i}].at 缺失`);
      if (typeof entry.note !== 'string' || entry.note.length === 0) {
        problems.push(`history[${i}].note 缺失（下降必须写清迁移了什么）`);
      }
      if (isNonNegativeInteger(entry.value)) {
        if (entry.value > prev) problems.push(`history[${i}].value 回抬（${prev} → ${entry.value}）：棘轮只许降不许升`);
        prev = entry.value;
      }
    }
    const last = b.history[b.history.length - 1];
    if (last && isNonNegativeInteger(last.value) && isNonNegativeInteger(b.baseline) && last.value !== b.baseline) {
      problems.push(`baseline(${b.baseline}) 与 history 末条(${last.value}) 不一致（两处数值必须同源）`);
    }
  }
  return problems;
}

/** 读取基线（路径固定，只读仓库内文件） */
export function loadFetchAbsoluteBaseline(repoRoot: string): FetchAbsoluteBaselineLoad {
  const path = join(repoRoot, FETCH_ABSOLUTE_BASELINE_PATH);
  if (!existsSync(path)) {
    return { baseline: null, problems: [`基线文件不存在：${FETCH_ABSOLUTE_BASELINE_PATH}（缺失不等于零违规）`] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch (err) {
    return { baseline: null, problems: [`基线文件不是合法 JSON：${err instanceof Error ? err.message : String(err)}`] };
  }
  const problems = validateFetchAbsoluteBaseline(parsed);
  if (problems.length > 0) return { baseline: null, problems: problems.map((p) => `${FETCH_ABSOLUTE_BASELINE_PATH}：${p}`) };
  return { baseline: parsed as FetchAbsoluteBaseline, problems: [] };
}

/**
 * 棘轮判定（纯函数）：只吃「实测值 + 已加载基线」，不读文件、不写文件。
 * `baseline === null`（缺失或损坏）时一律判红，并把加载期的 problems 透传出去。
 */
export function evaluateFetchAbsoluteRatchet(
  measured: number,
  baseline: FetchAbsoluteBaseline | null,
  loadProblems: readonly string[] = [],
): FetchAbsoluteRatchetVerdict {
  if (!isNonNegativeInteger(measured)) {
    return { ok: false, delta: 0, problems: [`实测值不是非负整数（${String(measured)}）：判据本身失效，判红`], advice: null };
  }
  if (baseline === null) {
    return {
      ok: false,
      delta: 0,
      problems: [...loadProblems, '基线不可用：不许把「没有基线」当成「没有新增直连」'],
      advice: null,
    };
  }
  const delta = measured - baseline.baseline;
  if (delta > 0) {
    return {
      ok: false,
      delta,
      problems: [
        `fetch 直连字面量 ${measured} > 基线 ${baseline.baseline}（新增 ${delta} 处）——棘轮只许降不许升：` +
          '把新增的直连迁到 `@/api/client`，或走显式流程（本模块不接受抬基线）',
      ],
      advice: null,
    };
  }
  if (delta < 0) {
    return {
      ok: true,
      delta,
      problems: [],
      advice: `已下降 ${-delta} 处（基线 ${baseline.baseline} → 实测 ${measured}）：请在下一次收口时把基线显式下调到 ${measured}（不自动改，变动要留在 git 里）`,
    };
  }
  return { ok: true, delta, problems: [], advice: null };
}

/**
 * 基线下调计算（给收口流程用，本模块不落盘）：返回新的基线对象，或拒绝理由。
 * 规则：只接受 `measured <= 当前基线`；持平按无变化处理（仍返回对象，便于统一入口）。
 */
export function planFetchAbsoluteBaselineUpdate(
  current: FetchAbsoluteBaseline,
  measured: number,
  entry: Omit<FetchAbsoluteHistoryEntry, 'value'>,
): { ok: boolean; next?: FetchAbsoluteBaseline; problems: string[] } {
  if (!isNonNegativeInteger(measured)) return { ok: false, problems: [`实测值非法：${String(measured)}`] };
  if (measured > current.baseline) {
    return { ok: false, problems: [`拒绝抬基线：实测 ${measured} > 当前基线 ${current.baseline}（棘轮只许降不许升）`] };
  }
  const last = current.history[current.history.length - 1];
  if (last && measured > last.value) {
    return { ok: false, problems: [`history 末条 ${last.value} 已高于实测 ${measured}：疑似回抬，拒绝`] };
  }
  return {
    ok: true,
    problems: [],
    next: {
      ...current,
      baseline: measured,
      updatedAt: new Date().toISOString(),
      history: [...current.history, { ...entry, value: measured }],
    },
  };
}
