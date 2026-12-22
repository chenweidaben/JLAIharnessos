/**
 * r81 / S62-C3：秒级 fuzz 证据门禁（profileFuzzEvidenceGate）单测
 *
 * 覆盖：
 *  - 全绿放行（schema / 计数自洽 / 十维铺满 / 零出网零库连 / HEAD 归属一致）→ exit 0 口径；
 *  - 判红反证：total≠passed+failed、failed>0、complete=false、十维 declared 求和≠declaredTotal、
 *    externalRequests>0、dbConnections>0、crashes/startupFailures 非空、perDim 未铺满、
 *    problems 非空、actualTotal≠total、schema 不符、缺 run 段；
 *  - 证据 HEAD ≠ 当前 HEAD：**只警告不判红**（ok=true，warnings 留痕）；
 *  - CLI 反证：临时目录副本（不碰仓内真证据）绿副本 exit 0、篡改副本 exit 2。
 *
 * 不连 BFF、不触网、不碰库；夹具全部在内存或系统临时目录构造。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  EVIDENCE_SCHEMA,
  classifyHeadGap,
  evaluateFuzzEvidence,
  readEvidenceFile,
  type EvidenceGateContext,
  type FuzzEvidenceReport,
} from '../../scripts/ci/profileFuzzEvidenceGate.js';
import { DIMENSIONS } from '../../scripts/ci/profileBundleFuzzCore.js';

const REPO_ROOT = resolve(import.meta.dir, '..', '..');
const SCRIPT = join(REPO_ROOT, 'scripts', 'ci', 'profileFuzzEvidenceGate.ts');
const BUN = process.env.BUN_EXE ?? Bun.which('bun') ?? process.execPath;

const HEAD_GREEN = 'a'.repeat(40);
const HEAD_STALE = 'b'.repeat(40);

const DECLARED_TOTAL = DIMENSIONS.reduce((sum, d) => sum + d.count, 0);

interface GreenEvidence {
  schema: string;
  git: { head: string; branch: string };
  run: {
    complete: boolean;
    problems: string[];
    perDimension: { id: string; declared: number; actual: number; failed: number }[];
    declaredTotal: number;
    actualTotal: number;
    gitHead: string;
  };
  summary: {
    total: number;
    passed: number;
    failed: number;
    crashes: unknown[];
    startupFailures: unknown[];
    externalRequests: number;
    dbConnections: number;
  };
}

/** 按仓内真证据口径铺满的绿色夹具（计数 = DIMENSIONS 声明总和） */
function greenEvidence(head: string = HEAD_GREEN): GreenEvidence {
  return {
    schema: EVIDENCE_SCHEMA,
    git: { head, branch: 'consult-agent-m86' },
    run: {
      complete: true,
      problems: [],
      perDimension: DIMENSIONS.map((d) => ({ id: d.id, declared: d.count, actual: d.count, failed: 0 })),
      declaredTotal: DECLARED_TOTAL,
      actualTotal: DECLARED_TOTAL,
      gitHead: head,
    },
    summary: {
      total: DECLARED_TOTAL,
      passed: DECLARED_TOTAL,
      failed: 0,
      crashes: [],
      startupFailures: [],
      externalRequests: 0,
      dbConnections: 0,
    },
  };
}

function context(head: string = HEAD_GREEN, gap: number | null = 0): EvidenceGateContext {
  return {
    currentHead: head,
    evidenceMtimeMs: Date.now(),
    headGap: gap,
    headGapNote: '证据 HEAD 是当前 HEAD 祖先，差值为当前 HEAD 领先提交数',
  };
}

function fatalCodes(report: FuzzEvidenceReport): string[] {
  return report.fatal.map((line) => line.split(':')[0]!);
}

