/**
 * 健澜AI原生医院操作系统OS — DDL 漂移只读取数探针（S17-C4）
 *
 * 用途：
 *   对指定 PostgreSQL 库的「目标对象」做只读 catalog 快照（列 / 索引 / 约束 / 视图定义 /
 *   行数 / 触发器 / 锚定函数），输出 JSON 或 Markdown 片段，供漂移比对报告引用。
 *   本脚本不判断漂移、不生成修复 DDL；差异结论与选型在报告中给出。
 *
 * 只读红线（硬约束）：
 *   - 全程只发 SELECT（information_schema / pg_catalog），禁止 CREATE / ALTER / DROP /
 *     INSERT / UPDATE / DELETE / TRUNCATE / GRANT / REVOKE / COPY / CALL / DO；
 *   - 连接层显式声明 default_transaction_read_only = true，服务端拒绝任何写事务；
 *   - 不创建数据库、不写 audit.*、不修改 .env；院内主库 jlmedaios 同样只读取数。
 *
 * 用法（Bun 运行，TS 直跑）：
 *   # 集成库（默认）JSON 快照
 *   bun run scripts/ci/ddl-drift-probe.ts --database jl_s10_it --format json
 *
 *   # 院内主库（只读）Markdown 片段
 *   bun run scripts/ci/ddl-drift-probe.ts --database jlmedaios --format markdown
 *
 * 连接参数优先级：--url > 环境变量 DATABASE_URL > 逐项 --host/--port/--user/--password/--database，
 *   默认主机 127.0.0.1、端口 5433、库 jl_s10_it。
 *   **账号不设默认值（r71）**：显式 `--user` → 连接串 userinfo → 非空 `PGUSER`/`PGUSERNAME`，
 *   都没有即 exit 2 并点明缺 `user`。理由是 libpq/node-postgres 会把缺失的 user 悄悄回落成 OS 用户名
 *   （本机 `lenovo`），PG 侧表现为「角色不存在」。
 *
 * 退出码：0 正常取数；2 参数 / 连接错误。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import postgres from 'postgres';
import { resolveExplicitUser } from './pgClientTarget';

/* -------------------------------------------------------------------------- */
/* 目标对象清单（元数据：对象 → 声明来源迁移文件；探针只读取 catalog 实况，不解析 SQL） */
/* -------------------------------------------------------------------------- */

/** 一个被比对的目标对象 */
interface SpecObject {
  /** schema 名 */
  schema: string;
  /** 对象名 */
  name: string;
  /** 关系类型（声明口径） */
  kind: 'table' | 'view';
  /** 声明该对象的迁移文件（deploy/postgres/init/ 下） */
  migration: string;
  /** 中文标签，便于报告阅读 */
  label: string;
}

/**
 * 锚定闭环四对象（388 建队列/事件/日快照表/实时视图，389 加重开时刻列并替换视图、
 * 新增科室视图，390 建告警台账）。
 */
const ANCHOR_OBJECTS: readonly SpecObject[] = [
  { schema: 'medmuse', name: 'anchor_review_queue', kind: 'table', migration: '388-evidence-anchor-review-queue.sql', label: '证据锚定缺口人工复核队列' },
  { schema: 'medmuse', name: 'anchor_review_events', kind: 'table', migration: '388-evidence-anchor-review-queue.sql', label: '队列状态迁移留痕事件（append-only）' },
  { schema: 'medmuse', name: 'anchor_gap_metrics_daily', kind: 'table', migration: '388-evidence-anchor-review-queue.sql', label: '看板指标日快照' },
  { schema: 'medmuse', name: 'anchor_gap_metrics_live', kind: 'view', migration: '388-evidence-anchor-review-queue.sql → 389-anchor-status-since.sql', label: '全院实时指标视图（389 口径：status_since）' },
  { schema: 'medmuse', name: 'anchor_gap_metrics_dept_live', kind: 'view', migration: '389-anchor-status-since.sql', label: '科室维度实时指标视图' },
  { schema: 'medmuse', name: 'anchor_alert_ledger', kind: 'table', migration: '390-anchor-alert-ledger.sql', label: '告警留痕台账（不依赖审计链）' },
];

