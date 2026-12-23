/**
 * 健康画像域 · 来源可信度趋势 / 时间轴（纯函数，r81/S62 第 8 批 P2-C）
 *
 * 产品定位：在「一页式可信度汇总」（`healthProfileTrustSummary.ts`）之上，把同一患者沿
 * 时间轴切成多个窗口，逐窗口回答「这一段有没有数据」「字段归因到什么程度」，供医生 / 质控
 * 观察慢病指标走势、随访节奏与用药变更的可追溯线。
 *
 * 硬边界（与既有契约口径逐条对齐）：
 *  - 纯函数：不触网、不连库、不读环境变量、不读系统时钟（`asOf` / 版本一律显式传入）；
 *  - **判定复用**：每个窗口的 presence / 归因计数 / 档位都由 `buildTrustSummary` 给出，
 *    本模块只做「窗口计划 + 汇总 → 趋势视图」的投影，**不另立一套可信度判定**；
 *  - **不改 12 键快照、不改 9 键信封**：趋势挂在独立只读端点上，属追加面；
 *  - **不猜、不补零**：无数据窗口如实报 `absent`，不把缺席补成 0 计数；读取失败窗口标
 *    `degraded` 且计数为 `null`，**绝不当成 0 / absent 混入趋势**；
 *  - 顺序确定：窗口由近及远（index 0 = 最近窗口）；维度 / 来源顺序仍沿用汇总模块声明序；
 *  - **零 PHI**：视图只含窗口时点、状态、计数、档位与原因码；不含 patientRef、姓名、字段取值。
 *
 * 为什么不做「跨源一致性」：当前读路径是**单源读取**（内存源 / 只读测试库 / FHIR 网关三选一），
 * 不存在"同字段来自多个源再比对"的数据面。没有合并就没有冲突，硬造一个"一致性=100%"的指标
 * 等于伪造证据；跨源一致性列为候选功能（需要多源合并 + 冲突判定表），不在本批交付。
 *
 * 窗口粒度（`windows` / `stepDays`）**不由服务端擅自定默认**：二者必须由调用方显式给出；
 * 缺省产品口径待产品拍板（见 `docs/ops/health-profile-trend-20261223.md` 未闭环节）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import type { TrustLevel, TrustReasonCode, TrustSummary } from './healthProfileTrustSummary.js';
import { TRUST_REASON_CODES } from './healthProfileTrustSummary.js';

/** 窗口数硬上限（调用方必须显式给出；服务端不提供默认窗口数） */
export const TREND_WINDOWS_MIN = 1;
export const TREND_WINDOWS_MAX = 6;
/** 单窗口步长（天）硬上限（调用方必须显式给出；服务端不提供默认步长） */
export const TREND_STEP_DAYS_MIN = 1;
export const TREND_STEP_DAYS_MAX = 90;

const DAY_MS = 86_400_000;

/** 400 原因码（码表即契约；与汇总端点 / 读查询参数面同一套纪律） */
export const TREND_QUERY_BAD_REQUEST_REASONS = [
  'ASOF_DUPLICATE',
  'ASOF_INVALID',
  'ASOF_IN_FUTURE',
  'WINDOWS_DUPLICATE',
  'WINDOWS_MISSING',
  'WINDOWS_NOT_INTEGER',
  'WINDOWS_OUT_OF_RANGE',
  'STEP_DAYS_DUPLICATE',
  'STEP_DAYS_MISSING',
  'STEP_DAYS_NOT_INTEGER',
  'STEP_DAYS_OUT_OF_RANGE',
] as const;
export type TrendQueryBadRequestReason = (typeof TREND_QUERY_BAD_REQUEST_REASONS)[number];

/** 原因码 → 固定文案（不含任何入参原文；工具/值班按码定位） */
export const TREND_QUERY_BAD_REQUEST_TEXT: Readonly<Record<TrendQueryBadRequestReason, string>> = {
  ASOF_DUPLICATE: 'asOf 只允许出现一次（重复参数无法在多个值之间裁决）',
  ASOF_INVALID: 'asOf 必须是带时区的 ISO-8601 时刻，例如 2026-12-13T10:00:00Z 或 2026-12-13T18:00:00+08:00',
  ASOF_IN_FUTURE: 'asOf 不得晚于当前时刻（趋势窗口不允许穿越到未来）',
  WINDOWS_DUPLICATE: 'windows 只允许出现一次',
  WINDOWS_MISSING: 'windows 必须显式给出（窗口数不由服务端补默认；产品粒度口径待拍板）',
  WINDOWS_NOT_INTEGER: 'windows 必须是十进制整数（不接受小数、指数、正负号或空值）',
  WINDOWS_OUT_OF_RANGE: `windows 必须落在 ${TREND_WINDOWS_MIN}..${TREND_WINDOWS_MAX}`,
  STEP_DAYS_DUPLICATE: 'stepDays 只允许出现一次',
  STEP_DAYS_MISSING: 'stepDays 必须显式给出（窗口步长不由服务端补默认；产品粒度口径待拍板）',
  STEP_DAYS_NOT_INTEGER: 'stepDays 必须是十进制整数（不接受小数、指数、正负号或空值）',
  STEP_DAYS_OUT_OF_RANGE: `stepDays 必须落在 ${TREND_STEP_DAYS_MIN}..${TREND_STEP_DAYS_MAX}`,
};

