/**
 * r76 / S57-C1：简报正文**不许手写步数**的棘轮
 *
 * 背景：同一轮里"33 步门禁"（人写）/ `steps=32`（摘要）/ `GATE_PIPELINE_STEPS=33`（策略）三个数字互相打架。
 * 光在代码里派生还不够 —— 人写的简报正文仍会漂。所以正文（区块外）出现 `steps=NN` 或「N 步」即红，
 * 数字只许出现在机器渲染的口径行里。
 */
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { checkReportAgainstSummary } from '../../scripts/ci/gateSummaryReportCheck';
import { computeTotals, renderGateSummaryBlock, type GateSummary } from '../../scripts/ci/gateSummary';

const HEAD = 'a'.repeat(40);

function buildSummary(): GateSummary {
  const steps = [
    { id: 'typecheck-root', kind: 'toolchain' as const, name: '根 tsc', run: 'tsc', exitCode: 0, durationMs: 1, status: 'pass' as const, inReport: true },
    { id: 'gate-1', kind: 'gate' as const, name: '门禁一', run: 'x', exitCode: 0, durationMs: 1, status: 'pass' as const, inReport: true },
  ];
  return {
    schemaVersion: 'gate-all/v1',
    generatedAt: '2026-12-16T04:00:00.000Z',
    head: HEAD,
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
    stepCounts: { planned: 3, inReport: 2, selfReferential: 1, gates: 1, blocked: 0 },
    reportSync: { reportPath: 'reports/patrol/p.md', status: 'ok' },
  };
}

function harness(outsideBody: string): { code: string[] } {
  const dir = mkdtempSync(join(tmpdir(), 'stepcount-'));
  try {
    const summaryPath = join(dir, 'gate-all-20261216-0400.json');
    const reportPath = join(dir, 'patrol-20261216-0400.md');
    // r78/S59-C2：摘要必须记简报的真实路径与 sha256（否则 REPORT_PATH_MISSING / REPORT_SHA_MISSING_IN_SUMMARY）
    const summary = buildSummary();
    summary.reportSync = { reportPath, status: 'ok' };
    const block = renderGateSummaryBlock(summary, 'gate-all-20261216-0400.json');
    writeFileSync(reportPath, outsideBody === '' ? `${block}\n` : `${outsideBody}\n\n${block}\n`, 'utf8');
    const bytes = readFileSync(reportPath);
    summary.reportSync = {
      ...summary.reportSync,
      reportSha256: createHash('sha256').update(bytes).digest('hex'),
      reportBytes: bytes.byteLength,
    };
    writeFileSync(summaryPath, JSON.stringify(summary, null, 2), 'utf8');
    const result = checkReportAgainstSummary({ reportPath, summaryPath, repoRoot: dir });
    return { code: result.problems.map((p) => p.code) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('简报正文手写步数 → 红', () => {
  test('写「33 步门禁」→ REPORT_STEP_COUNT_HARDCODED', () => {
    expect(harness('# 简报\n\n本轮跑完了 33 步门禁，全部通过。').code).toContain('REPORT_STEP_COUNT_HARDCODED');
  });

  test('写 `steps=32` → REPORT_STEP_COUNT_HARDCODED', () => {
    expect(harness('# 简报\n\n摘要里 steps=32。').code).toContain('REPORT_STEP_COUNT_HARDCODED');
  });

  test('改成"见摘要区块步数口径行" → 不红（正确写法不受罚）', () => {
    const codes = harness('# 简报\n\n步数口径见下方区块首行（计划/入表/门禁三个数都在那里）。').code;
    expect(codes).not.toContain('REPORT_STEP_COUNT_HARDCODED');
    expect(codes).toEqual([]);
  });
});