describe('S62-C3 证据门禁：全绿放行', () => {
  it('全绿证据：致命项为空、无警告，计数与十维事实落盘', () => {
    const report = evaluateFuzzEvidence(greenEvidence(), context());
    expect(report.ok).toBe(true);
    expect(report.fatal).toEqual([]);
    expect(report.warnings).toEqual([]);
    expect(report.facts.total).toBe(DECLARED_TOTAL);
    expect(report.facts.passed).toBe(DECLARED_TOTAL);
    expect(report.facts.failed).toBe(0);
    expect(report.facts.perDimensionCount).toBe(DIMENSIONS.length);
    expect(report.facts.externalRequests).toBe(0);
    expect(report.facts.dbConnections).toBe(0);
    expect(report.facts.headMatch).toBe(true);
  });
});

describe('S62-C3 证据门禁：判红反证（致命项 → exit 2 口径）', () => {
  it('total ≠ passed + failed → COUNTERS_MISMATCH 判红', () => {
    const evidence = greenEvidence();
    evidence.summary.total = DECLARED_TOTAL + 1;
    const report = evaluateFuzzEvidence(evidence, context());
    expect(report.ok).toBe(false);
    expect(fatalCodes(report)).toContain('COUNTERS_MISMATCH');
  });

  it('failed > 0 → FAILURE_NONZERO 判红', () => {
    const evidence = greenEvidence();
    evidence.summary.failed = 2;
    evidence.summary.passed = DECLARED_TOTAL - 2;
    const report = evaluateFuzzEvidence(evidence, context());
    expect(report.ok).toBe(false);
    expect(fatalCodes(report)).toContain('FAILURE_NONZERO');
  });

  it('run.complete=false → RUN_INCOMPLETE 判红', () => {
    const evidence = greenEvidence();
    evidence.run.complete = false;
    const report = evaluateFuzzEvidence(evidence, context());
    expect(report.ok).toBe(false);
    expect(fatalCodes(report)).toContain('RUN_INCOMPLETE');
  });

  it('十维 declared 求和 ≠ run.declaredTotal → DECLARED_SUM_MISMATCH 判红', () => {
    const evidence = greenEvidence();
    evidence.run.declaredTotal = DECLARED_TOTAL - 1;
    const report = evaluateFuzzEvidence(evidence, context());
    expect(report.ok).toBe(false);
    expect(fatalCodes(report)).toContain('DECLARED_SUM_MISMATCH');
  });

  it('externalRequests > 0 → NETWORK_NONZERO 判红（零出网）', () => {
    const evidence = greenEvidence();
    evidence.summary.externalRequests = 3;
    const report = evaluateFuzzEvidence(evidence, context());
    expect(report.ok).toBe(false);
    expect(fatalCodes(report)).toContain('NETWORK_NONZERO');
  });

  it('dbConnections > 0 → DB_NONZERO 判红（零院内库）', () => {
    const evidence = greenEvidence();
    evidence.summary.dbConnections = 1;
    const report = evaluateFuzzEvidence(evidence, context());
    expect(report.ok).toBe(false);
    expect(fatalCodes(report)).toContain('DB_NONZERO');
  });

  it('缺 run 段（字段缺失）→ RUN_MISSING 判红', () => {
    const report = evaluateFuzzEvidence({ schema: EVIDENCE_SCHEMA, summary: {} }, context());
    expect(report.ok).toBe(false);
    expect(fatalCodes(report)).toContain('RUN_MISSING');
  });

  it('crashes 非空 → CRASHES_NONZERO 判红', () => {
    const evidence = greenEvidence();
    evidence.summary.crashes = ['worker-2 段错误'];
    const report = evaluateFuzzEvidence(evidence, context());
    expect(report.ok).toBe(false);
    expect(fatalCodes(report)).toContain('CRASHES_NONZERO');
  });

  it('startupFailures 非空 → STARTUP_FAILURES_NONZERO 判红', () => {
    const evidence = greenEvidence();
    evidence.summary.startupFailures = ['worker-1 启动失败'];
    const report = evaluateFuzzEvidence(evidence, context());
    expect(report.ok).toBe(false);
    expect(fatalCodes(report)).toContain('STARTUP_FAILURES_NONZERO');
  });

  it('某维 passed ≠ declared → PER_DIM_NOT_PASSED 判红', () => {
    const evidence = greenEvidence();
    const first = evidence.run.perDimension[0]!;
    first.actual = first.declared - 1;
    const report = evaluateFuzzEvidence(evidence, context());
    expect(report.ok).toBe(false);
    expect(fatalCodes(report)).toContain('PER_DIM_NOT_PASSED');
  });

  it('run.problems 非空 → RUN_PROBLEMS_NONEMPTY 判红', () => {
    const evidence = greenEvidence();
    evidence.run.problems = ['维度 deep-nesting 实跑 109 ≠ 声明 110'];
    const report = evaluateFuzzEvidence(evidence, context());
    expect(report.ok).toBe(false);
    expect(fatalCodes(report)).toContain('RUN_PROBLEMS_NONEMPTY');
  });

  it('run.actualTotal ≠ total → ACTUAL_TOTAL_MISMATCH 判红', () => {
    const evidence = greenEvidence();
    evidence.run.actualTotal = DECLARED_TOTAL - 5;
    const report = evaluateFuzzEvidence(evidence, context());
    expect(report.ok).toBe(false);
    expect(fatalCodes(report)).toContain('ACTUAL_TOTAL_MISMATCH');
  });

  it('schema 不符 → SCHEMA_MISMATCH 判红', () => {
    const evidence = greenEvidence();
    evidence.schema = 'profile-bundle-fuzz-r81@1';
    const report = evaluateFuzzEvidence(evidence, context());
    expect(report.ok).toBe(false);
    expect(fatalCodes(report)).toContain('SCHEMA_MISMATCH');
  });
});

