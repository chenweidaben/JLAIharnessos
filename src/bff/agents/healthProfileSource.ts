/**
 * 健康画像域 · 只读数据源适配器（S24-C1）
 *
 * 定位（本轮边界，写进报告与设计文档）：
 *  - **未接真实临床数据源**。本轮只交付「接口 + 安全边界」：
 *    · `HealthProfileSource` 接口；
 *    · `MemoryHealthProfileSource`（默认，测试/演示用，零 IO）；
 *    · `TestDbReadOnlyHealthProfileSource`（仅 `jl_s10_it`，只 SELECT）。
 *  - 真实数据源接入方式（FHIR 网关 / 直连只读库）**等拍板**，本模块不预设。
 *
 * 三条 fail-closed 铁律（任何一条不满足即抛错，绝不静默降级）：
 *  1) 数据库名必须是 `jl_s10_it`，`jlmedaios` 与其它库一律拒绝（院内主库不读也不写）；
 *  2) 必须显式提供 `TEST_DATABASE_URL`（不从 `.env` 的 `DATABASE_URL` 回落，也不读主池）；
 *  3) 连接串不得与 `.env` 的 `DATABASE_URL` 逐字相同（防止「测试库配置其实就是主库」）；
 *  额外加固：host 仅允许 loopback（127.0.0.1 / localhost / ::1），防止误连院内网段。
 *
 * 双重只读保证：
 *  - 语句前缀拦截：只允许 SELECT / WITH / SHOW / EXPLAIN，其余（INSERT/UPDATE/DELETE/COPY/
 *    TRUNCATE/CALL/DO/MERGE…）在**发出前**抛出；
 *  - 事务只读：`BEGIN READ ONLY`，即便拦截被绕过，服务端也会拒绝写操作；
 *  - 每次读取记录 `statements`，并用 `assertNoWriteStatements()` 断言零写语句（测试与路由共用）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import postgres from 'postgres';

/**
 * 取数通道种类。S36-C2 起 `fhir-gateway` 也进入本联合：网关端口经 `asReadSource()` 适配后
 * 与内存源/只读库源同属「路由可读的数据源」，路由装配按 `HEALTH_PROFILE_SOURCE` 一视同仁。
 */
export type ProfileSourceKind = 'memory' | 'test-db-readonly' | 'fhir-gateway';

/**
 * 错误码运行时枚举（S33-C3）：类型与数组同源，供三侧贯通棘轮（后端枚举 → 路由码 → 前端文案）
 * 逐项比对。新增码必须同时加进数组，否则前端覆盖棘轮无法定位。
 */
export const HEALTH_PROFILE_SOURCE_ERROR_CODES = [
  'TEST_DATABASE_URL_MISSING',
  'INVALID_CONNECTION_STRING',
  'FORBIDDEN_DATABASE',
  'TEST_DATABASE_MUST_BE_JL_S10_IT',
  'NON_LOOPBACK_HOST',
  'ENV_IDENTICAL_TO_TEST_URL',
  'WRITE_STATEMENT_BLOCKED',
  'WRITE_STATEMENT_RECORDED',
  // S28-C1 读取期失败隔离（超时 / 连接 / 查询 / 行数上限 / 关闭异常）
  'PROFILE_READ_TIMEOUT',
  'PROFILE_READ_CONNECTION',
  'PROFILE_READ_QUERY',
  'PROFILE_READ_LIMIT_EXCEEDED',
  'PROFILE_READ_CLOSE',
  'PROFILE_READ_SOURCE_CLOSED',
  // S31-C1 可插拔端口：FHIR 网关（未配置 / 历史未实现码）
  'SOURCE_NOT_CONFIGURED',
  'SOURCE_NOT_IMPLEMENTED',
] as const;

export type HealthProfileSourceErrorCode = (typeof HEALTH_PROFILE_SOURCE_ERROR_CODES)[number];

export class HealthProfileSourceError extends Error {
  readonly code: HealthProfileSourceErrorCode;

  constructor(code: HealthProfileSourceErrorCode, message: string) {
    super(`[health-profile-source] ${code}: ${message}`);
    this.name = 'HealthProfileSourceError';
    this.code = code;
  }
}

