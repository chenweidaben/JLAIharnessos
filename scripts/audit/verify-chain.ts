/**
 * 健澜AI原生医院操作系统OS — 审计链离线校验器（r72 / S53-C1）
 *
 * 用途：
 *   对 `audit.events` 的哈希链做**逐行重算**，输出断点清单与污染区间，
 *   为「809 行（seq 2895–3703）处置 A/B/C」提供证据——尤其 B 方案（删数据）
 *   在动手前必须知道会不会留下不可解释的链断点。
 *
 * 只读红线（硬约束）：
 *   - 只发 SELECT（`audit.events` + `audit.chain_state`），零 DDL / 零 DML；
 *   - 连接层显式 `default_transaction_read_only=on`，服务端拒绝任何写事务；
 *   - 连接目标必须显式给账号（缺 user 即 fail-closed，复用 pgClientTarget 守卫）；
 *   - 不打印整串连接串/口令（只打印脱敏目标）。
 *
 * 判定口径（与 `src/bff/aggregators/auditEventAggregator.ts` 的 canonical/computeHash 一致）：
 *   canonical = JSON.stringify({ eventId, seq, occurredAt, actorId, actorRole, action, module,
 *                                resourceType, resourceId, patientId ?? null, result,
 *                                errorCode ?? null, ip, userAgent, prevHash })
 *   hash      = sha256(prevHash + '|' + canonical)
 *   创世行的 prevHash 为 'GENESIS'（不是 64 个 0）。
 *
 * 断点种类（一行可命中多条）：
 *   missing_fields   必填字段缺失 / hash 不是 64 位 hex
 *   prev_mismatch    prev_hash ≠ 上一行 hash（首行的期望值是 GENESIS）
 *   hash_recompute   hash 与本行字段重算结果不符：写入时字段口径不同（如占位 seq / occurredAt 字符串形态不同）**或**内容被改，二者都要人看证据分辨
 *   time_regression  occurred_at 比上一行更早（时间倒序）
 *
 * 用法（Bun 运行，TS 直跑）：
 *   bun run scripts/audit/verify-chain.ts --database jlmedaios
 *   bun run scripts/audit/verify-chain.ts --database jlmedaios --json=reports/audit/verify-chain.json
 *   bun run scripts/audit/verify-chain.ts --url 'postgres://<账号>@127.0.0.1:5433/jlmedaios' --fail-on-break
 *
 * 退出码：0 校验完成（有断点也照实输出）；1 仅在 `--fail-on-break` 且存在断点时；2 参数/连接错误。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import postgres from 'postgres';

import { PgClientTargetError, resolveExplicitUser, parseConnTarget } from '../ci/pgClientTarget';

/** 事故写入窗口的默认口径（用户给定：809 行 = seq 2895–3703） */
export const DEFAULT_ACCIDENT_FROM = 2895;
export const DEFAULT_ACCIDENT_TO = 3703;
export const GENESIS = 'GENESIS';

export type BreakKind = 'missing_fields' | 'prev_mismatch' | 'hash_recompute' | 'time_regression';

export interface ChainRow {
  seq: number;
  eventId: string | null;
  occurredAt: Date | null;
  actorId: string | null;
  actorRole: string | null;
  action: string | null;
  module: string | null;
  resourceType: string | null;
  resourceId: string | null;
  patientId: string | null;
  result: string | null;
  errorCode: string | null;
  ip: string | null;
  userAgent: string | null;
  prevHash: string | null;
  hash: string | null;
}

interface ChainDbRow {
  seq: string | number;
  event_id: string | null;
  occurred_at: Date | string | null;
  actor_id: string | null;
  actor_role: string | null;
  action: string | null;
  module: string | null;
  resource_type: string | null;
  resource_id: string | null;
  patient_id: string | null;
  result: string | null;
  error_code: string | null;
  ip: string | null;
  user_agent: string | null;
  prev_hash: string | null;
  hash: string | null;
}

export interface BreakPoint {
  seq: number;
  kinds: BreakKind[];
  /** 人能看懂的定位信息（不含任何凭据） */
  detail: string;
}

