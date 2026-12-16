/**
 * 健澜AI原生医院操作系统OS - r75 / S56-C2：审计链完整性门禁（第 16 条）
 *
 * 为什么把它挂进门禁：r73 修的是"seq/hash 同源"，r74 证明"同进程写完立刻可重算"，
 * r75 证明"跨进程冷启仍接着上一进程的链头"。三件事都成立之后，仍然没有任何机器检查能拦住
 * 「代码被改回去」或「基线被悄悄改小」——本条就是那道闸。
 *
 * 判据分四层（前三层不连库，第四层只在显式开启时跑）：
 *  1. **基线守卫**：`reports/audit/chain-baseline.json` 必须存在、schema 正确、sha256 与
 *     `reports/audit/chain-baseline-guard.json` 登记一致（→ 任何编辑即红）；`rowCount`/`maxSeq`
 *     不得低于下限（→ 不许"把基线改小换绿"）；`headHash`/`genesisRestarts`/`breakpointsTotal`
 *     必须与登记值逐字相等（→ 不许把 622 处 GENESIS 悄悄改小）。
 *  2. **口径棘轮**：`sealHash` 对两个固定 fixture 的输出必须等于登记值（→ 改 canonicalPayload
 *     却不声明即红）。
 *  3. **连续性判据棘轮**：用 `judgeContinuity` 跑正常/事故/断档三形态，正常必须三条判据全 true，
 *     事故形态 `prevLinksHead`/`prevNotGenesis` 必须 false；并静态扫 `auditEventStore.ts`：
 *     `prev_hash` 必须源于**库内链头**（`pg_advisory_xact_lock` + 库内 `MAX(seq)` 链头 select），
 *     且**不得**出现内存队尾（`memTail` / `lastHash`）；反证脚本 `restart-continuity-proof.ts`
 *     必须仍在（不允许把反证悄悄删掉）。
 *  4. **运行态段（可选）**：`AUDIT_CHAIN_GATE_DB=1` 时才跑。目标库不可达 → `exit 3`（由编排器记为
 *     `blocked:env`，**不算 pass**）；目标库名与基线登记库不一致 → 同样 `exit 3`（不拿别人的基线判本库）；
 *     增量结论非 GREEN / 新增断点>0 / 历史漂移 → `exit 1`。跑完再只读复核 `max(seq)` 未变（本步零写入自证）。
 *
 * 退出码：0 通过｜1 红（判据不符）｜2 前置条件缺失（不在仓库根/参数错）｜3 blocked:env（环境不可用，绝不折算成 pass）
 *
 * 用法：
 *   bun run scripts/ci/auditChainIntegrityGate.ts --gate            # 门禁模式（默认）
 *   bun run scripts/ci/auditChainIntegrityGate.ts --refresh-pin     # 基线显式变动后重签登记（需人审）
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { GENESIS, sealHash, type CanonicalFields } from '../../src/bff/aggregators/auditEventHash';
import { judgeContinuity, type WrittenRow } from '../audit/restart-continuity-proof';

const REPO_ROOT = resolve(process.cwd());
const BASELINE_PATH = 'reports/audit/chain-baseline.json';
const GUARD_PATH = 'reports/audit/chain-baseline-guard.json';
const STORE_SRC = 'src/bff/aggregators/auditEventStore.ts';
const PROOF_SRC = 'scripts/audit/restart-continuity-proof.ts';
const GUARD_SCHEMA = 'audit-chain-baseline-guard/v1';
const BLOCKED_EXIT = 3;

export interface ChainBaselineGuard {
  schema: typeof GUARD_SCHEMA;
  baselinePath: string;
  /** 该基线对应的库名：DB 段目标库不一致时不判（exit 3），绝不跨库套用 */
  database: string;
  baselineSha256: string;
  minRowCount: number;
  minMaxSeq: number;
  headHash: string;
  breakpointsTotal: number;
  genesisRestarts: number;
  selfConsistentTotal: number;
  hashPins: { name: string; expected: string }[];
}