describe('S62-C3 证据门禁：HEAD 归属（落后只警告，不判红）', () => {
  it('证据 HEAD ≠ 当前 HEAD：ok=true，警告留痕证据 HEAD / 当前 HEAD / mtime / 差值', () => {
    const report = evaluateFuzzEvidence(greenEvidence(HEAD_STALE), context(HEAD_GREEN, 4));
    expect(report.ok).toBe(true);
    expect(report.fatal).toEqual([]);
    expect(report.warnings.length).toBeGreaterThan(0);
    expect(report.warnings.join('\n')).toContain(HEAD_STALE);
    expect(report.warnings.join('\n')).toContain(HEAD_GREEN);
    expect(report.warnings.join('\n')).toContain('差值提交数=4');
    expect(report.facts.headMatch).toBe(false);
  });

  it('证据未记录 gitHead：仅警告，不判红', () => {
    const evidence = greenEvidence();
    delete (evidence as { git?: unknown }).git;
    delete (evidence.run as { gitHead?: unknown }).gitHead;
    const report = evaluateFuzzEvidence(evidence, context());
    expect(report.ok).toBe(true);
    expect(fatalCodes(report)).not.toContain('EVIDENCE_HEAD_MISSING');
    expect(report.warnings.some((w) => w.startsWith('EVIDENCE_HEAD_MISSING'))).toBe(true);
  });
});

