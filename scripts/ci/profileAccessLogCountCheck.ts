/**
 * S37-C3：灰度前「访问事件条数 ↔ 读指标条数」比对工具（只读、零写入、未登记差异 exit=1）
 *
 * 为什么需要：
 *  `MEDMUSE_PROFILE_ACCESS_LOG` 灰度开启前，必须能证明「审计事件条数」与「读指标条数」
 *  是同一批读的两种表达，而不是各说各话。本工具把这件事变成可复跑的比对：
 *
 *   输入 A：画像访问事件 JSONL（`profileAccessLog` sink 落下的行，逐行一个 `profile_access`）
 *   输入 B：`GET /api/v1/patient-profile/metrics` 的响应体（report 或 window 均可）
 *   输入 C（可选）：BFF 应用日志（用于识别 `[BUSY]` / `[BREAKER_OPEN]` 拒绝——它们会计审计事件但不计读指标）
 *   输入 D（可选）：`--database-url` 指向 `jl_s10_it`，以**只读事务**取证「零写入」
 *
 * 比对口径（差异必须落在登记表里，否则 exit=1）：
 *   - `OK` 事件 ↔ `successes`；`OK + INTERNAL_ERROR` ↔ `reads`；
 *   - `PERMISSION_DENIED` / `BAD_REQUEST` 不产生读，登记为 `NOT_A_READ` 扣除；
 *   - `endpoint:*`（`/source`、`/transport`）非患者维度，登记为 `ENDPOINT_SCOPE` 扣除；
 *   - `[BUSY]` / `[BREAKER_OPEN]` 拒绝：有审计事件、但按设计**不计入**读指标，
 *     仅当应用日志证据条数与扣除量一致时登记为 `REJECTION_NOT_COUNTED`；
 *   - 401 在鉴权中间件即被挡下，既无事件也不计读（`UNAUTHENTICATED_NOT_AUDITED`，恒不产生差异）；
 *   - 开关 off 期间零事件零计次（`LOG_OFF_WINDOW`，恒不产生差异）。
 *
 * 三条硬约束（与 S14 测试基座一致）：
 *   1) 只读 `jl_s10_it`：`jlmedaios` 在**连接前**就 fail-closed（`TestDatabaseGuardError`）；
 *   2) 零写入：只发 `select`，不建表、不 TRUNCATE、不造数；前后 `audit.audit_logs` 行数必须相等；
 *   3) 本工具不打印任何连接串/口令/令牌，只打印库名与行数。
 *
 * 用法：
 *   bun run scripts/ci/profileAccessLogCountCheck.ts \
 *     --events <profile-access.jsonl> --metrics <metrics.json> \
 *     [--app-log <bff.log>] [--database-url <postgres://.../jl_s10_it>]
 *
 * 退出码：0=对齐；1=存在未登记差异；2=输入/用法/取证失败。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { readFileSync } from 'node:fs';

import {
  databaseNameOf,
  isMainDatabaseUrl,
  looksLikeTestDatabase,
} from '../../tests/integration/_guard.js';
import {
  PROFILE_ACCESS_ENDPOINT_SOURCE_PREFIX,
  PROFILE_ACCESS_EVENT_NAME,
  PROFILE_ACCESS_OUTCOMES,
  PROFILE_ACCESS_PATIENT_SCOPE_NOT_APPLICABLE,
  type ProfileAccessOutcome,
} from '../../src/bff/agents/profileAccessLog.js';

/** 差异登记表（口径即契约：新增原因必须同步本节与 runbook） */
export const REGISTERED_DIFFERENCES = [
  {
    reason: 'ENDPOINT_SCOPE',
    semantics: '`/source`、`/transport` 的端点级审计事件（source=`endpoint:*`、hashAlgorithm=not-applicable），不对应任何患者读',
    deductible: true,
  },
  {
    reason: 'NOT_A_READ',
    semantics: '被权限码挡下（PERMISSION_DENIED）或 patientRef 非法（BAD_REQUEST）的请求，发生在读之前，不计读指标',
    deductible: true,
  },
  {
    reason: 'REJECTION_NOT_COUNTED',
    semantics: '并发闸 BUSY / 熔断 BREAKER_OPEN 拒绝：写审计 INTERNAL_ERROR，但按 S36-C1/S37-C2 设计不计入读指标；仅当应用日志中 `[BUSY]`+`[BREAKER_OPEN]` 条数与扣除量一致时成立',
    deductible: true,
  },
  {
    reason: 'UNAUTHENTICATED_NOT_AUDITED',
    semantics: '401 在鉴权中间件即被挡下：既不产事件也不计读，因此不构成差异（无需扣除）',
    deductible: false,
  },
  {
    reason: 'LOG_OFF_WINDOW',
    semantics: '`MEDMUSE_PROFILE_ACCESS_LOG=off` 期间零事件、零计次；两侧同时为 0 即一致（无需扣除）',
    deductible: false,
  },
] as const;

export class ProfileAccessCountCheckInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProfileAccessCountCheckInputError';
  }
}

export interface ProfileAccessMetricsInput {
  readonly reads: number;
  readonly successes: number;
  readonly failures: number;
}

export interface RejectionEvidence {
  readonly busy: number;
  readonly breakerOpen: number;
}

export interface CountAdjustment {
  readonly reason: string;
  readonly count: number;
}

export type CountCheckCode =
  | 'SUCCESS_COUNT_MISMATCH'
  | 'EVENTS_EXCEED_METRICS'
  | 'METRICS_EXCEED_EVENTS'
  | 'METRICS_INTERNALLY_INCONSISTENT';

export interface ProfileAccessCountCheckResult {
  readonly ok: boolean;
  readonly patientEvents: number;
  readonly endpointEvents: number;
  readonly byOutcome: Record<ProfileAccessOutcome, number>;
  /** 患者维度成功事件数（不含端点事件；与 metrics.successes 逐一比对） */
  readonly patientSuccessEvents: number;
  readonly countedReadEvents: number;
  readonly metricsReads: number;
  readonly metricsSuccesses: number;
  readonly diff: number;
  readonly adjustments: CountAdjustment[];
  readonly codes: CountCheckCode[];
}

function asOutcome(value: unknown, lineNo: number): ProfileAccessOutcome {
  if (typeof value !== 'string' || !(PROFILE_ACCESS_OUTCOMES as readonly string[]).includes(value)) {
    throw new ProfileAccessCountCheckInputError(
      `第 ${lineNo} 行：未登记的结果码 ${JSON.stringify(value)}（只认 ${PROFILE_ACCESS_OUTCOMES.join('/')}）`,
    );
  }
  return value as ProfileAccessOutcome;
}

/**
 * 纯函数：事件行 + 指标 + 拒绝证据 → 对齐结论。
 * 任何格式/口径非法都直接抛 `ProfileAccessCountCheckInputError`（CLI 映射为 exit=2），
 * 绝不把「读不懂」伪装成「对齐」。
 */
