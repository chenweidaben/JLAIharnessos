/**
 * 门禁流水线 · 环境隔离判定与子进程环境清洗（S49-C1 / r68）
 *
 * 为什么需要这个文件（事故背景，2026-12-15 取证）：
 *  - `bun run scripts/ci/gateAll.ts` 由 bun 启动时，`bun` 会自动载入仓库 `.env`，
 *    其中 `DATABASE_URL` 指向院内主库 `jlmedaios`；编排器用 `spawnSync` 继承 `process.env`，
 *    于是 13 条门禁脚本与单测进程都拿到了主库地址；
 *  - `getAuditStore()` 只要看到 `DATABASE_URL` 就选 `PgAuditStore`，单测的
 *    `recordEvent/auditEventHook` 直接 `INSERT INTO "audit"."events"` —— 当日实测写入 809 行
 *    （seq 2895–3703；旁证是 `count(*)`/`max(seq)` 与 `reports/audit/chain-baseline.json` 逐项比对，
 *    不是 `pg_stat_user_tables.n_tup_ins` —— 那个计数会随统计重置归零，r78 已实测，别拿它当零写证据）。
 *
 * 因此隔离必须从「代码里的约定」升级成「结构性的两道闸」：
 *  1) **子进程环境清洗**（本文件的 `sanitizeChildEnv`）：每个被编排器拉起的孩子都拿不到
 *     `DATABASE_URL`、`PG*` 回退键，测试类步骤另加 `AUDIT_STORE=memory`，并带
 *     `GATE_ENV_SANITIZED=1` 标记 —— 不再依赖「`.env` 恰好只有 DATABASE_URL」这类巧合；
 *  2) **前置断言步**（`scripts/ci/envIsolationGuard.ts`）：跑任何单测之前判定生效的
 *     `DATABASE_URL` 不得指向院内主库，命中即整条流水线 `fail`。
 *
 * 本文件是**纯函数模块**（无 IO、无子进程），便于用表格化用例覆盖判定分支，
 * 也让「判定规则」只有一份（门禁步、编排器、单测执行器三处都从这里取口径）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

/** 院内主库库名黑名单：出现即视为「指向生产数据」 */
export const HOSPITAL_DATABASES: readonly string[] = ['jlmedaios'];

/** 允许的只读/集成测试库白名单（本地 loopback，非院内主库） */
export const ALLOWED_TEST_DATABASES: readonly string[] = ['jl_s10_it', 'jl_s10_it_shadow', 'jl_test'];

/**
 * postgres.js 的回退键（`src/db/pool.ts` 无 url 时会读这些键拼出连接参数，
 * 库名默认 `jlmedaios`）—— 清洗时必须一并摘掉，否则「删了 URL 仍然连得上」。
 */
export const PG_FALLBACK_KEYS: readonly string[] = [
  'PGHOST',
  'PGPORT',
  'PGDATABASE',
  'PGUSER',
  'PGPASSWORD',
];

/** 清洗标记：孩子进程据此知道「父进程已做过清洗」（guard 据此区分「编排器内」与「裸跑」） */
export const ENV_SANITIZED_MARKER = 'GATE_ENV_SANITIZED';

/** 判定码（用例按码断言，改文案不影响结论） */
export const ENV_ISOLATION_CODES = [
  'ENV_OK',
  'ENV_URL_ABSENT',
  'ENV_URL_HOSPITAL_DATABASE',
  'ENV_URL_NON_LOOPBACK_HOST',
  'ENV_URL_UNKNOWN_DATABASE',
  'ENV_URL_UNPARSEABLE',
  'ENV_PG_FALLBACK_KEYS_PRESENT',
  'ENV_RAW_HOSPITAL_UNSANITIZED',
] as const;

export type EnvIsolationCode = (typeof ENV_ISOLATION_CODES)[number];

export interface ParsedDatabaseUrl {
  host: string;
  port: string | null;
  database: string;
}

export type DatabaseTargetKind =
  | 'absent'
  | 'hospital'
  | 'allowed-test'
  | 'non-loopback'
  | 'unknown-database'
  | 'unparseable';

export interface DatabaseTarget {
  kind: DatabaseTargetKind;
  /** 解析出的库名（无法解析时为 null） */
  database: string | null;
  host: string | null;
  /** 原始串是否为空/缺省 */
  raw: string;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '::ffff:127.0.0.1']);

/**
 * 解析 `postgres://user[:pass]@host[:port]/database[?query]`。
 * 只取判定所需三个字段：**不保留口令**（返回值里没有它，避免误打到日志）。
 */