/**
 * 任务口径中点名的其余迁移文件所声明对象（256 / 339 / 349 / 350 / 369）。
 * 这些对象在两库的落地情况同样只读取数，供报告核对「声明了但未迁移」的漂移。
 */
const OTHER_OBJECTS: readonly SpecObject[] = [
  { schema: 'clinical', name: 'follow_up_plans', kind: 'table', migration: '256-follow-up.sql', label: '智能随访计划' },
  { schema: 'clinical', name: 'follow_up_reminders', kind: 'table', migration: '256-follow-up.sql', label: '随访提醒发送记录' },
  { schema: 'meta', name: 'room_layout', kind: 'table', migration: '339-twin-deep.sql', label: '数字孪生楼层平面（339 扩展四列）' },
  { schema: 'clinical', name: 'satisfaction_surveys', kind: 'table', migration: '349-satisfaction-deep.sql', label: '满意度问卷（349 扩展深化字段）' },
  { schema: 'meta', name: 'data_quality_rule', kind: 'table', migration: '350-data-governance.sql', label: '深度数据治理规则库' },
  { schema: 'medmuse', name: 'ops_metric', kind: 'table', migration: '369-ops-analysis.sql', label: '运营指标主表（369 扩展趋势/预测/对标列）' },
  { schema: 'medmuse', name: 'ops_forecast', kind: 'table', migration: '369-ops-analysis.sql', label: '运营预测落库表' },
  { schema: 'medmuse', name: 'v_ops_trend', kind: 'view', migration: '369-ops-analysis.sql', label: '运营趋势汇总视图' },
];

const TARGET_OBJECTS: readonly SpecObject[] = [...ANCHOR_OBJECTS, ...OTHER_OBJECTS];

/* -------------------------------------------------------------------------- */
/* 快照数据结构                                                                 */
/* -------------------------------------------------------------------------- */

/** 列实况 */
interface ColumnInfo {
  pos: number;
  name: string;
  type: string;
  nullable: 'YES' | 'NO';
  defaultExpr: string | null;
  charLength: number | null;
  numPrec: number | null;
  numScale: number | null;
}

/** 约束实况 */
interface ConstraintInfo {
  name: string;
  type: string;
  definition: string;
}

/** 索引实况 */
interface IndexInfo {
  name: string;
  definition: string;
}

/** 触发器实况 */
interface TriggerInfo {
  name: string;
  definition: string;
}

/** 函数实况（medmuse 锚定相关） */
interface FunctionInfo {
  name: string;
  args: string;
  language: string;
}

/** 单个对象快照 */
interface ObjectSnapshot {
  spec: SpecObject;
  exists: boolean;
  relkind: string | null;
  columns: ColumnInfo[];
  constraints: ConstraintInfo[];
  indexes: IndexInfo[];
  viewDefinition: string | null;
  rowCount: number | null;
  triggers: TriggerInfo[];
}

/** 整库快照 */
interface Snapshot {
  generatedAt: string;
  database: string;
  readOnly: true;
  objects: ObjectSnapshot[];
  functions: FunctionInfo[];
}

/* -------------------------------------------------------------------------- */
/* 命令行参数                                                                   */
/* -------------------------------------------------------------------------- */

interface CliArgs {
  database: string;
  format: 'json' | 'markdown';
  url: string | null;
  host: string;
  port: number;
  user: string;
  password: string;
}

function parseArgs(argv: string[]): CliArgs {
  const map = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      map.set(key, 'true');
    } else {
      map.set(key, next);
      i += 1;
    }
  }

  const format = (map.get('format') ?? 'json') as 'json' | 'markdown';
  if (format !== 'json' && format !== 'markdown') {
    throw new Error(`--format 仅支持 json | markdown，收到：${format}`);
  }

  return {
    database: map.get('database') ?? process.env.PGDATABASE ?? 'jl_s10_it',
    format,
    url: map.get('url') ?? process.env.DATABASE_URL ?? null,
    host: map.get('host') ?? process.env.PGHOST ?? '127.0.0.1',
    port: Number(map.get('port') ?? process.env.PGPORT ?? '5433'),
    // r71 / S52-C1：user 不再回落 'postgres'（与 `pool.ts` 当年 `PGDATABASE ?? 'jlmedaios'` 同类病）：
    // 显式 `--user` → 连接串 userinfo → 非空 PGUSER 三者取一，都没有就显式报错（exit 2，点名字段）。
    user: resolveExplicitUser({
      conninfo: map.get('url') ?? process.env.DATABASE_URL ?? null,
      username: map.get('user') ?? process.env.PGUSERNAME ?? null,
      env: process.env,
    }),
    password: map.get('password') ?? process.env.PGPASSWORD ?? 'postgres',
  };
}