export interface SegmentStats {
  from: number;
  to: number;
  rows: number;
  breaks: number;
  breakpoints: number[];
  /** 该区间内出现的断点种类计数 */
  kinds: Record<BreakKind, number>;
}

export interface VerifyReport {
  schema: 'audit-chain-verify/v1';
  generatedAt: string;
  target: string | null;
  database: string | null;
  table: 'audit.events';
  seqRange: { min: number; max: number };
  rowCount: number;
  chainState: { headSeq: number | null; headHash: string | null; present: boolean };
  /** chain_state 与 events 实际链头是否一致（不一致本身是一条结论，不是断点） */
  chainStateConsistent: boolean;
  /** chain_state 的实际语义：它只由 audit.audit_logs 的触发器推进（见 deploy/postgres/init/52-audit-chain-state.sql） */
  chainStateSource: 'audit.audit_logs';
  /** audit.audit_logs 的实况（用于判定 chain_state 是否滞后） */
  auditLogs: { rows: number; maxSeq: number | null; headHash: string | null };
  chainStateStale: boolean;
  /** prev_hash='GENESIS' 的行 = 链重启点（多起点），按区间分 */
  genesisRestarts: { total: number; pre: number; accident: number };
  /** hash 重算吻合的行 = 自洽行，按区间分 */
  selfConsistent: { total: number; pre: number; accident: number };
  accidentWindow: { from: number; to: number };
  total: SegmentStats;
  preAccident: SegmentStats;
  accident: SegmentStats;
  breakpoints: BreakPoint[];
  firstBreakSeq: number | null;
  conclusion: string;
  pollution: { polluted: boolean; range: string | null };
}

/** canonical 序列化（与 auditEventAggregator.canonical 逐字一致） */
export function canonical(row: Omit<ChainRow, 'hash'>): string {
  return JSON.stringify({
    eventId: row.eventId,
    seq: row.seq,
    occurredAt: row.occurredAt instanceof Date ? row.occurredAt.toISOString() : row.occurredAt,
    actorId: row.actorId,
    actorRole: row.actorRole,
    action: row.action,
    module: row.module,
    resourceType: row.resourceType,
    resourceId: row.resourceId,
    patientId: row.patientId ?? null,
    result: row.result,
    errorCode: row.errorCode ?? null,
    ip: row.ip,
    userAgent: row.userAgent,
    prevHash: row.prevHash,
  });
}

export function computeHash(prevHash: string, payload: string): string {
  return createHash('sha256').update(`${prevHash}|${payload}`, 'utf8').digest('hex');
}

const HEX64 = /^[0-9a-f]{64}$/u;

/** 单行自检（纯函数，便于用例钉住判定口径） */
export function checkRow(
  row: ChainRow,
  expectedPrev: string,
  prevOccurredAt: Date | null,
): { kinds: BreakKind[]; computed: string | null; detail: string } {
  const kinds: BreakKind[] = [];
  const notes: string[] = [];

  const requiredMissing = [
    ['event_id', row.eventId],
    ['actor_id', row.actorId],
    ['actor_role', row.actorRole],
    ['action', row.action],
    ['module', row.module],
    ['resource_type', row.resourceType],
    ['resource_id', row.resourceId],
    ['result', row.result],
    ['ip', row.ip],
    ['user_agent', row.userAgent],
    ['prev_hash', row.prevHash],
    ['hash', row.hash],
    ['occurred_at', row.occurredAt],
  ].filter(([, v]) => v === null || v === undefined || v === '').map(([k]) => k);
  if (requiredMissing.length > 0) {
    kinds.push('missing_fields');
    notes.push(`缺字段：${requiredMissing.join(',')}`);
  }
  if (row.hash !== null && row.hash !== '' && !HEX64.test(row.hash)) {
    if (!kinds.includes('missing_fields')) kinds.push('missing_fields');
    notes.push(`hash 非 64 位小写 hex（实际长度 ${row.hash.length}）`);
  }
  if (row.prevHash !== null && row.prevHash !== expectedPrev) {
    kinds.push('prev_mismatch');
    notes.push(`prev_hash≠上一行 hash（期望 ${short(expectedPrev)}，实际 ${short(row.prevHash)}）`);
  }
  if (row.occurredAt && prevOccurredAt && row.occurredAt.getTime() < prevOccurredAt.getTime()) {
    kinds.push('time_regression');
    notes.push('occurred_at 早于上一行（时间倒序）');
  }

  let computed: string | null = null;
  if (row.prevHash !== null && row.hash !== null && row.eventId !== null) {
    computed = computeHash(row.prevHash, canonical(row));
    if (computed !== row.hash) {
      kinds.push('hash_recompute');
      notes.push(
        `重算 hash≠库内 hash（重算 ${short(computed)}，库内 ${short(row.hash)}；可能是写入时字段口径不同（占位 seq / occurredAt 形态），也可能是内容被改）`,
      );
    }
  }

  return { kinds, computed, detail: notes.join('；') };
}

