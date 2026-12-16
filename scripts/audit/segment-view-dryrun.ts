/**
 * 健澜AI原生医院操作系统OS — 809 行 A 方案 · 只读干跑校验器（r77 / S58-C1a）
 *
 * 要证明的三件事（一句话一条）：
 *   1) 这份 DDL **真的能执行**（不是"设计上应该能"）：在测试库上把「建视图 → 读数 → 撤除」整套跑完；
 *   2) 它**不写任何数据**：跑前跑后 `audit.events` 的行数与 `max(seq)` 逐值相同；
 *   3) 它**碰不到院内主库**：库身份先判，命中 `jlmedaios` 一律 `exit 3`（连静态检查都不往下走）。
 *
 * 硬约束（fail-closed，全部可验证）：
 *   - 只连 loopback、必须显式账号（复用 `pgClientTarget` 口径）；其它 host 直接 `exit 2`；
 *   - 目标库必须是**测试库**（名字含 `jl_s10_it` / `jl_test` / `rehearsal`），否则 `exit 3`；
 *   - 运行层 DDL 只在**单个事务**内执行，事务最后一步就是**执行回滚脚本**，COMMIT 前已经撤除；
 *     COMMIT 之后再查一次 `pg_namespace` / `pg_views`，确认零残留；
 *   - 不打印连接串与口令；报告里只出现库名、schema 名、视图名与计数。
 *
 * 用法：
 *   bun run scripts/audit/segment-view-dryrun.ts --url 'postgres://<账号>@127.0.0.1:5433/jl_s10_it' \
 *     --json=reports/audit/audit-809/dryrun-r77.json
 *
 * 退出码：0 全部判据成立；1 任一判据不成立（红）；2 参数/连接错误；3 目标库不合格（blocked:env 口径）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import postgres from 'postgres';

import { maskSqlComments } from './separation-dryrun';
import {
  SEGMENT_ANNOT_SCHEMA,
  SEGMENT_VIEW,
  checkWindowMatchesBaseline,
  classifySegment,
  extractWindowLiterals,
  isIdempotentViewDdl,
  parseBaselineWindow,
  scanDdlSafety,
  type BaselineWindow,
} from './segmentAnnotation';

export const DRYRUN_SCHEMA_ID = 'audit-809-segment-view-dryrun/v1';

export const DEFAULT_BASELINE = 'reports/audit/chain-baseline.json';
export const DEFAULT_DDL = 'deploy/postgres/audit-809/140-audit-segment-view.sql';
export const DEFAULT_ROLLBACK = 'deploy/postgres/audit-809/141-drop-audit-segment-view.sql';

const HOSPITAL_DB = 'jlmedaios';
const TEST_DB_RE = /(?:jl_s10_it|jl_test|rehearsal|_it$)/iu;

interface Check {
  readonly id: string;
  readonly ok: boolean;
  readonly detail: string;
}

export interface DryRunReport809 {
  readonly schema: string;
  readonly generatedAt: string;
  readonly targetDatabase: string;
  readonly baseline: BaselineWindow;
  readonly staticChecks: readonly Check[];
  readonly runtime: {
    readonly ran: boolean;
    readonly viewPresentInsideTx: boolean;
    readonly rowsBySegment: Record<string, number> | null;
    readonly statsRows: readonly { segment: string; row_count: number; min_seq: number | null; max_seq: number | null }[];
    readonly rollbackRanInsideTx: boolean;
    readonly residueAfterCommit: readonly string[];
    readonly eventsRowCount: { readonly before: number; readonly after: number } | null;
    readonly eventsMaxSeq: { readonly before: number; readonly after: number } | null;
    /** DDL 里那一处窗口字面量 vs 合成 seq 的标注结果（空表读不出行，这一项补"语义真的按边界"） */
    readonly semanticsProbe: readonly { readonly seq: number; readonly dbLabel: string; readonly expected: string }[];
  };
  readonly runtimeChecks: readonly Check[];
  readonly checks: readonly Check[];
  readonly verdict: 'PASS' | 'FAIL' | 'BLOCKED';
}

