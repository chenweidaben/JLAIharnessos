/**
 * 健康画像域 · 访问审计口径预留（S27-C3，默认关闭、零库写入）
 *
 * 为什么需要：
 *  - 画像属 PHI 派生视图，`patient_profile:read` 的每次读取都应可追溯"谁、何时、看了谁的画像、
 *    结果如何"，但**本轮不写审计链**（`audit.*` 零写入，等 seq1647 备份授权）；
 *  - 因此先把**口径**冻结成纯函数：字段集、脱敏方式、结果码字典、开关语义都进代码与用例，
 *    等授权到位只需接 sink，不用改口径（口径漂移比接库更贵）。
 *
 * 三条硬约束：
 *  1) 开关 `MEDMUSE_PROFILE_ACCESS_LOG` 默认 **off**；只有逐字 `on` 才开启，未知取值一律 off（fail-safe）；
 *  2) 事件**只含哈希后的患者引用**，不含 patientRef 原文、姓名、证件号、电话、生日等任何直接标识符；
 *  3) 本模块不触库、不写 `audit.*`、不发通知——只产出一行结构化 JSON，由调用方决定 sink。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { createHash } from 'node:crypto';

export const PROFILE_ACCESS_LOG_MODES = ['off', 'on'] as const;
export type ProfileAccessLogMode = (typeof PROFILE_ACCESS_LOG_MODES)[number];

/** 审计结果码（字典即契约；新增码必须同步本数组与设计文档 §5.4） */
export const PROFILE_ACCESS_OUTCOMES = ['OK', 'PERMISSION_DENIED', 'BAD_REQUEST', 'INTERNAL_ERROR'] as const;
export type ProfileAccessOutcome = (typeof PROFILE_ACCESS_OUTCOMES)[number];

/** 事件字段集（顺序即输出键序，便于逐字比对与日志检索） */
export const PROFILE_ACCESS_EVENT_FIELDS = [
  'event',
  'patientRefHash',
  'hashAlgorithm',
  'actorId',
  'permissionCode',
  'outcome',
  'occurredAt',
  'asOf',
  'source',
  'mappingMode',
  'labelRegistryVersion',
] as const;

export const PROFILE_ACCESS_EVENT_NAME = 'profile_access' as const;

/**
 * 患者维度「不适用」的显式取值（S35-C2）。
 *
 * 运维只读端点（`/source`、`/transport`）不针对任何患者，**不得伪造 patientRef**：
 * 因此 `patientRefHash` / `hashAlgorithm` / `asOf` 三个患者相关字段统一写这个显式值，
 * 而不是塞一个空串、假哈希或「任意一个患者」。审计侧看到它就表示「本事件与患者维度无关」。
 */
export const PROFILE_ACCESS_PATIENT_SCOPE_NOT_APPLICABLE = 'not-applicable' as const;

/** 哈希算法标识：患者维度事件恒 `sha256`；非患者维度事件恒 `not-applicable`（不构成哈希） */
export type ProfileAccessHashAlgorithm = 'sha256' | typeof PROFILE_ACCESS_PATIENT_SCOPE_NOT_APPLICABLE;

/**
 * 非患者维度事件的 `source` 前缀：`endpoint:<path>`。
 * 患者维度事件的 `source` 仍是数据源 kind（`memory` / `test-db-readonly` / `fhir-gateway`），
 * 两者用前缀区分，字段集不变（仍是同一套固定字段）。
 */
export const PROFILE_ACCESS_ENDPOINT_SOURCE_PREFIX = 'endpoint:' as const;

/** 开关解析：只认 `on`（大小写/空白不敏感）；其余一律 off */
export function resolveProfileAccessLogMode(
  env: Record<string, string | undefined> = process.env,
): ProfileAccessLogMode {
  const raw = env.MEDMUSE_PROFILE_ACCESS_LOG?.trim().toLowerCase();
  return raw === 'on' ? 'on' : 'off';
}

/**
 * 患者引用哈希：`sha256:` + 64 位十六进制。
 * 用途只是"同人可关联、不可反查"，不加盐（同一引用在多个系统间可对齐）；
 * 若未来需要防字典攻击，改用带 KMS 盐的 HMAC——那属于接入阶段的口径变更，须走评审。
 */
export function hashPatientRef(patientRef: string): string {
  const digest = createHash('sha256').update(patientRef, 'utf8').digest('hex');
  return `sha256:${digest}`;
}

export interface ProfileAccessEventInput {
  readonly patientRef: string;
  readonly actorId: string | null;
  readonly permissionCode: string;
  readonly outcome: ProfileAccessOutcome;
  readonly occurredAt: string;
  readonly asOf: string;
  readonly source: string;
  readonly mappingMode: string;
  readonly labelRegistryVersion: string;
}

export interface ProfileAccessEvent {
  readonly event: typeof PROFILE_ACCESS_EVENT_NAME;
  readonly patientRefHash: string;
  readonly hashAlgorithm: ProfileAccessHashAlgorithm;
  readonly actorId: string | null;
  readonly permissionCode: string;
  readonly outcome: ProfileAccessOutcome;
  readonly occurredAt: string;
  readonly asOf: string;
  readonly source: string;
  readonly mappingMode: string;
  readonly labelRegistryVersion: string;
}