function short(hash: string | null): string {
  if (!hash) return '(null)';
  return hash.length <= 12 ? hash : `${hash.slice(0, 12)}…`;
}

function emptyKinds(): Record<BreakKind, number> {
  return { missing_fields: 0, prev_mismatch: 0, hash_recompute: 0, time_regression: 0 };
}

function segmentStats(from: number, to: number, rows: ChainRow[], breakpoints: BreakPoint[]): SegmentStats {
  const inRange = (s: number) => s >= from && s <= to;
  const stats: SegmentStats = {
    from,
    to,
    rows: rows.filter((r) => inRange(r.seq)).length,
    breaks: 0,
    breakpoints: [],
    kinds: emptyKinds(),
  };
  for (const bp of breakpoints) {
    if (!inRange(bp.seq)) continue;
    stats.breaks += 1;
    stats.breakpoints.push(bp.seq);
    for (const k of bp.kinds) stats.kinds[k] += 1;
  }
  return stats;
}

/** 纯函数：把行集合折算成报告骨架（用例可喂合成行，不连库） */
export function buildReport(
  rows: ChainRow[],
  chainState: { headSeq: number | null; headHash: string | null; present: boolean },
  opts: {
    accidentFrom?: number;
    accidentTo?: number;
    target?: string | null;
    database?: string | null;
    auditLogs?: { rows: number; maxSeq: number | null; headHash: string | null };
  } = {},
): VerifyReport {
  const accidentFrom = opts.accidentFrom ?? DEFAULT_ACCIDENT_FROM;
  const accidentTo = opts.accidentTo ?? DEFAULT_ACCIDENT_TO;
  const sorted = [...rows].sort((a, b) => a.seq - b.seq);
  const breakpoints: BreakPoint[] = [];
  const genesisSeqs: number[] = [];
  const consistentSeqs: number[] = [];
  let expectedPrev = GENESIS;
  let prevOccurredAt: Date | null = null;

  for (const row of sorted) {
    const { kinds, computed, detail } = checkRow(row, expectedPrev, prevOccurredAt);
    if (kinds.length > 0) breakpoints.push({ seq: row.seq, kinds, detail });
    if (row.prevHash === GENESIS) genesisSeqs.push(row.seq);
    if (computed !== null && row.hash !== null && computed === row.hash) consistentSeqs.push(row.seq);
    expectedPrev = row.hash ?? expectedPrev;
    if (row.occurredAt) prevOccurredAt = row.occurredAt;
  }

  const min = sorted.length ? sorted[0].seq : 0;
  const max = sorted.length ? sorted[sorted.length - 1].seq : 0;
  const total = segmentStats(min, max, sorted, breakpoints);
  const preAccident = segmentStats(min, Math.min(accidentFrom - 1, max), sorted, breakpoints);
  const accident = segmentStats(Math.max(accidentFrom, min), Math.min(accidentTo, max), sorted, breakpoints);

  const inRange = (s: number, from: number, to: number) => s >= from && s <= to;
  const genesisRestarts = {
    total: genesisSeqs.length,
    pre: genesisSeqs.filter((s) => inRange(s, preAccident.from, preAccident.to)).length,
    accident: genesisSeqs.filter((s) => inRange(s, accident.from, accident.to)).length,
  };
  const selfConsistent = {
    total: consistentSeqs.length,
    pre: consistentSeqs.filter((s) => inRange(s, preAccident.from, preAccident.to)).length,
    accident: consistentSeqs.filter((s) => inRange(s, accident.from, accident.to)).length,
  };

  const auditLogs = opts.auditLogs ?? { rows: 0, maxSeq: null, headHash: null };
  const chainStateStale =
    chainState.present && (chainState.headSeq ?? 0) !== (auditLogs.maxSeq ?? 0) && auditLogs.rows > 0;

  const chainStateConsistent =
    chainState.present && chainState.headSeq === max && chainState.headHash === (sorted.length ? sorted[sorted.length - 1].hash : null);

  const pollutionBroken = breakpoints.length > 0;
  const first = breakpoints.length ? breakpoints[0].seq : null;
  const accidentRange = accident.breaks > 0 ? `${Math.min(...accident.breakpoints)}..${Math.max(...accident.breakpoints)}` : null;

  const kindText = (kinds: Record<BreakKind, number>) =>
    Object.entries(kinds).filter(([, v]) => v > 0).map(([k, v]) => `${k}=${v}`).join(',') || '无';

  let conclusion: string;
  if (!pollutionBroken && genesisRestarts.total <= 1) {
    conclusion = `链完整：${sorted.length} 行逐行重算全部吻合，未发现断点、无链重启。`;
  } else {
    const parts: string[] = [];
    parts.push(
      `${sorted.length} 行里 ${breakpoints.length} 处断点（事故窗口 ${accidentFrom}–${accidentTo} 内 ${accident.breaks} 处：${kindText(accident.kinds)}；事故前 seq ${preAccident.from}–${preAccident.to} 另有 ${preAccident.breaks} 处：${kindText(preAccident.kinds)}；首次断点 seq ${first}）`,
    );
    parts.push(`链结构：${genesisRestarts.total} 处 prev_hash=GENESIS 的重启点（事故前 ${genesisRestarts.pre}、事故窗口 ${genesisRestarts.accident}），即这段不是一条单链`);
    parts.push(`自洽率：hash 可按本仓公式重算吻合的行 ${selfConsistent.total}/${sorted.length}（事故前 ${selfConsistent.pre}、事故窗口 ${selfConsistent.accident}）`);
    parts.push(
      chainState.present
        ? `chain_state=${chainState.headSeq}|${short(chainState.headHash)}${chainStateStale ? `，滞后于 audit.audit_logs 实际链头 ${auditLogs.maxSeq}|${short(auditLogs.headHash)}` : ''}，且它只跟踪 audit.audit_logs、与 audit.events 无关`
        : 'chain_state 缺行',
    );
    conclusion = `${pollutionBroken ? '链不可作为单一可验证链使用' : '链存在多起点但无断点'}：${parts.join('；')}。`;
  }

  return {
    schema: 'audit-chain-verify/v1',
    generatedAt: new Date().toISOString(),
    target: opts.target ?? null,
    database: opts.database ?? null,
    table: 'audit.events',
    seqRange: { min, max },
    rowCount: sorted.length,
    chainState,
    chainStateConsistent,
    chainStateSource: 'audit.audit_logs',
    auditLogs,
    chainStateStale,
    genesisRestarts,
    selfConsistent,
    accidentWindow: { from: accidentFrom, to: accidentTo },
    total,
    preAccident,
    accident,
    breakpoints,
    firstBreakSeq: first,
    conclusion,
    pollution: { polluted: pollutionBroken, range: accidentRange },
  };
}