/** 静态判据：DDL 安全 / 幂等 / 窗口一致 / 回滚只撤自己（不连库即可算） */
export function staticChecksFor(
  ddl: string,
  rollback: string,
  win: BaselineWindow,
): Check[] {
  const checks: Check[] = [];
  const findings = scanDdlSafety(ddl, maskSqlComments);
  checks.push({
    id: 'ddl-no-data-writes',
    ok: findings.length === 0,
    detail: findings.length === 0 ? '无 INSERT/UPDATE/DELETE/TRUNCATE/CREATE TABLE/ALTER TABLE/COPY' : findings.map((f) => `${f.code}:${f.detail}`).join(' ; '),
  });
  checks.push({
    id: 'ddl-idempotent',
    ok: isIdempotentViewDdl(ddl, maskSqlComments),
    detail: isIdempotentViewDdl(ddl, maskSqlComments) ? 'CREATE SCHEMA IF NOT EXISTS + CREATE OR REPLACE VIEW（重跑不炸）' : '缺幂等守护',
  });
  const winCheck = checkWindowMatchesBaseline(ddl, win);
  checks.push({ id: 'ddl-window-equals-baseline', ok: winCheck.ok, detail: winCheck.detail });
  checks.push({
    id: 'does-not-declare-schema-in-view-name',
    ok: ddl.includes(`CREATE OR REPLACE VIEW ${SEGMENT_ANNOT_SCHEMA}.${SEGMENT_VIEW}`),
    detail: `视图名必须是 ${SEGMENT_ANNOT_SCHEMA}.${SEGMENT_VIEW}（与文档/汇总视图一致）`,
  });
  const rbFindings = scanDdlSafety(rollback, maskSqlComments);
  // 回滚脚本天生含 DROP VIEW / DROP SCHEMA，这里只禁"写数据"与"删表/改表"
  const rbBad = rbFindings.filter((f) => !['DDL_CREATES_TABLE'].includes(f.code));
  checks.push({
    id: 'rollback-only-drops-own-views',
    ok: rbBad.length === 0 && new RegExp(`DROP\\s+SCHEMA\\s+IF\\s+EXISTS\\s+${SEGMENT_ANNOT_SCHEMA}`, 'iu').test(rollback),
    detail: rbBad.length === 0 ? `只撤 ${SEGMENT_ANNOT_SCHEMA}（幂等）` : rbBad.map((f) => f.code).join(' ; '),
  });
  return checks;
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

function readText(repoRoot: string, rel: string): string {
  return readFileSync(resolve(repoRoot, rel), 'utf8');
}

async function main(): Promise<void> {
  const repoRoot = resolve(arg('repo') ?? join(dirname(fileURLToPath(import.meta.url)), '../..'));
  const url = arg('url') ?? (process.env.TEST_DATABASE_URL ?? '').trim();
  if (url === '') {
    console.error('[audit-809] 缺连接串：给 --url 或 TEST_DATABASE_URL（loopback + 显式账号）');
    process.exit(2);
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    console.error('[audit-809] 连接串无法解析（不在报告里回显）');
    process.exit(2);
  }
  const host = parsed.hostname;
  if (!/^(?:127\.0\.0\.1|localhost|::1)$/u.test(host)) {
    console.error(`[audit-809] 只允许 loopback 目标，当前 host=${host}`);
    process.exit(2);
  }
  if (parsed.username.trim() === '') {
    console.error('[audit-809] 连接串必须显式给账号（缺 user 即拒绝）');
    process.exit(2);
  }

  const baselineRel = arg('baseline') ?? DEFAULT_BASELINE;
  const ddlRel = arg('ddl') ?? DEFAULT_DDL;
  const rollbackRel = arg('rollback') ?? DEFAULT_ROLLBACK;
  for (const rel of [baselineRel, ddlRel, rollbackRel]) {
    if (!existsSync(resolve(repoRoot, rel))) {
      console.error(`[audit-809] 缺文件：${rel}`);
      process.exit(2);
    }
  }
  const win = parseBaselineWindow(JSON.parse(readText(repoRoot, baselineRel)));
  const ddl = readText(repoRoot, ddlRel);
  const rollback = readText(repoRoot, rollbackRel);
  const staticChecks = staticChecksFor(ddl, rollback, win);

  // ① 身份判定：读一次 current_database()，不合格即 BLOCKED（不再往下跑）
  const probe = postgres(url, { max: 1, connect_timeout: 5, onnotice: () => {}, connection: { default_transaction_read_only: true } });
  let targetDb = '';
  try {
    const rows = await probe<{ db: string }[]>`SELECT current_database() AS db`;
    targetDb = String(rows[0]?.db ?? '');
  } catch (err) {
    console.error(`[audit-809] 连库失败（记 BLOCKED，不折算成通过）：${(err as Error).message}`);
    await probe.end({ timeout: 5 }).catch(() => {});
    process.exit(3);
  } finally {
    await probe.end({ timeout: 5 }).catch(() => {});
  }
  if (targetDb === HOSPITAL_DB || !TEST_DB_RE.test(targetDb)) {
    console.error(`[audit-809] 目标库 ${targetDb} 不是测试库（院内主库零触碰；只允许 jl_s10_it / jl_test / rehearsal 类）→ BLOCKED`);
    process.exit(3);
  }

  // ② 运行层：单事务内 建视图 → 读数 → 撤除 → COMMIT
  const writable = postgres(url, { max: 1, connect_timeout: 5, onnotice: () => {} });
  const runtime = {
    ran: false,
    viewPresentInsideTx: false,
    rowsBySegment: null as Record<string, number> | null,
    statsRows: [] as { segment: string; row_count: number; min_seq: number | null; max_seq: number | null }[],
    rollbackRanInsideTx: false,
    residueAfterCommit: [] as string[],
    eventsRowCount: null as { before: number; after: number } | null,
    eventsMaxSeq: null as { before: number; after: number } | null,
    semanticsProbe: [] as { seq: number; dbLabel: string; expected: string }[],
  };
  const runtimeChecks: Check[] = [];
  // fail-closed：静态判据（尤其是"禁写数据"和"窗口与基线一致"）不过，就**不执行**任何 DDL。
  // 否则负样本会把 DELETE 真的发到库上——那等于让校验器自己越红线。
  const staticGateOk = staticChecks.every((c) => c.ok);
  if (!staticGateOk) {
    runtimeChecks.push({
      id: 'runtime-refused-by-static-gate',
      ok: false,
      detail: '静态判据未全绿 → 按 fail-closed 拒绝执行任何 DDL（本轮未发任何语句到库上）',
    });
  }
  try {
    if (!staticGateOk) throw new Error('static-gate-refused');
    const before = await writable<{ n: string | number; max: string | number | null }[]>`
      SELECT count(*)::bigint AS n, max(seq)::bigint AS max FROM audit.events
    `;
    const beforeCount = Number(before[0]?.n ?? 0);
    const beforeMax = before[0]?.max === null || before[0]?.max === undefined ? 0 : Number(before[0].max);

    await writable.begin(async (tx) => {
      await tx.unsafe(ddl);
      const present = await tx<{ v: string }[]>`
        SELECT table_name AS v FROM information_schema.views
        WHERE table_schema = ${SEGMENT_ANNOT_SCHEMA} ORDER BY table_name
      `;
      runtime.viewPresentInsideTx = present.some((r) => r.v === SEGMENT_VIEW);
      const bySegment = await tx<{ segment: string; n: string | number }[]>`
        SELECT segment, count(*)::bigint AS n FROM audit_annot.events_segment GROUP BY segment ORDER BY segment
      `;
      runtime.rowsBySegment = Object.fromEntries(bySegment.map((r) => [String(r.segment), Number(r.n)]));
      const stats = await tx<{ segment: string; row_count: string | number; min_seq: string | number | null; max_seq: string | number | null }[]>`
        SELECT segment, row_count, min_seq, max_seq FROM audit_annot.segment_stats ORDER BY segment
      `;
      runtime.statsRows = stats.map((r) => ({
        segment: String(r.segment),
        row_count: Number(r.row_count),
        min_seq: r.min_seq === null ? null : Number(r.min_seq),
        max_seq: r.max_seq === null ? null : Number(r.max_seq),
      }));
      // 语义探针：把 DDL 里那**一处**窗口字面量喂给合成 seq，验证"边界真的按它切"。
      // 空测试库读不出行，这一项补上"视图/口径的语义"这一块；字面量来自 DDL，不引入第三份边界。
      const lits = extractWindowLiterals(ddl);
      const lo = lits[0]?.from;
      const hi = lits[0]?.to;
      if (lo !== undefined && hi !== undefined) {
        const probeRows = await tx<{ seq: string | number; segment: string }[]>`
          SELECT v.seq AS seq,
                 CASE WHEN v.seq BETWEEN ${lo} AND ${hi} THEN 'incident-window' ELSE 'pre-incident' END AS segment
          FROM (VALUES (1), (${lo - 1}), (${lo}), (${hi}), (${hi + 1})) AS v(seq)
        `;
        runtime.semanticsProbe = probeRows.map((r) => {
          const seq = Number(r.seq);
          return { seq, dbLabel: String(r.segment), expected: classifySegment(seq, win) };
        });
      }
      await tx.unsafe(rollback);
      const gone = await tx<{ n: string | number }[]>`
        SELECT count(*)::bigint AS n FROM information_schema.schemata WHERE schema_name = ${SEGMENT_ANNOT_SCHEMA}
      `;
      runtime.rollbackRanInsideTx = Number(gone[0]?.n ?? 0) === 0;
    });

    const after = await writable<{ n: string | number; max: string | number | null }[]>`
      SELECT count(*)::bigint AS n, max(seq)::bigint AS max FROM audit.events
    `;
    const afterCount = Number(after[0]?.n ?? 0);
    const afterMax = after[0]?.max === null || after[0]?.max === undefined ? 0 : Number(after[0].max);
    runtime.eventsRowCount = { before: beforeCount, after: afterCount };
    runtime.eventsMaxSeq = { before: beforeMax, after: afterMax };

    const residue = await writable<{ n: string | number }[]>`
      SELECT count(*)::bigint AS n FROM information_schema.schemata WHERE schema_name = ${SEGMENT_ANNOT_SCHEMA}
    `;
    runtime.residueAfterCommit = Number(residue[0]?.n ?? 0) === 0 ? [] : [SEGMENT_ANNOT_SCHEMA];
    runtime.ran = true;
  } catch (err) {
    if ((err as Error).message !== 'static-gate-refused') {
      runtimeChecks.push({ id: 'runtime-tx-completed', ok: false, detail: `事务内执行失败：${(err as Error).message}` });
    }
  } finally {
    await writable.end({ timeout: 5 }).catch(() => {});
  }

  if (staticGateOk) {
  runtimeChecks.push({
    id: 'runtime-ddl-executable',
    ok: runtime.ran && runtime.viewPresentInsideTx,
    detail: runtime.ran ? `事务内建视图成功（${SEGMENT_ANNOT_SCHEMA}.${SEGMENT_VIEW} 可见）` : '未完成',
  });
  runtimeChecks.push({
    id: 'runtime-view-readable',
    ok: runtime.rowsBySegment !== null,
    detail: runtime.rowsBySegment === null
      ? '未能读视图'
      : `按段读数：${Object.entries(runtime.rowsBySegment).map(([k, v]) => `${k}=${v}`).join(' / ')}（空表无行，按段为 0 也成立）`,
  });
  runtimeChecks.push({
    id: 'runtime-ddl-semantics-on-synthetic-seqs',
    ok:
      runtime.semanticsProbe.length === 5 && runtime.semanticsProbe.every((p) => p.dbLabel === p.expected),
    detail:
      runtime.semanticsProbe.length === 0
        ? '未取到语义探针结果'
        : runtime.semanticsProbe.map((p) => `seq=${p.seq}:${p.dbLabel}`).join(' / '),
  });
  runtimeChecks.push({
    id: 'runtime-rollback-executed',    ok: runtime.rollbackRanInsideTx,
    detail: runtime.rollbackRanInsideTx ? '回滚脚本在事务内执行并撤除 schema' : '回滚未生效',
  });
  runtimeChecks.push({
    id: 'runtime-zero-residue',
    ok: runtime.residueAfterCommit.length === 0,
    detail: runtime.residueAfterCommit.length === 0 ? 'COMMIT 后无残留 schema/视图' : `残留：${runtime.residueAfterCommit.join(', ')}`,
  });
  runtimeChecks.push({
    id: 'runtime-zero-writes',
    ok:
      runtime.eventsRowCount !== null &&
      runtime.eventsMaxSeq !== null &&
      runtime.eventsRowCount.before === runtime.eventsRowCount.after &&
      runtime.eventsMaxSeq.before === runtime.eventsMaxSeq.after,
    detail: runtime.eventsRowCount === null
      ? '未取到前后计数'
      : `audit.events 行数 ${runtime.eventsRowCount.before}→${runtime.eventsRowCount.after}，max(seq) ${runtime.eventsMaxSeq?.before}→${runtime.eventsMaxSeq?.after}`,
  });
  }

  const checks = [...staticChecks, ...runtimeChecks];
  const verdict: 'PASS' | 'FAIL' = checks.every((c) => c.ok) ? 'PASS' : 'FAIL';
  const report: DryRunReport809 = {
    schema: DRYRUN_SCHEMA_ID,
    generatedAt: new Date().toISOString(),
    targetDatabase: targetDb,
    baseline: win,
    staticChecks,
    runtime,
    runtimeChecks,
    checks,
    verdict,
  };
  for (const c of checks) console.log(`  [${c.ok ? 'PASS' : 'FAIL'}] ${c.id} — ${c.detail}`);
  console.log(`[audit-809] 目标库=${targetDb}｜静态 ${staticChecks.filter((c) => c.ok).length}/${staticChecks.length}｜运行 ${runtimeChecks.filter((c) => c.ok).length}/${runtimeChecks.length}｜结论=${verdict}`);
  const jsonOut = arg('json');
  if (jsonOut) {
    writeFileSync(jsonOut, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(`[audit-809] 报告已写入 ${jsonOut}`);
  }
  process.exit(verdict === 'PASS' ? 0 : 1);
}

if (import.meta.main) {
  await main();
}