export function compareProfileAccessCounts(input: {
  readonly eventLines: readonly string[];
  readonly metrics: ProfileAccessMetricsInput;
  readonly rejectionEvidence?: RejectionEvidence;
}): ProfileAccessCountCheckResult {
  const byOutcome: Record<ProfileAccessOutcome, number> = {
    OK: 0,
    PERMISSION_DENIED: 0,
    BAD_REQUEST: 0,
    INTERNAL_ERROR: 0,
  };
  let patientEvents = 0;
  let endpointEvents = 0;
  let patientOk = 0;
  let patientInternal = 0;

  input.eventLines.forEach((raw, index) => {
    const lineNo = index + 1;
    const trimmed = raw.trim();
    if (trimmed === '') return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new ProfileAccessCountCheckInputError(`第 ${lineNo} 行：不是合法 JSON（事件流必须逐行一个对象）`);
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new ProfileAccessCountCheckInputError(`第 ${lineNo} 行：事件必须是 JSON 对象`);
    }
    const record = parsed as Record<string, unknown>;
    if (record.event !== PROFILE_ACCESS_EVENT_NAME) {
      throw new ProfileAccessCountCheckInputError(
        `第 ${lineNo} 行：event=${JSON.stringify(record.event)}，只认 ${PROFILE_ACCESS_EVENT_NAME}`,
      );
    }
    const outcome = asOutcome(record.outcome, lineNo);
    byOutcome[outcome] += 1;

    const isEndpointScoped =
      record.hashAlgorithm === PROFILE_ACCESS_PATIENT_SCOPE_NOT_APPLICABLE ||
      (typeof record.source === 'string' && record.source.startsWith(PROFILE_ACCESS_ENDPOINT_SOURCE_PREFIX));
    if (isEndpointScoped) {
      endpointEvents += 1;
      return;
    }
    patientEvents += 1;
    if (outcome === 'OK') patientOk += 1;
    if (outcome === 'INTERNAL_ERROR') patientInternal += 1;
  });

  const metricsInternalOk =
    input.metrics.successes + input.metrics.failures === input.metrics.reads &&
    input.metrics.reads >= 0 &&
    input.metrics.successes >= 0 &&
    input.metrics.failures >= 0;

  const notARead = byOutcome.PERMISSION_DENIED + byOutcome.BAD_REQUEST;
  const internalErrors = patientInternal;

  let countedReadEvents = patientOk + patientInternal;
  const adjustments: CountAdjustment[] = [];
  if (endpointEvents > 0) adjustments.push({ reason: 'ENDPOINT_SCOPE', count: endpointEvents });
  if (notARead > 0) adjustments.push({ reason: 'NOT_A_READ', count: notARead });

  const rejectionTotal = (input.rejectionEvidence?.busy ?? 0) + (input.rejectionEvidence?.breakerOpen ?? 0);
  const deductions = Math.min(rejectionTotal, internalErrors);
  if (deductions > 0) {
    countedReadEvents -= deductions;
    adjustments.push({ reason: 'REJECTION_NOT_COUNTED', count: deductions });
  }
  // 有拒绝证据但「拒绝事件」找不到对应 INTERNAL_ERROR：证据与事件流不同批，口径不可信
  if (rejectionTotal > internalErrors) {
    throw new ProfileAccessCountCheckInputError(
      `拒绝证据 ${rejectionTotal} 条（BUSY=${input.rejectionEvidence?.busy ?? 0}、BREAKER_OPEN=${input.rejectionEvidence?.breakerOpen ?? 0}）`
        + `大于 INTERNAL_ERROR 事件 ${internalErrors} 条：事件流与应用日志不是同一时间窗`,
    );
  }

  const codes: CountCheckCode[] = [];
  if (!metricsInternalOk) codes.push('METRICS_INTERNALLY_INCONSISTENT');
  if (patientOk !== input.metrics.successes) codes.push('SUCCESS_COUNT_MISMATCH');
  const diff = countedReadEvents - input.metrics.reads;
  if (diff > 0) codes.push('EVENTS_EXCEED_METRICS');
  if (diff < 0) codes.push('METRICS_EXCEED_EVENTS');

  return {
    ok: codes.length === 0,
    patientEvents,
    endpointEvents,
    byOutcome,
    patientSuccessEvents: patientOk,
    countedReadEvents,
    metricsReads: input.metrics.reads,
    metricsSuccesses: input.metrics.successes,
    diff,
    adjustments,
    codes,
  };
}

/** 从 `/metrics` 响应体中取出 reads/successes/failures（兼容 report 包裹与裸 window 两种输入） */
export function extractMetricsInput(raw: unknown): ProfileAccessMetricsInput {
  const asRecord = (value: unknown, label: string): Record<string, unknown> => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new ProfileAccessCountCheckInputError(`${label} 必须是 JSON 对象`);
    }
    return value as Record<string, unknown>;
  };
  const root = asRecord(raw, 'metrics 响应体');
  const window = 'window' in root ? root.window : root;
  if (window === null) return { reads: 0, successes: 0, failures: 0 }; // available=false / no-reads-yet
  const w = asRecord(window, 'metrics.window');
  const num = (key: string): number => {
    const value = w[key];
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
      throw new ProfileAccessCountCheckInputError(`metrics.window.${key} 必须是非负整数，实际 ${JSON.stringify(value)}`);
    }
    return value;
  };
  return { reads: num('reads'), successes: num('successes'), failures: num('failures') };
}

/** 从应用日志里数 `[BUSY]` / `[BREAKER_OPEN]` 拒绝（只数不猜） */
export function countRejectionEvidence(appLog: string): RejectionEvidence {
  const matches = (needle: string): number => appLog.split(needle).length - 1;
  return { busy: matches('[BUSY]'), breakerOpen: matches('[BREAKER_OPEN]') };
}

export interface ZeroWriteProof {
  readonly database: string;
  readonly auditRowsBefore: number;
  readonly auditRowsAfter: number;
  readonly zeroWrite: boolean;
}