export function formatReport(report: VerifyReport): string[] {
  const lines: string[] = [];
  lines.push(`[verify-chain] 表=${report.table} seq=${report.seqRange.min}..${report.seqRange.max} 行数=${report.rowCount}`);
  lines.push(
    `[verify-chain] 链头状态：chain_state=${report.chainState.present ? `${report.chainState.headSeq}|${short(report.chainState.headHash)}` : '缺行'}｜与 events 实际链头一致=${report.chainStateConsistent}｜来源=${report.chainStateSource}（实际 ${report.auditLogs.rows} 行/max_seq=${report.auditLogs.maxSeq ?? 'none'}/head=${short(report.auditLogs.headHash)}）｜滞后=${report.chainStateStale}`,
  );
  lines.push(
    `[verify-chain] 断点：总=${report.total.breaks}｜事故窗口 ${report.accidentWindow.from}–${report.accidentWindow.to} 内=${report.accident.breaks}（${Object.entries(report.accident.kinds).filter(([, v]) => v > 0).map(([k, v]) => `${k}=${v}`).join(',') || '无'}）｜事故前=${report.preAccident.breaks}`,
  );
  lines.push(
    `[verify-chain] 链结构：GENESIS 重启=${report.genesisRestarts.total}（事故前 ${report.genesisRestarts.pre}／事故窗口 ${report.genesisRestarts.accident}）｜hash 可重算吻合=${report.selfConsistent.total}/${report.rowCount}（事故前 ${report.selfConsistent.pre}／事故窗口 ${report.selfConsistent.accident}）`,
  );
  for (const bp of report.breakpoints.slice(0, 20)) {
    lines.push(`[verify-chain] BREAK seq=${bp.seq} kinds=${bp.kinds.join('+')} ${bp.detail}`);
  }
  if (report.breakpoints.length > 20) lines.push(`[verify-chain] … 其余 ${report.breakpoints.length - 20} 处断点见 JSON`);
  lines.push(`[verify-chain] 结论：${report.conclusion}`);
  return lines;
}

