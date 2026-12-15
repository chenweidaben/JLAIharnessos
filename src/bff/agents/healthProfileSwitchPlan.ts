/**
 * 健澜科技 jlmedaios - S43-C1 健康画像数据源切换闸「决策层」纯函数
 *
 * 背景：`docs/ops/health-profile-runbook.md` 的「切换数据源前必须过的 6 项」是**纪律**，
 * `scripts/ci/healthProfileSwitchDrill.ts` 是**执行层证据**（loopback mock 逐项跑）。本模块补的是
 * 中间缺失的**决策层**：把「这一批证据够不够切」算成一个可断言、可复核、可复跑的计划对象。
 *
 * 设计约束（全部写死在类型与返回值里）：
 *  - **只算不触网**：纯函数，无 fetch / 无 DB / 无 fs / 无时钟副作用（`now` 显式传入，缺省不猜）；
 *  - **fail-closed**：缺证据、证据过期、目标种类未知、上限越界、探针非回环、状态未分类、
 *    回滚未证明、FHIR 网关配置不全 —— 一律 `decision='block'`，绝不静默 allow；
 *  - **逐项 reason 码**：每个条目都带稳定码与可读 detail，不把「未证明」写成「通过」；
 *  - **不改变任何开关默认**：本模块只回答「能不能切」，不写 `.env`、不改 `HEALTH_PROFILE_SOURCE`；
 *  - **不新增契约面**：不新增 phone 键、不改 12 键快照与 9 键信封，也不进 `/contract` 渲染。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { FHIR_HTTP_MAX_BODY_BYTES, FHIR_HTTP_MAX_PAGINATION_HOPS, FHIR_HTTP_STATUS_TO_CODE } from './healthProfileFhirTransport.js';
import { PROFILE_READ_TIMEOUT_MAX_MS, type ProfileSourceKind } from './healthProfileSource.js';

/** 6 项证据的稳定条目 id（与 runbook 六个编号项一一对应，顺序不得改） */
export const SWITCH_PLAN_ITEM_IDS = [
  'construct-fail-closed',
  'read-only-dual-proof',
  'read-limits-bounded',
  'probe-loopback-only',
  'error-classification-complete',
  'rollback-one-line',
] as const;

export type SwitchPlanItemId = (typeof SWITCH_PLAN_ITEM_IDS)[number];

/** 决策层的稳定 reason 码（前端/值班表外显示，禁改成自由文本） */
export const SWITCH_PLAN_REASON_CODES = [
  'PLAN_ALLOW',
  'PLAN_NOOP',
  'PLAN_TARGET_KIND_UNKNOWN',
  'EVIDENCE_MISSING',
  'EVIDENCE_STALE',
  'EVIDENCE_TIMESTAMP_MISSING',
  'EVIDENCE_IN_FUTURE',
  'PROBE_HOST_EMPTY',
  'PROBE_NON_LOOPBACK',
  'STATUS_UNCLASSIFIED',
  'STATUS_SET_INCOMPLETE',
  'LIMIT_TIMEOUT_OUT_OF_RANGE',
  'LIMIT_MAX_ROWS_INVALID',
  'LIMIT_BODY_BYTES_OUT_OF_RANGE',
  'LIMIT_PAGINATION_HOPS_OUT_OF_RANGE',
  'FHIR_BASE_URL_INVALID',
  'FHIR_TOKEN_MISSING',
  'ROLLBACK_UNPROVEN',
] as const;

export type SwitchPlanReasonCode = (typeof SWITCH_PLAN_REASON_CODES)[number];

/** 判定结果：allow（六项齐备且无硬阻断）/ block（fail-closed）/ noop（目标即当前） */
export type SwitchPlanDecision = 'allow' | 'block' | 'noop';

/** 证据时效上限：超过 24h 视为过期（切换证据必须当轮可复跑） */
export const SWITCH_PLAN_EVIDENCE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** 只承认这些探针 host（再宽的「本机」写法一律不认，避免 NS 解析漂移） */
export const SWITCH_PLAN_LOOPBACK_HOSTS = ['127.0.0.1', '::1'] as const;

/** 错误分类必须覆盖的 HTTP 状态集合：**直接从传输层映射表派生**（不在本模块另抄一份，避免两处漂移） */
export const SWITCH_PLAN_REQUIRED_STATUSES = Object.keys(FHIR_HTTP_STATUS_TO_CODE)
  .map((key) => Number(key))
  .sort((a, b) => a - b) as readonly number[];