describe('S62-C4 证据门禁：HEAD 差值按区间文件清单分级（ADR-0004）', () => {
  function contextWithFiles(files: readonly string[] | null, gap = 1): EvidenceGateContext {
    return { ...context(HEAD_GREEN, gap), gapFiles: files, gapFilesNote: '单测注入' };
  }

  it('区间只动 reports/** 与 docs/** → 无 WARN，只留 INFO，且仍为绿', () => {
    const report = evaluateFuzzEvidence(
      greenEvidence(HEAD_STALE),
      contextWithFiles([
        'reports/ci/profile-bundle-fuzz-r81.json',
        'docs/ops/pending-decisions-20261222.md',
        'reports/patrol/patrol-x.md',
      ]),
    );
    expect(report.ok).toBe(true);
    expect(report.fatal).toEqual([]);
    expect(report.warnings).toEqual([]);
    expect(report.infos.some((line) => line.startsWith('EVIDENCE_HEAD_EVIDENCE_ONLY'))).toBe(true);
    expect(report.facts.headGapClass).toBe('evidence-only');
    expect(report.facts.headMatch).toBe(false);
  });

  it('区间动了代码 → 仍有 WARN，并列出代码路径', () => {
    const report = evaluateFuzzEvidence(
      greenEvidence(HEAD_STALE),
      contextWithFiles(['scripts/ci/profileBundleFuzz.ts', 'reports/ci/x.json']),
    );
    expect(report.ok).toBe(true);
    expect(report.facts.headGapClass).toBe('code');
    expect(report.facts.headGapCodePaths).toEqual(['scripts/ci/profileBundleFuzz.ts']);
    const text = report.warnings.join('\n');
    expect(text).toContain('EVIDENCE_HEAD_STALE');
    expect(text).toContain('scripts/ci/profileBundleFuzz.ts');
    expect(report.infos).toEqual([]);
  });

  it('清单不可得（null）→ 保守按落后告警', () => {
    const report = evaluateFuzzEvidence(greenEvidence(HEAD_STALE), contextWithFiles(null));
    expect(report.warnings.some((w) => w.startsWith('EVIDENCE_HEAD_STALE'))).toBe(true);
    expect(report.facts.headGapClass).toBe('unknown');
  });

  it('空提交（空清单）→ 同样从严告警，不放行', () => {
    const report = evaluateFuzzEvidence(greenEvidence(HEAD_STALE), contextWithFiles([]));
    expect(report.warnings.some((w) => w.startsWith('EVIDENCE_HEAD_STALE'))).toBe(true);
    expect(report.facts.headGapClass).toBe('unknown');
  });

  it('classifyHeadGap 纯函数：边界判定与代码路径收集', () => {
    expect(classifyHeadGap(null).kind).toBe('unknown');
    expect(classifyHeadGap([]).kind).toBe('unknown');
    expect(classifyHeadGap(['docs/a.md']).kind).toBe('evidence-only');
    expect(classifyHeadGap(['docs/a.md', 'reports/b.json']).kind).toBe('evidence-only');
    const mixed = classifyHeadGap(['web/src/api/apiPath.ts', 'docs/a.md', 'tests/unit/x.test.ts']);
    expect(mixed.kind).toBe('code');
    expect(mixed.codePaths).toEqual(['web/src/api/apiPath.ts', 'tests/unit/x.test.ts']);
    // reportsX/ 这类前缀相似但不同目录，必须算代码
    expect(classifyHeadGap(['reportsX/a.txt']).kind).toBe('code');
  });
});

describe('S62-C3 证据门禁：CLI 入口（临时目录副本，不碰仓内真证据）', () => {
  it('绿色副本 exit 0；篡改副本（total≠passed+failed）exit 2', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fuzz-evidence-gate-'));
    try {
      const greenPath = join(dir, 'green.json');
      const badPath = join(dir, 'tampered.json');
      writeFileSync(greenPath, JSON.stringify(greenEvidence()), 'utf8');

      const tampered = greenEvidence();
      tampered.summary.total = DECLARED_TOTAL + 1; // 篡改：total ≠ passed + failed
      writeFileSync(badPath, JSON.stringify(tampered), 'utf8');

      const greenRun = spawnSync(BUN, ['run', SCRIPT, `--evidence=${greenPath}`], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: process.env as Record<string, string>,
      });
      expect(greenRun.status).toBe(0);

      const badRun = spawnSync(BUN, ['run', SCRIPT, `--evidence=${badPath}`], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: process.env as Record<string, string>,
      });
      expect(badRun.status).toBe(2);
      expect(badRun.stderr ?? '').toContain('COUNTERS_MISMATCH');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('readEvidenceFile：可读副本解析成功；缺失文件留 readError 不抛', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fuzz-evidence-gate-'));
    try {
      const path = join(dir, 'copy.json');
      writeFileSync(path, JSON.stringify(greenEvidence()), 'utf8');
      const { evidence, mtimeMs, readError } = readEvidenceFile(path);
      expect(readError).toBeNull();
      expect(mtimeMs).not.toBeNull();
      expect((evidence as GreenEvidence).schema).toBe(EVIDENCE_SCHEMA);

      const missing = readEvidenceFile(join(dir, 'absent.json'));
      expect(missing.readError).not.toBeNull();
      expect(missing.evidence).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