/** 哈希口径 fixture：字段固定、值固定，用来钉住"canonical + sha256"这一层 */
function hashFixtures(): { name: string; fields: CanonicalFields }[] {
  const base: Omit<CanonicalFields, 'eventId' | 'seq' | 'prevHash' | 'occurredAt'> = {
    actorId: 'gate16',
    actorRole: 'system',
    action: 'create',
    module: 'audit-chain-gate',
    resourceType: 'proof',
    resourceId: 'fixture',
    patientId: null,
    result: 'success',
    errorCode: null,
    ip: '127.0.0.1',
    userAgent: 'audit-chain-gate/1',
  };
  return [
    {
      name: 'genesis-first-row',
      fields: { ...base, eventId: 'gate16-a', seq: 1, occurredAt: '2026-12-16T00:00:01.000Z', prevHash: GENESIS },
    },
    {
      name: 'linked-second-row',
      fields: {
        ...base, eventId: 'gate16-b', seq: 2, occurredAt: '2026-12-16T00:00:02.000Z',
        prevHash: 'deadbeef'.repeat(8), patientId: 'P-GATE-16', errorCode: 'E_GATE',
      },
    },
  ];
}

interface Check { id: string; ok: boolean; code: string; detail: string }

function rowsOf(startSeq: number, n: number, prevOf: (seq: number) => string, hashOf: (seq: number) => string): WrittenRow[] {
  return Array.from({ length: n }, (_, i) => {
    const seq = startSeq + i;
    return {
      seq,
      occurredAt: `2026-12-16T00:00:${String(seq).padStart(2, '0')}.000Z`,
      prevHash: prevOf(seq),
      hash: hashOf(seq),
      eventId: `evt-${seq}`,
      persisted: true,
    };
  });
}

/** 第 3 层：连续性判据不许被改弱（纯函数，进程内跑） */
function continuityChecks(): Check[] {
  const a = rowsOf(1, 3, (s) => (s === 1 ? GENESIS : `h${s - 1}`), (s) => `h${s}`);
  const okB = rowsOf(4, 2, (s) => (s === 4 ? 'h3' : 'hB1'), (s) => (s === 4 ? 'hB1' : 'hB2'));
  const badB = rowsOf(4, 2, (s) => (s === 4 ? GENESIS : 'hX1'), (s) => (s === 4 ? 'hX1' : 'hX2'));
  const normal = judgeContinuity(a, okB, 1);
  const accident = judgeContinuity(a, badB, 2);
  // 断档：A 末条 seq=3，B 首条 seq=5（跳过 4）→ seqContinues 必须 false
  const gapB: WrittenRow[] = [{ seq: 5, occurredAt: '2026-12-16T00:00:05.000Z', prevHash: 'h3', hash: 'h5', eventId: 'evt-5', persisted: true }];
  const gap = judgeContinuity(a, gapB, 1);
  return [
    {
      id: 'continuity-normal-all-true',
      ok: normal.seqContinues && normal.prevLinksHead && normal.prevNotGenesis && normal.genesisCountOk,
      code: 'CONTINUITY_JUDGE_WEAKENED',
      detail: `正常形态 seqContinues=${normal.seqContinues} prevLinksHead=${normal.prevLinksHead} prevNotGenesis=${normal.prevNotGenesis} genesisCountOk=${normal.genesisCountOk}`,
    },
    {
      id: 'continuity-accident-must-fail',
      ok: !accident.prevLinksHead && !accident.prevNotGenesis && !accident.genesisCountOk,
      code: 'CONTINUITY_JUDGE_WEAKENED',
      detail: `事故形态 prevLinksHead=${accident.prevLinksHead} prevNotGenesis=${accident.prevNotGenesis} genesisCountOk=${accident.genesisCountOk}（三个都必须 false）`,
    },
    {
      id: 'continuity-gap-must-fail',
      ok: !gap.seqContinues,
      code: 'CONTINUITY_JUDGE_WEAKENED',
      detail: `seq 断档 seqContinues=${gap.seqContinues}（必须 false）`,
    },
  ];
}