export function parseDatabaseUrl(rawUrl: string | undefined | null): ParsedDatabaseUrl | null {
  if (typeof rawUrl !== 'string') return null;
  const url = rawUrl.trim();
  if (url.length === 0) return null;
  const match = /^postgres(?:ql)?:\/\/[^@/]*@(\[[0-9a-fA-F:]+\]|[^/:?]+)(?::(\d+))?\/([^?]+)/i.exec(url);
  if (!match) return null;
  const host = match[1].replace(/^\[/u, '').replace(/\]$/u, '');
  const port = match[2] ?? null;
  const database = decodeURIComponent(match[3]);
  if (!host || !database) return null;
  return { host, port, database };
}

/** 把一个连接串归类（黑名单优先于白名单：黑名单命中即阵地，不再看主机） */
export function classifyDatabaseTarget(rawUrl: string | undefined | null): DatabaseTarget {
  const raw = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (raw.length === 0) return { kind: 'absent', database: null, host: null, raw };
  const parsed = parseDatabaseUrl(raw);
  if (!parsed) return { kind: 'unparseable', database: null, host: null, raw };
  const { host, database } = parsed;
  if (HOSPITAL_DATABASES.includes(database)) return { kind: 'hospital', database, host, raw };
  if (!LOOPBACK_HOSTS.has(host.toLowerCase())) return { kind: 'non-loopback', database, host, raw };
  if (ALLOWED_TEST_DATABASES.includes(database)) return { kind: 'allowed-test', database, host, raw };
  return { kind: 'unknown-database', database, host, raw };
}

export interface IsolationInput {
  /** 父进程原始 env 里的 DATABASE_URL（「会被继承的那个」） */
  rawDatabaseUrl?: string | null;
  /** 生效 env（清洗后真正交给孩子的那个） */
  effectiveDatabaseUrl?: string | null;
  /** 父进程是否已做清洗（编排器置 `GATE_ENV_SANITIZED=1`；裸跑该步时为 false） */
  sanitizerApplied: boolean;
  /** 生效 env 里是否残留 PG 回退键（残留即可能绕过「删 URL」） */
  fallbackKeysPresent: boolean;
}

export interface IsolationVerdict {
  ok: boolean;
  code: EnvIsolationCode;
  message: string;
  effective: DatabaseTarget;
  raw: DatabaseTarget;
}

/**
 * 判定（唯一口径）。判定顺序：生效串 → 回退键 → 原始串。
 *
 *  - 生效串缺失：`ok`（测试就该不连库；`AUDIT_STORE=memory` 下也不会回退连库）；
 *  - 生效串命中院内主库 / 非回环 / 未知库 / 解析失败：一律 `fail`（不是 warn、不是 blocked）；
 *  - 生效 env 残留 `PG*` 回退键：`fail`（`pool.ts` 会在缺 url 时按这些键拼出连接）；
 *  - 原始串命中院内主库而**未做清洗**：`fail`（裸跑该步 / CI 里 secrets 直挂主库都会撞上）。
 *
 * 注意「原始串命中但已清洗」是**允许**的：本机 `.env` 就是这种形态，编排器把它摘掉后
 * 生效串为空 —— 这正是隔离在起作用的证据，guard 会把它作为信息行打印出来（不判红）。
 */
