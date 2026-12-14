/**
 * 健康画像域 · 读路由的可选查询参数（S40-C1：`asOf` / `lookbackDays`，**默认完全不启用**）
 *
 * 为什么单独一个纯函数模块：
 *  - 路由只做「解析 → 判定 → 放行/400」，解析与判定必须可单测、可复现，且**绝不触碰数据源**；
 *  - 非法入参的处置口径要冻结成码表（与 `badRequestReasons` 契约面同源），不允许各写一套。
 *
 * 口径（逐字固定）：
 *  - **两个参数都不给 = 原路径**：不引入任何默认窗口、不引入任何默认 `asOf`（仍取请求时刻）；
 *  - `asOf`：必须是**带时区**的 ISO-8601 时刻（`YYYY-MM-DDTHH:mm:ss[.sss](Z|±HH:MM)`），
 *    解析失败 → `ASOF_INVALID`；**晚于当前时刻** → `ASOF_IN_FUTURE`（快照不得穿越到未来）；
 *  - `lookbackDays`：必须是十进制整数字面量且落在 `1..3650`；非整数 → `LOOKBACK_DAYS_NOT_INTEGER`，
 *    越界 → `LOOKBACK_DAYS_OUT_OF_RANGE`（**路由层不静默回落**：回落只保留在纯函数层并记 `adjusted`）；
 *  - `lookbackDays` 必须与 `asOf` 同时给（窗口的基准时点不能被服务端时钟顶替）→ 否则 `LOOKBACK_DAYS_WITHOUT_ASOF`；
 *  - 同名参数重复出现 → 对应 `*_DUPLICATE`（不在两个值之间猜一个）；
 *  - 其它未知查询参数**一律忽略**（既有调用方可能带缓存穿透参数，不能因此 400）。
 *
 * 报文安全：400 时只回**固定原因码 + 固定文案**，不回显任何入参原文（查询串可能被塞入自由文本）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

/** 本路由接受的查询参数名（顺序即契约；`/contract.readQuery.params` 同源） */
export const PROFILE_READ_QUERY_PARAMS = ['asOf', 'lookbackDays'] as const;
export type ProfileReadQueryParam = (typeof PROFILE_READ_QUERY_PARAMS)[number];

/** 400 原因码（码表即契约；`/contract.readQuery.badRequestReasons` 同源） */
export const PROFILE_READ_QUERY_BAD_REQUEST_REASONS = [
  'ASOF_DUPLICATE',
  'ASOF_INVALID',
  'ASOF_IN_FUTURE',
  'LOOKBACK_DAYS_DUPLICATE',
  'LOOKBACK_DAYS_NOT_INTEGER',
  'LOOKBACK_DAYS_OUT_OF_RANGE',
  'LOOKBACK_DAYS_WITHOUT_ASOF',
] as const;
export type ProfileReadQueryBadRequestReason = (typeof PROFILE_READ_QUERY_BAD_REQUEST_REASONS)[number];

/** 原因码 → 固定文案（不含任何入参原文；工具/值班按码定位） */
export const PROFILE_READ_QUERY_BAD_REQUEST_TEXT: Readonly<Record<ProfileReadQueryBadRequestReason, string>> = {
  ASOF_DUPLICATE: 'asOf 只允许出现一次（重复参数无法在多个值之间裁决）',
  ASOF_INVALID: 'asOf 必须是带时区的 ISO-8601 时刻，例如 2026-12-13T10:00:00Z 或 2026-12-13T18:00:00+08:00',
  ASOF_IN_FUTURE: 'asOf 不得晚于当前时刻（回溯快照不允许穿越到未来）',
  LOOKBACK_DAYS_DUPLICATE: 'lookbackDays 只允许出现一次',
  LOOKBACK_DAYS_NOT_INTEGER: 'lookbackDays 必须是十进制整数（不接受小数、指数、正负号或空值）',
  LOOKBACK_DAYS_OUT_OF_RANGE: 'lookbackDays 必须落在 1..3650（路由层不静默回落，回落只存在于纯函数层）',
  LOOKBACK_DAYS_WITHOUT_ASOF: 'lookbackDays 必须与 asOf 同时提供（窗口基准时点不得由服务端时钟顶替）',
};