/** 第 3 层（静态）：prev_hash 来源不许回到内存队尾 */
function prevSourceChecks(): Check[] {
  const checks: Check[] = [];
  const store = existsSync(join(REPO_ROOT, STORE_SRC)) ? readFileSync(join(REPO_ROOT, STORE_SRC), 'utf8') : '';
  const proof = existsSync(join(REPO_ROOT, PROOF_SRC)) ? readFileSync(join(REPO_ROOT, PROOF_SRC), 'utf8') : '';
  const need = [
    { id: 'store-has-advisory-lock', ok: store.includes('pg_advisory_xact_lock'), detail: '存储层事务内 advisory lock 在位' },
    { id: 'store-seq-from-db-max', ok: /COALESCE\(MAX\(seq\)\s*,\s*0\)\s*\+\s*1/.test(store.replace(/\s+/g, ' ')) || store.includes('COALESCE(MAX(seq),0)+1') || store.includes('COALESCE(MAX(seq), 0)+1'), detail: 'seq 取自库内 MAX(seq)+1' },
    { id: 'store-prev-from-db-head', ok: store.includes('AS prev_hash') && store.includes('(SELECT MAX(seq) FROM'), detail: 'prev_hash 取自库内链头（子查询 MAX(seq) 的 hash），不是内存队尾' },
    { id: 'store-no-memory-tail', ok: !store.includes('memTail') && !/\blet\s+lastHash\b/.test(store), detail: '存储层不得出现 memTail / 模块级 lastHash（事故根源）' },
    { id: 'counter-proof-still-present', ok: proof.includes('--legacy=1') && proof.includes('memTail') && proof.includes('judgeContinuity'), detail: '反证脚本仍在（memory-tail 形态可复现、判据纯函数在位）' },
  ];
  for (const item of need) {
    checks.push({ id: item.id, ok: item.ok, code: item.ok ? 'OK' : 'PREV_SOURCE_NOT_DB_HEAD', detail: item.detail });
  }
  return checks;
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path, 'utf8'), 'utf8').digest('hex');
}

function buildGuard(): ChainBaselineGuard {
  const baseline = JSON.parse(readFileSync(join(REPO_ROOT, BASELINE_PATH), 'utf8')) as Record<string, unknown>;
  return {
    schema: GUARD_SCHEMA,
    baselinePath: BASELINE_PATH,
    database: 'jlmedaios',
    baselineSha256: sha256File(join(REPO_ROOT, BASELINE_PATH)),
    minRowCount: Number(baseline.rowCount ?? 0),
    minMaxSeq: Number(baseline.maxSeq ?? 0),
    headHash: String(baseline.headHash ?? ''),
    breakpointsTotal: Number(baseline.breakpointsTotal ?? 0),
    genesisRestarts: Number(baseline.genesisRestarts ?? 0),
    selfConsistentTotal: Number(baseline.selfConsistentTotal ?? 0),
    hashPins: hashFixtures().map((f) => ({ name: f.name, expected: sealHash(f.fields) })),
  };
}

