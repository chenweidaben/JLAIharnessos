/**
 * 健澜AI原生医院操作系统OS — 审计库分离 · 端到端演练（r77 / S58-C1b）
 *
 * 把"换库后写入确实落在新库、守卫不再判 HOSPITAL_DATABASE"从**设计推演**变成**实测读数**。
 * 一次演练七步，每步留下可核的读数：
 *   ① 建临时库（名为 `jl_s10_it_drill_audit_<ts>`，与主库名无任何相似前缀歧义）；
 *   ② 只在新库里铺 `120-audit-events.sql`（不碰任何既有库的表）；
 *   ③ 切 DSN：新连接读 `current_database()` 得新库名；
 *   ④ 守卫判定：`decideAuditWriteTarget(新库名)` 必须 `AUDIT_TARGET_OK`；同函数喂 `jlmedaios` 必须
 *      `AUDIT_TARGET_HOSPITAL_DATABASE`（纯函数，不连主库，零触碰）；
 *   ⑤ 写入：走**真实写路径** `PgAuditStore.append`（含写前守卫、advisory lock、库内链头封签）；
 *   ⑥ 读回：`query`/`readAfter` 读回两条，**重算 sealHash 与库里 hash 逐字相等**（同源，不是抄的）；
 *   ⑦ 回滚清理：终止该库后端连接 → `DROP DATABASE IF EXISTS` → 复查 `pg_database` 无残留。
 *
 * 另外两次只读取样（主库行数/max(seq) 跑前跑后）用来证明"演练对院内主库零写入"。
 *
 * 红线：只 loopback、必须显式账号；除本脚本自建的临时演练库与 `jl_s10_it` 外不碰任何库；
 *      主库只读两条 `count/max(seq)`；不打印连接串/口令；不留残留库（除非显式 `--keep`，且会写明）。
 *
 * 用法：
 *   bun run scripts/audit/separation-drill.ts \
 *     --url 'postgres://<账号>@127.0.0.1:5433/postgres' \
 *     --json reports/audit/audit-separation/drill-r77.json
 *
 * 退出码：0 七步全部成立且零残留；1 有判据不成立（残留会被如实记下）；2 参数/连接错误；3 目标不合格。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import postgres from 'postgres';

import { PgAuditStore, type SqlExecutor } from '../../src/bff/aggregators/auditEventStore';
import { sealHash, type CanonicalFields } from '../../src/bff/aggregators/auditEventHash';
import { AUDIT_WRITE_GUARD_CODES, decideAuditWriteTarget } from '../../src/db/auditWriteGuard';

export const DRILL_SCHEMA_ID = 'audit-separation-drill/v1';
const HOSPITAL_DB = 'jlmedaios';
const MAINTENANCE_DB = 'postgres';
const DRILL_DB_RE = /^jl_s10_it_drill_audit_[0-9]{14}$/u;
const MIGRATION = 'deploy/postgres/init/120-audit-events.sql';

interface Check {
  readonly id: string;
  readonly ok: boolean;
  readonly detail: string;
}

export interface DrillReport {
  schema: string;
  generatedAt: string;
  maintenanceDatabase: string;
  drillDatabase: string;
  steps: { id: string; ok: boolean; detail: string }[];
  guardMatrix: { database: string; allow: boolean; code: string }[];
  writes: {
    eventId: string;
    seq: number;
    prevHash: string;
    hash: string;
    recomputedMatches: boolean;
  }[];
  readBack: {
    total: number;
    seqs: number[];
    hashesMatch: boolean;
  };
  hospitalDatabaseUntouched: {
    rowsBefore: number | null;
    rowsAfter: number | null;
    maxSeqBefore: number | null;
    maxSeqAfter: number | null;
  };
  cleanup: {
    terminatedBackends: number;
    dropped: boolean;
    residue: string[];
  };
  checks: Check[];
  verdict: 'PASS' | 'FAIL' | 'BLOCKED';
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

/** 从维护库连接串派生某个库的 DSN（只换 pathname 的库名，账号/端口/host 原样） */
export function withDatabase(url: string, database: string): string {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
}