/* -------------------------------------------------------------------------- */
/* 只读查询封装                                                                 */
/* -------------------------------------------------------------------------- */

/** 写语句前缀黑名单（双保险；连接层已开 read_only，这里再拦一道） */
const WRITE_PREFIX_RE =
  /^\s*(INSERT|UPDATE|DELETE|TRUNCATE|CREATE|ALTER|DROP|GRANT|REVOKE|COPY|CALL|DO|SET|BEGIN|COMMIT|ROLLBACK|MERGE)\b/i;

type Sql = ReturnType<typeof postgres>;

/** 执行只读 SELECT；任何写语句前缀直接抛错 */
async function readOnlyQuery<T extends Record<string, unknown>>(
  sql: Sql,
  query: string,
  params: readonly (string | number)[] = [],
): Promise<T[]> {
  if (WRITE_PREFIX_RE.test(query)) {
    throw new Error(`[ddl-drift-probe] 拒绝执行写语句：${query.slice(0, 48)}…`);
  }
  if (!/^\s*(SELECT|WITH)\b/i.test(query)) {
    throw new Error(`[ddl-drift-probe] 仅允许 SELECT/WITH 查询，收到：${query.slice(0, 48)}…`);
  }
  const rows = await sql.unsafe<T[]>(query, [...params]);
  return rows;
}

/* -------------------------------------------------------------------------- */
/* 各类 catalog 探针                                                            */
/* -------------------------------------------------------------------------- */

async function probeRelkind(
  sql: Sql,
  schema: string,
  name: string,
): Promise<{ exists: boolean; relkind: string | null }> {
  const rows = await readOnlyQuery<{ relkind: string }>(
    sql,
    `SELECT c.relkind AS relkind
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relname = $2`,
    [schema, name],
  );
  if (rows.length === 0) return { exists: false, relkind: null };
  return { exists: true, relkind: rows[0].relkind };
}

async function probeColumns(
  sql: Sql,
  schema: string,
  name: string,
): Promise<ColumnInfo[]> {
  const rows = await readOnlyQuery<{
    ordinal_position: number;
    column_name: string;
    udt_name: string;
    is_nullable: 'YES' | 'NO';
    column_default: string | null;
    character_maximum_length: number | null;
    numeric_precision: number | null;
    numeric_scale: number | null;
  }>(
    sql,
    `SELECT ordinal_position, column_name, udt_name, is_nullable,
            column_default, character_maximum_length, numeric_precision, numeric_scale
       FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = $2
      ORDER BY ordinal_position`,
    [schema, name],
  );
  return rows.map((r) => ({
    pos: Number(r.ordinal_position),
    name: r.column_name,
    type: r.udt_name,
    nullable: r.is_nullable,
    defaultExpr: r.column_default,
    charLength: r.character_maximum_length,
    numPrec: r.numeric_precision,
    numScale: r.numeric_scale,
  }));
}

async function probeConstraints(
  sql: Sql,
  schema: string,
  name: string,
): Promise<ConstraintInfo[]> {
  const rows = await readOnlyQuery<{
    conname: string;
    contype: string;
    definition: string;
  }>(
    sql,
    `SELECT c.conname AS conname, c.contype AS contype,
            pg_get_constraintdef(c.oid) AS definition
       FROM pg_constraint c
       JOIN pg_class cl ON cl.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = cl.relnamespace
      WHERE n.nspname = $1 AND cl.relname = $2
      ORDER BY c.contype, c.conname`,
    [schema, name],
  );
  return rows.map((r) => ({ name: r.conname, type: r.contype, definition: r.definition }));
}