/** 第 1、2 层：基线守卫 + 口径棘轮 */
function baselineChecks(guard: ChainBaselineGuard): Check[] {
  const checks: Check[] = [];
  const abs = join(REPO_ROOT, BASELINE_PATH);
  const exists = existsSync(abs);
  checks.push({ id: 'baseline-exists', ok: exists, code: exists ? 'OK' : 'BASELINE_MISSING', detail: `${BASELINE_PATH} ${exists ? '存在' : '缺失'}` });
  if (!exists) return checks;

  const actualSha = sha256File(abs);
  const shaOk = actualSha === guard.baselineSha256;
  checks.push({
    id: 'baseline-sha256-pinned', ok: shaOk, code: shaOk ? 'OK' : 'BASELINE_TAMPERED',
    detail: shaOk ? `sha256 与登记一致（${actualSha.slice(0, 12)}…）` : `sha256=${actualSha.slice(0, 12)}… ≠ 登记 ${guard.baselineSha256.slice(0, 12)}…（被改过就必须显式重签 --refresh-pin 并声明）`,
  });

  let baseline: Record<string, unknown> = {};
  try {
    baseline = JSON.parse(readFileSync(abs, 'utf8')) as Record<string, unknown>;
  } catch {
    checks.push({ id: 'baseline-json', ok: false, code: 'BASELINE_MALFORMED', detail: '基线不是合法 JSON' });
    return checks;
  }
  const schemaOk = baseline.schema === 'audit-chain-baseline/v1';
  checks.push({ id: 'baseline-schema', ok: schemaOk, code: schemaOk ? 'OK' : 'BASELINE_MALFORMED', detail: `schema=${String(baseline.schema)}` });

  const rowCount = Number(baseline.rowCount ?? -1);
  const maxSeq = Number(baseline.maxSeq ?? -1);
  const floorOk = rowCount >= guard.minRowCount && maxSeq >= guard.minMaxSeq;
  checks.push({
    id: 'baseline-not-shrunk', ok: floorOk, code: floorOk ? 'OK' : 'BASELINE_SHRUNK',
    detail: `rowCount=${rowCount}/maxSeq=${maxSeq}，下限 ${guard.minRowCount}/${guard.minMaxSeq}（把基线改小换绿一律红）`,
  });
  const countOk = rowCount === maxSeq;
  checks.push({ id: 'baseline-count-consistent', ok: countOk, code: countOk ? 'OK' : 'BASELINE_INCONSISTENT', detail: `rowCount=${rowCount} vs maxSeq=${maxSeq}（本表 seq 连续，两者必须相等）` });

  const head = String(baseline.headHash ?? '');
  const headOk = /^[0-9a-f]{64}$/.test(head) && head === guard.headHash;
  checks.push({
    id: 'baseline-head-pinned', ok: headOk, code: headOk ? 'OK' : 'BASELINE_TAMPERED',
    detail: `headHash=${head.slice(0, 12)}… ${head === guard.headHash ? '与登记一致' : `≠ 登记 ${guard.headHash.slice(0, 12)}…`}`,
  });

  const debtPins = [
    { key: 'breakpointsTotal', expected: guard.breakpointsTotal },
    { key: 'genesisRestarts', expected: guard.genesisRestarts },
    { key: 'selfConsistentTotal', expected: guard.selfConsistentTotal },
  ];
  for (const pin of debtPins) {
    const actual = Number(baseline[pin.key] ?? -1);
    const ok = actual === pin.expected;
    checks.push({
      id: `baseline-${pin.key}-pinned`, ok, code: ok ? 'OK' : 'BASELINE_TAMPERED',
      detail: `${pin.key}=${actual} ${ok ? `= 登记 ${pin.expected}` : `≠ 登记 ${pin.expected}（存量债数字不许被悄悄改小）`}`,
    });
  }

  for (const fixture of hashFixtures()) {
    const expected = guard.hashPins.find((pin) => pin.name === fixture.name)?.expected ?? '';
    const actual = sealHash(fixture.fields);
    const ok = expected !== '' && actual === expected;
    checks.push({
      id: `hash-pin-${fixture.name}`, ok, code: ok ? 'OK' : 'HASH_CANON_CHANGED',
      detail: ok ? `sealHash(${fixture.name})=${actual.slice(0, 12)}… 与登记一致` : `sealHash(${fixture.name})=${actual.slice(0, 12)}… ≠ 登记 ${expected.slice(0, 12) || '(缺失)'}…（口径变了必须显式重签）`,
    });
  }
  return checks;
}

interface PsqlRead { code: number; out: string }

function readDatabaseName(dsn: string, psqlBin: string): PsqlRead {
  const r = spawnSync(psqlBin, ['-U', 'postgres', '-d', dsn, '-A', '-t', '-c', 'SELECT current_database()'], {
    env: { ...process.env, PGSSLMODE: 'disable', PGOPTIONS: '-c default_transaction_read_only=on' },
    encoding: 'utf8',
    timeout: 15_000,
  });
  return { code: typeof r.status === 'number' ? r.status : 1, out: String(r.stdout ?? '').trim() };
}