export interface SwitchPlanLimits {
  /** `PROFILE_READ_TIMEOUT_MS`（整数，1..PROFILE_READ_TIMEOUT_MAX_MS） */
  readonly timeoutMs: number;
  /** `PROFILE_READ_MAX_ROWS`（正整数） */
  readonly maxRows: number;
  /** FHIR 单次响应体上限（≤ FHIR_HTTP_MAX_BODY_BYTES） */
  readonly maxBodyBytes: number;
  /** FHIR 分页跳数上限（1..FHIR_HTTP_MAX_PAGINATION_HOPS） */
  readonly paginationHops: number;
}

export interface SwitchPlanFhirConfig {
  /** `FHIR_GATEWAY_BASE_URL`；http 仅允许 loopback，其余必须 https */
  readonly baseUrl: string | null;
  /** 是否已配置 `FHIR_GATEWAY_TOKEN`（只看存在性，不读取明文） */
  readonly tokenPresent: boolean;
}

export interface SwitchPlanEvidence {
  /** 第 1 项：`healthProfileSourcePort.test.ts` 三类 fail-closed 正反例已跑过 */
  readonly constructFailClosedProven: boolean;
  /** 第 2 项：只读事务 + 语句白名单 / FHIR 仅 GET 双重证明已跑过 */
  readonly readOnlyDualProofProven: boolean;
  /** 第 4 项：探针记录到的全部 host（必须都是回环） */
  readonly loopbackProbeHosts: readonly string[];
  /** 第 5 项：已分类的 HTTP 状态码（必须覆盖 SWITCH_PLAN_REQUIRED_STATUSES） */
  readonly classifiedStatuses: readonly number[];
  /** 第 5 项：明确记录到的「未分类」状态码（非空即阻断） */
  readonly unclassifiedStatuses?: readonly number[];
  /** 第 6 项：回滚到 memory 一行装配已演练 */
  readonly rollbackToMemoryProven: boolean;
  /** 证据产生时刻（ISO-8601 带时区）。必填；缺失按 fail-closed 处理 */
  readonly evidenceAt: string | null;
}

export interface SwitchPlanInput {
  /** 当前生效的源种类（'unknown' 表示无法确认，按 fail-closed 处理） */
  readonly current: ProfileSourceKind | 'unknown';
  /** 目标源种类 */
  readonly target: string;
  readonly limits: SwitchPlanLimits;
  readonly evidence: SwitchPlanEvidence;
  /** 仅当 target='fhir-gateway' 时必需 */
  readonly fhir?: SwitchPlanFhirConfig;
  /** 决策基准时刻（ISO-8601）；不传则不做时效判断并直接 fail-closed */
  readonly now: string | null;
}

export interface SwitchPlanItem {
  readonly id: SwitchPlanItemId;
  readonly ok: boolean;
  /** ok=false 时的稳定原因码；ok=true 时为 PLAN_ALLOW（占位，非结论） */
  readonly reason: SwitchPlanReasonCode;
  /** 可读说明（不含任何配置原文/令牌） */
  readonly detail: string;
}

export interface SwitchPlan {
  readonly decision: SwitchPlanDecision;
  /** 非 allow/noop 时给出「第一条阻断」的原因码（值班表按它分流） */
  readonly blockingReason: SwitchPlanReasonCode | null;
  readonly items: readonly SwitchPlanItem[];
  /** 是否六项全部 ok（decision 的必要条件，不充分） */
  readonly allItemsOk: boolean;
  /** 是否触网（恒 false，作为可断言的不变量） */
  readonly networkUsed: false;
}

interface ParsedInstant {
  readonly ok: boolean;
  readonly ms: number;
}

function parseInstant(value: string | null): ParsedInstant {
  if (value === null) return { ok: false, ms: Number.NaN };
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    return { ok: false, ms: Number.NaN };
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return { ok: false, ms: Number.NaN };
  return { ok: true, ms };
}

function isLoopbackHost(host: string): boolean {
  return (SWITCH_PLAN_LOOPBACK_HOSTS as readonly string[]).includes(host);
}

/** http 仅允许 loopback；https 允许任意主机（协议/结构仍按既有 9 个配置问题码的口径收窄） */
function baseUrlAccepted(url: string | null): boolean {
  if (url === null) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.username !== '' || parsed.password !== '') return false;
  if (parsed.search !== '' || parsed.hash !== '') return false;
  if (parsed.pathname.includes('//')) return false;
  if (parsed.protocol === 'https:') return true;
  if (parsed.protocol === 'http:') return isLoopbackHost(parsed.hostname);
  return false;
}