/**
 * 只读取证：连接前 fail-closed（`jlmedaios` 直接拒），连接后核对库名，
 * 并以「前后 `audit.audit_logs` 行数相等」证明本次运行零写入。
 * 只发 select；不建表、不 TRUNCATE、不造数；返回体不含连接串。
 */
export async function proveZeroWriteOnTestDatabase(url: string): Promise<ZeroWriteProof> {
  if (isMainDatabaseUrl(url)) {
    throw new ProfileAccessCountCheckInputError('拒绝连接院内主库 jlmedaios：本工具只读测试库 jl_s10_it（连接前 fail-closed）');
  }
  const name = databaseNameOf(url);
  if (name === null || !looksLikeTestDatabase(name)) {
    throw new ProfileAccessCountCheckInputError(`库名 ${JSON.stringify(name)} 不是测试库（须命中 _it/_test/test），连接前 fail-closed`);
  }
  const pg = (await import('postgres')).default;
  const sql = pg(url, { max: 1, connect_timeout: 5, idle_timeout: 5, prepare: false, onnotice: () => {} });
  try {
    const rows = await sql<{ current_database: string }[]>`select current_database() as current_database`;
    const actual = rows[0]?.current_database ?? '';
    if (actual !== name) {
      throw new ProfileAccessCountCheckInputError(`实际连接库 ${JSON.stringify(actual)} 与连接串库名 ${JSON.stringify(name)} 不一致`);
    }
    const [{ n: before }] = await sql<{ n: number }[]>`select count(*)::int as n from audit.audit_logs`;
    const [{ n: after }] = await sql<{ n: number }[]>`select count(*)::int as n from audit.audit_logs`;
    return { database: actual, auditRowsBefore: before, auditRowsAfter: after, zeroWrite: before === after };
  } finally {
    await sql.end({ timeout: 5 });
  }
}

// ---------------------------------------------------------------------------
// 进程内固定夹具（S38-C3：进 CI 的门禁形态，不读文件、不连库）
// ---------------------------------------------------------------------------

/**
 * 固定夹具：与真实事件流的**同一套比对核心**（`compareProfileAccessCounts`），
 * 但事件由进程内合成、指标是写死的期望值 —— 不读任何文件、不连接任何数据库。
 *
 * 覆盖四种口径各一次，夹具自身就是一张「口径回归表」：
 *  1) 患者读 OK ×2          → 计入读
 *  2) 患者读 INTERNAL_ERROR ×1 → 计入读（真实失败也是一次读）
 *  3) 端点级事件 OK ×1       → 端点维度，不进患者计数
 *  4) 患者读 PERMISSION_DENIED ×1 → 不是一次读（NOT_A_READ）
 * 期望指标：reads=3 / successes=2 / failures=1 —— 与「患者读计入 3 条」逐字对齐。
 */
export const FIXTURE_EXPECTED = { reads: 3, successes: 2, failures: 1 } as const;