/** 单次读取的行数统计（S29-C2：供前端「接近上限」提示；由服务端计算 nearLimit，前端零重算） */
export interface HealthProfileReadStats {
  /** 本次读取中单条查询返回的最大行数 */
  readonly rows: number;
  /** 生效的行数上限（maxRows） */
  readonly maxRows: number;
  /** rows ≥ maxRows × 0.8 且未触发截断时为 true（阈值由服务端固定，前端不再自行判断） */
  readonly nearLimit: boolean;
}

/**
 * `read` 段键全集（S30-C1：文档与代码同源的唯一清单）。
 * 双向守护：`PROFILE_READ_STATS_KEYS` 的每个值都必须是接口键，
 * 且下方 `_PROFILE_READ_STATS_KEY_GUARD` 穷举接口键 —— 接口加键而清单不加即编译失败。
 */
export const PROFILE_READ_STATS_KEYS = ['rows', 'maxRows', 'nearLimit'] as const;

export type ProfileReadStatsKey = (typeof PROFILE_READ_STATS_KEYS)[number];

/** 数据库里的画像 Bundle（本阶段只约定「取整包」这一种最小读取能力） */export interface HealthProfileBundleRead {
  /** 取数通道：memory / test-db-readonly / fhir-gateway（S32-C1 起网关走真实传输） */
  readonly kind: ProfileSourceKind | 'fhir-gateway';
  /** FHIR R4 Bundle 等价结构（内存对象，不落库、不回写） */
  readonly bundle: Record<string, unknown>;
  /** 本次读取实际发出的语句（只读审计用；内存源为空数组） */
  readonly statements: readonly string[];
  /** 数据源是否已接真实临床数据（本轮恒 false） */
  readonly realDataSourceConnected: false;
  /** 行数统计（内存源没有「行」的概念，为 null；前端据此决定是否提示接近上限） */
  readonly stats?: HealthProfileReadStats | null;
}

export interface HealthProfileSource {
  readonly kind: ProfileSourceKind;
  read(patientRef: string): Promise<HealthProfileBundleRead>;
}

// ---------------------------------------------------------------------------
// S28-C1 读取期护栏：显式超时 + 行数上限（默认值即生产口径）
// ---------------------------------------------------------------------------

/** 默认值即生产口径：单次画像读取 3s 超时、单条查询最多 500 行 */
export const PROFILE_READ_DEFAULTS = {
  timeoutMs: 3000,
  maxRows: 500,
} as const;

/**
 * 超时硬上限（S31-C1「超时上限」不变量）：任何实现都不得配置超过 30s 的单次读取超时，
 * 超过上限按「非法取值」处理回落默认值——避免一次慢上游把 BFF 线程/连接拖到分钟级。
 */
export const PROFILE_READ_TIMEOUT_MAX_MS = 30_000;

export interface ProfileReadLimits {
  readonly timeoutMs: number;
  readonly maxRows: number;
}

/** 环境变量 → 读取护栏；非法 / 缺失 / 非正数一律回落默认值（不放大上限） */
export function resolveProfileReadLimits(
  env: Record<string, string | undefined> = process.env,
): ProfileReadLimits {
  const parsePositive = (raw: string | undefined, fallback: number, max?: number): number => {
    if (raw === undefined) return fallback;
    const value = Number(raw.trim());
    if (!Number.isFinite(value) || !Number.isInteger(value) || value <= 0) return fallback;
    if (max !== undefined && value > max) return fallback;
    return value;
  };
  return {
    timeoutMs: parsePositive(env.PROFILE_READ_TIMEOUT_MS, PROFILE_READ_DEFAULTS.timeoutMs, PROFILE_READ_TIMEOUT_MAX_MS),
    maxRows: parsePositive(env.PROFILE_READ_MAX_ROWS, PROFILE_READ_DEFAULTS.maxRows),
  };
}

/**
 * 读隔离失败原因码全集（顺序即字典顺序）。
 * 运行期数组 + 类型派生同源：新增码只改这里，类型与文档生成自动跟上（避免「类型有、文档无」漂移）。
 */