export function decideEnvIsolation(input: IsolationInput): IsolationVerdict {
  const effective = classifyDatabaseTarget(input.effectiveDatabaseUrl);
  const raw = classifyDatabaseTarget(input.rawDatabaseUrl);

  if (input.fallbackKeysPresent) {
    return {
      ok: false,
      code: 'ENV_PG_FALLBACK_KEYS_PRESENT',
      message: '生效 env 里残留 PG 回退键（PGHOST/PGPORT/PGDATABASE/PGUSER/PGPASSWORD）：缺 URL 时 pool 会按它们拼出连接',
      effective,
      raw,
    };
  }

  switch (effective.kind) {
    case 'absent':
      // 生效串缺失是**正常态**（单测就该走 memory）；继续检查原始串是否裸奔
      if (raw.kind === 'hospital' && !input.sanitizerApplied) {
        return {
          ok: false,
          code: 'ENV_RAW_HOSPITAL_UNSANITIZED',
          message: `未清洗且父进程 DATABASE_URL 指向院内主库 ${raw.database}：孩子进程会继承它（${ENV_SANITIZED_MARKER} 缺失）`,
          effective,
          raw,
        };
      }
      return {
        ok: true,
        code: 'ENV_URL_ABSENT',
        message: raw.kind === 'hospital'
          ? `父进程 DATABASE_URL 指向院内主库 ${raw.database}，但编排器已清洗（生效串为空）—— 允许，作为信息留存`
          : '生效 DATABASE_URL 缺失（测试走内存后端）',
        effective,
        raw,
      };
    case 'hospital':
      return {
        ok: false,
        code: 'ENV_URL_HOSPITAL_DATABASE',
        message: `生效 DATABASE_URL 指向院内主库 ${effective.database}（${effective.host}）`,
        effective,
        raw,
      };
    case 'non-loopback':
      return {
        ok: false,
        code: 'ENV_URL_NON_LOOPBACK_HOST',
        message: `生效 DATABASE_URL 的主机 ${effective.host} 不是回环地址（只许 loopback）`,
        effective,
        raw,
      };
    case 'unknown-database':
      return {
        ok: false,
        code: 'ENV_URL_UNKNOWN_DATABASE',
        message: `生效 DATABASE_URL 的库名 ${effective.database} 既不在黑名单也不在白名单（${ALLOWED_TEST_DATABASES.join('/')}）`,
        effective,
        raw,
      };
    case 'unparseable':
      return {
        ok: false,
        code: 'ENV_URL_UNPARSEABLE',
        message: '生效 DATABASE_URL 无法解析（不是 postgres://user@host:port/db 形态）',
        effective,
        raw,
      };
    case 'allowed-test':
      return {
        ok: true,
        code: 'ENV_OK',
        message: `生效 DATABASE_URL 指向白名单只读测试库 ${effective.database}（loopback）`,
        effective,
        raw,
      };
    default:
      return { ok: true, code: 'ENV_OK', message: '环境隔离判定通过', effective, raw };
  }
}

/** 会拉起测试进程的步骤（除通用清洗外，还要把审计后端钉到内存） */
export const TEST_BEARING_STEP_IDS: readonly string[] = ['unit-full', 'web-vitest-profile', 'pytest'];

/** 清洗后 `DATABASE_URL` 的取值：空串（「存在但为空」比 delete 更能压制回退分支） */
const CLEANED_DATABASE_URL = '';

export interface SanitizeOptions {
  /** 显式豁免（仅供确需连测试库的步骤用；默认不允许继承父进程 URL） */
  allowDatabaseUrl?: boolean;
}

/**
 * 生成给子进程的干净环境（纯函数，便于表格化用例）。
 *
 * 规则（对**所有**步骤生效，不挑步骤）：
 *  1. `DATABASE_URL` 置空 —— 除非该步骤在注册表里显式声明了自己的取值（当前无）；
 *  2. 摘掉 `PG*` 回退键 —— 否则「删 URL 仍能连上」，r67 的坑正是这么绕过来的；
 *  3. 测试类步骤（`TEST_BEARING_STEP_IDS`）追加 `AUDIT_STORE=memory` 与 `DEMO_MODE=1`；
 *  4. 打 `GATE_ENV_SANITIZED=1` 标记 —— guard 据此区分「编排器内（已清洗）」与「裸跑（未清洗）」。
 */
export function sanitizeChildEnv(
  stepId: string,
  parentEnv: Readonly<Record<string, string | undefined>>,
  options: SanitizeOptions = {},
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(parentEnv)) {
    if (typeof value !== 'string') continue;
    if (key === 'DATABASE_URL') continue;
    if (PG_FALLBACK_KEYS.includes(key)) continue;
    out[key] = value;
  }
  out.DATABASE_URL = options.allowDatabaseUrl && typeof parentEnv.DATABASE_URL === 'string'
    ? parentEnv.DATABASE_URL
    : CLEANED_DATABASE_URL;
  if (TEST_BEARING_STEP_IDS.includes(stepId)) {
    out.AUDIT_STORE = 'memory';
    out.DEMO_MODE = '1';
  }
  out[ENV_SANITIZED_MARKER] = '1';
  return out;
}

/** 从生效 env 里取判定输入（guard 与编排器共用同一读法） */
export function isolationInputFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  rawEnv: Readonly<Record<string, string | undefined>> = env,
): IsolationInput {
  return {
    rawDatabaseUrl: rawEnv.DATABASE_URL ?? process.env.DATABASE_URL ?? null,
    effectiveDatabaseUrl: env.DATABASE_URL ?? null,
    sanitizerApplied: env[ENV_SANITIZED_MARKER] === '1',
    fallbackKeysPresent: PG_FALLBACK_KEYS.some((key) => typeof env[key] === 'string'),
  };
}