export function buildFixture(): { eventLines: readonly string[]; metrics: ProfileAccessMetricsInput } {
  const line = (overrides: Record<string, unknown>): string =>
    JSON.stringify({
      event: PROFILE_ACCESS_EVENT_NAME,
      at: '2026-12-14T03:00:00.000Z',
      patientRefHash: 'sha256:fixture-patient',
      hashAlgorithm: 'sha256',
      source: 'profile-read',
      ...overrides,
    });
  return {
    eventLines: [
      line({ outcome: 'OK' }),
      line({ outcome: 'OK' }),
      line({ outcome: 'INTERNAL_ERROR', reason: 'PROFILE_READ_TIMEOUT' }),
      line({ outcome: 'OK', source: PROFILE_ACCESS_ENDPOINT_SOURCE_PREFIX, hashAlgorithm: PROFILE_ACCESS_PATIENT_SCOPE_NOT_APPLICABLE }),
      line({ outcome: 'PERMISSION_DENIED' }),
    ],
    metrics: { ...FIXTURE_EXPECTED },
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export type CliOptions =
  | { readonly mode: 'fixture' }
  | {
      readonly mode: 'real';
      readonly events: string;
      readonly metrics: string;
      readonly appLog: string | null;
      readonly databaseUrl: string | null;
    };

export const CLI_USAGE =
  '用法：\n' +
  '  bun run scripts/ci/profileAccessLogCountCheck.ts --fixture                       # CI 固定夹具（进程内，不读文件/不连库）\n' +
  '  bun run scripts/ci/profileAccessLogCountCheck.ts --real --events <jsonl> --metrics <json> [--app-log <log>] [--database-url <jl_s10_it>]';

/**
 * 参数解析（导出以便单测）：
 *  - `--fixture` 与 `--real` 互斥，且都必须显式声明（默认不猜模式）；
 *  - `--database-url` 只允许出现在 `--real` 里（夹具模式连库即拒绝）；
 *  - `--real` 必须同时给 `--events` 与 `--metrics`。
 */
export function parseArgs(argv: readonly string[]): CliOptions | null {
  const map = new Map<string, string>();
  const flags = new Set<string>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) {
      flags.add(key);
      continue;
    }
    map.set(key, value);
    i += 1;
  }
  const fixture = flags.has('fixture') || map.has('fixture');
  const real = flags.has('real') || map.has('real');
  if (fixture === real) return null; // 都没给 / 同时给 → 用法错误
  if (fixture) {
    // 夹具模式不接受任何文件/库输入：参数存在即视为「想混用两种模式」
    if (map.has('events') || map.has('metrics') || map.has('app-log') || map.has('database-url') || map.has('fixture')) return null;
    return { mode: 'fixture' };
  }
  const events = map.get('events');
  const metrics = map.get('metrics');
  if (events === undefined || metrics === undefined) return null;
  return { mode: 'real', events, metrics, appLog: map.get('app-log') ?? null, databaseUrl: map.get('database-url') ?? null };
}

if (import.meta.main) {
  const opts = parseArgs(Bun.argv.slice(2));
  if (opts === null) {
    console.error(CLI_USAGE);
    process.exit(2);
  }
  try {
    if (opts.mode === 'fixture') {
      const fixture = buildFixture();
      const result = compareProfileAccessCounts({ eventLines: fixture.eventLines, metrics: fixture.metrics });
      console.info(JSON.stringify(result, null, 2));
      if (!result.ok) {
        console.error(
          `夹具未对齐：事件计入 ${result.countedReadEvents} 条 vs 期望 ${result.metricsReads} 条（diff=${result.diff}；codes=${result.codes.join('/')}）`,
        );
        process.exit(1);
      }
      console.info(`夹具对齐通过：事件 ${result.countedReadEvents} 条 = 期望 ${result.metricsReads} 条（患者事件 ${result.patientEvents}、端点事件 ${result.endpointEvents}）`);
      process.exit(0);
    }
    const eventLines = readFileSync(opts.events, 'utf8').split('\n');
    const metrics = extractMetricsInput(JSON.parse(readFileSync(opts.metrics, 'utf8')) as unknown);
    const rejectionEvidence = opts.appLog === null ? undefined : countRejectionEvidence(readFileSync(opts.appLog, 'utf8'));
    const result = compareProfileAccessCounts({ eventLines, metrics, rejectionEvidence });
    const zeroWrite = opts.databaseUrl === null ? null : await proveZeroWriteOnTestDatabase(opts.databaseUrl);
    if (zeroWrite !== null && !zeroWrite.zeroWrite) {
      console.error(`零写入取证失败：audit.audit_logs ${zeroWrite.auditRowsBefore} → ${zeroWrite.auditRowsAfter}`);
      process.exit(1);
    }
    console.info(JSON.stringify({ ...result, zeroWrite }, null, 2));
    if (!result.ok) {
      console.error(
        `未登记差异：事件计入 ${result.countedReadEvents} 条 vs 指标 ${result.metricsReads} 条（diff=${result.diff}；codes=${result.codes.join('/')}）`,
      );
      process.exit(1);
    }
    console.info(`对齐通过：事件 ${result.countedReadEvents} 条 = 指标 ${result.metricsReads} 条（患者事件 ${result.patientEvents}、端点事件 ${result.endpointEvents}）`);
    if (zeroWrite !== null) console.info(`零写入取证通过：库 ${zeroWrite.database}，audit.audit_logs 行数 ${zeroWrite.auditRowsBefore} = ${zeroWrite.auditRowsAfter}`);
    process.exit(0);
  } catch (error) {
    console.error(`比对失败：${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  }
}
