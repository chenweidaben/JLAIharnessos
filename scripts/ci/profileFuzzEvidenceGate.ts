/**
 * `profile-fuzz-evidence` —— 秒级 fuzz 证据门禁（r81 / S62-C3）
 *
 * 一句话职责：**只校验已入库的 r81 fuzz 证据文件**（`reports/ci/profile-bundle-fuzz-r81.json`），
 * 不重跑 fuzz、不 spawn BFF、零出网、零院内库连接。证据被篡改 / 不自洽 / 带红项即判红（exit 2）；
 * 证据 HEAD 落后于当前 HEAD 属设计预期（全量跑不进每次提交门禁），**只警告不判红**。
 *
 * 判据（与 `profileBundleFuzzCore.ts` 的 `assessEvidenceCompleteness()` 同源口径，本步只读已落盘证据）：
 *  1. schema 必须为 `profile-bundle-fuzz-r81@2`；
 *  2. `total / passed / failed` 为非负数字且 `total === passed + failed`，`failed === 0`；
 *     `crashes / startupFailures` 为 0（兼容「空数组」与「数字 0」两种落盘形态）；
 *  3. `run.complete === true` 且 `run.problems` 为空数组；
 *  4. `run.perDimension` 十维：每维 `passed === declared`、`failed === 0`，
 *     十维 `declared` 之和 === `run.declaredTotal`，`run.actualTotal === total`；
 *  5. `externalRequests === 0` 且 `dbConnections === 0`（零出网 / 零院内库）；
 *  6. 新鲜度与归属：证据内 `run.gitHead ?? git.head` + 文件 mtime 与当前 `git rev-parse HEAD`
 *     如实打印；HEAD 不一致只警告，必须列出证据 HEAD / 当前 HEAD / mtime / 差值提交数。
 *
 * 退出码：全部通过 0；任一致命项不满足 2；警告不影响退出码。
 *
 * 用法：
 *   bun run scripts/ci/profileFuzzEvidenceGate.ts                # 校验仓内默认证据
 *   bun run scripts/ci/profileFuzzEvidenceGate.ts --evidence=<path>  # 指定证据副本（反证用）
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

import { DIMENSIONS } from './profileBundleFuzzCore.js';

/** 证据 schema 冻结口径（与 fuzz 写盘器一致，不得在本步放宽） */
export const EVIDENCE_SCHEMA = 'profile-bundle-fuzz-r81@2';
/** 仓内默认证据位（全量跑产物；本步只读，不写盘） */
export const EVIDENCE_REL = 'reports/ci/profile-bundle-fuzz-r81.json';

/** 门禁上下文：HEAD 归属与文件新鲜度由调用方（CLI 或单测）注入，纯判定函数本身零 IO */
export interface EvidenceGateContext {
  /** 当前 HEAD（git rev-parse HEAD）；取不到为 null */
  currentHead: string | null;
  /** 证据文件 mtime（epoch ms）；文件不可读为 null */
  evidenceMtimeMs: number | null;
  /** 当前 HEAD 领先证据 HEAD 的提交数；无法比较为 null */
  headGap: number | null;
  /** 差值提交数的口径说明（祖先 / 分叉 / 不可用） */
  headGapNote: string;
}

export interface FuzzEvidenceFacts {
  schema: string | null;
  total: number | null;
  passed: number | null;
  failed: number | null;
  crashes: number;
  startupFailures: number;
  externalRequests: number | null;
  dbConnections: number | null;
  complete: boolean | null;
  problemsCount: number | null;
  declaredTotal: number | null;
  actualTotal: number | null;
  perDimensionCount: number;
  evidenceHead: string | null;
  currentHead: string | null;
  headMatch: boolean | null;
  headGap: number | null;
  headGapNote: string;
  evidenceMtimeIso: string | null;
}

export interface FuzzEvidenceReport {
  /** 致命项全部通过才为 true；警告不参与判定 */
  ok: boolean;
  fatal: string[];
  warnings: string[];
  facts: FuzzEvidenceFacts;
}

type EvidenceRecord = Record<string, unknown>;

function asRecord(value: unknown): EvidenceRecord | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as EvidenceRecord)
    : null;
}

function finiteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** 计数型红项：接受「数字 0」或「空数组」两种落盘形态；返回归一化后的计数 */
function zeroCount(value: unknown): { ok: boolean; count: number } {
  if (typeof value === 'number') return { ok: value === 0, count: value };
  if (Array.isArray(value)) return { ok: value.length === 0, count: value.length };
  return { ok: false, count: Number.NaN };
}

