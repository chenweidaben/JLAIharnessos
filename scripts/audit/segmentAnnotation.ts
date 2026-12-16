/**
 * 健澜AI原生医院操作系统OS — 809 行处置 A 方案 · 区间标注的**纯判定层**（r77 / S58-C1a）
 *
 * A 方案（用户建议、本轮备料）= 不清理、不修链，给存量债一个**只读的区间标注**：
 *   `audit_annot.events_segment` 视图按事故窗口把 `audit.events` 的行打成
 *   `incident-window` / `pre-incident` 两段，再给一个按段汇总的 `segment_stats` 视图。
 *   值班/报表直接查视图，不需要自己记边界；**边界只有一个来源**（`reports/audit/chain-baseline.json`）。
 *
 * 为什么边界不能写在 SQL 里当字面量：那样"基线变了 / 窗口改了"时会静默漂移（r76 的
 * "三个出口各写一个数"就是同型病）。所以 DDL 里的 `BETWEEN <from> AND <to>` 必须与本模块
 * 从基线读出的窗口**逐值相等**，否则 dry-run 判红（`DDL_WINDOW_MISMATCH`）。
 *
 * 本模块只做纯计算：不读文件以外的资源、不连库、无副作用，可直接单测。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

export const SEGMENT_ANNOT_SCHEMA = 'audit_annot';
export const SEGMENT_VIEW = 'events_segment';
export const SEGMENT_STATS_VIEW = 'segment_stats';

/** 基线里被本模块消费的字段（少读一个就少一处漂移可能） */
export interface BaselineWindow {
  readonly from: number;
  readonly to: number;
  readonly maxSeq: number;
  readonly rowCount: number;
  readonly breakpointsTotal: number;
  readonly accidentBreaks: number;
  readonly preAccidentBreaks: number;
  readonly genesisRestarts: number;
  readonly selfConsistentTotal: number;
}

export type Segment = 'pre-incident' | 'incident-window';

/**
 * 从 `reports/audit/chain-baseline.json` 的解析结果取窗口与登记量。
 * 任一字段缺失/非数/窗口倒置 → 抛错（宁可备料失败，也不拿半份基线去标注）。
 */
export function parseBaselineWindow(raw: unknown): BaselineWindow {
  if (typeof raw !== 'object' || raw === null) throw new Error('基线不是对象');
  const o = raw as Record<string, unknown>;
  const win = o.accidentWindow as Record<string, unknown> | undefined;
  const num = (v: unknown, name: string): number => {
    const n = typeof v === 'number' ? v : Number(v);
    if (!Number.isFinite(n) || n < 0) throw new Error(`基线字段 ${name} 不是非负有限数：${String(v)}`);
    return n;
  };
  const from = num(win?.from, 'accidentWindow.from');
  const to = num(win?.to, 'accidentWindow.to');
  const maxSeq = num(o.maxSeq, 'maxSeq');
  const rowCount = num(o.rowCount, 'rowCount');
  if (from > to) throw new Error(`事故窗口倒置：from=${from} > to=${to}`);
  if (to !== maxSeq) throw new Error(`窗口上界 to=${to} 与基线 maxSeq=${maxSeq} 不一致（窗口必须锚在基线链尾）`);
  return {
    from,
    to,
    maxSeq,
    rowCount,
    breakpointsTotal: num(o.breakpointsTotal, 'breakpointsTotal'),
    accidentBreaks: num(o.accidentBreaks, 'accidentBreaks'),
    preAccidentBreaks: num(o.preAccidentBreaks, 'preAccidentBreaks'),
    genesisRestarts: num(o.genesisRestarts, 'genesisRestarts'),
    selfConsistentTotal: num(o.selfConsistentTotal, 'selfConsistentTotal'),
  };
}

/** 纯分类：seq 落在哪一段（视图里的 CASE 就是这段逻辑的 SQL 镜像） */
export function classifySegment(seq: number, win: Pick<BaselineWindow, 'from' | 'to'>): Segment {
  return seq >= win.from && seq <= win.to ? 'incident-window' : 'pre-incident';
}

/** 事故窗口内/外的行数（干跑时对空表也成立：全 0） */
export function countBySegment(
  seqs: readonly number[],
  win: Pick<BaselineWindow, 'from' | 'to'>,
): Record<Segment, number> {
  const out: Record<Segment, number> = { 'pre-incident': 0, 'incident-window': 0 };
  for (const seq of seqs) out[classifySegment(seq, win)] += 1;
  return out;
}

