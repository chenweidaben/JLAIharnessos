/**
 * 健澜AI原生医院操作系统OS — 审计写链"同源生成"的运行态证据（r74 / S55-C1）
 *
 * 目的：r73-C1 只用单测钉住了"写入即可重算"，本脚本把同一件事搬到**真实 PG 运行态**：
 *   1) 用真实写路径（aggregator `recordEvent` → `PgAuditStore.append` → 事务内 advisory lock +
 *      取 MAX(seq)+1 与链头 hash → JS 封签 → INSERT）往**白名单测试库**写 3 条；
 *   2) **同一进程、未重启、紧接着**把落库行读回来，按 `judgeIncrement`（= verify-chain 增量模式
 *      的同一段纯逻辑）重算 —— 必须 GREEN 且 newDebt 为空；
 *   3) 反证：再直插一条"hash 按错 seq 算"的记录 —— 增量判定必须 RED 且 newDebt 恰为该 seq；
 *   4) 收尾默认删除本次植入的 4 条（--keep 可保留），再判一次必须 GREEN / newRows=0。
 *
 * S53 的教训（本脚本的立身之本）："污染已消除"必须在**同一进程未重启**的接续场景取证。
 * 重启后全绿只能证明"代码对"，证明不了"上一笔写进去的行本身可重算"。所以这里的写与算
 * 是同进程连续动作，进程内计数（aggregator 的 events[] 池）全程不参与哈希输入。
 *
 * 红线：
 *   - 只连 loopback；目标库必须**显式账号**；目标库若是院内主库（jlmedaios）或判定非 OK → 拒绝执行（exit 2）；
 *   - 零 DDL：表不存在就如实报错退出（不自动建表），建表由迁移文件负责；
 *   - 对院内主库只发一条 SELECT（计数 + 最大 seq），用于"零写入"旁路读数；
 *   - 不打印连接串/口令（只打印脱敏目标）。
 *
 * 用法：
 *   bun run scripts/audit/runtime-seal-proof.ts \
 *     --url 'postgres://<账号>@127.0.0.1:5433/jl_s10_it' \
 *     --schema=audit \
 *     --baseline-out=C:\Users\lenovo\AppData\Local\Temp\_r74_it_baseline.json \
 *     --report-out=reports/audit/runtime-seal-proof-r74.json
 *   可选：--keep（保留植入行，便于外部再取证）
 *
 * 退出码：0 = 四项预期全部成立；1 = 任一预期不成立（可判红）；2 = 参数/连接/前置不满足。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { writeFileSync } from 'node:fs';
import postgres from 'postgres';

import { PgAuditStore, __resetAuditStore } from '../../src/bff/aggregators/auditEventStore';
import { recordEvent } from '../../src/bff/aggregators/auditEventAggregator';
import { decideAuditWriteTarget } from '../../src/db/auditWriteGuard';
import {
  BASELINE_SCHEMA,
  buildBaseline,
  buildReport,
  canonical,
  computeHash,
  judgeIncrement,
  type ChainBaseline,
  type ChainRow,
} from './verify-chain';

const PROOF_PREFIX = 'r74-proof-';

function arg(name: string): string | undefined {
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  // 也接受 `--name value` 两段式（PowerShell 直接传参常见）
  const idx = process.argv.indexOf(`--${name}`);
  if (idx >= 0 && idx + 1 < process.argv.length && !process.argv[idx + 1].startsWith('--')) {
    return process.argv[idx + 1];
  }
  return undefined;
}
const hasFlag = (name: string): boolean => process.argv.includes(`--${name}`);

function fail(msg: string): never {
  console.error(`[runtime-seal-proof] ${msg}`);
  process.exit(2);
}

const url = arg('url');
if (!url) fail('缺 --url（必须带账号，例：postgres://<账号>@127.0.0.1:5433/jl_s10_it）');
const dbName = (() => {
  try {
    const parsed = new URL(url);
    return decodeURIComponent(parsed.pathname.replace(/^\//u, ''));
  } catch {
    return fail('--url 无法解析');
  }
})();
const host = new URL(url).hostname;
if (!/^(?:127\.0\.0\.1|localhost|::1)$/u.test(host)) fail(`只允许 loopback 目标，当前 host=${host}`);
if (!/@/u.test(url)) fail('连接串必须显式带账号（缺 user 即拒绝，复用 pgClientTarget 口径）');
const decision = decideAuditWriteTarget(dbName);
if (!decision.allow) {
  fail(`目标库 ${dbName} 判定为 ${decision.code}：本脚本只允许写白名单测试库，拒绝执行`);
}

const schema = arg('schema') ?? 'audit';
const baselineOut = arg('baseline-out');
const reportOut = arg('report-out');
const keep = hasFlag('keep');

/** 脱敏目标（只露 host:port/db） */
const safeTarget = `postgres://***@${host}:${new URL(url).port || '5432'}/${dbName}`;