function emptyFacts(): FuzzEvidenceFacts {
  return {
    schema: null,
    total: null,
    passed: null,
    failed: null,
    crashes: 0,
    startupFailures: 0,
    externalRequests: null,
    dbConnections: null,
    complete: null,
    problemsCount: null,
    declaredTotal: null,
    actualTotal: null,
    perDimensionCount: 0,
    evidenceHead: null,
    currentHead: null,
    headMatch: null,
    headGap: null,
    headGapNote: '',
    evidenceMtimeIso: null,
  };
}

/**
 * 纯判定：喂入已解析的证据对象与上下文，返回致命项 / 警告 / 事实。
 * 不读盘、不 spawn、不触网；单测可直接喂内存对象。
 */
export function evaluateFuzzEvidence(evidence: unknown, context: EvidenceGateContext): FuzzEvidenceReport {
  const fatal: string[] = [];
  const warnings: string[] = [];
  const facts = emptyFacts();

  facts.evidenceMtimeIso =
    typeof context.evidenceMtimeMs === 'number' && Number.isFinite(context.evidenceMtimeMs)
      ? new Date(context.evidenceMtimeMs).toISOString()
      : null;
  facts.currentHead = context.currentHead;
  facts.headGap = context.headGap;
  facts.headGapNote = context.headGapNote;

  const root = asRecord(evidence);
  if (!root) {
    fatal.push('EVIDENCE_NOT_OBJECT: 证据不是 JSON 对象');
    return { ok: false, fatal, warnings, facts };
  }

  // 1. schema 冻结口径
  const schema = root.schema;
  facts.schema = typeof schema === 'string' ? schema : null;
  if (schema !== EVIDENCE_SCHEMA) {
    fatal.push(`SCHEMA_MISMATCH: schema=${String(schema)}，期望 ${EVIDENCE_SCHEMA}`);
  }

  // 计数段：兼容顶层平铺与 `summary` 嵌套两种落盘形态（以 `summary` 为准，缺省回落顶层）
  const summary = asRecord(root.summary) ?? root;

  // 2. 顶层计数自洽 + 红项清零
  const total = summary.total;
  const passed = summary.passed;
  const failed = summary.failed;
  facts.total = finiteNonNegative(total) ? total : null;
  facts.passed = finiteNonNegative(passed) ? passed : null;
  facts.failed = finiteNonNegative(failed) ? failed : null;

  if (!finiteNonNegative(total)) fatal.push('COUNTERS_INVALID: total 不是非负数字');
  if (!finiteNonNegative(passed)) fatal.push('COUNTERS_INVALID: passed 不是非负数字');
  if (!finiteNonNegative(failed)) fatal.push('COUNTERS_INVALID: failed 不是非负数字');
  if (
    finiteNonNegative(total) &&
    finiteNonNegative(passed) &&
    finiteNonNegative(failed) &&
    total !== passed + failed
  ) {
    fatal.push(`COUNTERS_MISMATCH: total=${total} ≠ passed=${passed} + failed=${failed}`);
  }
  if (finiteNonNegative(failed) && failed !== 0) {
    fatal.push(`FAILURE_NONZERO: failed=${failed}（必须为 0）`);
  }

  const crashes = zeroCount(summary.crashes);
  facts.crashes = crashes.count;
  if (!crashes.ok) fatal.push(`CRASHES_NONZERO: crashes=${JSON.stringify(summary.crashes)}（必须为 0 / 空数组）`);
  const startupFailures = zeroCount(summary.startupFailures);
  facts.startupFailures = startupFailures.count;
  if (!startupFailures.ok) {
    fatal.push(`STARTUP_FAILURES_NONZERO: startupFailures=${JSON.stringify(summary.startupFailures)}（必须为 0 / 空数组）`);
  }

  // 3. run 段完整性
  const run = asRecord(root.run);
  if (!run) {
    fatal.push('RUN_MISSING: 缺 run 段（complete / problems / perDimension / declaredTotal / actualTotal 无从核对）');
  } else {
    facts.complete = typeof run.complete === 'boolean' ? run.complete : null;
    if (run.complete !== true) {
      fatal.push(`RUN_INCOMPLETE: run.complete=${String(run.complete)}（必须为 true）`);
    }
    if (!Array.isArray(run.problems)) {
      fatal.push('RUN_PROBLEMS_INVALID: run.problems 不是数组');
    } else {
      facts.problemsCount = run.problems.length;
      if (run.problems.length > 0) {
        fatal.push(`RUN_PROBLEMS_NONEMPTY: run.problems 非空（${run.problems.length} 项：${JSON.stringify(run.problems)}）`);
      }
    }

    // 4. 十维逐维核对 + 合计核对
    const perDimension = Array.isArray(run.perDimension) ? run.perDimension : null;
    if (!perDimension) {
      fatal.push('PER_DIM_MISSING: run.perDimension 缺失或不是数组');
    } else {
      facts.perDimensionCount = perDimension.length;
      if (perDimension.length !== DIMENSIONS.length) {
        fatal.push(`PER_DIM_COUNT: 维度数 ${perDimension.length} ≠ 登记维度数 ${DIMENSIONS.length}`);
      }
      let declaredSum = 0;
      for (const entry of perDimension) {
        const dim = asRecord(entry);
        if (!dim) {
          fatal.push('PER_DIM_ENTRY_INVALID: 维度项不是对象');
          continue;
        }
        const id = typeof dim.id === 'string' ? dim.id : '';
        const declared = dim.declared;
        // 兼容两种落盘字段：`passed`（门禁口径）与 `actual`（core 判定口径）
        const passedDim = dim.passed ?? dim.actual;
        const failedDim = dim.failed ?? 0;

        if (!DIMENSIONS.some((d) => d.id === id)) {
          fatal.push(`PER_DIM_UNREGISTERED: 维度 ${id} 未在 DIMENSIONS 登记`);
        }
        if (!finiteNonNegative(declared)) {
          fatal.push(`PER_DIM_INVALID: 维度 ${id} declared=${String(declared)} 不是非负数字`);
        } else {
          declaredSum += declared;
        }
        if (!finiteNonNegative(passedDim) || passedDim !== declared) {
          fatal.push(`PER_DIM_NOT_PASSED: 维度 ${id} passed=${String(passedDim)} ≠ declared=${String(declared)}`);
        }
        if (!zeroCount(failedDim).ok) {
          fatal.push(`PER_DIM_FAILED: 维度 ${id} failed=${String(failedDim)}（必须为 0）`);
        }
      }

      const declaredTotal = run.declaredTotal;
      facts.declaredTotal = finiteNonNegative(declaredTotal) ? declaredTotal : null;
      if (!finiteNonNegative(declaredTotal) || declaredSum !== declaredTotal) {
        fatal.push(
          `DECLARED_SUM_MISMATCH: 十维 declared 之和 ${declaredSum} ≠ run.declaredTotal=${String(declaredTotal)}`,
        );
      }
      const actualTotal = run.actualTotal;
      facts.actualTotal = finiteNonNegative(actualTotal) ? actualTotal : null;
      if (finiteNonNegative(total) && finiteNonNegative(actualTotal) && actualTotal !== total) {
        fatal.push(`ACTUAL_TOTAL_MISMATCH: run.actualTotal=${actualTotal} ≠ total=${total}`);
      }
    }
  }

  // 5. 零出网 / 零院内库
  const externalRequests = summary.externalRequests;
  facts.externalRequests = finiteNonNegative(externalRequests) ? externalRequests : null;
  if (!finiteNonNegative(externalRequests) || externalRequests !== 0) {
    fatal.push(`NETWORK_NONZERO: externalRequests=${String(externalRequests)}（必须为 0）`);
  }
  const dbConnections = summary.dbConnections;
  facts.dbConnections = finiteNonNegative(dbConnections) ? dbConnections : null;
  if (!finiteNonNegative(dbConnections) || dbConnections !== 0) {
    fatal.push(`DB_NONZERO: dbConnections=${String(dbConnections)}（必须为 0）`);
  }

  // 6. 新鲜度与归属（HEAD 落后仅警告，不判红）
  const gitRecord = asRecord(root.git);
  const runGitHead = run && typeof run.gitHead === 'string' ? run.gitHead : null;
  const evidenceHead =
    runGitHead ?? (typeof gitRecord?.head === 'string' ? gitRecord.head : null);
  facts.evidenceHead = evidenceHead;

  if (!evidenceHead) {
    warnings.push('EVIDENCE_HEAD_MISSING: 证据未记录 gitHead，无法归属到具体提交');
  } else if (!context.currentHead) {
    warnings.push(`CURRENT_HEAD_UNAVAILABLE: 取不到当前 HEAD，证据 HEAD=${evidenceHead} 无法比对`);
  } else if (evidenceHead !== context.currentHead) {
    facts.headMatch = false;
    warnings.push(
      `EVIDENCE_HEAD_STALE: 证据 HEAD=${evidenceHead} ≠ 当前 HEAD=${context.currentHead}｜` +
        `mtime=${facts.evidenceMtimeIso ?? 'n/a'}｜差值提交数=${context.headGap ?? 'n/a'}` +
        `（${context.headGapNote}；全量跑不进每次提交门禁，证据落后属设计预期，仅警告）`,
    );
  } else {
    facts.headMatch = true;
  }

  return { ok: fatal.length === 0, fatal, warnings, facts };
}

