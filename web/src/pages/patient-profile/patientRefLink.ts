/**
 * S43-C2 患者详情页 → 健康画像页深链：`patientRef` 解析/校验 + href 构造（纯函数模块）
 *
 * 为什么单独成模块：
 *  - 深链解析与判定必须可单测、可复现，且**绝不触碰 DOM / 存储 / 网络**，可被同构复用；
 *  - 非法入参一律落成固定原因码 + 固定文案，**不回显入参原文**（查询串可能被塞入自由文本）。
 *
 * 口径（逐字固定）：
 *  - `patientRef` 字符集与长度与后端 `PATIENT_REF_RE` 一致：`^[A-Za-z0-9._:-]{1,64}$`；
 *  - 查询串携带任何 PHI 类键（name/patientName/idCard/idNumber/phone/mobile/tel/address/
 *    birthDate/ssn/email，大小写不敏感）→ 整链拒挂；
 *  - `asOf` / `lookbackDays` 校验口径与 BFF `src/bff/agents/healthProfileReadQuery.ts` 同源；
 *  - 通过时 `asOf` 保持查询串原文原样透传，前端不重算、不改写、不补默认；查询串没带的参数
 *    结果对象里就不出现键（前后端同口径）。
 *
 * 本模块不读 `window` / `location` / `document` / `localStorage`，不写任何存储，不发请求。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

/** 与后端 `PATIENT_REF_RE` 同口径：只允许字母数字与 . _ : -，长度 1-64 */
export const PATIENT_REF_RE = /^[A-Za-z0-9._:-]{1,64}$/;

/** 患者引用最大长度（与正则 `{1,64}` 同源） */
const PATIENT_REF_MAX_LENGTH = 64;

/** 读路由查询参数的本地校验原因码（与 BFF `PROFILE_READ_QUERY_BAD_REQUEST_REASONS` 同源） */
export type ProfileQueryInvalidReason =
  | 'ASOF_DUPLICATE'
  | 'ASOF_INVALID'
  | 'ASOF_IN_FUTURE'
  | 'LOOKBACK_DAYS_DUPLICATE'
  | 'LOOKBACK_DAYS_NOT_INTEGER'
  | 'LOOKBACK_DAYS_OUT_OF_RANGE'
  | 'LOOKBACK_DAYS_WITHOUT_ASOF';

/** 原因码 → 固定文案（与 BFF `PROFILE_READ_QUERY_BAD_REQUEST_TEXT` 逐字对齐；不含入参原文） */
export const QUERY_INVALID_TEXT: Readonly<Record<ProfileQueryInvalidReason, string>> = {
  ASOF_DUPLICATE: 'asOf 只允许出现一次（重复参数无法在多个值之间裁决）',
  ASOF_INVALID:
    'asOf 必须是带时区的 ISO-8601 时刻，例如 2026-12-13T10:00:00Z 或 2026-12-13T18:00:00+08:00',
  ASOF_IN_FUTURE: 'asOf 不得晚于当前时刻（回溯快照不允许穿越到未来）',
  LOOKBACK_DAYS_DUPLICATE: 'lookbackDays 只允许出现一次',
  LOOKBACK_DAYS_NOT_INTEGER: 'lookbackDays 必须是十进制整数（不接受小数、指数、正负号或空值）',
  LOOKBACK_DAYS_OUT_OF_RANGE: 'lookbackDays 必须落在 1..3650（路由层不静默回落，回落只存在于纯函数层）',
  LOOKBACK_DAYS_WITHOUT_ASOF: 'lookbackDays 必须与 asOf 同时提供（窗口基准时点不得由服务端时钟顶替）',
};

/** 深链层原因码（patientRef 形状 / PHI 携带） */
export type PatientRefLinkReason =
  | 'PATIENT_REF_MISSING'
  | 'PATIENT_REF_INVALID'
  | 'PATIENT_REF_TOO_LONG'
  | 'LINK_CARRIES_PHI'
  | ProfileQueryInvalidReason;