function parseArgs(argv: string[]): {
  url: string | null;
  database: string;
  username: string;
  jsonPath: string | null;
  maxBreaks: number;
  failOnBreak: boolean;
  accidentFrom: number;
  accidentTo: number;
} {
  const map = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--') && arg.includes('=')) {
      const [k, ...rest] = arg.slice(2).split('=');
      map.set(k, rest.join('='));
    } else if (arg.startsWith('--') && i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      map.set(arg.slice(2), argv[i + 1]);
      i += 1;
    } else if (arg.startsWith('--')) {
      map.set(arg.slice(2), '1');
    }
  }
  const num = (k: string, fallback: number): number => {
    const raw = map.get(k);
    if (raw === undefined) return fallback;
    const v = Number(raw);
    if (!Number.isFinite(v) || v <= 0) throw new PgClientTargetError('PG_TARGET_UNPARSABLE', ['accident-from/to'], `参数 --${k} 必须是正整数`);
    return Math.floor(v);
  };
  return {
    url: map.get('url') ?? process.env.DATABASE_URL ?? null,
    database: map.get('database') ?? 'jlmedaios',
    username: resolveExplicitUser({
      conninfo: map.get('url') ?? process.env.DATABASE_URL ?? null,
      username: map.get('user'),
      env: process.env,
    }),
    jsonPath: map.get('json') ?? null,
    maxBreaks: num('max-breaks', 200),
    failOnBreak: map.get('fail-on-break') === '1',
    accidentFrom: num('accident-from', DEFAULT_ACCIDENT_FROM),
    accidentTo: num('accident-to', DEFAULT_ACCIDENT_TO),
  };
}

/** 脱敏连接串：把 userinfo 整段抹掉，只留 host/port/库名 */
function redact(url: string | null): string | null {
  if (!url) return null;
  return url.replace(/:\/\/[^@/]*@/u, '://***@');
}