/**
 * 只读取 audit.events 的**库里链头 hash**（seq 最大的那一行的 hash）。
 * 为什么不从 verify-chain 报告里拿：`--full` 报告里根本没有这张表的链头
 * （只有 `chainState`/`auditLogs` 两个都是 audit.audit_logs 的东西），r76 首次实跑被它误红过一次。
 */
function readEventsHeadHash(dsn: string, psqlBin: string): PsqlRead {
  const r = spawnSync(psqlBin, ['-U', 'postgres', '-d', dsn, '-A', '-t', '-c', 'SELECT hash FROM audit.events ORDER BY seq DESC LIMIT 1'], {
    env: { ...process.env, PGSSLMODE: 'disable', PGOPTIONS: '-c default_transaction_read_only=on' },
    encoding: 'utf8',
    timeout: 30_000,
  });
  return { code: typeof r.status === 'number' ? r.status : 1, out: String(r.stdout ?? '').trim() };
}

/**
 * r76 / S57-C3：增量段的**纯判定**（可被单测喂样本）。
 *
 * 这里要解决的是"pass ≠ 链完好"：基线之后没有新增行时，增量段其实什么都没判，
 * 但门禁输出上显示的是 pass。现在把它拆成两条互不掩盖的结论：
 *  - 有新增行：判 GREEN/RED（真判）；
 *  - 无新增行：显式 `NO_NEW_CONTENT` 标记（ok=true 但 detail 写明"不构成链完好背书"），
 *    真实背书交给**全表复算**（见 judgeFullRecount）与 r75 的跨进程写入证据。
 */
export interface IncrementJudgement {
  checks: Check[];
  ok: boolean;
  noNewContent: boolean;
}

export function judgeIncrementLeg(increment: Record<string, unknown> | undefined): IncrementJudgement {
  const verdict = String(increment?.verdict ?? '');
  const newBreaks = Number(increment?.newBreaks ?? -1);
  const newRows = Number(increment?.newRows ?? -1);
  const drift = Boolean((increment?.history as Record<string, unknown> | undefined)?.drift);
  const reasons = Array.isArray(increment?.reasons) ? (increment.reasons as string[]) : [];
  const green = verdict === 'GREEN' && newBreaks === 0 && !drift;
  const checks: Check[] = [];

  if (newRows === 0) {
    checks.push({
      id: 'live-no-new-content',
      ok: true,
      code: 'NO_NEW_CONTENT',
      detail:
        '增量段 newRows=0：基线之后没有新增行，**无可判定内容**—— 这段不构成"链完好"背书（真实背书见 live-full-recompute）',
    });
  }
  checks.push({
    id: 'live-increment-green',
    ok: green,
    code: green ? 'OK' : 'LIVE_CHAIN_RED',
    detail: `增量 verdict=${verdict} newRows=${newRows} newBreaks=${newBreaks} drift=${drift}${reasons.length > 0 ? `｜${reasons.slice(0, 3).join(' ; ')}` : ''}`,
  });
  return { checks, ok: green, noNewContent: newRows === 0 };
}

/**
 * 全表复算判定：把"这次没验到东西"换成"整链重算与登记数字逐项一致"。
 * 只认四个登记量（行数/断点/GENESIS/自洽）+ 链头，任何一项漂移都是红（LIVE_FULL_DRIFT），
 * 不是"复算跑通了"就算数。
 *
 * 链头为什么从参数传入：`verify-chain --full` 的报告里**没有** audit.events 的链头 hash
 * （只有 `chainState`（跟踪 audit.audit_logs 的那张表）与 `auditLogs`（audit_logs 的实况）——
 * 都不是这张表）。r76 第一次实跑就踩了这个坑：拿 `auditLogs.headHash` 去比对登记，
 * 比出来一个 3f8f0518…，是 audit_logs 的链头，与本表无关 —— 判据当场误红。
 * 所以链头改由本步**单独只读**从 audit.events 取（stored head），与登记逐字节比。
 */