/** 窗口天数区间（与 `healthProfileLookback.ts` 的纯函数层同源口径） */
export const PROFILE_READ_QUERY_LOOKBACK_MIN_DAYS = 1;
export const PROFILE_READ_QUERY_LOOKBACK_MAX_DAYS = 3650;

/** 带时区的 ISO-8601 时刻（不允许日期-only / 无时区 / 空格分隔） */
const ISO_INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
/** 十进制整数字面量（不允许 `+1` / `1.0` / `1e3` / 空白） */
const DECIMAL_INT_RE = /^\d+$/;

export type ProfileReadQueryResolution =
  | {
      /** 通过校验：`asOf` / `lookbackDays` 归一化后的值（未提供为 null） */
      readonly ok: true;
      readonly asOf: string | null;
      readonly lookbackDays: number | null;
    }
  | {
      readonly ok: false;
      readonly reason: ProfileReadQueryBadRequestReason;
      readonly detail: string;
    };

function bad(reason: ProfileReadQueryBadRequestReason): ProfileReadQueryResolution {
  return { ok: false, reason, detail: PROFILE_READ_QUERY_BAD_REQUEST_TEXT[reason] };
}

/**
 * 纯函数：查询串 → 归一化结果（不读系统时钟以外的任何状态、不产生副作用）。
 * @param now 判定「未来值」的基准时刻；路由传请求时刻，单测传固定时刻
 */
export function resolveProfileReadQuery(query: URLSearchParams, now: Date = new Date()): ProfileReadQueryResolution {
  const asOfRaw = query.getAll('asOf');
  const lookbackRaw = query.getAll('lookbackDays');

  if (asOfRaw.length > 1) return bad('ASOF_DUPLICATE');
  if (lookbackRaw.length > 1) return bad('LOOKBACK_DAYS_DUPLICATE');

  let asOf: string | null = null;
  if (asOfRaw.length === 1) {
    const raw = asOfRaw[0].trim();
    if (!ISO_INSTANT_RE.test(raw)) return bad('ASOF_INVALID');
    const ms = Date.parse(raw);
    if (Number.isNaN(ms)) return bad('ASOF_INVALID');
    if (ms > now.getTime()) return bad('ASOF_IN_FUTURE');
    asOf = new Date(ms).toISOString();
  }

  let lookbackDays: number | null = null;
  if (lookbackRaw.length === 1) {
    if (asOf === null) return bad('LOOKBACK_DAYS_WITHOUT_ASOF');
    const raw = lookbackRaw[0].trim();
    if (!DECIMAL_INT_RE.test(raw)) return bad('LOOKBACK_DAYS_NOT_INTEGER');
    const days = Number(raw);
    if (!Number.isSafeInteger(days)) return bad('LOOKBACK_DAYS_NOT_INTEGER');
    if (days < PROFILE_READ_QUERY_LOOKBACK_MIN_DAYS || days > PROFILE_READ_QUERY_LOOKBACK_MAX_DAYS) {
      return bad('LOOKBACK_DAYS_OUT_OF_RANGE');
    }
    lookbackDays = days;
  }

  return { ok: true, asOf, lookbackDays };
}

/** `/contract` 的查询参数面（信封本体 9 键不动，本段作为追加段下发） */
export interface ProfileReadQueryContract {
  readonly params: readonly ProfileReadQueryParam[];
  readonly lookbackRange: { readonly minDays: number; readonly maxDays: number };
  readonly requiresAsOfForLookback: true;
  readonly badRequestReasons: readonly ProfileReadQueryBadRequestReason[];
}

export function buildProfileReadQueryContract(): ProfileReadQueryContract {
  return {
    params: [...PROFILE_READ_QUERY_PARAMS],
    lookbackRange: { minDays: PROFILE_READ_QUERY_LOOKBACK_MIN_DAYS, maxDays: PROFILE_READ_QUERY_LOOKBACK_MAX_DAYS },
    requiresAsOfForLookback: true,
    badRequestReasons: [...PROFILE_READ_QUERY_BAD_REQUEST_REASONS],
  };
}
