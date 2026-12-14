/**
 * 健康画像域 · `asOf` 回溯窗口（S39-C3：纯函数 + 前置组合，**默认完全不启用**）
 *
 * 目的：画像的生成本来按 `asOf` 快照口径算，但数据源（FHIR Bundle / 直连库行集）可能一次给出**跨多年**的条目。
 * 值班想复算「某个时点往前 N 天」的口径时，需要一个可复现、可计数、可在 `buildHealthProfile` **之前**插入的
 * 纯函数过滤层 —— 而不是靠 SQL 的 `WHERE` 或 UI 层的隐藏。
 *
 * 口径（逐字固定，避免「看起来对」）：
 *  - **未给 `lookbackDays`（undefined / null）= 完全不启用**：原 bundle 原样返回，`JSON.stringify` 与既有冻结基线逐字相等；
 *  - 合法区间 `1..3650`；越界（或非数字）→ **回落默认 365 天并记 `adjusted: true`**（不静默，不抛错）；
 *  - `windowStart = asOf - lookbackDays × 86400s`；条目时间 **晚于 `asOf`** → 剔除计 `droppedFuture`；
 *  - 条目时间 **早于 `windowStart`** → 剔除计 `droppedOlder`；
 *  - 没有可解析时间戳的条目 → **保留**并计 `retainedUndated`（不能因为缺时间就把数据丢掉）；
 *  - 计数**显式返回**，不推断、不隐藏（`totalEntries = retainedEntries + droppedFuture + droppedOlder`）。
 *
 * 不改六维结构、不改 `redaction`：过滤只操作 Bundle.entry 数组，`buildHealthProfile` 的输入形状与输出形状都不变。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { buildHealthProfile, type BuildHealthProfileOptions, type HealthProfileSnapshot } from './healthProfile.js';

export const PROFILE_LOOKBACK_MIN_DAYS = 1;
export const PROFILE_LOOKBACK_MAX_DAYS = 3650;
export const PROFILE_LOOKBACK_DEFAULT_DAYS = 365;
const DAY_MS = 86_400_000;

export interface ProfileLookbackOptions {
  /** 回溯基准时点（ISO-8601；与 `buildHealthProfile` 的 `asOf` 同一口径） */
  readonly asOf: string;
  /** 回溯天数；**不传/传 null 表示完全禁用**（输出与未启用逐字一致） */
  readonly lookbackDays?: number | null;
}

export interface ProfileLookbackStats {
  readonly enabled: boolean;
  readonly asOf: string;
  /** 实际生效的天数（禁用时为 null） */
  readonly lookbackDays: number | null;
  /** 窗口起点（禁用时为 null） */
  readonly windowStart: string | null;
  /** 入参越界/非数字而回落默认值时 true（禁用时恒 false） */
  readonly adjusted: boolean;
  readonly totalEntries: number;
  readonly retainedEntries: number;
  /** 时间晚于 `asOf` 被剔除的条数 */
  readonly droppedFuture: number;
  /** 时间早于 `windowStart` 被剔除的条数 */
  readonly droppedOlder: number;
  /** 无可解析时间戳、**保留**的条数 */
  readonly retainedUndated: number;
}

export interface ProfileLookbackResult<T> {
  readonly bundle: T;
  readonly stats: ProfileLookbackStats;
}

export interface BuildProfileWithLookbackOptions extends BuildHealthProfileOptions {
  readonly lookbackDays?: number | null;
}

export interface ProfileWithLookbackResult {
  readonly snapshot: HealthProfileSnapshot;
  readonly stats: ProfileLookbackStats;
}

/** 入参归一：越界/非数字 → 默认 365 并标记 adjusted（禁用判定在调用方做） */
export function clampLookbackDays(input: unknown): { days: number; adjusted: boolean } {
  if (typeof input !== 'number' || !Number.isFinite(input) || !Number.isInteger(input)) {
    return { days: PROFILE_LOOKBACK_DEFAULT_DAYS, adjusted: true };
  }
  if (input < PROFILE_LOOKBACK_MIN_DAYS || input > PROFILE_LOOKBACK_MAX_DAYS) {
    return { days: PROFILE_LOOKBACK_DEFAULT_DAYS, adjusted: true };
  }
  return { days: input, adjusted: false };
}

/** 窗口解析结果：`enabled=false` 分支不带任何窗口值（判别式联合，避免调用方做非空断言） */
export type LookbackWindow =
  | { readonly enabled: false; readonly lookbackDays: null; readonly windowStart: null; readonly adjusted: false }
  | { readonly enabled: true; readonly lookbackDays: number; readonly windowStart: string; readonly adjusted: boolean };