export const PROFILE_READ_FAILURE_REASONS = [
  'TIMEOUT',
  'CONNECTION',
  'QUERY',
  'TRUNCATED',
  'CLOSE',
  'SOURCE_CLOSED',
] as const;

export type ProfileReadFailureReason = (typeof PROFILE_READ_FAILURE_REASONS)[number];

/** 接近上限阈值（S29-C2）：rows 达到 maxRows 的 80% 即提示，未触发截断也要提示 */
export const PROFILE_NEAR_LIMIT_RATIO = 0.8;

/**
 * 由「本次读取最大行数 + 生效上限」构造统计（纯函数）。
 * `nearLimit` 用整数比较（rows×10 ≥ maxRows×8）避免浮点误差；`maxRows<=0` 时恒 false。
 */
export function buildProfileReadStats(rows: number, maxRows: number): HealthProfileReadStats {
  const nearLimit = maxRows > 0 && rows * 10 >= maxRows * 8;
  return { rows, maxRows, nearLimit };
}

/** 编译期双向守护：接口新增键而 PROFILE_READ_STATS_KEYS 未跟上 → tsc 报错（仅类型，运行期零成本） */
const _PROFILE_READ_STATS_KEY_GUARD: Record<keyof HealthProfileReadStats, ProfileReadStatsKey> = {
  rows: 'rows',
  maxRows: 'maxRows',
  nearLimit: 'nearLimit',
};
void _PROFILE_READ_STATS_KEY_GUARD;

/** 反向守护：清单里的每个键都必须真的是接口键（清单多写一个键 → tsc 报错） */
const _PROFILE_READ_STATS_KEY_REVERSE: Record<ProfileReadStatsKey, keyof HealthProfileReadStats> = {
  rows: 'rows',
  maxRows: 'maxRows',
  nearLimit: 'nearLimit',
};
void _PROFILE_READ_STATS_KEY_REVERSE;


export interface ProfileReadFailure {
  readonly reason: ProfileReadFailureReason;
  readonly code: HealthProfileSourceErrorCode;
  /** 直接可用的 HTTP 状态：超时/连接/关闭 → 503（SERVICE_NOT_READY），查询/超限 → 500 */
  readonly httpStatus: 503 | 500;
  /** 业务错误码：503 → SERVICE_UNAVAILABLE(50300)，500 → INTERNAL_ERROR(50000) */
  readonly businessCode: 'SERVICE_NOT_READY' | 'INTERNAL_ERROR';
  readonly detail: string;
}

const CONNECTION_ERROR_HINTS = /(econnrefused|econnreset|epipe|timeout|timed out|terminated|connection|socket|closed|not connected)/i;

/** 是否为数据源错误（S31-C1：端口层与本模块共用同一判定，避免两处 `instanceof` 口径漂移） */
export function isHealthProfileSourceError(value: unknown): value is HealthProfileSourceError {
  return value instanceof HealthProfileSourceError;
}

/**
 * 读取异常 → 既有失败语义的统一映射（纯函数）。
 * 绝不把原始异常对象/连接串带进响应；只回 reason 与短 detail。
 */