/** 深链层固定文案（不含任何入参原文；工具/值班按码定位） */
const LINK_INVALID_TEXT: Readonly<Record<Exclude<PatientRefLinkReason, ProfileQueryInvalidReason>, string>> = {
  PATIENT_REF_MISSING: '患者引用缺失：健康画像深链必须携带 /patient-profile/<患者引用>',
  PATIENT_REF_INVALID: '患者引用只允许字母数字与 . _ : -，长度 1-64',
  PATIENT_REF_TOO_LONG: '患者引用长度不得超过 64 个字符',
  LINK_CARRIES_PHI: '深链查询串不得携带姓名、证件号、手机号、地址、邮箱等可识别个人身份的字段（PHI）',
};

/** 查询串中出现即整链拒挂的 PHI 类键（小写化后比较，大小写不敏感） */
const PHI_QUERY_KEYS: ReadonlySet<string> = new Set([
  'name',
  'patientname',
  'idcard',
  'idnumber',
  'phone',
  'mobile',
  'tel',
  'address',
  'birthdate',
  'ssn',
  'email',
]);

/** 带时区 ISO-8601 时刻（不允许日期-only / 无时区 / 空格分隔），与 BFF 同一正则 */
const ISO_INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
/** 十进制整数字面量（不允许 `+1` / `1.0` / `1e3` / 空白），与 BFF 同一正则 */
const DECIMAL_INT_RE = /^\d+$/;

/** 窗口天数区间（与 BFF `PROFILE_READ_QUERY_LOOKBACK_MIN/MAX_DAYS` 同源） */
const LOOKBACK_MIN_DAYS = 1;
const LOOKBACK_MAX_DAYS = 3650;

/** 深链放行时透传的查询键（只在查询串确实带该参数时才出现键） */
export interface PatientProfileLinkQuery {
  readonly asOf?: string;
  readonly lookbackDays?: string;
}

export type PatientProfileLinkResolution =
  | {
      readonly ok: true;
      readonly patientRef: string;
      readonly query: PatientProfileLinkQuery;
    }
  | {
      readonly ok: false;
      readonly reason: PatientRefLinkReason;
      readonly text: string;
    };

interface QueryResolutionOk {
  readonly ok: true;
  readonly query: PatientProfileLinkQuery;
}

type QueryResolution = QueryResolutionOk | { readonly ok: false; readonly reason: ProfileQueryInvalidReason };

function queryInvalid(reason: ProfileQueryInvalidReason): QueryResolution {
  return { ok: false, reason };
}

/**
 * 查询串 → 本地校验结果（纯函数；通过时 `asOf` 保持原文透传，`lookbackDays` 保留原数字面量）。
 * @param params 已解析的查询参数；`now` 判定「未来值」的基准时刻，测试可传入固定时刻
 */
function resolveReadQuery(params: URLSearchParams, now: Date = new Date()): QueryResolution {
  const asOfRaw = params.getAll('asOf');
  const lookbackRaw = params.getAll('lookbackDays');

  if (asOfRaw.length > 1) return queryInvalid('ASOF_DUPLICATE');
  if (lookbackRaw.length > 1) return queryInvalid('LOOKBACK_DAYS_DUPLICATE');

  let asOf: string | null = null;
  if (asOfRaw.length === 1) {
    const raw = asOfRaw[0].trim();
    if (!ISO_INSTANT_RE.test(raw)) return queryInvalid('ASOF_INVALID');
    const ms = Date.parse(raw);
    if (Number.isNaN(ms)) return queryInvalid('ASOF_INVALID');
    if (ms > now.getTime()) return queryInvalid('ASOF_IN_FUTURE');
    asOf = raw;
  }

  if (lookbackRaw.length === 1 && asOf === null) {
    return queryInvalid('LOOKBACK_DAYS_WITHOUT_ASOF');
  }

  let lookbackDays: string | null = null;
  if (lookbackRaw.length === 1) {
    const raw = lookbackRaw[0].trim();
    if (!DECIMAL_INT_RE.test(raw)) return queryInvalid('LOOKBACK_DAYS_NOT_INTEGER');
    const days = Number(raw);
    if (!Number.isSafeInteger(days)) return queryInvalid('LOOKBACK_DAYS_NOT_INTEGER');
    if (days < LOOKBACK_MIN_DAYS || days > LOOKBACK_MAX_DAYS) {
      return queryInvalid('LOOKBACK_DAYS_OUT_OF_RANGE');
    }
    lookbackDays = raw;
  }

  const query: { asOf?: string; lookbackDays?: string } = {};
  if (asOf !== null) query.asOf = asOf;
  if (lookbackDays !== null) query.lookbackDays = lookbackDays;
  return { ok: true, query };
}

