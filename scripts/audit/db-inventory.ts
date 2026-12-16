/**
 * 库清单台账机检（r78 / S59-C3）
 *
 * 背景（用户复核实测）：`pg_database` 里只有 `jlmedaios`、`jl_s10_it`，但 runbook/白名单口径里还写着
 * `jl_s10_it_shadow`、`jl_test`、`jl_ci_it` —— **文档写着白名单，库里查不到**。这类"幽灵条目"的危害不是洁癖：
 * 有人照着台账去连一个不存在的库，得到的报错会被误读成"环境坏了"，或者反过来以为隔离已经生效。
 *
 * 本脚本是**只读**机检，把"台账语义"钉死成两类概念：
 *  1) **允许命名集**（`ALLOWED_TEST_DATABASES`）：判定"不是院内主库"用的**名字策略**，不代表库存在；
 *  2) **预留名**（`RESERVED_DATABASES`）：当前不存在的库名，必须写明**创建入口**（谁在什么条件下建它）。
 *
 * 判定码：
 *  - `DB_INVENTORY_OK`：库里出现的库名全部已在台账登记；允许命名集里的"缺失名"都有预留登记与创建入口；
 *  - `DB_INVENTORY_UNDECLARED`：库里有个谁都没登记的库（先登记再连，别偷偷建）；
 *  - `DB_INVENTORY_GHOST_WHITELIST`：白名单里写着、库里没有、也没登记创建入口 —— 这就是"幽灵条目"；
 *  - `DB_INVENTORY_UNREADABLE`：台账/连接不可用（不猜、不降级为 OK）。
 *
 * 用法（只连 loopback、只读会话、只查询 `pg_database`）：
 *   bun run scripts/audit/db-inventory.ts \
 *     --url='postgres://postgres@127.0.0.1:5433/postgres' \
 *     --json=reports/audit/db-inventory-r78.json
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import postgres from 'postgres';

import { ALLOWED_TEST_DATABASES, HOSPITAL_DATABASES } from '../ci/envIsolation';

export const DB_INVENTORY_SCHEMA_ID = 'db-inventory/v1';

/** 内部库：永远不该被当成"业务库/测试库"，但也必须出现在台账解释里 */
export const INTERNAL_DATABASES: readonly string[] = ['postgres', 'template0', 'template1'];

export interface ReservedDatabase {
  readonly name: string;
  /** 创建入口：谁、在什么条件下建它（文档与机检共用这一份） */
  readonly creationEntry: string;
}

/**
 * 预留名（当前本机不存在，但白名单/CI 口径里会出现）。
 * `jl_ci_it` 永不落本机：它由 CI 的 service container 创建。
 */
export const RESERVED_DATABASES: readonly ReservedDatabase[] = [
  {
    name: 'jl_s10_it_shadow',
    creationEntry: '按需创建：psql -d postgres://postgres@127.0.0.1:5433/postgres -c \'CREATE DATABASE jl_s10_it_shadow\'（不入 deploy/postgres/init/，用完 DROP DATABASE）',
  },
  {
    name: 'jl_test',
    creationEntry: '按需创建：psql -d postgres://postgres@127.0.0.1:5433/postgres -c \'CREATE DATABASE jl_test\'（不入 deploy/postgres/init/，用完 DROP DATABASE）',
  },
  {
    name: 'jl_ci_it',
    creationEntry: '仅 CI：.github/workflows/ci.yml 的 integration-test 作业用 services: postgres:16 容器（POSTGRES_DB=jl_ci_it）创建，本机永不创建',
  },
];

export const DB_INVENTORY_CODES = [
  'DB_INVENTORY_OK',
  'DB_INVENTORY_UNDECLARED',
  'DB_INVENTORY_GHOST_WHITELIST',
  'DB_INVENTORY_UNREADABLE',
] as const;

export type DbInventoryCode = (typeof DB_INVENTORY_CODES)[number];

export interface DbInventoryClassification {
  readonly code: DbInventoryCode;
  /** 库里实际存在的库（已排除 template 与内部库） */
  readonly present: readonly string[];
  /** 台账登记且确实存在 */
  readonly declaredPresent: readonly string[];
  /** 登记的预留名，当前不存在但**有创建入口**（合规，不算幽灵） */
  readonly declaredAbsent: readonly ReservedDatabase[];
  /** 库里存在但谁都没登记 */
  readonly undeclared: readonly string[];
  /** 白名单里写着、库里没有、也没登记创建入口（幽灵条目，必须红） */
  readonly ghosts: readonly string[];
}

