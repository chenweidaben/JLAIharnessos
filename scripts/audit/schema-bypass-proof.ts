/**
 * 健澜AI原生医院操作系统OS — 审计写目标守卫 · "schema 绕不过"反证（r74 / S55-C3）
 *
 * 要证明/反证的命题（一句话）：
 *   `src/db/auditWriteGuard.ts` 的判定只吃 `SELECT current_database()` 的返回值，
 *   **与 schema 无关**。因此：
 *     (a) 连接仍落在院内主库时，写任何 schema 都判 `AUDIT_TARGET_HOSPITAL_DATABASE` —— 换 schema 绕不过；
 *     (b) 反过来，守卫也**判不出"审计数据是否已与主库分离"** —— 同实例换 schema 时它的输入逐字相同，
 *         所以"已分库"这个结论只能来自库名不同，不能来自 schema 隔离。
 *
 * 硬约束（fail-closed）：
 *   - 只连 loopback（127.0.0.1 / localhost / ::1），其它 host 直接 exit 2；
 *   - 连接串必须显式给账号（缺 user 即拒绝，复用 `pgClientTarget` 口径）；
 *   - 只发 SELECT / `SET search_path`，连接层显式 `default_transaction_read_only=on`，零 DDL / 零 DML；
 *   - 不打印连接串与口令，报告里只出现库名与 schema 名。
 *
 * 用法：
 *   bun run scripts/audit/schema-bypass-proof.ts \
 *     --url 'postgres://<账号>@127.0.0.1:5433/jl_s10_it' \
 *     --json=reports/audit/separation/schema-bypass-proof-r74.json
 *
 * 退出码：0 反证成立（库名恒定 / schema 已变 / 判定不随 schema 变 / 守卫源码无 schema 概念）；
 *         1 任一命题不成立（说明本反证文档口径与代码脱节）；2 参数或连接错误。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import postgres from 'postgres';

import { decideAuditWriteTarget } from '../../src/db/auditWriteGuard';

export const BYPASS_SCHEMA = 'audit-separation-schema-bypass/v1';

/** 到医院主库名（守卫的拒绝目标） */
export const HOSPITAL_DB = 'jlmedaios';

/** 待探测的 search_path 取值（含"不存在的 schema"，用于证明 current_schema 会变而库名不变） */
export const SEARCH_PATHS = ['audit', 'audit_e2e', 'public'] as const;

interface Probe {
  readonly searchPath: string;
  readonly currentDatabase: string;
  readonly currentSchema: string | null;
}

export interface BypassReport {
  readonly schema: string;
  readonly generatedAt: string;
  readonly targetDatabase: string;
  readonly probes: readonly Probe[];
  readonly guardMatrix: readonly { database: string; allow: boolean; code: string }[];
  readonly auditSchemasPresent: readonly string[];
  readonly guardSource: { readonly usesCurrentDatabase: boolean; readonly mentionsSchema: boolean; readonly sqlSnippet: string };
  readonly checks: readonly { id: string; ok: boolean; detail: string }[];
  readonly verdict: 'PASS' | 'FAIL';
}

function arg(name: string): string | undefined {
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    if (a === `--${name}`) return argv[i + 1] ?? '';
    if (a.startsWith(`--${name}=`)) return a.slice(name.length + 3);
  }
  return undefined;
}

/** 守卫源码里与"身份解析"相关的片段（用于断言它只看库、不看 schema） */
export function inspectGuardSource(repoRoot: string): BypassReport['guardSource'] {
  const src = readFileSync(join(repoRoot, 'src/db/auditWriteGuard.ts'), 'utf8');
  // 优先取真正的 SQL 常量（`SELECT current_database() AS db`），注释里的提及不算
  const code = src.match(/SELECT\s+current_database\s*\(\s*\)\s+AS\s+db/iu) ?? src.match(/SELECT\s+current_database\s*\(\s*\)/iu);
  const snippet = code
    ? src.slice(Math.max(0, (code.index ?? 0) - 20), (code.index ?? 0) + 40).replace(/\s+/gu, ' ').trim()
    : '';
  return {
    usesCurrentDatabase: code !== null,
    // 守卫若开始读 current_schema / search_path / nspname，就说明它开始判 schema —— 那时本反证的结论必须重写
    mentionsSchema: /current_schema|search_path|nspname|pg_namespace/iu.test(src),
    sqlSnippet: snippet,
  };
}