function failLink(reason: Exclude<PatientRefLinkReason, ProfileQueryInvalidReason>, text: string): PatientProfileLinkResolution {
  return { ok: false, reason, text };
}

/**
 * 解析并校验患者画像深链（纯函数，不读任何浏览器状态、不产生请求）。
 *
 * 校验顺序：缺参 → 超长 → 字符集非法 → 查询串携带 PHI → 查询参数校验。
 * 任一失败只回固定原因码 + 固定文案，不回显入参原文。
 *
 * @param input.param 路由段患者引用（`useParams` 原样值，允许 null/undefined）
 * @param input.search 查询串原文（`?` 可有可无；与 `location.search` 同形）
 * @param now 判定「未来 asOf」的基准时刻；页面传当前时刻，单测传固定时刻
 */
export function resolvePatientProfileLink(
  input: { readonly param: string | null | undefined; readonly search: string },
  now: Date = new Date(),
): PatientProfileLinkResolution {
  const patientRef = (input.param ?? '').trim();

  if (patientRef === '') {
    return failLink('PATIENT_REF_MISSING', LINK_INVALID_TEXT.PATIENT_REF_MISSING);
  }
  if (patientRef.length > PATIENT_REF_MAX_LENGTH) {
    return failLink('PATIENT_REF_TOO_LONG', LINK_INVALID_TEXT.PATIENT_REF_TOO_LONG);
  }
  if (!PATIENT_REF_RE.test(patientRef)) {
    return failLink('PATIENT_REF_INVALID', LINK_INVALID_TEXT.PATIENT_REF_INVALID);
  }

  const params = new URLSearchParams(input.search);
  for (const key of params.keys()) {
    if (PHI_QUERY_KEYS.has(key.toLowerCase())) {
      return failLink('LINK_CARRIES_PHI', LINK_INVALID_TEXT.LINK_CARRIES_PHI);
    }
  }

  const query = resolveReadQuery(params, now);
  if (!query.ok) {
    return { ok: false, reason: query.reason, text: QUERY_INVALID_TEXT[query.reason] };
  }

  return { ok: true, patientRef, query: query.query };
}

/**
 * 构造患者画像深链 href：只生成 `/patient-profile/<ref>` 路径，
 * 查询串仅允许 `asOf` / `lookbackDays` 两个键（值经 `encodeURIComponent`），
 * **绝不携带任何其它参数**；产物可被 `resolvePatientProfileLink` 原样解析（往返一致）。
 */
export function buildPatientProfileHref(
  patientRef: string,
  query: { readonly asOf?: string; readonly lookbackDays?: string | number } = {},
): string {
  const segments: string[] = [];
  if (query.asOf !== undefined && query.asOf !== '') {
    segments.push(`asOf=${encodeURIComponent(query.asOf)}`);
  }
  if (query.lookbackDays !== undefined && query.lookbackDays !== '') {
    segments.push(`lookbackDays=${encodeURIComponent(String(query.lookbackDays))}`);
  }
  const base = `/patient-profile/${encodeURIComponent(patientRef)}`;
  return segments.length === 0 ? base : `${base}?${segments.join('&')}`;
}