const sql = postgres(url, { max: 2, onnotice: () => {} });


async function readJmAsync(): Promise<{ rows: number; maxSeq: number } | null> {
  let jm: ReturnType<typeof postgres> | null = null;
  try {
    jm = postgres('postgres://postgres@127.0.0.1:5433/jlmedaios', { max: 1, onnotice: () => {} });
    const r = await jm`SELECT (SELECT count(*) FROM audit.events)::int AS rows,
                            (SELECT COALESCE(MAX(seq),0) FROM audit.events)::bigint AS max_seq`;
    return { rows: Number(r[0].rows), maxSeq: Number(r[0].max_seq) };
  } catch {
    return null;
  } finally {
    if (jm) await jm.end({ timeout: 5 }).catch(() => undefined);
  }
}

const qualified = `"${schema}"."events"`;

async function readRows(): Promise<ChainRow[]> {
  const rows = await sql.unsafe(
    `SELECT seq, event_id, occurred_at, actor_id, actor_role, action, module, resource_type,
            resource_id, patient_id, result, error_code, ip, user_agent, prev_hash, hash
       FROM ${qualified} ORDER BY seq ASC`,
  ) as unknown as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    seq: Number(r.seq),
    eventId: r.event_id === null ? null : String(r.event_id),
    occurredAt: r.occurred_at instanceof Date ? r.occurred_at : r.occurred_at ? new Date(String(r.occurred_at)) : null,
    actorId: r.actor_id === null ? null : String(r.actor_id),
    actorRole: r.actor_role === null ? null : String(r.actor_role),
    action: r.action === null ? null : String(r.action),
    module: r.module === null ? null : String(r.module),
    resourceType: r.resource_type === null ? null : String(r.resource_type),
    resourceId: r.resource_id === null ? null : String(r.resource_id),
    patientId: r.patient_id === null ? null : String(r.patient_id),
    result: r.result === null ? null : String(r.result),
    errorCode: r.error_code === null ? null : String(r.error_code),
    ip: r.ip === null ? null : String(r.ip),
    userAgent: r.user_agent === null ? null : String(r.user_agent),
    prevHash: r.prev_hash === null ? null : String(r.prev_hash),
    hash: r.hash === null ? null : String(r.hash),
  }));
}

function baselineOf(rows: ChainRow[]): ChainBaseline {
  const report = buildReport(rows, { headSeq: null, headHash: null, present: false });
  const base = buildBaseline(report, new Date().toISOString());
  const head = rows.length ? rows[rows.length - 1] : null;
  base.headHash = head?.hash ?? null;
  base.headOccurredAt = head?.occurredAt ? head.occurredAt.toISOString() : null;
  return base;
}

/** 把"当前行集合 vs 基线"折成 judgeIncrement 的输入 */
function incrementInput(base: ChainBaseline, rows: ChainRow[]) {
  const hist = rows.filter((r) => r.seq <= base.maxSeq);
  const head = hist.length ? hist[hist.length - 1] : null;
  const newRows = rows.filter((r) => r.seq > base.maxSeq);
  return {
    histCount: hist.length,
    histMaxSeq: hist.length ? head!.seq : null,
    histHeadHash: head?.hash ?? null,
    newRows,
  };
}

