/**
 * 健澜科技数智医院智能体 - PostgreSQL 连接池
 *
 * 基于 postgres.js（轻量、零依赖、Bun 友好）。
 * 由于 postgres.js 的泛型类型极其严格，本模块在边界使用宽松类型，
 * 由上层 Repository 提供强类型保证。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import postgres from 'postgres';

/** 宽松的 SQL 执行器类型（兼容 Pool / Transaction / Client） */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Sql = postgres.Sql<any>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type TransactionSql = postgres.TransactionSql<any>;
/**
 * 事务/连接池通用执行器（postgres.ISql：模板查询 + unsafe + json）。
 * Sql 与 TransactionSql 均兼容该类型，便于 Repository 在事务内外复用，
 * 同时保证事务句柄（TransactionSql）可类型安全地传入。
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type DbExecutor = postgres.ISql<any>;

let _sql: Sql | null = null;
let _shuttingDown = false;

/** 显式放开「无 DATABASE_URL 时按 PG* 拼装」的开关（默认关闭；仅本地联调可开） */
export const DATABASE_URL_ALLOW_FALLBACK = 'DATABASE_URL_ALLOW_FALLBACK';

/**
 * 是否处于**必须 fail-closed**的语境（测试 / 门禁 / CI / 编排器已清洗 env）。
 *
 * 背景（r67 → r68，S48/S49）：`bun test` 会自动载入 `.env`，单测因此连到院内主库
 * `jlmedaios` 并写入 809 行 `audit."events"`。当时挡住它的不是本文件的语义，
 * 而是「实例在 5433、回退默认 5432」这个巧合 —— 这种靠运气的隔离不算隔离。
 *
 * 判定口径（任一命中即 fail-closed）：
 *  - `GATE_ENV_SANITIZED=1`：编排器/单测执行器已显式清洗过 env；
 *  - `NODE_ENV=test`、`BUN_TEST=1`：测试运行器语境；
 *  - `AUDIT_STORE=memory` 或 `DEMO_MODE=1`：测试 preload（`tests/support/testEnv.ts`）已声明不落库；
 *  - `CI=true` / `GITHUB_ACTIONS=true`：CI 语境，绝不允许猜库名。
 */
export function isFailClosedContext(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  if (env.GATE_ENV_SANITIZED === '1') return true;
  if (env.NODE_ENV === 'test') return true;
  if (env.BUN_TEST === '1') return true;
  if (env.AUDIT_STORE === 'memory' || env.DEMO_MODE === '1') return true;
  if (env.CI === 'true' || env.GITHUB_ACTIONS === 'true') return true;
  return false;
}

/**
 * 隔离语境下的「拒绝型」客户端：任何一次查询/事务/工具方法调用都抛错，
 * **但它不指向任何具体库名**（没有 host、没有 database、没有端口）。
 *
 * 为什么是「用时抛」而不是「建池时抛」：全仓有十余个 repository 在**模块顶层**就
 * `const db = getDb()`（只建句柄、不连库）。若在建池时就抛，任何 import 到这些模块的
 * 单测都会在加载阶段炸掉（实测 6 个文件受影响）—— 那是把「代码组织方式」当成事故处理。
 * 拒绝型客户端让「建句柄」保持无副作用，而**真正要连库/写库时**一律抛错，
 * 语义上仍是不许回退、不许猜测库名。
 */
const _refusingClients = new WeakSet<object>();

function isRefusingClient(sql: Sql): boolean {
  return _refusingClients.has(sql);
}

function createRefusingClient(message: string): Sql {
  const boom = (): never => {
    throw new Error(message);
  };
  const target = (() => boom()) as unknown as Sql;
  const proxy = new Proxy(target, {
    apply: () => boom(),
    get: (_target, prop) => {
      // `then` 必须返回 undefined：否则 `await getDb()` 会被当成 thenable 触发拒绝
      if (prop === 'then') return undefined;
      return boom();
    },
  });
  _refusingClients.add(proxy);
  return proxy;
}