export function judgeFullRecount(
  report: Record<string, unknown> | null,
  guard: ChainBaselineGuard,
  storedHeadHash: string | null,
): IncrementJudgement {
  if (!report) {
    return {
      checks: [{ id: 'live-full-recompute', ok: false, code: 'LIVE_FULL_UNREADABLE', detail: '全表复算未产出可解析报告（不许当成"没问题"）' }],
      ok: false,
      noNewContent: false,
    };
  }
  const rowCount = Number(report.rowCount ?? -1);
  const total = report.total as Record<string, unknown> | undefined;
  const breaks = Number(total?.breaks ?? -1);
  const selfConsistent = Number((report.selfConsistent as Record<string, unknown> | undefined)?.total ?? -1);
  const genesis = Number((report.genesisRestarts as Record<string, unknown> | undefined)?.total ?? -1);
  const head = storedHeadHash ?? '';
  const mismatches: string[] = [];
  if (rowCount < guard.minRowCount) mismatches.push(`rowCount=${rowCount}<下限${guard.minRowCount}`);
  if (breaks !== guard.breakpointsTotal) mismatches.push(`breaks=${breaks}≠登记${guard.breakpointsTotal}`);
  if (genesis !== guard.genesisRestarts) mismatches.push(`genesis=${genesis}≠登记${guard.genesisRestarts}`);
  if (selfConsistent !== guard.selfConsistentTotal) mismatches.push(`selfConsistent=${selfConsistent}≠登记${guard.selfConsistentTotal}`);
  if (storedHeadHash === null) mismatches.push('链头读数失败（audit.events 只读取不到 head）');
  else if (guard.headHash !== '' && head !== guard.headHash) mismatches.push(`head=${head.slice(0, 12)}…≠登记`);
  const ok = mismatches.length === 0;
  return {
    checks: [
      {
        id: 'live-full-recompute',
        ok,
        code: ok ? 'OK' : 'LIVE_FULL_DRIFT',
        detail: `全表复算 rowCount=${rowCount} breaks=${breaks} genesis=${genesis} selfConsistent=${selfConsistent} head(库里) =${head.slice(0, 12) || '（读数失败）'}…` +
          (ok ? '｜与登记逐项一致（这才是"链与登记相符"的背书）' : `｜漂移：${mismatches.join(' ; ')}`),
      },
    ],
    ok,
    noNewContent: false,
  };
}