/** 带时区的 ISO-8601 时刻（不允许日期-only / 无时区 / 空格分隔），与读查询参数面同一正则 */
const ISO_INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
/** 十进制整数字面量（不允许 `+1` / `1.0` / `1e3` / 空白） */
const DECIMAL_INT_RE = /^\d+$/;

export type TrendQueryResolution =
  | {
      readonly ok: true;
      readonly asOf: string;
      readonly windows: number;
      readonly stepDays: number;
    }
  | {
      readonly ok: false;
      readonly reason: TrendQueryBadRequestReason;
      readonly detail: string;
    };

function bad(reason: TrendQueryBadRequestReason): TrendQueryResolution {
  return { ok: false, reason, detail: TREND_QUERY_BAD_REQUEST_TEXT[reason] };
}

/**
 * 纯函数：趋势查询串 → 归一化结果（不读系统时钟以外的任何状态、不产生副作用）。
 * 入参在触碰数据源之前完成校验；非法入参零请求。
 *
 * @param now 判定「未来值」的基准时刻；路由传请求时刻，单测传固定时刻
 */
export function resolveProfileTrendQuery(query: URLSearchParams, now: Date = new Date()): TrendQueryResolution {
  const asOfRaw = query.getAll('asOf');
  const windowsRaw = query.getAll('windows');
  const stepDaysRaw = query.getAll('stepDays');

  if (asOfRaw.length > 1) return bad('ASOF_DUPLICATE');
  if (windowsRaw.length > 1) return bad('WINDOWS_DUPLICATE');
  if (stepDaysRaw.length > 1) return bad('STEP_DAYS_DUPLICATE');

  let asOf: string | null = null;
  if (asOfRaw.length === 1) {
    const raw = asOfRaw[0].trim();
    if (!ISO_INSTANT_RE.test(raw)) return bad('ASOF_INVALID');
    const ms = Date.parse(raw);
    if (Number.isNaN(ms)) return bad('ASOF_INVALID');
    if (ms > now.getTime()) return bad('ASOF_IN_FUTURE');
    asOf = new Date(ms).toISOString();
  } else {
    return bad('ASOF_INVALID');
  }

  if (windowsRaw.length === 0) return bad('WINDOWS_MISSING');
  const windowsText = windowsRaw[0].trim();
  if (!DECIMAL_INT_RE.test(windowsText)) return bad('WINDOWS_NOT_INTEGER');
  const windows = Number(windowsText);
  if (!Number.isSafeInteger(windows)) return bad('WINDOWS_NOT_INTEGER');
  if (windows < TREND_WINDOWS_MIN || windows > TREND_WINDOWS_MAX) return bad('WINDOWS_OUT_OF_RANGE');

  if (stepDaysRaw.length === 0) return bad('STEP_DAYS_MISSING');
  const stepDaysText = stepDaysRaw[0].trim();
  if (!DECIMAL_INT_RE.test(stepDaysText)) return bad('STEP_DAYS_NOT_INTEGER');
  const stepDays = Number(stepDaysText);
  if (!Number.isSafeInteger(stepDays)) return bad('STEP_DAYS_NOT_INTEGER');
  if (stepDays < TREND_STEP_DAYS_MIN || stepDays > TREND_STEP_DAYS_MAX) return bad('STEP_DAYS_OUT_OF_RANGE');

  return { ok: true, asOf, windows, stepDays };
}

/** 单个窗口的计划时点（不含任何患者数据，纯时间轴） */
export interface TrendWindowPlan {
  readonly windowIndex: number;
  /** 窗口起始（含），ISO-8601 */
  readonly startAt: string;
  /** 窗口结束（含），ISO-8601；本窗口快照按该时点口径构建 */
  readonly endAt: string;
}

/**
 * 纯函数：以 `asOf` 为终点向过去排 `windows` 个窗口，每窗口长 `stepDays` 天。
 *
 * 窗口 k（0 = 最近窗口）：`endAt = asOf - k·stepDays`，`startAt = endAt - stepDays`；
 * 返回顺序由近及远，便于前端按时间轴正序上屏。
 */