const out: Record<string, unknown> = { schema: 'audit-runtime-seal-proof/v1', generatedAt: new Date().toISOString(), target: safeTarget, schemaName: schema, steps: [] };
const steps = out.steps as Array<Record<string, unknown>>;
const expectations: boolean[] = [];
const record = (name: string, ok: boolean, detail: Record<string, unknown>) => {
  steps.push({ name, ok, ...detail });
  expectations.push(ok);
  console.log(`[runtime-seal-proof] ${ok ? 'OK  ' : 'FAIL'} ${name} ${JSON.stringify(detail)}`);
};

try {
  // 0) 前置：表必须已存在（零 DDL，不自动建表）
  const reg = await sql`SELECT to_regclass(${`${schema}.events`}) AS t`;
  if (!reg[0]?.t) fail(`表 ${schema}.events 不存在 —— 本脚本零 DDL，请先用迁移 deploy/postgres/init/120-audit-events.sql 建表`);

  const jmBefore = await readJmAsync();

  // 1) 基线（空表也应得到 maxSeq=0 / rowCount=0）
  const rows0 = await readRows();
  const base = baselineOf(rows0);
  if (baselineOut) writeFileSync(baselineOut, `${JSON.stringify(base, null, 2)}\n`, 'utf8');
  record('baseline', true, { maxSeq: base.maxSeq, rowCount: base.rowCount, headHash: base.headHash });

  // 2) 真实写路径：aggregator → PgAuditStore → 事务内同源封签
  __resetAuditStore(new PgAuditStore(sql, schema));
  const written: Array<{ seq: number; eventId: string; hash: string; prevHash: string; persisted: boolean }> = [];
  for (let i = 0; i < 3; i += 1) {
    const r = await recordEvent({
      actorId: 'r74-prover',
      actorRole: 'system',
      action: 'create',
      module: 'audit-proof',
      resourceType: 'proof',
      resourceId: `${PROOF_PREFIX}${i}`,
      result: 'success',
      ip: '127.0.0.1',
      userAgent: 'runtime-seal-proof',
    });
    written.push({
      seq: r.event.seq,
      eventId: r.event.eventId,
      hash: r.event.hash,
      prevHash: r.event.prevHash,
      persisted: Boolean(r.result.persisted),
    });
  }
  const allPersisted = written.every((w) => w.persisted);
  record('three-writes-persisted', allPersisted, { written });

  // 3) 同一进程、未重启，立刻增量重算 → 必须 GREEN
  const rows1 = await readRows();
  const v1 = judgeIncrement(base, incrementInput(base, rows1));
  const v1ok = v1.verdict === 'GREEN' && v1.newRows === 3 && v1.newDebt.length === 0 && v1.history.drift === false;
  record('increment-green-right-after-write', v1ok, {
    verdict: v1.verdict, newRows: v1.newRows, newBreaks: v1.newBreaks, newDebt: v1.newDebt,
    continuity: v1.continuity, history: v1.history,
  });

  // 3b) 逐行"按最终 seq 重算"必须与库内 hash 一致（同源修的直接证据）
  const recomputed = rows1.filter((r) => r.seq > base.maxSeq).map((r) => ({
    seq: r.seq,
    match: r.hash === computeHash(r.prevHash ?? '', canonical(r)),
  }));
  record('each-new-row-recomputable', recomputed.every((r) => r.match), { recomputed });

  // 4) 反证：直插一条"hash 按错 seq（seq-1）算"的记录 → 必须 RED
  const head1 = rows1[rows1.length - 1];
  const badSeq = head1.seq + 1;
  const badOccurredAt = new Date();
  const badEventId = `${PROOF_PREFIX}bad`;
  const badPayloadRow = {
    seq: badSeq,
    eventId: badEventId,
    occurredAt: badOccurredAt,
    actorId: 'r74-prover',
    actorRole: 'system',
    action: 'create',
    module: 'audit-proof',
    resourceType: 'proof',
    resourceId: `${PROOF_PREFIX}bad`,
    patientId: null,
    result: 'success',
    errorCode: null,
    ip: '127.0.0.1',
    userAgent: 'runtime-seal-proof',
    prevHash: head1.hash,
  };
  // 故意用"进程内计数"式错 seq 算 hash：这正是 r73 之前的写法
  const wrongHash = computeHash(head1.hash ?? '', canonical({ ...badPayloadRow, seq: badSeq - 1 }));
  await sql.unsafe(
    `INSERT INTO ${qualified}
       (seq, event_id, occurred_at, actor_id, actor_role, action, module, resource_type,
        resource_id, patient_id, result, error_code, ip, user_agent, prev_hash, hash)
     VALUES (${badSeq}, '${badEventId}', '${badOccurredAt.toISOString()}'::timestamptz,
             'r74-prover','system','create','audit-proof','proof','${PROOF_PREFIX}bad', NULL,
             'success', NULL, '127.0.0.1','runtime-seal-proof','${head1.hash}','${wrongHash}')`,
  );
  const rows2 = await readRows();
  const v2 = judgeIncrement(base, incrementInput(base, rows2));
  const v2ok = v2.verdict === 'RED' && v2.newDebt.includes(badSeq) && v2.newBreaks >= 1;
  record('tampered-row-turns-red', v2ok, {
    verdict: v2.verdict, newRows: v2.newRows, newBreaks: v2.newBreaks, newDebt: v2.newDebt,
    plantedSeq: badSeq, wrongHash, actualHeadHash: head1.hash,
  });

  // 5) 收尾：删除本次植入行（默认），再判一次必须 GREEN / newRows=0
  if (!keep) {
    const del = await sql.unsafe(`DELETE FROM ${qualified} WHERE seq > ${base.maxSeq} AND actor_id = 'r74-prover' RETURNING seq`);
    record('cleanup-deleted', del.length === 4, { deleted: (del as unknown as Array<{ seq: unknown }>).map((d) => Number(d.seq)) });
    const rows3 = await readRows();
    const v3 = judgeIncrement(base, incrementInput(base, rows3));
    record('post-cleanup-green-zero-new', v3.verdict === 'GREEN' && v3.newRows === 0, {
      verdict: v3.verdict, newRows: v3.newRows, newBreaks: v3.newBreaks, history: v3.history,
    });
  } else {
    record('cleanup-skipped', true, { kept: ['3 条正常写 + 1 条反证行'] });
  }

  const jmAfter = await readJmAsync();
  const jmOk = Boolean(jmBefore && jmAfter
    && jmBefore.rows === jmAfter.rows && jmBefore.maxSeq === jmAfter.maxSeq);
  record('jlmedaios-zero-write', jmOk, { before: jmBefore, after: jmAfter });

  out.summary = {
    verdict: expectations.every(Boolean) ? 'PASS' : 'FAIL',
    checks: expectations.length,
    failures: steps.filter((s) => !s.ok).map((s) => s.name),
  };
  if (reportOut) writeFileSync(reportOut, `${JSON.stringify(out, null, 2)}\n`, 'utf8');
  console.log(`[runtime-seal-proof] 结论：${(out.summary as { verdict: string }).verdict}（${expectations.length} 项）`);
  process.exitCode = expectations.every(Boolean) ? 0 : 1;
} catch (err) {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`[runtime-seal-proof] 异常：${msg}`);
  out.summary = { verdict: 'FAIL', checks: expectations.length, error: msg };
  if (reportOut) writeFileSync(reportOut, `${JSON.stringify(out, null, 2)}\n`, 'utf8');
  process.exitCode = 1;
} finally {
  await sql.end({ timeout: 10 }).catch(() => undefined);
}