export function classifyProfileReadFailure(error: unknown): ProfileReadFailure {
  const message = error instanceof Error ? error.message : String(error);
  if (isHealthProfileSourceError(error)) {
    switch (error.code) {
      case 'PROFILE_READ_TIMEOUT':
        return { reason: 'TIMEOUT', code: error.code, httpStatus: 503, businessCode: 'SERVICE_NOT_READY', detail: '画像数据源读取超时' };
      case 'PROFILE_READ_CONNECTION':
        return { reason: 'CONNECTION', code: error.code, httpStatus: 503, businessCode: 'SERVICE_NOT_READY', detail: '画像数据源连接不可用' };
      case 'PROFILE_READ_LIMIT_EXCEEDED':
        return { reason: 'TRUNCATED', code: error.code, httpStatus: 500, businessCode: 'INTERNAL_ERROR', detail: message };
      case 'PROFILE_READ_CLOSE':
        return { reason: 'CLOSE', code: error.code, httpStatus: 503, businessCode: 'SERVICE_NOT_READY', detail: '画像数据源关闭异常' };
      case 'PROFILE_READ_SOURCE_CLOSED':
        return { reason: 'SOURCE_CLOSED', code: error.code, httpStatus: 503, businessCode: 'SERVICE_NOT_READY', detail: '画像数据源已关闭，请重试或重启服务' };
      // S31-C1：网关未配置属「服务未就绪」（503，可配而不可用）；未实现属内部错误（500，代码缺陷）
      case 'SOURCE_NOT_CONFIGURED':
        return { reason: 'CONNECTION', code: error.code, httpStatus: 503, businessCode: 'SERVICE_NOT_READY', detail: '画像 FHIR 网关未配置（缺 baseUrl 或令牌）' };
      case 'SOURCE_NOT_IMPLEMENTED':
        // S32-C1 起网关已走真实传输，此码保留为历史兼容码（不再由网关抛出），语义仍归内部错误
        return { reason: 'QUERY', code: error.code, httpStatus: 500, businessCode: 'INTERNAL_ERROR', detail: '画像 FHIR 网关历史未实现码（S32-C1 起不再抛出）' };
      default:
        return { reason: 'QUERY', code: error.code, httpStatus: 500, businessCode: 'INTERNAL_ERROR', detail: message };
    }
  }
  if (CONNECTION_ERROR_HINTS.test(message)) {
    return {
      reason: 'CONNECTION',
      code: 'PROFILE_READ_CONNECTION',
      httpStatus: 503,
      businessCode: 'SERVICE_NOT_READY',
      detail: '画像数据源连接不可用',
    };
  }
  return { reason: 'QUERY', code: 'PROFILE_READ_QUERY', httpStatus: 500, businessCode: 'INTERNAL_ERROR', detail: message };
}

/** 允许的只读语句前缀（大小写不敏感） */
const READ_ONLY_PREFIXES = ['select', 'with', 'show', 'explain'] as const;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export interface TestDatabaseTarget {
  /** 归一化后的连接串（与入参一致，仅校验不改写） */
  readonly url: string;
  readonly database: string;
  readonly host: string;
}

/**
 * 校验并解析 `TEST_DATABASE_URL`（fail-closed）。
 *
 * @throws HealthProfileSourceError 任一铁律不满足
 */
export function parseTestDatabaseUrl(raw: string | null | undefined, envFileText: string | null): TestDatabaseTarget {
  if (raw === null || raw === undefined || raw.trim() === '') {
    throw new HealthProfileSourceError(
      'TEST_DATABASE_URL_MISSING',
      '必须显式设置 TEST_DATABASE_URL（不接受 .env 的 DATABASE_URL 回落，也不读主连接池）',
    );
  }
  const url = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new HealthProfileSourceError('INVALID_CONNECTION_STRING', `无法解析连接串：${url}`);
  }
  if (!/^postgres(ql)?:$/i.test(parsed.protocol)) {
    throw new HealthProfileSourceError('INVALID_CONNECTION_STRING', `只接受 postgres:// 或 postgresql://，收到 ${parsed.protocol}`);
  }

  const database = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
  if (database === '' || database === 'jlmedaios') {
    throw new HealthProfileSourceError(
      'FORBIDDEN_DATABASE',
      `禁止连接 "${database || '(空库名)'}"：院内主库 jlmedaios 既不可写也不可读`,
    );
  }
  if (database !== 'jl_s10_it') {
    throw new HealthProfileSourceError(
      'TEST_DATABASE_MUST_BE_JL_S10_IT',
      `只允许连接集成测试库 jl_s10_it，收到 "${database}"`,
    );
  }

  const host = parsed.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new HealthProfileSourceError(
      'NON_LOOPBACK_HOST',
      `只允许 loopback 主机（127.0.0.1 / localhost / ::1），收到 "${host}"（防止误连院内网段）`,
    );
  }

  const envUrl = envFileText === null ? null : readEnvDatabaseUrl(envFileText);
  if (envUrl !== null && envUrl === url) {
    throw new HealthProfileSourceError(
      'ENV_IDENTICAL_TO_TEST_URL',
      'TEST_DATABASE_URL 与 .env 的 DATABASE_URL 逐字相同——测试库配置实际上指向主库，拒绝启动',
    );
  }

  return { url, database, host };
}

