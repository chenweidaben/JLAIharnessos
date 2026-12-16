/**
 * 健澜AI原生医院操作系统OS — 审计链跨进程重启连续性取证（r75 / S56-C1）
 *
 * 要钉死的命题（45 天事故的真实机制）：
 *   事故形态不是"某一行算错"，而是**每次起进程另起一链** —— `prev_hash` 取自进程内内存队尾，
 *   冷启动时队尾为空 → 首条写 `GENESIS`（全库 622 处）。r74-C1 只证明了"同进程写完立刻可重算"，
 *   那还不足以说明"重启之后仍连续"。本脚本补的正是这一段：
 *
 *   进程 A 写 N 条 → A 退出 → **新进程 B 冷启**继续写 → 进程 C（只读）增量重算。
 *   判据：B 首条的 seq = A 的 MAX(seq)+1；B 首条 prev_hash = A 链头 hash（**不得 GENESIS**）；
 *   全表 GENESIS 只有 1 处（创世行）；C 的增量判定 GREEN / newBreaks=0。
 *
 *   反证：把 prev_hash 来源换回"进程内内存队尾"（冷启动即 GENESIS），同样三段接力 → C 必须 RED，
 *   且新增债落在 B 的首条（prev_mismatch）—— 正是事故形态。
 *
 * 硬约束（fail-closed，与 r74 同一口径）：
 *   - 只连 loopback；连接串必须显式带账号；目标库必须 `decideAuditWriteTarget` 判 allow（院内主库一律拒绝）；
 *   - 表必须已存在（`to_regclass`）；**不自动建表**（零 DDL），建表归迁移 `deploy/postgres/init/120-audit-events.sql`；
 *   - 只对白名单测试库做 DML（写入与收尾清行），对院内库只发一条只读 SELECT 做"零写入"旁路读数；
 *   - 不打印连接串/口令。
 *
 * 用法：
 *   bun run scripts/audit/restart-continuity-proof.ts \
 *     --url 'postgres://<账号>@127.0.0.1:5433/jl_s10_it' \
 *     --baseline reports/audit/chain-baseline-jl_s10_it.json \
 *     --report reports/audit/restart-continuity-r75.json
 *
 * 退出码：0 三段接力成立且反证为 RED；1 任一判据不成立；2 参数/连接/环境错误。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import postgres from 'postgres';

import { sealHash, GENESIS } from '../../src/bff/aggregators/auditEventHash';
import { recordEvent } from '../../src/bff/aggregators/auditEventAggregator';
import { PgAuditStore, __resetAuditStore } from '../../src/bff/aggregators/auditEventStore';
import { decideAuditWriteTarget } from '../../src/db/auditWriteGuard';

export const CONTINUITY_SCHEMA = 'audit-restart-continuity/v1';
export const HOSPITAL_DB = 'jlmedaios';

export interface WrittenRow {
  seq: number;
  occurredAt: string;
  prevHash: string;
  hash: string;
  eventId: string;
  persisted: boolean;
}

interface ChildSummary {
  role: 'write';
  tag: string;
  legacy: boolean;
  pid: number;
  rows: WrittenRow[];
}

export interface ContinuityVerdict {
  readonly seqContinues: boolean;
  readonly prevLinksHead: boolean;
  readonly prevNotGenesis: boolean;
  readonly genesisCount: number;
  readonly genesisCountOk: boolean;
}

/**
 * 纯判定：跨进程接力是否成立（单测可直接喂数据）。
 * 只看三件事：seq 是否 +1 接续、prev 是否接 A 链头、prev 是否不是 GENESIS 重置。
 */