async function probeIndexes(
  sql: Sql,
  schema: string,
  name: string,
): Promise<IndexInfo[]> {
  const rows = await readOnlyQuery<{ indexname: string; indexdef: string }>(
    sql,
    `SELECT indexname, indexdef
       FROM pg_indexes
      WHERE schemaname = $1 AND tablename = $2
      ORDER BY indexname`,
    [schema, name],
  );
  return rows.map((r) => ({ name: r.indexname, definition: r.indexdef }));
}

async function probeViewDefinition(
  sql: Sql,
  schema: string,
  name: string,
): Promise<string | null> {
  const rows = await readOnlyQuery<{ definition: string }>(
    sql,
    `SELECT definition
       FROM pg_views
      WHERE schemaname = $1 AND viewname = $2`,
    [schema, name],
  );
  return rows.length === 0 ? null : rows[0].definition;
}

async function probeRowCount(
  sql: Sql,
  schema: string,
  name: string,
): Promise<number | null> {
  const rows = await readOnlyQuery<{ count: string }>(
    sql,
    `SELECT count(*)::text AS count FROM ${schema}.${name}`,
  );
  return rows.length === 0 ? null : Number(rows[0].count);
}

async function probeTriggers(
  sql: Sql,
  schema: string,
  name: string,
): Promise<TriggerInfo[]> {
  const rows = await readOnlyQuery<{ tgname: string; definition: string }>(
    sql,
    `SELECT t.tgname AS tgname, pg_get_triggerdef(t.oid) AS definition
       FROM pg_trigger t
       JOIN pg_class cl ON cl.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = cl.relnamespace
      WHERE n.nspname = $1 AND cl.relname = $2 AND NOT t.tgisinternal
      ORDER BY t.tgname`,
    [schema, name],
  );
  return rows.map((r) => ({ name: r.tgname, definition: r.definition }));
}

async function probeAnchorFunctions(sql: Sql): Promise<FunctionInfo[]> {
  const rows = await readOnlyQuery<{
    proname: string;
    args: string;
    language: string;
  }>(
    sql,
    `SELECT p.proname AS proname, pg_get_function_arguments(p.oid) AS args,
            l.lanname AS language
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       JOIN pg_language l ON l.oid = p.prolang
      WHERE n.nspname = 'medmuse' AND p.proname LIKE '%anchor%'
      ORDER BY p.proname`,
  );
  return rows.map((r) => ({ name: r.proname, args: r.args, language: r.language }));
}

/* -------------------------------------------------------------------------- */
/* 整库快照装配                                                                 */

async function probeObject(sql: Sql, spec: SpecObject): Promise<ObjectSnapshot> {
  const { exists, relkind } = await probeRelkind(sql, spec.schema, spec.name);
  if (!exists) {
    return {
      spec,
      exists: false,
      relkind: null,
      columns: [],
      constraints: [],
      indexes: [],
      viewDefinition: null,
      rowCount: null,
      triggers: [],
    };
  }

  const [columns, constraints, indexes, viewDefinition, triggers] = await Promise.all([
    probeColumns(sql, spec.schema, spec.name),
    probeConstraints(sql, spec.schema, spec.name),
    probeIndexes(sql, spec.schema, spec.name),
    spec.kind === 'view' ? probeViewDefinition(sql, spec.schema, spec.name) : Promise.resolve(null),
    probeTriggers(sql, spec.schema, spec.name),
  ]);

  // 行数只对表取；视图为派生结果，不统计物理行数
  const rowCount = relkind === 'r' ? await probeRowCount(sql, spec.schema, spec.name) : null;

  return { spec, exists, relkind, columns, constraints, indexes, viewDefinition, rowCount, triggers };
}

async function buildSnapshot(sql: Sql, database: string): Promise<Snapshot> {
  const objects: ObjectSnapshot[] = [];
  for (const spec of TARGET_OBJECTS) {
    objects.push(await probeObject(sql, spec));
  }
  const functions = await probeAnchorFunctions(sql);
  return {
    generatedAt: new Date().toISOString(),
    database,
    readOnly: true,
    objects,
    functions,
  };
}

/* -------------------------------------------------------------------------- */
/* 输出格式化                                                                   */
/* -------------------------------------------------------------------------- */