/** 从 `.env` 文本里取出 `DATABASE_URL`（去引号、去行尾空白；缺失返回 null） */
export function readEnvDatabaseUrl(envFileText: string): string | null {
  for (const line of envFileText.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?DATABASE_URL\s*=\s*(.*)$/.exec(line);
    if (match === null) continue;
    let value = match[1].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    return value === '' ? null : value;
  }
  return null;
}

function normalizeStatementForCheck(text: string): string {
  // 去掉前导空白与 `--` 行注释只做前缀判定，不改变实际发出的语句
  return text.replace(/^[\s;]+/, '').replace(/^--[^\n]*\n/gm, '').trim().toLowerCase();
}

/** 语句前缀拦截：非只读语句在发出前抛出 */
export function assertReadOnlyStatement(text: string): void {
  const normalized = normalizeStatementForCheck(text);
  if (normalized === '') {
    throw new HealthProfileSourceError('WRITE_STATEMENT_BLOCKED', '空语句被拒绝');
  }
  const allowed = READ_ONLY_PREFIXES.some((prefix) => normalized.startsWith(prefix));
  if (!allowed) {
    throw new HealthProfileSourceError(
      'WRITE_STATEMENT_BLOCKED',
      `只允许 SELECT / WITH / SHOW / EXPLAIN，拦截到："${normalized.slice(0, 40)}"`,
    );
  }
}

/** 零写入断言：任何一条已发出的语句不是只读 → 抛错（供测试与运行时自检共用） */
export function assertNoWriteStatements(statements: readonly string[]): void {
  for (const statement of statements) {
    assertReadOnlyStatement(statement);
  }
}