function checkLimits(limits: SwitchPlanLimits): SwitchPlanItem {
  if (!Number.isInteger(limits.timeoutMs) || limits.timeoutMs <= 0 || limits.timeoutMs > PROFILE_READ_TIMEOUT_MAX_MS) {
    return {
      id: 'read-limits-bounded',
      ok: false,
      reason: 'LIMIT_TIMEOUT_OUT_OF_RANGE',
      detail: `超时越界（允许 1..${PROFILE_READ_TIMEOUT_MAX_MS}ms；不放大不回落）`,
    };
  }
  if (!Number.isInteger(limits.maxRows) || limits.maxRows <= 0) {
    return { id: 'read-limits-bounded', ok: false, reason: 'LIMIT_MAX_ROWS_INVALID', detail: '行数上限必须是正整数' };
  }
  if (!Number.isInteger(limits.maxBodyBytes) || limits.maxBodyBytes <= 0 || limits.maxBodyBytes > FHIR_HTTP_MAX_BODY_BYTES) {
    return {
      id: 'read-limits-bounded',
      ok: false,
      reason: 'LIMIT_BODY_BYTES_OUT_OF_RANGE',
      detail: `响应体上限越界（允许 1..${FHIR_HTTP_MAX_BODY_BYTES} 字节）`,
    };
  }
  if (!Number.isInteger(limits.paginationHops) || limits.paginationHops <= 0 || limits.paginationHops > FHIR_HTTP_MAX_PAGINATION_HOPS) {
    return {
      id: 'read-limits-bounded',
      ok: false,
      reason: 'LIMIT_PAGINATION_HOPS_OUT_OF_RANGE',
      detail: `分页跳数越界（允许 1..${FHIR_HTTP_MAX_PAGINATION_HOPS}）`,
    };
  }
  return { id: 'read-limits-bounded', ok: true, reason: 'PLAN_ALLOW', detail: '四项上限均在允许区间内' };
}

function checkProbeHosts(hosts: readonly string[]): SwitchPlanItem {
  if (hosts.length === 0) {
    return { id: 'probe-loopback-only', ok: false, reason: 'PROBE_HOST_EMPTY', detail: '没有任何探针记录（等于未证明零外发）' };
  }
  const offenders = hosts.filter((host) => !isLoopbackHost(host));
  if (offenders.length > 0) {
    return {
      id: 'probe-loopback-only',
      ok: false,
      reason: 'PROBE_NON_LOOPBACK',
      detail: `探针出现非回环 host：${offenders.join(',')}（切换证据只认 127.0.0.1 / ::1）`,
    };
  }
  return { id: 'probe-loopback-only', ok: true, reason: 'PLAN_ALLOW', detail: `探针 ${hosts.length} 个 host 全为回环` };
}

function checkClassification(evidence: SwitchPlanEvidence): SwitchPlanItem {
  const unclassified = evidence.unclassifiedStatuses ?? [];
  if (unclassified.length > 0) {
    return {
      id: 'error-classification-complete',
      ok: false,
      reason: 'STATUS_UNCLASSIFIED',
      detail: `存在未分类状态：${unclassified.join(',')}（每个状态都必须落进六类原因码）`,
    };
  }
  const classified = new Set(evidence.classifiedStatuses);
  const missing = SWITCH_PLAN_REQUIRED_STATUSES.filter((status) => !classified.has(status));
  if (missing.length > 0) {
    return {
      id: 'error-classification-complete',
      ok: false,
      reason: 'STATUS_SET_INCOMPLETE',
      detail: `必需状态未覆盖：${missing.join(',')}`,
    };
  }
  // 与传输层映射表同源复核：必需状态在 FHIR_HTTP_STATUS_TO_CODE 里必须有落点
  const unmapped = SWITCH_PLAN_REQUIRED_STATUSES.filter((status) => FHIR_HTTP_STATUS_TO_CODE[status] === undefined);
  if (unmapped.length > 0) {
    return {
      id: 'error-classification-complete',
      ok: false,
      reason: 'STATUS_UNCLASSIFIED',
      detail: `传输层映射表缺少状态：${unmapped.join(',')}`,
    };
  }
  return {
    id: 'error-classification-complete',
    ok: true,
    reason: 'PLAN_ALLOW',
    detail: `覆盖 ${SWITCH_PLAN_REQUIRED_STATUSES.length} 个状态，无未分类通道`,
  };
}