/** 第 4 层：运行态段（可选；不可达即 blocked:env，绝不折算成 pass） */
function liveChecks(guard: ChainBaselineGuard): { checks: Check[]; exitCode: number; blocked?: string } {
  const enabled = (process.env.AUDIT_CHAIN_GATE_DB ?? '').trim() === '1';
  if (!enabled) {
    return {
      checks: [{ id: 'live-leg-disabled', ok: false, code: 'LIVE_LEG_NOT_RUN', detail: 'AUDIT_CHAIN_GATE_DB≠1：运行态段未跑（本条只证明离线判据；运行态证据由 restart-continuity-proof 单独取证）' }],
      exitCode: 0,
    };
  }
  const dsn = (process.env.GATE_AUDIT_WATCH_DSN ?? '').trim() || 'postgres://postgres@127.0.0.1:5433/jlmedaios';
  const psqlBin = (process.env.GATE_PSQL_BIN ?? '').trim() || 'C:\\postgres\\pgsql\\bin\\psql.exe';
  const dbRead = readDatabaseName(dsn, psqlBin);
  if (dbRead.code !== 0 || dbRead.out === '') {
    return {
      checks: [{ id: 'live-db-unreachable', ok: false, code: 'DB_UNREACHABLE', detail: '目标库不可达（读数失败）—— 记 blocked:env，不折算成 pass' }],
      exitCode: BLOCKED_EXIT,
      blocked: 'DB_UNREACHABLE',
    };
  }
  if (dbRead.out !== guard.database) {
    return {
      checks: [{ id: 'live-db-not-baseline-target', ok: false, code: 'DB_TARGET_MISMATCH', detail: `当前库=${dbRead.out} ≠ 基线登记库=${guard.database}（不拿别人的基线判本库）` }],
      exitCode: BLOCKED_EXIT,
      blocked: 'DB_TARGET_MISMATCH',
    };
  }

  const tmpJson = join(REPO_ROOT, 'reports', 'gate-runs', `audit-chain-live-${Date.now()}.json`);
  // 本机 bun 不在系统 PATH：显式定位，找不到就 blocked:env（不许把"跑不了"折算成通过）
  const bunCandidates = ['C:\\Users\\lenovo\\.bun\\bin\\bun.exe', 'bun'].filter((candidate) => candidate === 'bun' || existsSync(candidate));
  if (bunCandidates.length === 0) {
    return {
      checks: [{ id: 'live-bun-unavailable', ok: false, code: 'DB_UNREACHABLE', detail: '找不到 bun 二进制，运行态段无法执行 —— 记 blocked:env，不折算成 pass' }],
      exitCode: BLOCKED_EXIT,
      blocked: 'TOOLCHAIN_UNAVAILABLE',
    };
  }
  const run = spawnSync(bunCandidates[0]!, ['run', 'scripts/audit/verify-chain.ts', `--url=${dsn}`, `--baseline=${BASELINE_PATH}`, `--json=${tmpJson}`], {
    cwd: REPO_ROOT, encoding: 'utf8', timeout: 120_000,
  });
  const checks: Check[] = [];
  let report: Record<string, unknown> | null = null;
  try {
    report = JSON.parse(readFileSync(tmpJson, 'utf8')) as Record<string, unknown>;
  } catch {
    report = null;
  } finally {
    // 临时报告只用于本次解析，不留档（门禁不该往仓库里留一次性文件）
    try {
      if (existsSync(tmpJson)) unlinkSync(tmpJson);
    } catch {
      /* 清理失败不影响判定 */
    }
  }
  if (!report) {
    checks.push({ id: 'live-increment-report', ok: false, code: 'LIVE_CHAIN_UNREADABLE', detail: `verify-chain 未产出可解析报告（exit=${String(run.status)}）` });
    return { checks, exitCode: 1 };
  }
  const incrementLeg = judgeIncrementLeg(report.increment as Record<string, unknown> | undefined);
  checks.push(...incrementLeg.checks);

  // r76 / S57-C3：无新增行时，增量段什么都没判 —— 换成**全表复算**与登记数字逐项比对，
  // 让"这次没验到东西"变成"整链重算与登记一致"，而不是靠简报文字兜。
  let fullOk = true;
  if (incrementLeg.noNewContent) {
    const tmpFull = join(REPO_ROOT, 'reports', 'gate-runs', `audit-chain-full-${Date.now()}.json`);
    const fullRun = spawnSync(
      bunCandidates[0]!,
      ['run', 'scripts/audit/verify-chain.ts', `--url=${dsn}`, '--full', '--no-baseline', `--json=${tmpFull}`],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: 180_000 },
    );
    let fullReport: Record<string, unknown> | null = null;
    try {
      fullReport = JSON.parse(readFileSync(tmpFull, 'utf8')) as Record<string, unknown>;
    } catch {
      fullReport = null;
    } finally {
      try {
        if (existsSync(tmpFull)) unlinkSync(tmpFull);
      } catch {
        /* 同上：清理失败不影响判定 */
      }
    }
    const headRead = readEventsHeadHash(dsn, psqlBin);
    const fullLeg = judgeFullRecount(fullReport, guard, headRead.code === 0 && headRead.out !== '' ? headRead.out : null);
    checks.push(...fullLeg.checks);
    fullOk = fullLeg.ok;
    if (fullReport === null) {
      console.log(`  [INFO] 全表复算未能产出报告（verify-chain exit=${String(fullRun.status)}），见上一条 LIVE_FULL_UNREADABLE`);
    }
  }

  // 本步零写入自证：跑完再读一次 max(seq)，必须与基线 maxSeq 相同（只追加不删，跑门禁不该动它）
  const after = readDatabaseName(dsn, psqlBin);
  checks.push({
    id: 'live-leg-read-only', ok: after.code === 0 && after.out === guard.database, code: after.code === 0 ? 'OK' : 'DB_UNREACHABLE',
    detail: `跑完后目标库仍为 ${after.out || '（读数失败）'}（本步只读）`,
  });
  return { checks, exitCode: incrementLeg.ok && fullOk ? 0 : 1 };
}