/**
 * 纯函数：输入含直接标识符的调用上下文，输出**只有哈希**的审计事件。
 * 返回值冻结，避免调用方顺手塞回 patientRef。
 */
export function buildProfileAccessEvent(input: ProfileAccessEventInput): ProfileAccessEvent {
  if (!PROFILE_ACCESS_OUTCOMES.includes(input.outcome)) {
    throw new Error(`[profile-access-log] 未登记的结果码：${String(input.outcome)}`);
  }
  if (input.patientRef.trim() === '') {
    throw new Error('[profile-access-log] patientRef 不能为空（空引用无法追溯，也不该静默记成匿名）');
  }
  if (input.permissionCode.trim() === '') {
    throw new Error('[profile-access-log] permissionCode 不能为空（审计必须能回答"凭哪个码读的"）');
  }
  return Object.freeze({
    event: PROFILE_ACCESS_EVENT_NAME,
    patientRefHash: hashPatientRef(input.patientRef),
    hashAlgorithm: 'sha256' as const,
    actorId: input.actorId,
    permissionCode: input.permissionCode,
    outcome: input.outcome,
    occurredAt: input.occurredAt,
    asOf: input.asOf,
    source: input.source,
    mappingMode: input.mappingMode,
    labelRegistryVersion: input.labelRegistryVersion,
  });
}

/**
 * S35-C2：运维只读端点（`/source`、`/transport`）的审计事件输入。
 * 注意这里**没有 patientRef 字段**——类型层面就不给伪造的机会。
 */
export interface ProfileAccessEndpointEventInput {
  /** 被访问的端点路径（必须以 `/` 开头，且只允许字母数字与 `._/-`） */
  readonly endpointPath: string;
  readonly actorId: string | null;
  readonly permissionCode: string;
  readonly outcome: ProfileAccessOutcome;
  readonly occurredAt: string;
  readonly mappingMode: string;
  readonly labelRegistryVersion: string;
}

const ENDPOINT_PATH_RE = /^\/[A-Za-z0-9._/-]*$/;

/**
 * 非患者维度事件：字段集与患者维度**完全相同**（`PROFILE_ACCESS_EVENT_FIELDS` 一字不改），
 * 但 `patientRefHash` / `hashAlgorithm` / `asOf` 写显式「不适用」值，
 * `source` 写 `endpoint:<path>`，绝不伪造 patientRef、绝不塞假哈希。
 */
export function buildProfileAccessEndpointEvent(input: ProfileAccessEndpointEventInput): ProfileAccessEvent {
  if (!PROFILE_ACCESS_OUTCOMES.includes(input.outcome)) {
    throw new Error(`[profile-access-log] 未登记的结果码：${String(input.outcome)}`);
  }
  if (!ENDPOINT_PATH_RE.test(input.endpointPath)) {
    throw new Error(`[profile-access-log] endpointPath 非法：${input.endpointPath}（必须以 / 开头且不含查询串/片段）`);
  }
  if (input.permissionCode.trim() === '') {
    throw new Error('[profile-access-log] permissionCode 不能为空（审计必须能回答"凭哪个码读的"）');
  }
  return Object.freeze({
    event: PROFILE_ACCESS_EVENT_NAME,
    patientRefHash: PROFILE_ACCESS_PATIENT_SCOPE_NOT_APPLICABLE,
    hashAlgorithm: PROFILE_ACCESS_PATIENT_SCOPE_NOT_APPLICABLE,
    actorId: input.actorId,
    permissionCode: input.permissionCode,
    outcome: input.outcome,
    occurredAt: input.occurredAt,
    asOf: PROFILE_ACCESS_PATIENT_SCOPE_NOT_APPLICABLE,
    source: `${PROFILE_ACCESS_ENDPOINT_SOURCE_PREFIX}${input.endpointPath}`,
    mappingMode: input.mappingMode,
    labelRegistryVersion: input.labelRegistryVersion,
  });
}

/** 该事件是否属于「非患者维度」（便于审计侧分流；纯判值，不看调用点） */
export function isNonPatientScopeEvent(event: ProfileAccessEvent): boolean {
  return event.hashAlgorithm === PROFILE_ACCESS_PATIENT_SCOPE_NOT_APPLICABLE;
}

/** 单行结构化输出（无换行、键序固定；sink 侧只做 append，不做再加工） */
export function renderProfileAccessLine(event: ProfileAccessEvent): string {
  const ordered: Record<string, unknown> = {};
  for (const field of PROFILE_ACCESS_EVENT_FIELDS) ordered[field] = event[field];
  return JSON.stringify(ordered);
}

/** 可注入 sink（测试用收集器，生产接 stdout/日志管道；本模块不预置任何写库实现） */
export interface ProfileAccessSink {
  write(line: string): void;
}

/**
 * 开关门：off 一律不产出（返回 false 且不调用 sink）。
 * 只有 mode==='on' 才渲染一行并写入 sink；sink 抛错不吞（宁可让日志故障可见）。
 */
export function emitProfileAccessEvent(
  mode: ProfileAccessLogMode,
  event: ProfileAccessEvent,
  sink: ProfileAccessSink,
): boolean {
  if (mode !== 'on') return false;
  sink.write(renderProfileAccessLine(event));
  return true;
}