export async function runBypassProof(opts: { url: string; repoRoot: string; now?: Date }): Promise<BypassReport> {
  const url = opts.url;
  const database = decodeURIComponent(new URL(url).pathname.replace(/^\//u, ''));
  const sql = postgres(url, {
    max: 1,
    idle_timeout: 2,
    connect_timeout: 5,
    onnotice: () => {},
    connection: { default_transaction_read_only: true },
  });
  try {
    const probes: Probe[] = [];
    for (const sp of SEARCH_PATHS) {
      // 必须在**同一个事务**里 SET LOCAL + SELECT：postgres.js 每条语句自成一个隐式事务，
      // 分开发的话 SET 会被回滚掉（本轮首跑就是因此拿到 current_schema=null 全线不变 → FAIL，属真缺陷已修）。
      const probe = await sql.begin(async (tx) => {
        await tx.unsafe(`SET LOCAL search_path TO ${sp}`);
        const rows = await tx<{ db: string; sch: string | null }[]>`
          SELECT current_database() AS db, current_schema() AS sch`;
        return rows[0]!;
      });
      probes.push({ searchPath: sp, currentDatabase: probe.db, currentSchema: probe.sch ?? null });
    }
    const schemaRows = await sql<{ nspname: string }[]>`
      SELECT nspname FROM pg_namespace WHERE nspname LIKE 'audit%' ORDER BY nspname`;
    const auditSchemasPresent = schemaRows.map((r) => r.nspname);

    const guardMatrix = [HOSPITAL_DB, database].map((db) => {
      const d = decideAuditWriteTarget(db);
      return { database: db, allow: d.allow, code: d.code };
    });

    const guardSource = inspectGuardSource(opts.repoRoot);

    const dbValues = new Set(probes.map((p) => p.currentDatabase));
    const schemaValues = new Set(probes.map((p) => p.currentSchema ?? '<null>'));
    const hospitalDecision = guardMatrix.find((g) => g.database === HOSPITAL_DB)!;
    const selfDecision = guardMatrix.find((g) => g.database === database)!;

    const checks = [
      {
        id: 'current-database-constant-across-search-path',
        ok: dbValues.size === 1,
        detail: `search_path=${SEARCH_PATHS.join('/')} 下 current_database 取值集合={${[...dbValues].join(',')}}`,
      },
      {
        id: 'current-schema-actually-varies',
        ok: schemaValues.size >= 2,
        detail: `current_schema 取值集合={${[...schemaValues].join(',')}}（若只有一个值，说明 SET search_path 没生效，本反证无效）`,
      },
      {
        id: 'hospital-target-denied-regardless-of-schema',
        ok: hospitalDecision.allow === false && hospitalDecision.code === 'AUDIT_TARGET_HOSPITAL_DATABASE',
        detail: `decideAuditWriteTarget('${HOSPITAL_DB}') → allow=${hospitalDecision.allow} code=${hospitalDecision.code}`,
      },
      {
        id: 'whitelisted-target-allowed',
        ok: selfDecision.allow === true,
        detail: `decideAuditWriteTarget('${database}') → allow=${selfDecision.allow} code=${selfDecision.code}`,
      },
      {
        id: 'guard-source-only-reads-database',
        ok: guardSource.usesCurrentDatabase && !guardSource.mentionsSchema,
        detail: guardSource.usesCurrentDatabase
          ? guardSource.mentionsSchema
            ? '守卫源码出现了 schema 概念（current_schema/search_path/nspname），本反证结论需重写'
            : `守卫只读库名：${guardSource.sqlSnippet}`
          : '守卫源码未找到 SELECT current_database()，口径已变',
      },
    ];

    return {
      schema: BYPASS_SCHEMA,
      generatedAt: (opts.now ?? new Date()).toISOString(),
      targetDatabase: database,
      probes,
      guardMatrix,
      auditSchemasPresent,
      guardSource,
      checks,
      verdict: checks.every((c) => c.ok) ? 'PASS' : 'FAIL',
    };
  } finally {
    await sql.end({ timeout: 2 });
  }
}

export function formatBypass(r: BypassReport): string {
  const lines: string[] = [];
  lines.push(`审计写守卫 · "同实例换 schema 绕不过"反证（${BYPASS_SCHEMA}）`);
  lines.push(`目标库：${r.targetDatabase}   生成时间：${r.generatedAt}`);
  lines.push('');
  for (const p of r.probes) lines.push(`  search_path=${p.searchPath.padEnd(10)} current_database=${p.currentDatabase}  current_schema=${p.currentSchema ?? '<null>'}`);
  lines.push(`  现存 audit* schema：${r.auditSchemasPresent.join(', ') || '(无)'}`);
  lines.push('');
  for (const g of r.guardMatrix) lines.push(`  判定 ${g.database} → allow=${g.allow} code=${g.code}`);
  lines.push('');
  for (const c of r.checks) lines.push(`  [${c.ok ? 'PASS' : 'FAIL'}] ${c.id} — ${c.detail}`);
  lines.push('');
  lines.push('结论（两条都要成立）：');
  lines.push('  1) 连接落在院内主库时，写任何 schema 都被拒 —— 换 schema 绕不过守卫；');
  lines.push('  2) 守卫输入只有库名，同实例换 schema 时输入逐字相同 —— "已分库"只能由库名不同证明。');
  lines.push('');
  lines.push(`判定：${r.verdict}`);
  return lines.join('\n');
}

if (import.meta.main) {
  const url = arg('url');
  if (!url) {
    console.error('缺 --url（必须带账号，例：postgres://<账号>@127.0.0.1:5433/jl_s10_it）');
    process.exit(2);
  }
  const host = new URL(url).hostname;
  if (!/^(?:127\.0\.0\.1|localhost|::1)$/u.test(host)) {
    console.error(`只允许 loopback 目标，当前 host=${host}`);
    process.exit(2);
  }
  if (!/@/u.test(url)) {
    console.error('连接串必须显式带账号（缺 user 即拒绝，复用 pgClientTarget 口径）');
    process.exit(2);
  }
  const repoRoot = resolve(join(dirname(fileURLToPath(import.meta.url)), '../..'));
  try {
    const report = await runBypassProof({ url, repoRoot });
    console.log(formatBypass(report));
    const jsonOut = arg('json');
    if (jsonOut) {
      const { writeFileSync } = await import('node:fs');
      writeFileSync(jsonOut, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
      console.log(`报告已写入 ${jsonOut}`);
    }
    process.exit(report.verdict === 'PASS' ? 0 : 1);
  } catch (err) {
    console.error(`反证执行失败：${(err as Error).message}`);
    process.exit(2);
  }
}