/** 由 `asOf` 与天数解析窗口（纯算术，不读系统时钟；`asOf` 非法直接 TypeError，与 `buildHealthProfile` 一致） */
export function resolveLookbackWindow(asOf: string, lookbackDays?: number | null): LookbackWindow {
  const asOfMs = Date.parse(asOf);
  if (Number.isNaN(asOfMs)) throw new TypeError(`lookback asOf 不是合法时间戳：${String(asOf)}`);
  if (lookbackDays === undefined || lookbackDays === null) {
    return { enabled: false, lookbackDays: null, windowStart: null, adjusted: false };
  }
  const { days, adjusted } = clampLookbackDays(lookbackDays);
  return {
    enabled: true,
    lookbackDays: days,
    windowStart: new Date(asOfMs - days * DAY_MS).toISOString(),
    adjusted,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/** 按资源类型取「事件时间」：优先临床生效时间，其次记录时间（只读已知字段，读不到就是无时间） */
export function entryEventTime(entry: unknown): number | null {
  if (!isRecord(entry)) return null;
  const resource = isRecord(entry.resource) ? entry.resource : null;
  if (resource === null) return null;
  const candidates: unknown[] = [];
  const period = isRecord(resource.period) ? resource.period : null;
  if (period !== null) candidates.push(period.start);
  const effectivePeriod = isRecord(resource.effectivePeriod) ? resource.effectivePeriod : null;
  if (effectivePeriod !== null) candidates.push(effectivePeriod.start);
  candidates.push(
    resource.effectiveDateTime,
    resource.onsetDateTime,
    resource.authoredOn,
    resource.issued,
    resource.recordedDate,
    resource.date,
  );
  for (const candidate of candidates) {
    const raw = str(candidate);
    if (raw === null) continue;
    const ms = Date.parse(raw);
    if (!Number.isNaN(ms)) return ms;
  }
  return null;
}

/**
 * 纯函数：按 `asOf`/`lookbackDays` 过滤 Bundle.entry（**只动 entry 数组**）。
 * 禁用时返回**同一个对象引用**（零拷贝、零副作用），因此与既有冻结基线逐字相等。
 */
export function filterBundleByLookback<T>(bundle: T, options: ProfileLookbackOptions): ProfileLookbackResult<T> {
  const window = resolveLookbackWindow(options.asOf, options.lookbackDays);
  if (!window.enabled) {
    const totalEntries = isRecord(bundle) && Array.isArray(bundle.entry) ? bundle.entry.length : 0;
    return {
      bundle,
      stats: {
        enabled: false,
        asOf: options.asOf,
        lookbackDays: null,
        windowStart: null,
        adjusted: false,
        totalEntries,
        retainedEntries: totalEntries,
        droppedFuture: 0,
        droppedOlder: 0,
        retainedUndated: 0,
      },
    };
  }
  const asOfMs = Date.parse(options.asOf);
  const windowStartMs = Date.parse(window.windowStart);

  if (!isRecord(bundle) || !Array.isArray(bundle.entry)) {
    return {
      bundle,
      stats: {
        enabled: true,
        asOf: options.asOf,
        lookbackDays: window.lookbackDays,
        windowStart: window.windowStart,
        adjusted: window.adjusted,
        totalEntries: 0,
        retainedEntries: 0,
        droppedFuture: 0,
        droppedOlder: 0,
        retainedUndated: 0,
      },
    };
  }

  const entries = bundle.entry as unknown[];
  const kept: unknown[] = [];
  let droppedFuture = 0;
  let droppedOlder = 0;
  let retainedUndated = 0;
  for (const entry of entries) {
    const ms = entryEventTime(entry);
    if (ms === null) {
      kept.push(entry);
      retainedUndated += 1;
      continue;
    }
    if (ms > asOfMs) {
      droppedFuture += 1;
      continue;
    }
    if (ms < windowStartMs) {
      droppedOlder += 1;
      continue;
    }
    kept.push(entry);
  }

  return {
    bundle: { ...bundle, entry: kept },
    stats: {
      enabled: true,
      asOf: options.asOf,
      lookbackDays: window.lookbackDays,
      windowStart: window.windowStart,
      adjusted: window.adjusted,
      totalEntries: entries.length,
      retainedEntries: kept.length,
      droppedFuture,
      droppedOlder,
      retainedUndated,
    },
  };
}

/**
 * 组合器：`filterBundleByLookback` → `buildHealthProfile`（过滤发生在构建**之前**，构建本身零改动）。
 * 禁用 `lookbackDays` 时输出与 `buildHealthProfile` 逐字相等（单测按 `JSON.stringify` 断言）。
 */
export function buildProfileWithLookback(
  bundle: unknown,
  options: BuildProfileWithLookbackOptions,
): ProfileWithLookbackResult {
  const filtered = filterBundleByLookback(bundle, { asOf: options.asOf, lookbackDays: options.lookbackDays });
  const snapshot = buildHealthProfile(filtered.bundle, { asOf: options.asOf, mapping: options.mapping });
  return { snapshot, stats: filtered.stats };
}