/** 只读取样：主库行数与 max(seq)（连接层 read-only，绝不写） */
async function sampleHospital(url: string): Promise<{ rows: number | null; maxSeq: number | null }> {
  const sql = postgres(withDatabase(url, HOSPITAL_DB), {
    max: 1,
    connect_timeout: 5,
    onnotice: () => {},
    connection: { default_transaction_read_only: true },
  });
  try {
    const r = await sql<{ n: string | number; max: string | number | null }[]>`
      SELECT count(*)::bigint AS n, max(seq)::bigint AS max FROM audit.events
    `;
    return { rows: Number(r[0]?.n ?? 0), maxSeq: r[0]?.max === null || r[0]?.max === undefined ? 0 : Number(r[0].max) };
  } catch {
    return { rows: null, maxSeq: null };
  } finally {
    await sql.end({ timeout: 5 }).catch(() => {});
  }
}

function recompute(evt: { eventId: string; seq: number; occurredAt: string; actorId: string; actorRole: string; action: string; module: string; resourceType: string; resourceId: string; result: string; ip: string; userAgent: string; prevHash: string }): string {
  return sealHash(evt as unknown as CanonicalFields);
}

async function main(): Promise<void> {
  const repoRoot = resolve(arg('repo') ?? join(dirname(fileURLToPath(import.meta.url)), '../..'));
  const url = arg('url') ?? '';
  if (url === '') {
    console.error('[sep-drill] 缺连接串：给 --url（维护库 postgres，loopback + 显式账号）');
    process.exit(2);
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    console.error('[sep-drill] 连接串无法解析（不回显）');
    process.exit(2);
  }
  if (!/^(?:127\.0\.0\.1|localhost|::1)$/u.test(parsed.hostname)) {
    console.error(`[sep-drill] 只允许 loopback，当前 host=${parsed.hostname}`);
    process.exit(2);
  }
  if (parsed.username.trim() === '') {
    console.error('[sep-drill] 连接串必须显式给账号');
    process.exit(2);
  }
  const maintenanceDb = decodeURIComponent(parsed.pathname.replace(/^\//u, '')) || 'postgres';
  if (maintenanceDb !== MAINTENANCE_DB) {
    console.error(`[sep-drill] 维护库必须是 ${MAINTENANCE_DB}（当前 ${maintenanceDb}）→ BLOCKED（避免误在业务库上建库）`);
    process.exit(3);
  }
  if (!existsSync(resolve(repoRoot, MIGRATION))) {
    console.error(`[sep-drill] 缺迁移文件：${MIGRATION}`);
    process.exit(2);
  }

  const ts = new Date();
  const stamp = ts.toISOString().replace(/[-:TZ.]/gu, '').slice(0, 14);
  const drillDb = `jl_s10_it_drill_audit_${stamp}`;
  if (!DRILL_DB_RE.test(drillDb)) {
    console.error(`[sep-drill] 演练库名不合规：${drillDb}`);
    process.exit(2);
  }
  const keep = process.argv.includes('--keep');

  const steps: Check[] = [];
  const admin = postgres(url, { max: 1, connect_timeout: 5, onnotice: () => {} });
  let drillSql: ReturnType<typeof postgres> | null = null;
  let store: PgAuditStore | null = null;
  const report: DrillReport = {
    schema: DRILL_SCHEMA_ID,
    generatedAt: new Date().toISOString(),
    maintenanceDatabase: maintenanceDb,
    drillDatabase: drillDb,
    steps,
    guardMatrix: [],
    writes: [],
    readBack: { total: 0, seqs: [], hashesMatch: false },
    hospitalDatabaseUntouched: { rowsBefore: null, rowsAfter: null, maxSeqBefore: null, maxSeqAfter: null },
    cleanup: { terminatedBackends: 0, dropped: false, residue: [] },
    checks: [],
    verdict: 'FAIL',
  };

  let preHospital = { rows: null as number | null, maxSeq: null as number | null };
  try {
    // ⓪ 跑前只读取样（主库，read-only）
    preHospital = await sampleHospital(url);
    report.hospitalDatabaseUntouched = {
      ...report.hospitalDatabaseUntouched,
      rowsBefore: preHospital.rows,
      maxSeqBefore: preHospital.maxSeq,
    };
    steps.push({
      id: 'step0-hospital-readonly-sample',
      ok: preHospital.rows !== null,
      detail: preHospital.rows === null ? '主库只读取样失败（不折算成通过）' : `主库 audit.events 行数=${preHospital.rows}、max(seq)=${preHospital.maxSeq}（read-only 连接）`,
    });

    // ① 建临时库（幂等：先查重）
    const exists = await admin<{ n: string | number }[]>`
      SELECT count(*)::bigint AS n FROM pg_database WHERE datname = ${drillDb}
    `;
    if (Number(exists[0]?.n ?? 0) !== 0) {
      console.error(`[sep-drill] 同名演练库已存在：${drillDb}（不覆盖，先人工确认）`);
      process.exit(3);
    }
    await admin.unsafe(`CREATE DATABASE "${drillDb}"`);
    steps.push({ id: 'step1-create-temp-db', ok: true, detail: `已建临时库 ${drillDb}（maintenance 库=postgres）` });

    // ② 只在新库铺审计事件迁移
    const drillDsn = withDatabase(url, drillDb);
    drillSql = postgres(drillDsn, { max: 1, connect_timeout: 5, onnotice: () => {} });
    const migrationSql = readFileSync(resolve(repoRoot, MIGRATION), 'utf8');
    await drillSql.unsafe(migrationSql);
    const tables = await drillSql<{ n: string | number }[]>`
      SELECT count(*)::bigint AS n FROM information_schema.tables
      WHERE table_schema = 'audit' AND table_name = 'events'
    `;
    steps.push({
      id: 'step2-migrate-into-new-db',
      ok: Number(tables[0]?.n ?? 0) === 1,
      detail: Number(tables[0]?.n ?? 0) === 1 ? `新库内 audit.events 已就位（仅铺 ${MIGRATION}）` : '新库内没有 audit.events',
    });

    // ③ 切 DSN：新连接自报库名
    const identity = await drillSql<{ db: string }[]>`SELECT current_database() AS db`;
    const current = String(identity[0]?.db ?? '');
    steps.push({
      id: 'step3-dsn-switched',
      ok: current === drillDb,
      detail: `新连接 current_database()=${current}（期望 ${drillDb}）`,
    });

    // ④ 守卫判定：新库 OK、主库名 HOSPITAL_DATABASE（纯函数，零连接主库）
    const okVerdict = decideAuditWriteTarget(current);
    const hospVerdict = decideAuditWriteTarget(HOSPITAL_DB);
    const testDbVerdict = decideAuditWriteTarget('jl_s10_it');
    report.guardMatrix = [
      { database: current, allow: okVerdict.allow, code: okVerdict.code },
      { database: HOSPITAL_DB, allow: hospVerdict.allow, code: hospVerdict.code },
      { database: 'jl_s10_it', allow: testDbVerdict.allow, code: testDbVerdict.code },
    ];
    const allCodesKnown = report.guardMatrix.every((m) => (AUDIT_WRITE_GUARD_CODES as readonly string[]).includes(m.code));
    steps.push({
      id: 'step4-guard-judges-ok-not-hospital',
      ok: okVerdict.code === 'AUDIT_TARGET_OK' && hospVerdict.code === 'AUDIT_TARGET_HOSPITAL_DATABASE' && allCodesKnown,
      detail: `守卫：新库=${okVerdict.code}｜主库名=${hospVerdict.code}｜jl_s10_it=${testDbVerdict.code}（四码闭集内）`,
    });

    // ⑤ 写入：真实写路径（含写前守卫 + advisory lock + 库内链头封签）
    store = new PgAuditStore(drillSql as unknown as SqlExecutor, 'audit');
    const nowIso = new Date().toISOString();
    const base = {
      occurredAt: nowIso,
      actorId: 'drill-actor',
      actorRole: 'system' as const,
      action: 'create' as const,
      module: 'audit.separation.drill',
      resourceType: 'drill',
      result: 'success' as const,
      ip: '127.0.0.1',
      userAgent: 'scripts/audit/separation-drill.ts',
      seq: 0,
      prevHash: '',
      hash: '',
    };
    const appends = [] as { eventId: string; seq: number; prevHash: string; hash: string; recomputedMatches: boolean }[];
    for (const n of [1, 2]) {
      const evt = { ...base, eventId: `drill-${stamp}-${n}`, resourceId: `drill-res-${n}` };
      const res = await store.append(evt);
      if (!res.persisted || res.event === undefined) {
        throw new Error(`append ${n} 未落库：persisted=${String(res.persisted)} reason=${String(res.reason ?? '')}`);
      }
      const sealed = res.event;
      appends.push({
        eventId: sealed.eventId,
        seq: sealed.seq,
        prevHash: sealed.prevHash,
        hash: sealed.hash,
        recomputedMatches: recompute(sealed) === sealed.hash,
      });
    }
    report.writes = appends;
    const seqsOk = appends.length === 2 && appends[0]!.seq === 1 && appends[1]!.seq === 2;
    const chainOk = appends[0]!.prevHash === 'GENESIS' && appends[1]!.prevHash === appends[0]!.hash;
    steps.push({
      id: 'step5-write-through-real-path',
      ok: seqsOk && chainOk && appends.every((a) => a.recomputedMatches),
      detail: `两次 append 均 persisted=true；seq=${appends.map((a) => a.seq).join('/')}；链 GENESIS→…→${appends.at(-1)?.hash.slice(0, 12)}…；重算 hash 逐字相等=${appends.every((a) => a.recomputedMatches)}`,
    });

    // ⑥ 读回：新库里的行就是刚写的两行，且 hash 重算一致
    const back = await store.query({ limit: 10, offset: 0 });
    const readSeqs = back.rows.map((r) => r.seq).sort((a, b) => a - b);
    const hashesMatch =
      back.total === 2 &&
      back.rows.length === 2 &&
      back.rows.every((r) => recompute(r as unknown as Parameters<typeof recompute>[0]) === r.hash);
    report.readBack = { total: back.total, seqs: readSeqs, hashesMatch };
    steps.push({
      id: 'step6-read-back-from-new-db',
      ok: back.total === 2 && hashesMatch && readSeqs.join('|') === '1|2',
      detail: `读回 total=${back.total}、seq=${readSeqs.join('/')}、hash 重算与库内逐字相等=${hashesMatch}`,
    });

    // ⑦ 回滚清理：终止该库后端 → DROP DATABASE → 复查 pg_database
  } catch (err) {
    steps.push({ id: 'drill-aborted', ok: false, detail: `演练中断：${(err as Error).message}` });
  } finally {
    if (drillSql) await drillSql.end({ timeout: 5 }).catch(() => {});
  }

  // ⑦（收尾，即使上面中断也要清干净）
  try {
    const term = await admin<{ n: string | number }[]>`
      SELECT count(*)::bigint AS n FROM pg_stat_activity WHERE datname = ${drillDb}
    `;
    const active = Number(term[0]?.n ?? 0);
    if (active > 0) {
      await admin.unsafe(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1`, [drillDb]);
    }
    report.cleanup.terminatedBackends = active;
    if (!keep) {
      const existsNow = await admin<{ n: string | number }[]>`
        SELECT count(*)::bigint AS n FROM pg_database WHERE datname = ${drillDb}
      `;
      if (Number(existsNow[0]?.n ?? 0) !== 0) await admin.unsafe(`DROP DATABASE IF EXISTS "${drillDb}"`);
      report.cleanup.dropped = true;
    }
    const residue = await admin<{ datname: string }[]>`
      SELECT datname FROM pg_database WHERE datname = ${drillDb}
    `;
    report.cleanup.residue = residue.map((r) => r.datname);
    steps.push({
      id: 'step7-rollback-and-cleanup',
      ok: report.cleanup.residue.length === 0 && (keep || report.cleanup.dropped),
      detail: keep
        ? `--keep 指定：保留演练库 ${drillDb}（残留将以非零退出码如实报出）`
        : `终止后端=${report.cleanup.terminatedBackends}、DROP DATABASE 完成=${report.cleanup.dropped}、pg_database 残留=${report.cleanup.residue.length}`,
    });
    // 跑后只读取样：主库零写入
    const postHospital = await sampleHospital(url);
    report.hospitalDatabaseUntouched = {
      ...report.hospitalDatabaseUntouched,
      rowsAfter: postHospital.rows,
      maxSeqAfter: postHospital.maxSeq,
    };
    steps.push({
      id: 'step8-hospital-db-untouched',
      ok:
        postHospital.rows !== null &&
        postHospital.rows === preHospital.rows &&
        postHospital.maxSeq === preHospital.maxSeq,
      detail: `主库行数 ${preHospital.rows}→${postHospital.rows}、max(seq) ${preHospital.maxSeq}→${postHospital.maxSeq}（零写入自证）`,
    });

    // ⑨ 反证：把**同一条真实写路径**指向主库名，守卫必须在任何 INSERT 之前拦住。
    //    连接层显式 read-only —— 万一守卫回归，写也不可能成功（双保险）。
    const hospProbe = postgres(withDatabase(url, HOSPITAL_DB), {
      max: 1,
      connect_timeout: 5,
      onnotice: () => {},
      connection: { default_transaction_read_only: true },
    });
    let blockedCode = '';
    let attempted = false;
    try {
      const hospStore = new PgAuditStore(hospProbe as unknown as SqlExecutor, 'audit');
      attempted = true;
      await hospStore.append({
        occurredAt: new Date().toISOString(),
        actorId: 'drill-actor',
        actorRole: 'system',
        action: 'create',
        module: 'audit.separation.drill',
        resourceType: 'drill',
        resourceId: 'drill-hospital-should-be-blocked',
        result: 'success',
        ip: '127.0.0.1',
        userAgent: 'scripts/audit/separation-drill.ts',
        eventId: `drill-${stamp}-hospital`,
        seq: 0,
        prevHash: '',
        hash: '',
      });
    } catch (err) {
      blockedCode = String((err as { code?: unknown }).code ?? '');
    } finally {
      await hospProbe.end({ timeout: 5 }).catch(() => {});
    }
    steps.push({
      id: 'step9-guard-blocks-hospital-write',
      ok: attempted && blockedCode === 'AUDIT_TARGET_HOSPITAL_DATABASE',
      detail: attempted
        ? `对主库名调用真实写路径 → 守卫抛 ${blockedCode || '(无判定码)'}（read-only 连接作第二道保险）`
        : '未能构造反证连接',
    });
  } catch (err) {
    steps.push({ id: 'cleanup-failed', ok: false, detail: `清理中断：${(err as Error).message}` });
  } finally {
    await admin.end({ timeout: 5 }).catch(() => {});
  }

  const checks: Check[] = steps.map((s) => ({ id: s.id, ok: s.ok, detail: s.detail }));
  report.verdict = checks.every((c) => c.ok) ? 'PASS' : 'FAIL';
  for (const c of checks) console.log(`  [${c.ok ? 'PASS' : 'FAIL'}] ${c.id} — ${c.detail}`);
  console.log(`[sep-drill] 演练库=${drillDb}｜${checks.filter((c) => c.ok).length}/${checks.length} 项成立｜结论=${report.verdict}`);
  const jsonOut = arg('json');
  if (jsonOut) {
    writeFileSync(jsonOut, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(`[sep-drill] 报告已写入 ${jsonOut}`);
  }
  process.exit(report.verdict === 'PASS' ? 0 : 1);
}

if (import.meta.main) {
  await main();
}