export function planTrendWindows(input: { asOf: string; windows: number; stepDays: number }): TrendWindowPlan[] {
  const endMs = Date.parse(input.asOf);
  if (Number.isNaN(endMs)) throw new TypeError('planTrendWindows: asOf 必须是合法 ISO 时间戳');
  const plans: TrendWindowPlan[] = [];
  for (let k = 0; k < input.windows; k += 1) {
    const endAtMs = endMs - k * input.stepDays * DAY_MS;
    const startAtMs = endAtMs - input.stepDays * DAY_MS;
    plans.push({
      windowIndex: k,
      startAt: new Date(startAtMs).toISOString(),
      endAt: new Date(endAtMs).toISOString(),
    });
  }
  return plans;
}

/** 窗口状态：`present` 有数据 / `absent` 无数据（如实，不补零）/ `degraded` 读取失败（不当成 0） */
export type TrendWindowStatus = 'present' | 'absent' | 'degraded';

/** 趋势视图里的单窗口投影（零 PHI：无患者标识、无字段取值） */
export interface TrendWindowView {
  readonly windowIndex: number;
  readonly startAt: string;
  readonly endAt: string;
  readonly status: TrendWindowStatus;
  /** 覆盖度账本；`degraded` 窗口为 null（不得把读取失败读成 0） */
  readonly coverage: { readonly present: number; readonly absent: number; readonly total: number } | null;
  /** 字段归因账本；`degraded` 窗口为 null（不得把读取失败读成 0） */
  readonly fields: {
    readonly declared: number;
    readonly present: number;
    readonly attributed: number;
    readonly unattributed: number;
  } | null;
  /** 档位；`degraded` 窗口为 null（档位随汇总模块给出，本模块不另立判定） */
  readonly trustLevel: TrustLevel | null;
  readonly reasonCodes: readonly TrustReasonCode[];
  /** 读取失败时的上游原因码（六类之一）；正常窗口为 null */
  readonly degradedReason: string | null;
}

/**
 * 把汇总结果投影成趋势窗口视图。
 *
 * 判定口径全部来自 `buildTrustSummary`：
 *  - 汇总档位 `degraded` → 视图 `degraded`，账本置 null（失败不是 0，更不是 absent）；
 *  - 覆盖度 `present === 0` → 视图 `absent`（无数据如实记账，不补字段零）；
 *  - 其余 → `present`，账本与档位原样带出。
 */
export function projectTrendWindow(plan: TrendWindowPlan, summary: TrustSummary): TrendWindowView {
  if (summary.overall.trustLevel === 'degraded') {
    return {
      windowIndex: plan.windowIndex,
      startAt: plan.startAt,
      endAt: plan.endAt,
      status: 'degraded',
      coverage: null,
      fields: null,
      trustLevel: null,
      reasonCodes: [TRUST_REASON_CODES.EVIDENCE_READ_DEGRADED],
      degradedReason: null,
    };
  }
  const absent = summary.overall.coverage.present === 0;
  return {
    windowIndex: plan.windowIndex,
    startAt: plan.startAt,
    endAt: plan.endAt,
    status: absent ? 'absent' : 'present',
    coverage: { ...summary.overall.coverage },
    fields: { ...summary.overall.fields },
    trustLevel: summary.overall.trustLevel,
    reasonCodes: summary.overall.reasonCodes,
    degradedReason: null,
  };
}

/**
 * 读取失败窗口的降级视图：标 `degraded`，账本 null，带上游六类原因码。
 * 注意：这是「如实记账读取失败」，**不是**一份伪造的空汇总——absent 计数一律不进趋势。
 */
export function buildDegradedTrendWindow(plan: TrendWindowPlan, degradedReason: string): TrendWindowView {
  return {
    windowIndex: plan.windowIndex,
    startAt: plan.startAt,
    endAt: plan.endAt,
    status: 'degraded',
    coverage: null,
    fields: null,
    trustLevel: null,
    reasonCodes: [TRUST_REASON_CODES.EVIDENCE_READ_DEGRADED],
    degradedReason,
  };
}

/** 趋势报告（追加只读面；不含 patientRef / 姓名 / 字段取值） */
export interface TrendReport {
  readonly version: 'v1';
  readonly asOf: string;
  readonly windows: number;
  readonly stepDays: number;
  readonly series: readonly TrendWindowView[];
}

/** 组装趋势报告（纯函数；窗口顺序由计划给定，不做二次排序） */
export function buildTrendReport(input: {
  readonly asOf: string;
  readonly windows: number;
  readonly stepDays: number;
  readonly series: readonly TrendWindowView[];
}): TrendReport {
  return {
    version: 'v1',
    asOf: input.asOf,
    windows: input.windows,
    stepDays: input.stepDays,
    series: input.series,
  };
}

/** 报告键集合（契约断言与前端对齐都从这里取，不手抄） */
export const TREND_REPORT_KEYS = ['version', 'asOf', 'windows', 'stepDays', 'series'] as const;
/** 窗口视图键集合（同上） */
export const TREND_WINDOW_KEYS = [
  'windowIndex',
  'startAt',
  'endAt',
  'status',
  'coverage',
  'fields',
  'trustLevel',
  'reasonCodes',
  'degradedReason',
] as const;