/**
 * 从 DDL 文本里抽出所有 `BETWEEN <a> AND <b>` 的窗口字面量。
 * 视图必须恰好出现一处（两段 CASE + 汇总视图都复用同一对常量，用 CTE 传下去更稳；
 * 这里按"恰好一处"约束，避免同一脚本里第二个窗口口径悄悄出现）。
 */
export function extractWindowLiterals(sql: string): readonly { from: number; to: number }[] {
  const out: { from: number; to: number }[] = [];
  const re = /\bBETWEEN\s+([0-9]+)\s+AND\s+([0-9]+)\b/giu;
  for (const m of sql.matchAll(re)) out.push({ from: Number(m[1]), to: Number(m[2]) });
  return out;
}

export interface DdlFinding {
  readonly code: string;
  readonly detail: string;
}

/**
 * DDL 安全扫描（针对 A 方案这份脚本本身）：
 *   - 只许 CREATE / COMMENT / GRANT（视图），**任何**写数据的语句都不许有；
 *   - 不许触碰 `audit.events` 以外的既有对象（尤其不许 ALTER/DROP 既有表）；
 *   - 不建表（A 方案是纯视图，出现 CREATE TABLE 说明方案漂了）。
 * 注释先掩码，避免把文档性提及当违规（沿用 `separation-dryrun.ts` 的口径）。
 */
export function scanDdlSafety(sql: string, maskComments: (text: string) => string): DdlFinding[] {
  const code = maskComments(sql);
  const findings: DdlFinding[] = [];
  const rules: readonly { re: RegExp; code: string; why: string }[] = [
    { re: /\bINSERT\s+INTO\b/iu, code: 'DDL_HAS_INSERT', why: 'A 方案是纯视图，不许写数据' },
    { re: /\bUPDATE\s+[\w."]+\s+SET\b/iu, code: 'DDL_HAS_UPDATE', why: '同上' },
    { re: /\bDELETE\s+FROM\b/iu, code: 'DDL_HAS_DELETE', why: '同上（B 方案永不批）' },
    { re: /\bTRUNCATE\b/iu, code: 'DDL_HAS_TRUNCATE', why: '同上（B 方案永不批）' },
    { re: /\bDROP\s+TABLE\b/iu, code: 'DDL_DROPS_TABLE', why: '不许删既有表' },
    { re: /\bALTER\s+TABLE\b/iu, code: 'DDL_ALTERS_TABLE', why: '不许改既有表结构' },
    { re: /\bCREATE\s+TABLE\b/iu, code: 'DDL_CREATES_TABLE', why: 'A 方案只建视图，不建表' },
    { re: /\bCOPY\b[\s\S]{0,40}\bFROM\b/iu, code: 'DDL_COPY_FROM', why: '不许批量导入' },
  ];
  for (const r of rules) if (r.re.test(code)) findings.push({ code: r.code, detail: r.why });
  return findings;
}

/** 幂等性：视图必须可用 `CREATE OR REPLACE VIEW` / `IF NOT EXISTS` 重跑不炸 */
export function isIdempotentViewDdl(sql: string, maskComments: (text: string) => string): boolean {
  const code = maskComments(sql);
  const createsView = /\bCREATE\s+(?:OR\s+REPLACE\s+)?VIEW\b/iu.test(code);
  const replace = /\bCREATE\s+OR\s+REPLACE\s+VIEW\b/iu.test(code);
  const schemaGuard = /\bCREATE\s+SCHEMA\s+IF\s+NOT\s+EXISTS\b/iu.test(code);
  return createsView && replace && schemaGuard;
}

/** DDL 里的窗口字面量必须与基线逐值相等，且恰好一处 */
export function checkWindowMatchesBaseline(
  sql: string,
  win: Pick<BaselineWindow, 'from' | 'to'>,
): { ok: boolean; detail: string } {
  const lits = extractWindowLiterals(sql);
  if (lits.length === 0) return { ok: false, detail: 'DDL 里没有 BETWEEN <from> AND <to> 窗口字面量' };
  if (lits.length > 1) return { ok: false, detail: `窗口字面量出现 ${lits.length} 处（口径不唯一）` };
  const one = lits[0]!;
  if (one.from !== win.from || one.to !== win.to) {
    return { ok: false, detail: `DDL 窗口 ${one.from}..${one.to} ≠ 基线窗口 ${win.from}..${win.to}` };
  }
  return { ok: true, detail: `窗口 ${one.from}..${one.to} 与基线逐值一致（单一来源）` };
}