/** 只读解析证据文件（缺文件 / JSON 损坏以 fatal 形式返回，不抛断 CLI） */
export function readEvidenceFile(
  evidencePath: string,
): { evidence: unknown; mtimeMs: number | null; readError: string | null } {
  if (!existsSync(evidencePath)) {
    return { evidence: null, mtimeMs: null, readError: `证据文件不存在：${evidencePath}` };
  }
  try {
    const mtimeMs = statSync(evidencePath).mtimeMs;
    const evidence = JSON.parse(readFileSync(evidencePath, 'utf8')) as unknown;
    return { evidence, mtimeMs, readError: null };
  } catch (error) {
    return { evidence: null, mtimeMs: null, readError: `证据文件解析失败：${error instanceof Error ? error.message : String(error)}` };
  }
}

/** 只读取当前 HEAD（本地 git，不 add / commit / push / amend）；取不到为 null */
export function resolveCurrentHead(repoRoot: string): string | null {
  const result = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' });
  const out = (result.stdout ?? '').trim();
  return result.status === 0 && out.length > 0 ? out : null;
}

/** 计算当前 HEAD 领先证据 HEAD 的提交数；非祖先 / 分叉 / 命令失败均留痕为 null */
export function resolveHeadGap(
  repoRoot: string,
  evidenceHead: string,
  currentHead: string,
): { gap: number | null; note: string } {
  const ancestor = spawnSync('git', ['merge-base', '--is-ancestor', evidenceHead, 'HEAD'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  if (ancestor.status !== 0) {
    return { gap: null, note: '证据 HEAD 不是当前 HEAD 祖先（已分叉或不可达），差值无法按祖先口径计算' };
  }
  const count = spawnSync('git', ['rev-list', '--count', `${evidenceHead}..HEAD`], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  if (count.status !== 0) return { gap: null, note: 'rev-list 计数失败，差值不可用' };
  const gap = Number((count.stdout ?? '').trim());
  return Number.isFinite(gap)
    ? { gap, note: '证据 HEAD 是当前 HEAD 祖先，差值为当前 HEAD 领先提交数' }
    : { gap: null, note: 'rev-list 计数结果不可解析' };
}

function parseArgv(argv: readonly string[]): { evidencePath: string | null } {
  let evidencePath: string | null = null;
  for (const arg of argv) {
    if (arg.startsWith('--evidence=')) evidencePath = arg.slice('--evidence='.length);
  }
  return { evidencePath };
}

function main(): void {
  const repoRoot = resolve(process.cwd());
  const { evidencePath: explicitPath } = parseArgv(process.argv.slice(2));
  const evidencePath = explicitPath ?? join(repoRoot, EVIDENCE_REL);

  const { evidence, mtimeMs, readError } = readEvidenceFile(evidencePath);
  const currentHead = resolveCurrentHead(repoRoot);
  const headGap =
    evidence !== null && typeof evidence === 'object' && currentHead
      ? (() => {
          const record = asRecord(evidence);
          const head =
            (typeof record?.run === 'object' && record.run !== null
              ? (record.run as EvidenceRecord).gitHead
              : null) ?? (record?.git && typeof record.git === 'object' ? (record.git as EvidenceRecord).head : null);
          return typeof head === 'string' && head ? resolveHeadGap(repoRoot, head, currentHead) : null;
        })()
      : null;

  const context: EvidenceGateContext = {
    currentHead,
    evidenceMtimeMs: mtimeMs,
    headGap: headGap?.gap ?? null,
    headGapNote: headGap?.note ?? '证据 HEAD 缺失或当前 HEAD 不可用，差值未计算',
  };

  let report: FuzzEvidenceReport;
  if (readError !== null) {
    report = {
      ok: false,
      fatal: [`EVIDENCE_UNAVAILABLE: ${readError}`],
      warnings: [],
      facts: emptyFacts(),
    };
  } else {
    report = evaluateFuzzEvidence(evidence, context);
  }

  // 人读摘要（一行结论 + 逐项留痕）
  const verdict = report.ok ? 'PASS' : 'FAIL';
  console.log(
    `[profile-fuzz-evidence] ${verdict}｜证据=${evidencePath}｜schema=${report.facts.schema ?? 'n/a'}｜` +
      `total=${report.facts.total ?? 'n/a'} passed=${report.facts.passed ?? 'n/a'} failed=${report.facts.failed ?? 'n/a'}｜` +
      `complete=${report.facts.complete ?? 'n/a'}｜十维=${report.facts.perDimensionCount}｜` +
      `externalRequests=${report.facts.externalRequests ?? 'n/a'} dbConnections=${report.facts.dbConnections ?? 'n/a'}`,
  );
  for (const fatal of report.fatal) console.error(`  FATAL ${fatal}`);
  for (const warning of report.warnings) console.log(`  WARN ${warning}`);

  // 结构化 JSON 到 stdout（供编排器 / 简报引用；不含凭据）
  console.log(JSON.stringify({ step: 'profile-fuzz-evidence', ...report }, null, 2));

  process.exit(report.ok ? 0 : 2);
}

if (import.meta.main) {
  main();
}