function formatMarkdown(snapshot: Snapshot): string {
  const lines: string[] = [];
  lines.push(`# DDL 漂移只读快照 · 库 ${snapshot.database}`);
  lines.push('');
  lines.push(`- 取数时间：${snapshot.generatedAt}`);
  lines.push(`- 只读：${snapshot.readOnly ? '是（仅 SELECT，连接层 read_only=on）' : '否'}`);
  lines.push('');

  for (const obj of snapshot.objects) {
    const qualified = `${obj.spec.schema}.${obj.spec.name}`;
    lines.push(`## ${qualified}（${obj.spec.kind}）`);
    lines.push('');
    lines.push(`- 声明来源：${obj.spec.migration}`);
    lines.push(`- 中文标签：${obj.spec.label}`);
    lines.push(`- 是否存在：${obj.exists ? '是' : '否'}`);
    if (obj.relkind) lines.push(`- relkind：${obj.relkind}`);
    if (obj.rowCount !== null) lines.push(`- 行数：${obj.rowCount}`);
    lines.push('');

    if (!obj.exists) continue;

    if (obj.columns.length > 0) {
      lines.push('### 列');
      lines.push('');
      lines.push('| # | 列名 | 类型 | 可空 | 默认值 | 精度 |');
      lines.push('| --- | --- | --- | --- | --- | --- |');
      for (const c of obj.columns) {
        const precision = c.charLength ?? (c.numPrec !== null ? `(${c.numPrec},${c.numScale ?? 0})` : '');
        lines.push(
          `| ${c.pos} | ${c.name} | ${c.type} | ${c.nullable} | ${c.defaultExpr ?? '—'} | ${precision || '—'} |`,
        );
      }
      lines.push('');
    }

    if (obj.constraints.length > 0) {
      lines.push('### 约束');
      lines.push('');
      lines.push('| 约束名 | 类型 | 定义 |');
      lines.push('| --- | --- | --- |');
      for (const c of obj.constraints) {
        lines.push(`| ${c.name} | ${c.type} | ${c.definition} |`);
      }
      lines.push('');
    }

    if (obj.indexes.length > 0) {
      lines.push('### 索引');
      lines.push('');
      for (const i of obj.indexes) lines.push(`- \`${i.name}\`：${i.definition}`);
      lines.push('');
    }

    if (obj.viewDefinition) {
      lines.push('### 视图定义');
      lines.push('');
      lines.push('```sql');
      lines.push(obj.viewDefinition.trim());
      lines.push('```');
      lines.push('');
    }

    if (obj.triggers.length > 0) {
      lines.push('### 触发器');
      lines.push('');
      for (const t of obj.triggers) lines.push(`- \`${t.name}\`：${t.definition}`);
      lines.push('');
    }
  }

  if (snapshot.functions.length > 0) {
    lines.push('## medmuse 锚定相关函数');
    lines.push('');
    for (const f of snapshot.functions) {
      lines.push(`- \`${f.name}\`(${f.args}) — ${f.language}`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

function formatSnapshot(snapshot: Snapshot, format: 'json' | 'markdown'): string {
  if (format === 'markdown') return formatMarkdown(snapshot);
  return JSON.stringify(snapshot, null, 2);
}

/* -------------------------------------------------------------------------- */
/* 入口                                                                         */
/* -------------------------------------------------------------------------- */

async function main(): Promise<void> {
  let args: CliArgs;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`[ddl-drift-probe] 参数错误：${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  }

  const sql = args.url
    ? postgres(args.url, {
        max: 1,
        idle_timeout: 2,
        connect_timeout: 5,
        connection: { default_transaction_read_only: true },
      })
    : postgres({
        host: args.host,
        port: args.port,
        database: args.database,
        username: args.user,
        password: args.password,
        max: 1,
        idle_timeout: 2,
        connect_timeout: 5,
        connection: { default_transaction_read_only: true },
      });

  try {
    const snapshot = await buildSnapshot(sql, args.database);
    console.log(formatSnapshot(snapshot, args.format));
  } catch (error) {
    console.error(
      `[ddl-drift-probe] 取数失败（库 ${args.database}）：${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(2);
  } finally {
    await sql.end({ timeout: 3 });
  }
}

if (import.meta.main) {
  await main();
}