/** 纯判定：不连库，输入是"实测库名列表 + 台账"，便于表格化用例 */
export function classifyDbInventory(input: {
  readonly actual: readonly string[];
  readonly allowed?: readonly string[];
  readonly hospital?: readonly string[];
  readonly reserved?: readonly ReservedDatabase[];
  readonly internal?: readonly string[];
}): DbInventoryClassification {
  const allowed = input.allowed ?? ALLOWED_TEST_DATABASES;
  const hospital = input.hospital ?? HOSPITAL_DATABASES;
  const reserved = input.reserved ?? RESERVED_DATABASES;
  const internal = input.internal ?? INTERNAL_DATABASES;

  const present = input.actual.filter((name) => !internal.includes(name));
  const reservedNames = reserved.map((r) => r.name);
  const declared = new Set<string>([...hospital, ...allowed, ...reservedNames, ...internal]);

  const undeclared = present.filter((name) => !declared.has(name));
  const declaredPresent = present.filter((name) => declared.has(name) && !internal.includes(name));
  const declaredAbsent = reserved.filter((r) => !present.includes(r.name));
  // 幽灵 = 白名单里写着、库里没有、预留表里也没给创建入口
  const ghosts = allowed.filter((name) => !present.includes(name) && !reservedNames.includes(name));

  const code: DbInventoryCode =
    undeclared.length > 0
      ? 'DB_INVENTORY_UNDECLARED'
      : ghosts.length > 0
        ? 'DB_INVENTORY_GHOST_WHITELIST'
        : 'DB_INVENTORY_OK';

  return { code, present, declaredPresent, declaredAbsent, undeclared, ghosts };
}

function arg(name: string): string | undefined {
  const hit = process.argv.find((value) => value.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : undefined;
}

function maskDsn(dsn: string): string {
  return dsn.replace(/(\w+):(\w+)@/u, (_, user: string) => `${user}:***@`);
}

export async function readActualDatabases(url: string): Promise<string[]> {
  const sql = postgres(url, {
    max: 1,
    connect_timeout: 5,
    onnotice: () => {},
    connection: { default_transaction_read_only: true },
  });
  try {
    const rows = await sql<{ datname: string }[]>`select datname from pg_database where not datistemplate order by datname`;
    return rows.map((row) => row.datname);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

async function main(): Promise<void> {
  const repoRoot = resolve(arg('repo') ?? join(dirname(fileURLToPath(import.meta.url)), '../..'));
  const url = arg('url') ?? 'postgres://postgres@127.0.0.1:5433/postgres';
  const jsonPath = arg('json') ? resolve(repoRoot, arg('json')!) : null;

  let actual: string[] = [];
  let readable = true;
  try {
    actual = await readActualDatabases(url);
  } catch (error) {
    readable = false;
    console.error(`[db-inventory] 读不到 pg_database（${maskDsn(url)}）：${(error as Error).message.slice(0, 160)}`);
  }

  const classification = readable
    ? classifyDbInventory({ actual })
    : {
        code: 'DB_INVENTORY_UNREADABLE' as DbInventoryCode,
        present: [] as string[],
        declaredPresent: [] as string[],
        declaredAbsent: RESERVED_DATABASES,
        undeclared: [] as string[],
        ghosts: [] as string[],
      };

  const evidence = {
    schema: DB_INVENTORY_SCHEMA_ID,
    generatedAt: new Date().toISOString(),
    target: maskDsn(url),
    readOnly: true,
    actual,
    ...classification,
    hospital: HOSPITAL_DATABASES,
    allowed: ALLOWED_TEST_DATABASES,
    reserved: RESERVED_DATABASES.map((r) => ({ name: r.name, creationEntry: r.creationEntry })),
  };
  if (jsonPath) {
    if (!existsSync(dirname(jsonPath))) mkdirSync(dirname(jsonPath), { recursive: true });
    writeFileSync(jsonPath, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
  }

  console.log(`[db-inventory] 结论 ${classification.code}｜实际库 ${actual.join('、') || '（空）'}`);
  console.log(`[db-inventory]   台账已登记且存在：${classification.declaredPresent.join('、') || '（无）'}`);
  console.log(
    `[db-inventory]   预留（当前不存在，有创建入口）：${classification.declaredAbsent.map((r) => r.name).join('、') || '（无）'}`,
  );
  if (classification.undeclared.length > 0) {
    console.error(`[db-inventory] 未登记就存在：${classification.undeclared.join('、')}（先登记台账再连）`);
  }
  if (classification.ghosts.length > 0) {
    console.error(
      `[db-inventory] 幽灵条目：${classification.ghosts.join('、')}（白名单写着、库里没有、又没登记创建入口）`,
    );
  }
  if (jsonPath) console.log(`[db-inventory] 证据：${jsonPath}`);

  process.exit(classification.code === 'DB_INVENTORY_OK' ? 0 : classification.code === 'DB_INVENTORY_UNREADABLE' ? 3 : 2);
}

if (import.meta.main) {
  await main();
}