/** 只读执行器（可注入，便于单测零 IO 验证拦截与事务语义） */
export interface ReadOnlyExecutor {
  /** 在只读事务里执行回调；回调拿到的 `q` 已挂载前缀拦截 */
  beginReadOnly<T>(fn: (q: (text: string, params?: readonly unknown[]) => Promise<unknown[]>) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** 基于 postgres.js 的只读执行器：独立连接（不复用主池、不读 .env） */
export function makePostgresReadOnlyExecutor(url: string): ReadOnlyExecutor {
  const sql = postgres(url, { max: 1, idle_timeout: 5, connect_timeout: 5, ssl: false });
  return {
    async beginReadOnly<T>(
      fn: (q: (text: string, params?: readonly unknown[]) => Promise<unknown[]>) => Promise<T>,
    ): Promise<T> {
      const run = sql.begin('read only', async (tx) => {
        // postgres.js 的事务句柄上有 `unsafe`；用结构化类型接收，避免 any 扩散
        const unsafeTx = tx as unknown as {
          unsafe: (text: string, params?: unknown[]) => Promise<unknown[]>;
        };
        const q = async (text: string, params?: readonly unknown[]): Promise<unknown[]> => {
          assertReadOnlyStatement(text);
          const rows = await unsafeTx.unsafe(text, params === undefined ? undefined : [...params]);
          return Array.from(rows as ArrayLike<unknown>);
        };
        return fn(q);
      });
      return run as unknown as Promise<T>;
    },
    async close(): Promise<void> {
      await sql.end({ timeout: 5 });
      // S27-C1 退出期收尾：`sql.end()` 返回时套接字关闭回调未必已跑完，
      // 而 bun 1.2.0 的测试运行器在 exit 期回收连接对象会与之竞争
      // （实测复现 STATUS_HEAP_CORRUPTION 0xC0000374，非确定性）。
      // 让出一轮宏任务把关闭回调排空，退出即稳定；不改变任何断言与查询语义。
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
    },
  };
}

function emptyBundle(): Record<string, unknown> {
  return { resourceType: 'Bundle', type: 'collection', entry: [] };
}

/** 内存 Bundle 源（默认）：零 IO、零库依赖；未登记的 patientRef 一律返回空 Bundle（缺数不补零） */
export class MemoryHealthProfileSource implements HealthProfileSource {
  readonly kind = 'memory' as const;
  private readonly bundles: ReadonlyMap<string, Record<string, unknown>>;

  constructor(bundles: ReadonlyMap<string, Record<string, unknown>> = new Map()) {
    this.bundles = bundles;
  }

  async read(patientRef: string): Promise<HealthProfileBundleRead> {
    const bundle = this.bundles.get(patientRef) ?? emptyBundle();
    return { kind: this.kind, bundle, statements: [], realDataSourceConnected: false, stats: null };
  }
}

/** 画像 Bundle 在测试库里的最小落点（不存在则视为「上游尚无该表」，返回空 Bundle） */
export const PROFILE_BUNDLE_TABLE = 'health_profile_bundles';

export interface TestDbSourceOptions {
  readonly url: string;
  /** `.env` 全文（用于逐字比对；null 表示仓库无 .env） */
  readonly envFileText: string | null;
  /** 可注入执行器（单测用假执行器，集成测试用真实 PG） */
  readonly executor?: ReadOnlyExecutor;
  /** 读取护栏（缺省按环境变量解析，非法值回落默认 3000ms / 500 行） */
  readonly limits?: ProfileReadLimits;
  /** 显式声明执行器所有权（注入假执行器的单测置 true 以断言关闭路径） */
  readonly ownsExecutor?: boolean;
}

/** 超时包装：超时抛出 `PROFILE_READ_TIMEOUT`（定时器必定清理，不留下悬挂计时） */
export function withProfileReadTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new HealthProfileSourceError('PROFILE_READ_TIMEOUT', `读取超过 ${timeoutMs}ms 未返回`));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        // 只拒绝 Error（非 Error 的抛出统一包装，避免下游按 message/name 分类时拿到裸字符串）
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

/**
 * 显式测试库只读源：只 SELECT、只在 `jl_s10_it`、只走只读事务。
 * 任何一条铁律不满足都在构造期抛错（不是运行期降级）。
 *
 * S28-C1：读取期加显式超时与行数上限，并把任何异常收敛成 `HealthProfileSourceError`
 * （超时 / 连接 / 查询 / 超限 / 关闭），保证调用方（路由）永不因数据源异常崩进程。
 */
export class TestDbReadOnlyHealthProfileSource implements HealthProfileSource {
  readonly kind = 'test-db-readonly' as const;
  readonly target: TestDatabaseTarget;
  readonly limits: ProfileReadLimits;
  private readonly executor: ReadOnlyExecutor;
  private readonly ownsExecutor: boolean;
  private closed = false;

  constructor(options: TestDbSourceOptions) {
    this.target = parseTestDatabaseUrl(options.url, options.envFileText);
    this.limits = options.limits ?? resolveProfileReadLimits();
    this.ownsExecutor = options.ownsExecutor ?? options.executor === undefined;
    this.executor = options.executor ?? makePostgresReadOnlyExecutor(this.target.url);
  }