function checkEvidenceFreshness(evidenceAt: string | null, now: string | null): SwitchPlanItem | null {
  if (evidenceAt === null) {
    return {
      id: 'construct-fail-closed',
      ok: false,
      reason: 'EVIDENCE_TIMESTAMP_MISSING',
      detail: '证据缺少产生时刻（无法证明「当轮可复跑」）',
    };
  }
  const at = parseInstant(evidenceAt);
  if (!at.ok) {
    return { id: 'construct-fail-closed', ok: false, reason: 'EVIDENCE_TIMESTAMP_MISSING', detail: '证据时刻不是带时区 ISO-8601' };
  }
  const ref = parseInstant(now);
  if (!ref.ok) return null;
  if (at.ms > ref.ms) {
    return { id: 'construct-fail-closed', ok: false, reason: 'EVIDENCE_IN_FUTURE', detail: '证据时刻晚于决策基准时刻' };
  }
  if (ref.ms - at.ms > SWITCH_PLAN_EVIDENCE_MAX_AGE_MS) {
    return { id: 'construct-fail-closed', ok: false, reason: 'EVIDENCE_STALE', detail: '证据超过 24h，必须当轮重跑' };
  }
  return null;
}

/**
 * 计算切换计划。纯函数：同样的输入永远得到同样的输出，不读环境变量、不发请求、不写文件。
 */
export function planHealthProfileSwitch(input: SwitchPlanInput): SwitchPlan {
  const items: SwitchPlanItem[] = [];

  // 目标种类先判：未知种类一律 fail-closed（不猜「大概是想切 fhir」）
  const knownKinds: readonly string[] = ['memory', 'test-db-readonly', 'fhir-gateway'];
  if (!knownKinds.includes(input.target)) {
    items.push({
      id: 'construct-fail-closed',
      ok: false,
      reason: 'PLAN_TARGET_KIND_UNKNOWN',
      detail: `目标种类未知：${input.target}`,
    });
  } else if (input.current === 'unknown') {
    items.push({
      id: 'construct-fail-closed',
      ok: false,
      reason: 'EVIDENCE_MISSING',
      detail: '当前生效源无法确认（先跑 descriptor 只读端点取证）',
    });
  } else {
    const freshness = checkEvidenceFreshness(input.evidence.evidenceAt, input.now);
    items.push(
      freshness ?? {
        id: 'construct-fail-closed',
        ok: input.evidence.constructFailClosedProven,
        reason: input.evidence.constructFailClosedProven ? 'PLAN_ALLOW' : 'EVIDENCE_MISSING',
        detail: input.evidence.constructFailClosedProven ? '构造期 fail-closed 三类正反例已跑过' : '构造期 fail-closed 未取证',
      },
    );
  }

  items.push({
    id: 'read-only-dual-proof',
    ok: input.evidence.readOnlyDualProofProven,
    reason: input.evidence.readOnlyDualProofProven ? 'PLAN_ALLOW' : 'EVIDENCE_MISSING',
    detail: input.evidence.readOnlyDualProofProven ? '只读事务 + 语句白名单 / FHIR 仅 GET 已证明' : '只读双重证明未取证',
  });

  items.push(checkLimits(input.limits));
  items.push(checkProbeHosts(input.evidence.loopbackProbeHosts));
  items.push(checkClassification(input.evidence));

  const rollbackOk = input.evidence.rollbackToMemoryProven;
  items.push({
    id: 'rollback-one-line',
    ok: rollbackOk,
    reason: rollbackOk ? 'PLAN_ALLOW' : 'ROLLBACK_UNPROVEN',
    detail: rollbackOk ? 'HEALTH_PROFILE_SOURCE=memory 一行回滚已演练' : '回滚未演练（切过去就回不来）',
  });

  // FHIR 网关目标额外硬前提：配置必须可用（仅判存在性/结构，不读令牌明文）
  let configBlock: SwitchPlanReasonCode | null = null;
  if (input.target === 'fhir-gateway') {
    const fhir = input.fhir;
    if (!fhir || !baseUrlAccepted(fhir.baseUrl)) {
      configBlock = 'FHIR_BASE_URL_INVALID';
    } else if (!fhir.tokenPresent) {
      configBlock = 'FHIR_TOKEN_MISSING';
    }
  }

  const allItemsOk = items.every((item) => item.ok);
  const firstBlocking = items.find((item) => !item.ok)?.reason ?? null;

  if (input.target === input.current && allItemsOk && configBlock === null) {
    return { decision: 'noop', blockingReason: null, items, allItemsOk, networkUsed: false };
  }

  if (!allItemsOk) {
    return { decision: 'block', blockingReason: firstBlocking, items, allItemsOk, networkUsed: false };
  }

  if (configBlock !== null) {
    return { decision: 'block', blockingReason: configBlock, items, allItemsOk, networkUsed: false };
  }

  return { decision: 'allow', blockingReason: null, items, allItemsOk, networkUsed: false };
}