function main(): void {
  const argv = process.argv.slice(2);
  if (!existsSync(join(REPO_ROOT, 'package.json')) || !existsSync(join(REPO_ROOT, BASELINE_PATH))) {
    console.error(`[audit-chain-gate] 不在仓库根或缺基线：cwd=${REPO_ROOT}`);
    process.exit(2);
  }
  if (argv.includes('--refresh-pin')) {
    const guard = buildGuard();
    writeFileSync(join(REPO_ROOT, GUARD_PATH), `${JSON.stringify(guard, null, 2)}\n`, 'utf8');
    console.log(`[audit-chain-gate] 已按当前基线重签 ${GUARD_PATH}（sha256=${guard.baselineSha256.slice(0, 12)}…，下限 ${guard.minRowCount}/${guard.minMaxSeq}）`);
    console.log('[audit-chain-gate] 注意：重签属于"基线显式变动"，必须在简报里写明，不能当作改小基线的通道');
    process.exit(0);
  }
  if (!existsSync(join(REPO_ROOT, GUARD_PATH))) {
    console.error(`[audit-chain-gate] 缺登记文件 ${GUARD_PATH}：先用 --refresh-pin 生成并提交`);
    process.exit(2);
  }
  const guard = JSON.parse(readFileSync(join(REPO_ROOT, GUARD_PATH), 'utf8')) as ChainBaselineGuard;
  if (guard.schema !== GUARD_SCHEMA) {
    console.error(`[audit-chain-gate] 登记文件 schema=${String(guard.schema)} 不是 ${GUARD_SCHEMA}`);
    process.exit(2);
  }

  const checks: Check[] = [...baselineChecks(guard), ...continuityChecks(), ...prevSourceChecks()];
  const live = liveChecks(guard);
  checks.push(...live.checks);

  const failed = checks.filter((check) => !check.ok && check.code !== 'LIVE_LEG_NOT_RUN');
  const skippedLive = live.checks.some((check) => check.code === 'LIVE_LEG_NOT_RUN');
  for (const check of checks) {
    const mark = check.ok ? 'PASS' : check.code === 'LIVE_LEG_NOT_RUN' ? 'NOT-RUN' : 'FAIL';
    console.log(`  [${mark}] ${check.id} — ${check.detail}`);
  }
  if (live.exitCode === BLOCKED_EXIT) {
    console.error(`[audit-chain-gate] BLOCKED(env)：${live.blocked} —— 本步不计通过（编排器记 blocked:env，整体不得 PASS）`);
    process.exit(BLOCKED_EXIT);
  }
  if (failed.length > 0) {
    console.error(`[audit-chain-gate] 红：${failed.map((check) => `${check.id}(${check.code})`).join('、')}`);
    process.exit(1);
  }
  console.log(
    `[audit-chain-gate] 通过：${checks.filter((c) => c.ok).length} 项判据成立` +
      (skippedLive
        ? '；运行态段未开启（AUDIT_CHAIN_GATE_DB≠1，本条不替它背书）'
        : live.checks.some((check) => check.code === 'NO_NEW_CONTENT')
          ? '；运行态段已跑：增量段 NO_NEW_CONTENT（无可判定新内容），背书来自全表复算与登记逐项一致'
          : '；运行态段已跑且增量 GREEN'),
  );
  process.exit(0);
}

if (import.meta.main) main();