function createClient(): Sql {
  const url = process.env.DATABASE_URL;
  const max = Number(process.env.PG_POOL_MAX ?? 10);
  const idleTimeout = Number(process.env.PG_IDLE_TIMEOUT_MS ?? 30_000);
  const connectTimeout = Number(process.env.PG_CONNECT_TIMEOUT_MS ?? 5_000);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const base: postgres.Options<any> = {
    max,
    idle_timeout: Math.floor(idleTimeout / 1000),
    connect_timeout: Math.floor(connectTimeout / 1000),
    ssl: process.env.PGSSLMODE === 'disable' ? false : process.env.NODE_ENV === 'production',
    transform: { undefined: null },
  };

  // 关键：连接串必须作为 postgres() 的第一个位置参数传入；
  // 若把 url 放进 options 对象，postgres.js 会忽略它，退连默认 localhost:5432。
  if (url) {
    return postgres(url, base);
  }
  // [env-isolation] fail-closed（S49-C1 / r68）：隔离语境下缺 url 一律拒绝，
  // 绝不回退到任何具体库名（曾经这里回退 `PGDATABASE ?? 'jlmedaios'`，正是 r67 写库事故的隐身入口）。
  if (isFailClosedContext()) {
    return createRefusingClient(
      '[env-isolation] fail-closed：隔离语境（测试/门禁/CI 或已清洗 env）下缺少 DATABASE_URL，拒绝连到任何具体库名、也拒绝回退；' +
        '请显式注入 DATABASE_URL（测试请指向独立库或 AUDIT_STORE=memory）',
    );
  }
  // 生产环境禁止回落到本地默认主机/账号/口令；必须显式注入 DATABASE_URL
  if ((process.env.NODE_ENV ?? 'development') === 'production') {
    throw new Error('[db] 生产环境必须配置 DATABASE_URL 环境变量，禁止回退本地默认账号口令');
  }
  // 非隔离语境的本地联调：仍需显式开闸（`DATABASE_URL_ALLOW_FALLBACK=1`）**且**把 PG* 给全，
  // 缺任何一项都抛错 —— 不再有任何「猜一个库名」的默认值。
  if (process.env[DATABASE_URL_ALLOW_FALLBACK] !== '1') {
    throw new Error(
      `[db] 缺少 DATABASE_URL；如确需按 PG* 拼装（仅本地联调），请显式设置 ${DATABASE_URL_ALLOW_FALLBACK}=1 并给全 PGHOST/PGDATABASE/PGUSER`,
    );
  }
  const missing = (['PGHOST', 'PGDATABASE', 'PGUSER'] as const).filter((key) => !process.env[key]);
  if (missing.length > 0) {
    throw new Error(
      `[db] 已设置 ${DATABASE_URL_ALLOW_FALLBACK}=1，但缺少 ${missing.join('、')}；拒绝猜测任何具体库名`,
    );
  }
  return postgres({
    ...base,
    host: process.env.PGHOST,
    port: Number(process.env.PGPORT ?? 5432),
    database: process.env.PGDATABASE,
    username: process.env.PGUSER,
    password: process.env.PGPASSWORD ?? '',
  });
}

export function getDb(): Sql {
  if (_sql) return _sql;
  if (_shuttingDown) throw new Error('[db] 系统正在关闭，拒绝新建数据库连接');
  _sql = createClient();
  return _sql;
}

export async function verifyDbConnection(retries = 3, intervalMs = 1500): Promise<void> {
  const sql = getDb();
  let lastErr: unknown = null;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      await sql`SELECT 1 AS ok`;
      return;
    } catch (err) {
      lastErr = err;
      if (attempt < retries) await new Promise((r) => setTimeout(r, intervalMs));
    }
  }
  const hint = [
    '[db] 无法连接 PostgreSQL，请检查：',
    '  1. DATABASE_URL 环境变量是否正确（或 PGHOST/PGPORT/PGDATABASE/PGUSER/PGPASSWORD）',
    '  2. Postgres 服务是否已启动（docker compose up -d postgres）',
    '  3. 本地开发可设置 PGSSLMODE=disable 关闭 SSL',
    '  4. 演示模式可设置 DEMO_MODE=1 跳过 DB 依赖（仅用于无 DB 演示，数据不持久化）',
  ].join('\n');
  throw new Error(`${hint}\n原始错误: ${String(lastErr)}`);
}

export async function withTx<T>(fn: (tx: TransactionSql) => Promise<T>): Promise<T> {
  const sql = getDb();
  return sql.begin(fn) as Promise<T>;
}

export async function closeDb(): Promise<void> {
  _shuttingDown = true;
  if (_sql) {
    if (!isRefusingClient(_sql)) await _sql.end({ timeout: 5 });
    _sql = null;
  }
}

export function _resetDbForTest(): void {
  _sql = null;
  _shuttingDown = false;
}

