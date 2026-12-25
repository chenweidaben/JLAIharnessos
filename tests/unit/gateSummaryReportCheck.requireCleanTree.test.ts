/**
 * gateSummaryReportCheck 新增判据：--require-clean-tree（默认 off）
 *
 * 开启时：
 *  - 摘要 dirty=true 且无 dirtyWaiver 豁免 → REPORT_SUMMARY_DIRTY_TREE；
 *  - 摘要 head 与当前 HEAD 不等 → REPORT_SUMMARY_HEAD_MISMATCH。
 * 默认关闭，避免误伤历史复核；既有判据（sha256 交付对象一致、区块逐字一致等）不被削弱。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, test } from 'bun:test';

import { checkReportAgainstSummary } from '../../scripts/ci/gateSummaryReportCheck';
import { computeTotals, renderGateSummaryBlock, type GateSummary } from '../../scripts/ci/gateSummary';

const HEAD_A = 'a'.repeat(40);
const HEAD_B = 'b'.repeat(40);

function buildSummary(overrides: Partial<GateSummary> = {}): GateSummary {
  const steps = [
    {
      id: 'typecheck-root',
      kind: 'toolchain' as const,
      name: '根 tsc',
      run: 'tsc',
      exitCode: 0,
      durationMs: 1,
      status: 'pass' as const,
      inReport: true,
    },
  ];
  return {
    schemaVersion: 'gate-all/v1',
    generatedAt: '2026-12-23T07:52:29.000Z',
    head: HEAD_A,
    branch: 'consult-agent-m86',
    dirty: false,
    range: null,
    partial: false,
    keepGoing: false,
    steps,
    ok: true,
    failed: [],
    blocked: [],
    totals: computeTotals(steps),
    stepCounts: { planned: 2, inReport: 1, selfReferential: 1, gates: 0, blocked: 0 },
    reportSync: { reportPath: 'reports/patrol/x.md', status: 'ok' },
    ...overrides,
  };
}

interface HarnessInput {
  summary: GateSummary;
  requireCleanTree: boolean;
  currentHead: string | null;
}

function harness(input: HarnessInput): string[] {
  const root = mkdtempSync(join(tmpdir(), 'gate-report-clean-tree-'));
  try {
    mkdirSync(join(root, 'reports', 'gate-runs'), { recursive: true });
    mkdirSync(join(root, 'reports', 'patrol'), { recursive: true });
    const summaryName = 'gate-all-20261223-0752.json';
    const summaryPath = join(root, 'reports', 'gate-runs', summaryName);
    const reportPath = join(root, 'reports', 'patrol', 'patrol-20261223-0752.md');
    const summaryRel = `reports/gate-runs/${summaryName}`;

    const block = renderGateSummaryBlock(input.summary, summaryRel);
    writeFileSync(reportPath, `${block}\n`, 'utf8');
    const bytes = readFileSync(reportPath);
    input.summary.reportSync = {
      ...input.summary.reportSync,
      reportPath,
      reportPathRepo: 'reports/patrol/patrol-20261223-0752.md',
      status: 'ok',
      reportSha256: createHash('sha256').update(bytes).digest('hex'),
      reportBytes: bytes.byteLength,
    };
    writeFileSync(summaryPath, `${JSON.stringify(input.summary, null, 2)}\n`, 'utf8');

    const result = checkReportAgainstSummary({
      repoRoot: root,
      reportPath,
      summaryPath,
      requireCleanTree: input.requireCleanTree,
      currentHead: input.currentHead,
    });
    return result.problems.map((problem) => problem.code);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe('--require-clean-tree 判据（默认 off）', () => {
  test('开启：脏树无豁免 → REPORT_SUMMARY_DIRTY_TREE', () => {
    const codes = harness({
      summary: buildSummary({ dirty: true }),
      requireCleanTree: true,
      currentHead: HEAD_A,
    });
    expect(codes).toContain('REPORT_SUMMARY_DIRTY_TREE');
  });

  test('开启：摘要 head 与当前 HEAD 不等 → REPORT_SUMMARY_HEAD_MISMATCH', () => {
    const codes = harness({
      summary: buildSummary({ head: HEAD_B }),
      requireCleanTree: true,
      currentHead: HEAD_A,
    });
    expect(codes).toContain('REPORT_SUMMARY_HEAD_MISMATCH');
  });

  test('关闭（默认）：脏树摘要不触发本判据（历史复核不误伤）', () => {
    const codes = harness({
      summary: buildSummary({ dirty: true }),
      requireCleanTree: false,
      currentHead: HEAD_A,
    });
    expect(codes).not.toContain('REPORT_SUMMARY_DIRTY_TREE');
    expect(codes).not.toContain('REPORT_SUMMARY_HEAD_MISMATCH');
  });

  test('开启：干净树且 head 一致 → 不触发本判据', () => {
    const codes = harness({
      summary: buildSummary(),
      requireCleanTree: true,
      currentHead: HEAD_A,
    });
    expect(codes).not.toContain('REPORT_SUMMARY_DIRTY_TREE');
    expect(codes).not.toContain('REPORT_SUMMARY_HEAD_MISMATCH');
  });
});