  async read(patientRef: string): Promise<HealthProfileBundleRead> {
    if (this.closed) {
      throw new HealthProfileSourceError('PROFILE_READ_SOURCE_CLOSED', '数据源已关闭，拒绝继续读取');
    }
    const statements: string[] = [];
    let maxRowsSeen = 0;
    try {
      const read = await withProfileReadTimeout(
        this.executor.beginReadOnly(async (q) => {
          const qLimited = async (text: string, params?: readonly unknown[]): Promise<unknown[]> => {
            const rows = await q(text, params);
            if (rows.length > this.limits.maxRows) {
              throw new HealthProfileSourceError(
                'PROFILE_READ_LIMIT_EXCEEDED',
                `单条查询返回 ${rows.length} 行，超过上限 ${this.limits.maxRows}（拒绝返回截断结果）`,
              );
            }
            if (rows.length > maxRowsSeen) maxRowsSeen = rows.length;
            return rows;
          };
          // 1) 表是否存在（只读系统目录查询）
          const probe = `select to_regclass('public.${PROFILE_BUNDLE_TABLE}') as reg`;
          statements.push(probe);
          const probeRows = await qLimited(probe);
          const reg = probeRows.length > 0 ? (probeRows[0] as Record<string, unknown>).reg : null;
          if (reg === null || reg === undefined) {
            return emptyBundle();
          }
          // 2) 取该患者的整包（唯一允许的业务查询，仍然只读）
          const fetch = `select bundle from public.${PROFILE_BUNDLE_TABLE} where patient_ref = $1 limit 1`;
          statements.push(fetch);
          const rows = await qLimited(fetch, [patientRef]);
          const row = rows.length > 0 ? (rows[0] as Record<string, unknown>) : null;
          const raw = row?.bundle;
          if (raw === null || raw === undefined) return emptyBundle();
          if (typeof raw === 'string') {
            return JSON.parse(raw) as Record<string, unknown>;
          }
          return raw as Record<string, unknown>;
        }),
        this.limits.timeoutMs,
      );

      assertNoWriteStatements(statements);
      return {
        kind: this.kind,
        bundle: read,
        statements,
        realDataSourceConnected: false,
        stats: buildProfileReadStats(maxRowsSeen, this.limits.maxRows),
      };
    } catch (error) {
      // 超时后底层查询可能仍占着连接：主动关掉执行器，避免连接泄漏；后续读取快速失败
      if (isHealthProfileSourceError(error) && error.code === 'PROFILE_READ_TIMEOUT') {
        this.closed = true;
        await this.releaseExecutorQuietly();
      }
      throw this.normalizeReadFailure(error);
    }
  }

  /** 关闭：幂等、异常包装为 `PROFILE_READ_CLOSE`（不吞异常也不崩进程） */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (!this.ownsExecutor) return;
    try {
      await this.executor.close();
    } catch (error) {
      throw new HealthProfileSourceError('PROFILE_READ_CLOSE', `关闭只读执行器失败：${String(error)}`);
    }
  }

  private async releaseExecutorQuietly(): Promise<void> {
    try {
      await this.executor.close();
    } catch {
      /* 释放失败不再抛（原始失败已是超时，优先把超时语义带回） */
    }
  }

  /** 把任意读取异常收敛为 `HealthProfileSourceError`（保留分类所需的 code） */
  private normalizeReadFailure(error: unknown): HealthProfileSourceError {
    if (isHealthProfileSourceError(error)) return error;
    const failure = classifyProfileReadFailure(error);
    return new HealthProfileSourceError(failure.code, failure.detail);
  }
}

/** 环境变量投影（便于测试注入，不读全局） */
export interface ProfileSourceEnv {
  readonly source: string | null | undefined;
  readonly testDatabaseUrl: string | null | undefined;
  readonly envFileText: string | null;
}

/**
 * 工厂：默认内存源；只有显式 `HEALTH_PROFILE_SOURCE=test-db-readonly` 才启用测试库只读源，
 * 且此时必须给出合法的 `TEST_DATABASE_URL`（否则构造期抛错）。
 */
export function resolveHealthProfileSource(
  env: ProfileSourceEnv,
  memoryBundles: ReadonlyMap<string, Record<string, unknown>> = new Map(),
  executorFactory?: (url: string) => ReadOnlyExecutor,
): HealthProfileSource {
  const mode = (env.source ?? '').trim().toLowerCase();
  if (mode === '' || mode === 'memory') {
    return new MemoryHealthProfileSource(memoryBundles);
  }
  if (mode !== 'test-db-readonly') {
    throw new HealthProfileSourceError(
      'INVALID_CONNECTION_STRING',
      `未知 HEALTH_PROFILE_SOURCE="${env.source}"；只支持 memory / test-db-readonly`,
    );
  }
  return new TestDbReadOnlyHealthProfileSource({
    url: env.testDatabaseUrl ?? '',
    envFileText: env.envFileText,
    executor: executorFactory === undefined
      ? undefined
      : executorFactory(parseTestDatabaseUrl(env.testDatabaseUrl ?? '', env.envFileText).url),
  });
}