/**
 * 测试专用：优雅关闭当前连接池，但不泄漏"系统正在关闭"的全局状态。
 *
 * 背景：bun test 默认在同一进程内顺序执行多个测试文件。若测试在 afterAll
 * 调用生产语义的 closeDb()，模块级 _shuttingDown 会被永久置真，导致同进程
 * 后续所有打库测试报"系统正在关闭，拒绝新建连接"。本函数结束物理连接
 * （避免句柄泄漏/进程悬挂），同时重置关闭标志，使后续测试可重新建池。
 */
export async function closeDbForTest(): Promise<void> {
  if (_sql) {
    // 拒绝型客户端没有建立过任何物理连接，end() 只会触发拒绝语义，故直接跳过
    if (!isRefusingClient(_sql)) await _sql.end({ timeout: 5 });
    _sql = null;
  }
  _shuttingDown = false;
}

/**
 * 测试专用：用一条【独立新连接】释放某次住院就诊占用的床并标记出院。
 *
 * 根因（M48-A）：bun:test 在 Windows（bun 1.2.x）上，测试体用过的 postgres.js
 * 池连接在 afterEach 阶段读循环不再 pump——服务端已执行完查询、在 ClientRead 等
 * 客户端，但 socket data 事件不触发，导致 afterEach 里任何池查询（哪怕 SELECT 1）
 * 永久挂起。直接 closeDbForTest 重建主池又会触发 postgres.js 堆崩溃。全仓其余 ~80
 * 个集成文件不做 afterEach 打库，唯住院类文件每用例出院清理才踩中。
 *
 * 实证：afterEach 里新建的独立连接（fresh postgres()）读循环正常。故清理改走独立
 * 连接，不碰主池。该函数仅做测试清理所需的最小副作用（释放床 + 标记 visit/admission
 * 出院），不写审计/ADT 事件，保证后续用例能分到床。
 *
 * 带 5s 超时兜底；超时即放弃（最坏泄漏一床，远优于整套件 hang）。
 */
export async function releaseTestVisit(visitId: string): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) return;
  const sql = postgres(url, {
    max: 1,
    idle_timeout: 2,
    connect_timeout: 3,
    ssl: process.env.NODE_ENV === 'production',
    transform: { undefined: null },
  });
  const doRelease = (async () => {
    await sql.begin(async (tx) => {
      await tx`
        UPDATE clinical.beds
        SET status = 'available', current_visit_id = NULL,
            current_patient_id = NULL, occupied_at = NULL
        WHERE current_visit_id = ${visitId}
      `;
      await tx`
        UPDATE clinical.visits
        SET status = 'discharged', discharge_at = COALESCE(discharge_at, now())
        WHERE id = ${visitId}
      `;
      await tx`
        UPDATE clinical.admissions
        SET discharged_at = COALESCE(discharged_at, now())
        WHERE visit_id = ${visitId} AND discharged_at IS NULL
      `;
    });
  })();
  try {
    await Promise.race([
      doRelease,
      new Promise((_, reject) => setTimeout(() => reject(new Error('release timeout')), 5000)),
    ]);
  } catch {
    /* 超时或失败：放弃清理，不阻塞后续用例 */
  } finally {
    await sql.end({ timeout: 3 });
  }
}

/**
 * 测试专用：在一条【独立短连接】上执行任意清理回调（DELETE/UPDATE 等）。
 *
 * 与 releaseTestVisit 同一根因（M48-A/M49-A）：bun:test 在 Windows（bun 1.2.x）的
 * afterEach/afterAll 阶段，主池连接读循环不 pump，池上的清理查询会永久挂起。本函数
 * 开独立连接执行回调，跑完即 end，不碰主池。带 10s 超时兜底，超时放弃清理。
 */
export async function execTestCleanup(
  fn: (sql: ReturnType<typeof postgres>) => Promise<void>,
): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) return;
  const sql = postgres(url, {
    max: 1,
    idle_timeout: 2,
    connect_timeout: 3,
    ssl: process.env.NODE_ENV === 'production',
    transform: { undefined: null },
  });
  try {
    await Promise.race([
      fn(sql),
      new Promise((_, reject) => setTimeout(() => reject(new Error('cleanup timeout')), 10000)),
    ]);
  } catch {
    /* 超时或失败：放弃清理，不阻塞测试收尾 */
  } finally {
    await sql.end({ timeout: 3 });
  }
}
