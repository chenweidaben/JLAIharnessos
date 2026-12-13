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

export type ProfileSourceKind = 'memory' | 'test-db-readonly';

export type HealthProfileSourceErrorCode =
  | 'TEST_DATABASE_URL_MISSING'
  | 'INVALID_CONNECTION_STRING'
  | 'FORBIDDEN_DATABASE'
  | 'TEST_DATABASE_MUST_BE_JL_S10_IT'
  | 'NON_LOOPBACK_HOST'
  | 'ENV_IDENTICAL_TO_TEST_URL'
  | 'WRITE_STATEMENT_BLOCKED'
  | 'WRITE_STATEMENT_RECORDED';

export class HealthProfileSourceError extends Error {
  readonly code: HealthProfileSourceErrorCode;

  constructor(code: HealthProfileSourceErrorCode, message: string) {
    super(`[health-profile-source] ${code}: ${message}`);
    this.name = 'HealthProfileSourceError';
    this.code = code;
  }
}

/** 数据库里的画像 Bundle（本阶段只约定「取整包」这一种最小读取能力） */
export interface HealthProfileBundleRead {
  readonly kind: ProfileSourceKind;
  /** FHIR R4 Bundle 等价结构（内存对象，不落库、不回写） */
  readonly bundle: Record<string, unknown>;
  /** 本次读取实际发出的语句（只读审计用；内存源为空数组） */
  readonly statements: readonly string[];
  /** 数据源是否已接真实临床数据（本轮恒 false） */
  readonly realDataSourceConnected: false;
}

export interface HealthProfileSource {
  readonly kind: ProfileSourceKind;
  read(patientRef: string): Promise<HealthProfileBundleRead>;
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
    return { kind: this.kind, bundle, statements: [], realDataSourceConnected: false };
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
}

/**
 * 显式测试库只读源：只 SELECT、只在 `jl_s10_it`、只走只读事务。
 * 任何一条铁律不满足都在构造期抛错（不是运行期降级）。
 */
export class TestDbReadOnlyHealthProfileSource implements HealthProfileSource {
  readonly kind = 'test-db-readonly' as const;
  readonly target: TestDatabaseTarget;
  private readonly executor: ReadOnlyExecutor;
  private readonly ownsExecutor: boolean;

  constructor(options: TestDbSourceOptions) {
    this.target = parseTestDatabaseUrl(options.url, options.envFileText);
    this.ownsExecutor = options.executor === undefined;
    this.executor = options.executor ?? makePostgresReadOnlyExecutor(this.target.url);
  }

  async read(patientRef: string): Promise<HealthProfileBundleRead> {
    const statements: string[] = [];
    const bundle = await this.executor.beginReadOnly(async (q) => {
      // 1) 表是否存在（只读系统目录查询）
      const probe = `select to_regclass('public.${PROFILE_BUNDLE_TABLE}') as reg`;
      statements.push(probe);
      const probeRows = await q(probe);
      const reg = probeRows.length > 0 ? (probeRows[0] as Record<string, unknown>).reg : null;
      if (reg === null || reg === undefined) {
        return emptyBundle();
      }
      // 2) 取该患者的整包（唯一允许的业务查询，仍然只读）
      const fetch = `select bundle from public.${PROFILE_BUNDLE_TABLE} where patient_ref = $1 limit 1`;
      statements.push(fetch);
      const rows = await q(fetch, [patientRef]);
      const row = rows.length > 0 ? (rows[0] as Record<string, unknown>) : null;
      const raw = row?.bundle;
      if (raw === null || raw === undefined) return emptyBundle();
      if (typeof raw === 'string') {
        return JSON.parse(raw) as Record<string, unknown>;
      }
      return raw as Record<string, unknown>;
    });

    assertNoWriteStatements(statements);
    return { kind: this.kind, bundle, statements, realDataSourceConnected: false };
  }

  async close(): Promise<void> {
    if (this.ownsExecutor) await this.executor.close();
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