async function main(): Promise<void> {
  let args: ReturnType<typeof parseArgs>;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`[verify-chain] 参数错误：${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  }

  const target = args.url
    ? `${redact(args.url)}（库 ${parseConnTarget(args.url)?.database ?? args.database}）`
    : `postgres://***@127.0.0.1:5433/${args.database}`;

  const sql = args.url
    ? postgres(args.url, { max: 1, idle_timeout: 2, connect_timeout: 5, connection: { default_transaction_read_only: true } })
    : postgres({
        host: '127.0.0.1',
        port: 5433,
        database: args.database,
        username: args.username,
        max: 1,
        idle_timeout: 2,
        connect_timeout: 5,
        connection: { default_transaction_read_only: true },
      });

  try {
    const rawRows = await sql<ChainDbRow[]>`
      select seq, event_id, occurred_at, actor_id, actor_role, action, module,
             resource_type, resource_id, patient_id, result, error_code,
             ip, user_agent, prev_hash, hash
      from audit.events
      order by seq
    `;
    let chainState: VerifyReport['chainState'] = { headSeq: null, headHash: null, present: false };
    try {
      const state = await sql<{ id: number; head_seq: string | number; head_hash: string }[]>`
        select id, head_seq, head_hash from audit.chain_state order by id limit 1
      `;
      if (state.length > 0) {
        chainState = {
          headSeq: Number(state[0].head_seq),
          headHash: state[0].head_hash,
          present: true,
        };
      }
    } catch {
      chainState = { headSeq: null, headHash: null, present: false };
    }

    // chain_state 只由 audit.audit_logs 的触发器推进（52-audit-chain-state.sql），
    // 因此必须把 audit_logs 的实况一起读出来，才能判断 chain_state 是"看起来恒 GENESIS"还是"滞后"。
    let auditLogs: VerifyReport['auditLogs'] = { rows: 0, maxSeq: null, headHash: null };
    try {
      const agg = await sql<{ rows: string | number; max_seq: string | number | null }[]>`
        select count(*) as rows, max(seq) as max_seq from audit.audit_logs
      `;
      const head = await sql<{ hash: string }[]>`
        select hash from audit.audit_logs order by seq desc limit 1
      `;
      auditLogs = {
        rows: Number(agg[0]?.rows ?? 0),
        maxSeq: agg[0]?.max_seq === null || agg[0]?.max_seq === undefined ? null : Number(agg[0].max_seq),
        headHash: head[0]?.hash ?? null,
      };
    } catch {
      auditLogs = { rows: 0, maxSeq: null, headHash: null };
    }

    const rows: ChainRow[] = rawRows.map((r: ChainDbRow) => ({
      seq: Number(r.seq),
      eventId: r.event_id ?? null,
      occurredAt: r.occurred_at instanceof Date ? r.occurred_at : r.occurred_at ? new Date(r.occurred_at as unknown as string) : null,
      actorId: r.actor_id ?? null,
      actorRole: r.actor_role ?? null,
      action: r.action ?? null,
      module: r.module ?? null,
      resourceType: r.resource_type ?? null,
      resourceId: r.resource_id ?? null,
      patientId: r.patient_id ?? null,
      result: r.result ?? null,
      errorCode: r.error_code ?? null,
      ip: r.ip ?? null,
      userAgent: r.user_agent ?? null,
      prevHash: r.prev_hash ?? null,
      hash: r.hash ?? null,
    }));

    const report = buildReport(rows, chainState, {
      accidentFrom: args.accidentFrom,
      accidentTo: args.accidentTo,
      target,
      database: args.url ? (parseConnTarget(args.url)?.database ?? args.database) : args.database,
      auditLogs,
    });
    for (const line of formatReport(report)) console.log(line);
    if (args.jsonPath) {
      // 断点清单可能上千条：默认只落前 200 条（`--max-breaks=0` 落全量），并写清总数与截断标记，
      // 免得单个证据文件上兆、且不会让人误以为"列出来的就是全部"。
      const totalBreaks = report.breakpoints.length;
      const truncated = args.maxBreaks > 0 && totalBreaks > args.maxBreaks;
      const payload = {
        ...report,
        breakpoints: truncated ? report.breakpoints.slice(0, args.maxBreaks) : report.breakpoints,
        breakpointsTotal: totalBreaks,
        breakpointsTruncated: truncated,
      };
      writeFileSync(args.jsonPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      console.log(
        `[verify-chain] JSON 已落盘：${args.jsonPath}（断点 ${totalBreaks} 条，落 ${payload.breakpoints.length} 条${truncated ? '，已截断，--max-breaks=0 可落全量' : ''}）`,
      );
    }
    if (args.failOnBreak && report.breakpoints.length > 0) process.exitCode = 1;
  } catch (error) {
    console.error(
      `[verify-chain] 取数失败（只读）：${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(2);
  } finally {
    await sql.end({ timeout: 3 });
  }
}

if (import.meta.main) {
  await main();
}