export function judgeContinuity(a: readonly WrittenRow[], b: readonly WrittenRow[], tableGenesisCount: number): ContinuityVerdict {
  const aLast = a.at(-1);
  const bFirst = b[0];
  const seqContinues = aLast !== undefined && bFirst !== undefined && bFirst.seq === aLast.seq + 1;
  const prevLinksHead = aLast !== undefined && bFirst !== undefined && bFirst.prevHash === aLast.hash;
  const prevNotGenesis = bFirst !== undefined && bFirst.prevHash !== GENESIS;
  return {
    seqContinues,
    prevLinksHead,
    prevNotGenesis,
    genesisCount: tableGenesisCount,
    genesisCountOk: tableGenesisCount === 1,
  };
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

function fail(msg: string): never {
  console.error(`[restart-continuity] ${msg}`);
  process.exit(2);
}

function maskTarget(raw: string): string {
  try {
    const u = new URL(raw);
    return `${u.protocol}//***@${u.hostname}:${u.port || '5432'}/${decodeURIComponent(u.pathname.replace(/^\//u, ''))}`;
  } catch {
    return '<unparsable>';
  }
}

// ---------------------------------------------------------------------------
// 子进程：写入（真代码路径）/ 反证写入（事故形态）
// ---------------------------------------------------------------------------
async function writeChild(opts: {
  url: string;
  schema: string;
  tag: string;
  count: number;
  legacy: boolean;
  baseMs: number;
}): Promise<void> {
  const { url, schema, tag, count, legacy, baseMs } = opts;
  const sql = postgres(url, { max: 1, idle_timeout: 2, connect_timeout: 5, onnotice: () => {} });
  const qualified = `"${schema}"."events"`;
  const rows: WrittenRow[] = [];
  try {
    if (!legacy) {
      // 真代码路径：recordEvent → PgAuditStore.append（事务内 MAX(seq)+1 + 库内链头 hash → sealHash → INSERT）
      __resetAuditStore(new PgAuditStore(sql as never, schema));
      for (let i = 1; i <= count; i += 1) {
        const { event, result } = await recordEvent({
          actorId: `r75-${tag}`,
          actorRole: 'system',
          action: 'create',
          module: 'audit-restart-proof',
          resourceType: 'proof',
          resourceId: `${tag}-${i}-${process.pid}`,
          result: 'success',
          ip: '127.0.0.1',
          userAgent: `restart-continuity/${tag}`,
          occurredAt: new Date(baseMs + (i - 1) * 1000).toISOString(),
        });
        rows.push({ seq: event.seq, occurredAt: event.occurredAt, prevHash: event.prevHash, hash: event.hash, eventId: event.eventId, persisted: result.persisted });
      }
    } else {
      // 反证：把 prev_hash 来源换回"进程内内存队尾"（冷启动为空 → GENESIS），seq 仍取库内 MAX+1。
      // 这正是事故形态：seq 连续、prev 每进程重置。
      let memTail: string | null = null;
      for (let i = 1; i <= count; i += 1) {
        const inserted = await sql.begin(async (tx) => {
          await tx`SELECT pg_advisory_xact_lock(hashtext(${`audit_events_seq_${schema}`}))`;
          const head = await tx<{ next_seq: string | number }[]>`
            SELECT COALESCE(MAX(seq),0)+1 AS next_seq FROM ${tx.unsafe(qualified)}`;
          const nextSeq = Number(head[0]?.next_seq ?? 0);
          const prevHash = memTail ?? GENESIS; // ← 事故根源：不是库内链头
          const draft = {
            eventId: `r75-legacy-${tag}-${i}-${process.pid}`,
            seq: nextSeq,
            occurredAt: new Date(baseMs + (i - 1) * 1000).toISOString(),
            actorId: `r75-${tag}`,
            actorRole: 'system' as const,
            action: 'create' as const,
            module: 'audit-restart-proof',
            resourceType: 'proof',
            resourceId: `${tag}-legacy-${i}`,
            patientId: null,
            result: 'success' as const,
            errorCode: null,
            ip: '127.0.0.1',
            userAgent: 'restart-continuity/legacy',
            prevHash,
          };
          const hash = sealHash(draft);
          await tx.unsafe(
            `INSERT INTO ${qualified}
               (seq, event_id, occurred_at, actor_id, actor_role, action, module,
                resource_type, resource_id, patient_id, result, error_code, ip, user_agent, prev_hash, hash)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
            [nextSeq, draft.eventId, draft.occurredAt, draft.actorId, draft.actorRole, draft.action,
              draft.module, draft.resourceType, draft.resourceId, null, draft.result, null,
              draft.ip, draft.userAgent, prevHash, hash],
          );
          memTail = hash;
          return { seq: nextSeq, occurredAt: draft.occurredAt, prevHash, hash, eventId: draft.eventId };
        });
        rows.push({ ...inserted, persisted: true });
      }
    }
    const summary: ChildSummary = { role: 'write', tag, legacy, pid: process.pid, rows };
    console.log(JSON.stringify(summary));
    process.exit(0);
  } catch (err) {
    console.error(`[restart-continuity] child write failed: ${(err as Error).message}`);
    process.exit(3);
  } finally {
    await sql.end({ timeout: 2 });
  }
}

// ---------------------------------------------------------------------------
// 父进程：编排三段接力 + 反证 + 看门狗
// ---------------------------------------------------------------------------
interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  pid: number | undefined;
}

function runProcess(argv: string[], timeoutMs = 90000): Promise<RunResult> {
  return new Promise((res) => {
    const child = spawn(process.execPath, argv, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (d: Buffer) => { stdout += d.toString('utf8'); });
    child.stderr?.on('data', (d: Buffer) => { stderr += d.toString('utf8'); });
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      res({ code, stdout, stderr, pid: child.pid });
    });
  });
}

function parseChildSummary(stdout: string): ChildSummary | null {
  const lines = stdout.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('{'));
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(lines[i]!) as ChildSummary;
      if (parsed.role === 'write' && Array.isArray(parsed.rows)) return parsed;
    } catch { /* 非本行 */ }
  }
  return null;
}

async function readHospitalWatch(sql: ReturnType<typeof postgres>): Promise<{ rows: number; maxSeq: number }> {
  const r = await sql<{ rows: string | number; max_seq: string | number }[]>`
    SELECT (SELECT count(*)::bigint FROM audit.events) AS rows,
           (SELECT COALESCE(MAX(seq),0)::bigint FROM audit.events) AS max_seq`;
  return { rows: Number(r[0]!.rows), maxSeq: Number(r[0]!.max_seq) };
}

function mapWatch(r: { rows: number; maxSeq: number }): { hospitalRows: number; hospitalMaxSeq: number } {
  return { hospitalRows: r.rows, hospitalMaxSeq: r.maxSeq };
}

async function readTableGenesisCount(sql: ReturnType<typeof postgres>, qualified: string): Promise<number> {
  const r = await sql.unsafe(`SELECT count(*)::bigint AS n FROM ${qualified} WHERE prev_hash = 'GENESIS'`) as { n: string | number }[];
  return Number(r[0]?.n ?? 0);
}

async function clearTable(sql: ReturnType<typeof postgres>, qualified: string): Promise<void> {
  await sql.unsafe(`DELETE FROM ${qualified}`);
}

async function main(): Promise<void> {
  const url = arg('url') ?? fail('缺 --url（必须带账号，例：postgres://<账号>@127.0.0.1:5433/jl_s10_it）');
  const schema = arg('schema') ?? 'audit';
  if (!/^[a-z_][a-z0-9_]*$/u.test(schema)) fail(`schema 名不合法：${schema}`);
  const host = new URL(url).hostname;
  if (!/^(?:127\.0\.0\.1|localhost|::1)$/u.test(host)) fail(`只允许 loopback 目标，当前 host=${host}`);
  if (!/@/u.test(url)) fail('连接串必须显式带账号（缺 user 即拒绝）');
  const dbName = decodeURIComponent(new URL(url).pathname.replace(/^\//u, ''));
  const decision = decideAuditWriteTarget(dbName);
  if (!decision.allow) fail(`目标库 ${dbName} 判定为 ${decision.code}：本脚本只允许白名单测试库，拒绝执行`);

  const repoRoot = resolve(join(dirname(fileURLToPath(import.meta.url)), '../..'));
  const baselineRel = arg('baseline') ?? 'reports/audit/chain-baseline-jl_s10_it.json';
  const baselineAbs = resolve(join(repoRoot, baselineRel));
  const reportRel = arg('report') ?? 'reports/audit/restart-continuity-r75.json';
  const reportAbs = resolve(join(repoRoot, reportRel));
  const selfPath = fileURLToPath(import.meta.url);
  const verifyChainPath = join(repoRoot, 'scripts/audit/verify-chain.ts');
  const qualified = `"${schema}"."events"`;

  const sql = postgres(url, { max: 1, idle_timeout: 2, connect_timeout: 5, onnotice: () => {} });
  const hospitalWatchSql = postgres(`postgres://postgres@127.0.0.1:5433/${HOSPITAL_DB}`, {
    max: 1, idle_timeout: 2, connect_timeout: 5, onnotice: () => {},
    connection: { default_transaction_read_only: true },
  });

  const checks: { id: string; ok: boolean; detail: string }[] = [];
  const watch: { phase: string; hospitalRows: number; hospitalMaxSeq: number }[] = [];
  let healthy: { a: ChildSummary; b: ChildSummary; cExit: number | null; cReport: unknown } | null = null;
  let legacy: { a: ChildSummary; b: ChildSummary; cExit: number | null; cReport: unknown } | null = null;

  try {
    // 0) 前置：表必须存在（不自动建表）
    const reg = await sql.unsafe(`SELECT to_regclass('${qualified}') AS t`) as { t: string | null }[];
    if (!reg[0]?.t) fail(`表 ${qualified} 不存在：本脚本不做 DDL，建表归迁移 deploy/postgres/init/120-audit-events.sql`);

    watch.push({ phase: 'start', ...mapWatch(await readHospitalWatch(hospitalWatchSql)) });

    // 1) 健康路径：A 写 → A 退 → B 冷启写 → C 只读增量重算
    await clearTable(sql, qualified);
    const baselineRun = await runProcess([verifyChainPath, '--url', url, `--write-baseline=${baselineRel}`]);
    if (baselineRun.code !== 0) {
      fail(`建基线失败（exit=${baselineRun.code}）：${baselineRun.stderr.slice(-400)}`);
    }
    if (!existsSync(baselineAbs)) fail(`基线文件未生成：${baselineRel}`);
    watch.push({ phase: 'after-baseline', ...mapWatch(await readHospitalWatch(hospitalWatchSql)) });

    // 时间戳由父进程统一给基准并逐条递增，避免"跨进程各自取 now"造成时间倒序（首跑就踩了这个坑）
    const t0 = Date.now();
    const aRun = await runProcess([selfPath, '--role=write', `--url=${url}`, `--schema=${schema}`, '--tag=A', '--count=3', `--base-ms=${t0}`]);
    const aSum = parseChildSummary(aRun.stdout);
    if (aRun.code !== 0 || !aSum) fail(`进程 A 写入失败（exit=${aRun.code}）：${aRun.stderr.slice(-400)}`);

    const bRun = await runProcess([selfPath, '--role=write', `--url=${url}`, `--schema=${schema}`, '--tag=B', '--count=2', `--base-ms=${t0 + 3000}`]);
    const bSum = parseChildSummary(bRun.stdout);
    if (bRun.code !== 0 || !bSum) fail(`进程 B 写入失败（exit=${bRun.code}）：${bRun.stderr.slice(-400)}`);
    watch.push({ phase: 'after-a-b', ...mapWatch(await readHospitalWatch(hospitalWatchSql)) });

    const genesisHealthy = await readTableGenesisCount(sql, qualified);
    const v = judgeContinuity(aSum.rows, bSum.rows, genesisHealthy);

    const cJson = resolve(join(repoRoot, 'reports/audit/verify-chain-jl_s10_it-restart.json'));
    const cRun = await runProcess([verifyChainPath, '--url', url, `--baseline=${baselineRel}`, `--json=${cJson}`]);
    const cReport = existsSync(cJson) ? (JSON.parse(readFileSync(cJson, 'utf8')) as Record<string, unknown>) : null;
    healthy = { a: aSum, b: bSum, cExit: cRun.code, cReport };
    watch.push({ phase: 'after-c', ...mapWatch(await readHospitalWatch(hospitalWatchSql)) });

    const cInc = (cReport?.increment ?? cReport) as Record<string, unknown> | null;
    const cVerdict = String(cInc?.verdict ?? '');
    const cNewBreaks = Number(cInc?.newBreaks ?? -1);
    const cNewRows = Number(cInc?.newRows ?? -1);

    checks.push({
      id: 'a-b-are-distinct-processes',
      ok: aSum.pid !== bSum.pid,
      detail: `A pid=${aSum.pid}  B pid=${bSum.pid}`,
    });
    checks.push({
      id: 'a-writes-persisted',
      ok: aSum.rows.length === 3 && aSum.rows.every((r) => r.persisted),
      detail: `A 写入 ${aSum.rows.length} 条，persisted=${aSum.rows.every((r) => r.persisted)}`,
    });
    checks.push({
      id: 'b-seq-continues-after-restart',
      ok: v.seqContinues,
      detail: `A 末条 seq=${aSum.rows.at(-1)?.seq} → B 首条 seq=${bSum.rows[0]?.seq}（须为 +1）`,
    });
    checks.push({
      id: 'b-prev-hash-links-a-head',
      ok: v.prevLinksHead,
      detail: `B 首条 prev_hash=${String(bSum.rows[0]?.prevHash).slice(0, 12)}… vs A 链头=${String(aSum.rows.at(-1)?.hash).slice(0, 12)}…`,
    });
    checks.push({
      id: 'no-genesis-reset-on-restart',
      ok: v.prevNotGenesis && v.genesisCountOk,
      detail: `B 首条 prev_hash 是否为 GENESIS=${!v.prevNotGenesis}；全表 GENESIS 计数=${v.genesisCount}（须为 1）`,
    });
    checks.push({
      id: 'c-incremental-green',
      ok: cRun.code === 0 && cVerdict === 'GREEN' && cNewBreaks === 0 && cNewRows === aSum.rows.length + bSum.rows.length,
      detail: `C(verify-chain 增量) exit=${cRun.code} verdict=${cVerdict} newRows=${cNewRows} newBreaks=${cNewBreaks}`,
    });

    // 2) 反证：同样三段接力，但 prev_hash 取自进程内内存队尾（事故形态）
    await clearTable(sql, qualified);
    watch.push({ phase: 'after-legacy-reset', ...mapWatch(await readHospitalWatch(hospitalWatchSql)) });
    const la = await runProcess([selfPath, '--role=write', `--url=${url}`, `--schema=${schema}`, '--tag=LA', '--count=3', '--legacy=1', `--base-ms=${t0 + 10000}`]);
    const laSum = parseChildSummary(la.stdout);
    if (la.code !== 0 || !laSum) fail(`反证-A 写入失败（exit=${la.code}）：${la.stderr.slice(-400)}`);
    const lb = await runProcess([selfPath, '--role=write', `--url=${url}`, `--schema=${schema}`, '--tag=LB', '--count=2', '--legacy=1', `--base-ms=${t0 + 14000}`]);
    const lbSum = parseChildSummary(lb.stdout);
    if (lb.code !== 0 || !lbSum) fail(`反证-B 写入失败（exit=${lb.code}）：${lb.stderr.slice(-400)}`);

    const legacyJson = resolve(join(repoRoot, 'reports/audit/verify-chain-jl_s10_it-restart-legacy.json'));
    const lcRun = await runProcess([verifyChainPath, '--url', url, `--baseline=${baselineRel}`, `--json=${legacyJson}`]);
    const lcReport = existsSync(legacyJson) ? (JSON.parse(readFileSync(legacyJson, 'utf8')) as Record<string, unknown>) : null;
    legacy = { a: laSum, b: lbSum, cExit: lcRun.code, cReport: lcReport };
    watch.push({ phase: 'after-legacy-c', ...mapWatch(await readHospitalWatch(hospitalWatchSql)) });

    const lInc = (lcReport?.increment ?? lcReport) as Record<string, unknown> | null;
    const lVerdict = String(lInc?.verdict ?? '');
    const lDebt = Array.isArray(lInc?.newDebt) ? (lInc!.newDebt as number[]) : [];
    const lReasons = Array.isArray(lInc?.reasons) ? (lInc!.reasons as string[]) : [];
    const kinds = lReasons.join(' ; ');
    const lbFirstSeq = lbSum.rows[0]?.seq ?? -1;

    checks.push({
      id: 'legacy-prev-source-resets-chain',
      ok: lbSum.rows[0]?.prevHash === GENESIS && lbSum.pid !== laSum.pid,
      detail: `反证-B 首条 prev_hash=${String(lbSum.rows[0]?.prevHash)}（内存队尾冷启应为 GENESIS），pid 与 A 不同=${lbSum.pid !== laSum.pid}`,
    });
    checks.push({
      id: 'legacy-incremental-red',
      ok: lcRun.code === 1 && lVerdict === 'RED' && lDebt.includes(lbFirstSeq) && kinds.includes('prev_mismatch') && !kinds.includes('time_regression'),
      detail: `反证-C exit=${lcRun.code} verdict=${lVerdict} newDebt=[${lDebt.join(',')}] kinds=${kinds}（RED 只由 prev_mismatch 引起、不含 time_regression；债须落在 B 首条 seq=${lbFirstSeq}）`,
    });

    // 3) 收尾：清空测试表 + 医院库零写入终值
    await clearTable(sql, qualified);
    const finalRows = await sql.unsafe(`SELECT count(*)::bigint AS n FROM ${qualified}`) as { n: string | number }[];
    checks.push({
      id: 'test-table-left-empty',
      ok: Number(finalRows[0]?.n ?? -1) === 0,
      detail: `收尾后 ${qualified} 行数=${Number(finalRows[0]?.n ?? -1)}`,
    });
    const watchEnd = await readHospitalWatch(hospitalWatchSql);
    watch.push({ phase: 'end', ...mapWatch(watchEnd) });
    const zeroWrite = watch.every((w) => w.hospitalRows === watch[0]!.hospitalRows && w.hospitalMaxSeq === watch[0]!.hospitalMaxSeq);
    checks.push({
      id: 'hospital-db-zero-write',
      ok: zeroWrite,
      detail: `基线 ${watch[0]!.hospitalRows}/${watch[0]!.hospitalMaxSeq} → 终值 ${watchEnd.rows}/${watchEnd.maxSeq}，${watch.length} 次读数一致=${zeroWrite}`,
    });
  } finally {
    await hospitalWatchSql.end({ timeout: 2 });
    await sql.end({ timeout: 2 });
  }

  const report = {
    schema: CONTINUITY_SCHEMA,
    generatedAt: new Date().toISOString(),
    target: maskTarget(url),
    database: dbName,
    schemaName: schema,
    baseline: baselineRel,
    healthy: healthy
      ? {
          a: { pid: healthy.a.pid, rows: healthy.a.rows },
          b: { pid: healthy.b.pid, rows: healthy.b.rows },
          c: { exit: healthy.cExit, report: healthy.cReport },
        }
      : null,
    legacy: legacy
      ? {
          a: { pid: legacy.a.pid, rows: legacy.a.rows },
          b: { pid: legacy.b.pid, rows: legacy.b.rows },
          c: { exit: legacy.cExit, report: legacy.cReport },
        }
      : null,
    watch,
    checks,
    verdict: checks.every((c) => c.ok) ? 'PASS' : 'FAIL',
  };
  writeFileSync(reportAbs, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(`跨进程重启连续性取证：${report.verdict}`);
  for (const c of checks) console.log(`  [${c.ok ? 'PASS' : 'FAIL'}] ${c.id} — ${c.detail}`);
  console.log(`报告：${reportRel}`);
  process.exit(report.verdict === 'PASS' ? 0 : 1);
}

if (import.meta.main) {
  if (arg('role') === 'write') {
    await writeChild({
      url: arg('url') ?? fail('child 缺 --url'),
      schema: arg('schema') ?? 'audit',
      tag: arg('tag') ?? 'X',
      count: Number(arg('count') ?? '1'),
      legacy: arg('legacy') === '1',
      baseMs: Number(arg('base-ms') ?? String(Date.now())),
    });
  } else {
    await main();
  }
}
