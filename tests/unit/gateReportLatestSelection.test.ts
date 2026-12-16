/**
 * r78 / S59-C1 · C2：简报判序（按摘要 generatedAt，不按文件名字典序）+ 交付物同一性（sha256/路径）
 *
 * 背景（用户复核实测）：
 *  - 简报命名有两套历史（墙上时钟 `1155` / 门禁起跑戳 `0551`）。按文件名字典序取"最新"会让
 *    r75 的 `1155` 永远压住 r77 的 `0551` —— 任何人（包括 CI）照文档跑 `--check --latest`
 *    都会看到六条假红，直接把机检的可信度砸掉；
 *  - r77 还暴露第二个洞：门禁 PASS 的是 `0535` 那份，交付的是**改名且回填过正文**的 `0551` 那份。
 *    内容没造假，但"校验对象 ≠ 交付对象"，所以摘要必须记 sha256，交付前逐字节比对。
 */
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  checkReportAgainstSummary,
  selectLatestPatrolReport,
} from '../../scripts/ci/gateSummaryReportCheck';
import { computeTotals, renderGateSummaryBlock, type GateSummary } from '../../scripts/ci/gateSummary';

const HEAD = 'b'.repeat(40);

function summaryOf(generatedAt: string, reportRel: string | null): GateSummary {
  const steps = [
    { id: 'gate-1', kind: 'gate' as const, name: '门禁一', run: 'x', exitCode: 0, durationMs: 1, status: 'pass' as const, inReport: true },
    { id: 'gate-2', kind: 'gate' as const, name: '门禁二', run: 'y', exitCode: 0, durationMs: 2, status: 'pass' as const, inReport: true },
  ];
  return {
    schemaVersion: 'gate-all/v1',
    generatedAt,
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
    stepCounts: { planned: 3, inReport: 2, selfReferential: 1, gates: 2, blocked: 0 },
    reportSync: reportRel
      ? {
          // r79/S60-C3①：判据是 `reportPathRepo`（仓库相对）；`reportPath` 只作补充，
          // 这里故意写成"别的机器上的绝对路径"，证明它**不参与**任何相等判定
          reportPath: `D:\\some-other-machine\\JLAIharnessos\\${reportRel.replace(/\//g, '\\')}`,
          reportPathRepo: reportRel,
          status: 'ok',
        }
      : undefined,
  };
}

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

interface Scaffold {
  root: string;
  summaryPath: string;
  reportPath: string;
  summary: GateSummary;
}

/** 造一份"摘要 + 简报"对：报告先落盘，再按字节算 sha 回填摘要（这一步就是门禁的真实顺序） */
function scaffold(r: {
  stamp: string;
  generatedAt: string;
  reportName: string;
  body?: string;
  withSha?: boolean;
}): Scaffold {
  const root = mkdtempSync(join(tmpdir(), 'r78sel-'));
  mkdirSync(join(root, 'reports', 'gate-runs'), { recursive: true });
  mkdirSync(join(root, 'reports', 'patrol'), { recursive: true });
  const summaryPath = join(root, 'reports', 'gate-runs', `gate-all-${r.stamp}.json`);
  const reportPath = join(root, 'reports', 'patrol', r.reportName);
  const reportRel = `reports/patrol/${r.reportName}`;
  const summary = summaryOf(r.generatedAt, reportRel);
  writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  const block = renderGateSummaryBlock(summary, `reports/gate-runs/gate-all-${r.stamp}.json`);
  writeFileSync(reportPath, `${r.body ?? '# 简报\n\n正文。'}\n\n${block}\n`, 'utf8');
  if (r.withSha !== false) {
    summary.reportSync = {
      ...summary.reportSync!,
      reportSha256: sha256(reportPath),
      reportBytes: statSync(reportPath).size,
    };
    writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  }
  return { root, summaryPath, reportPath, summary };
}

function codesOf(result: ReturnType<typeof checkReportAgainstSummary>): string[] {
  return result.problems.map((p) => p.code);
}

describe('C1 判序：按摘要 generatedAt，不按文件名字典序', () => {
  test('混合命名：`1155`（旧）vs `0551`（新）→ 选 0551（字典序会让 1155 假赢）', () => {
    const old = scaffold({ stamp: '20261216-0344', generatedAt: '2026-12-16T03:44:10.559Z', reportName: 'patrol-20261216-1155-r75-s56.md' });
    const fresh = scaffold({ stamp: '20261216-0551', generatedAt: '2026-12-16T05:51:16.715Z', reportName: 'patrol-20261216-0551-r77-s58.md' });
    const selection = selectLatestPatrolReport({ repoRoot: fresh.root, reportsDir: join(fresh.root, 'reports', 'patrol') });
    expect(selection.kind).toBe('selected');
    expect(selection.by).toBe('generatedAt');
    expect(selection.reportPath).toBe('reports/patrol/patrol-20261216-0551-r77-s58.md');
    expect(selection.explanation).toContain('generatedAt');
    expect(selection.explanation).toContain('文件名不参与判序');
    rmSync(old.root, { recursive: true, force: true });
    rmSync(fresh.root, { recursive: true, force: true });
  });

  test('同目录混合命名时，`--latest` 等价路径能落到新摘要且整体 PASS（不再假红）', () => {
    const fresh = scaffold({ stamp: '20261216-0551', generatedAt: '2026-12-16T05:51:16.715Z', reportName: 'patrol-20261216-0551-r77-s58.md' });
    const oldName = 'patrol-20261216-1155-r75-s56.md';
    // 旧命名的简报：区块引用旧摘要（0430），且那份摘要存在
    const oldStamp = '20261215-0430';
    const oldSummary = summaryOf('2026-12-15T04:30:00.000Z', null);
    writeFileSync(join(fresh.root, 'reports', 'gate-runs', `gate-all-${oldStamp}.json`), JSON.stringify(oldSummary), 'utf8');
    const oldBlock = renderGateSummaryBlock(oldSummary, `reports/gate-runs/gate-all-${oldStamp}.json`);
    writeFileSync(join(fresh.root, 'reports', 'patrol', oldName), `# r75 简报\n\n${oldBlock}\n`, 'utf8');

    const result = checkReportAgainstSummary({ repoRoot: fresh.root, reportPath: null, summaryPath: null });
    expect(result.facts.selection?.reportPath).toBe('reports/patrol/patrol-20261216-0551-r77-s58.md');
    expect(codesOf(result)).toEqual([]);
    rmSync(fresh.root, { recursive: true, force: true });
  });

  test('摘要 generatedAt 并列 → 按 mtime 取最大（by=mtime）', () => {
    const a = scaffold({ stamp: '20261216-0700', generatedAt: '2026-12-16T07:00:00.000Z', reportName: 'patrol-20261216-0700-a.md' });
    const b = scaffold({ stamp: '20261216-0701', generatedAt: '2026-12-16T07:00:00.000Z', reportName: 'patrol-20261216-0701-b.md' });
    const sameRoot = a.root;
    // 把 b 的摘要与简报挪进 a 的仓库，制造"同 generatedAt、两份简报"
    rmSync(b.root, { recursive: true, force: true });
    writeFileSync(
      join(sameRoot, 'reports', 'gate-runs', 'gate-all-20261216-0701.json'),
      JSON.stringify(summaryOf('2026-12-16T07:00:00.000Z', null)),
      'utf8',
    );
    const block = renderGateSummaryBlock(summaryOf('2026-12-16T07:00:00.000Z', null), 'reports/gate-runs/gate-all-20261216-0701.json');
    writeFileSync(join(sameRoot, 'reports', 'patrol', 'patrol-20261216-0701-b.md'), `# b\n\n${block}\n`, 'utf8');
    const aPath = join(sameRoot, 'reports', 'patrol', 'patrol-20261216-0700-a.md');
    const bPath = join(sameRoot, 'reports', 'patrol', 'patrol-20261216-0701-b.md');
    const now = new Date();
    utimesSync(aPath, new Date(now.getTime() - 60_000), new Date(now.getTime() - 60_000));
    utimesSync(bPath, now, now);

    const selection = selectLatestPatrolReport({ repoRoot: sameRoot, reportsDir: join(sameRoot, 'reports', 'patrol') });
    expect(selection.kind).toBe('selected');
    expect(selection.by).toBe('mtime');
    expect(selection.reportPath).toBe('reports/patrol/patrol-20261216-0701-b.md');
    rmSync(sameRoot, { recursive: true, force: true });
  });

  test('二者都并列（generatedAt 与 mtime 相同）→ REPORT_LATEST_AMBIGUOUS，拒绝静默挑一个', () => {
    const a = scaffold({ stamp: '20261216-0700', generatedAt: '2026-12-16T07:00:00.000Z', reportName: 'patrol-20261216-0700-a.md' });
    const root = a.root;
    const block = renderGateSummaryBlock(summaryOf('2026-12-16T07:00:00.000Z', null), 'reports/gate-runs/gate-all-20261216-0700.json');
    writeFileSync(join(root, 'reports', 'patrol', 'patrol-20261216-0701-b.md'), `# b\n\n${block}\n`, 'utf8');
    const aPath = join(root, 'reports', 'patrol', 'patrol-20261216-0700-a.md');
    const bPath = join(root, 'reports', 'patrol', 'patrol-20261216-0701-b.md');
    const t = new Date();
    utimesSync(aPath, t, t);
    utimesSync(bPath, t, t);

    const selection = selectLatestPatrolReport({ repoRoot: root, reportsDir: join(root, 'reports', 'patrol') });
    expect(selection.kind).toBe('ambiguous');
    expect(selection.explanation).toContain('歧义');

    const result = checkReportAgainstSummary({ repoRoot: root, reportPath: null, summaryPath: null });
    expect(codesOf(result)).toContain('REPORT_LATEST_AMBIGUOUS');
    rmSync(root, { recursive: true, force: true });
  });

  test('无可解析区块的旧简报只进 skipped（不参与判序、不静默）', () => {
    const good = scaffold({ stamp: '20261216-0551', generatedAt: '2026-12-16T05:51:16.715Z', reportName: 'patrol-20261216-0551-r77-s58.md' });
    writeFileSync(join(good.root, 'reports', 'patrol', 'patrol-20261216-1155-legacy.md'), '# 旧简报（无机器区块）\n', 'utf8');
    const selection = selectLatestPatrolReport({ repoRoot: good.root, reportsDir: join(good.root, 'reports', 'patrol') });
    expect(selection.kind).toBe('selected');
    expect(selection.skipped.map((s) => s.reportPath)).toContain('reports/patrol/patrol-20261216-1155-legacy.md');
    expect(selection.explanation).not.toContain('静默');
    rmSync(good.root, { recursive: true, force: true });
  });

  test('引用摘要被删 → 该简报进 skipped（reason 指明哪份摘要不存在）', () => {
    const s = scaffold({ stamp: '20261216-0551', generatedAt: '2026-12-16T05:51:16.715Z', reportName: 'patrol-20261216-0551-r77-s58.md' });
    rmSync(join(s.root, 'reports', 'gate-runs', 'gate-all-20261216-0551.json'));
    const selection = selectLatestPatrolReport({ repoRoot: s.root, reportsDir: join(s.root, 'reports', 'patrol') });
    expect(selection.kind).toBe('none');
    expect(selection.skipped[0]!.reason).toContain('gate-all-20261216-0551.json');
    rmSync(s.root, { recursive: true, force: true });
  });
});

describe('C2 交付物同一性：sha256 + 路径', () => {
  test('正向对照：摘要记的 sha 与简报字节一致 → 无问题', () => {
    const s = scaffold({ stamp: '20261216-0900', generatedAt: '2026-12-16T09:00:00.000Z', reportName: 'patrol-20261216-0900-r78-s59.md' });
    const result = checkReportAgainstSummary({ repoRoot: s.root, reportPath: s.reportPath, summaryPath: s.summaryPath });
    expect(codesOf(result)).toEqual([]);
    rmSync(s.root, { recursive: true, force: true });
  });

  test('门禁后追加一行正文 → REPORT_MUTATED_AFTER_GATE（内容改了 sha 就对不上）', () => {
    const s = scaffold({ stamp: '20261216-0900', generatedAt: '2026-12-16T09:00:00.000Z', reportName: 'patrol-20261216-0900-r78-s59.md' });
    writeFileSync(s.reportPath, `${readFileSync(s.reportPath, 'utf8')}\n补一句（门禁后写的话）。\n`, 'utf8');
    const result = checkReportAgainstSummary({ repoRoot: s.root, reportPath: s.reportPath, summaryPath: s.summaryPath });
    expect(codesOf(result)).toContain('REPORT_MUTATED_AFTER_GATE');
    rmSync(s.root, { recursive: true, force: true });
  });

  test('门禁后改名 → REPORT_PATH_MISSING + REPORT_MUTATED_AFTER_GATE（改名也算改）', () => {
    const s = scaffold({ stamp: '20261216-0900', generatedAt: '2026-12-16T09:00:00.000Z', reportName: 'patrol-20261216-0900-r78-s59.md' });
    const renamed = join(s.root, 'reports', 'patrol', 'patrol-20261216-0915-r78-s59.md');
    renameSync(s.reportPath, renamed);
    const result = checkReportAgainstSummary({ repoRoot: s.root, reportPath: renamed, summaryPath: s.summaryPath });
    const codes = codesOf(result);
    expect(codes).toContain('REPORT_PATH_MISSING');
    expect(codes).toContain('REPORT_MUTATED_AFTER_GATE');
    rmSync(s.root, { recursive: true, force: true });
  });

  test('摘要记 ok 却没记 sha → REPORT_SHA_MISSING_IN_SUMMARY（无法证明交付物未被改）', () => {
    const s = scaffold({ stamp: '20261216-0900', generatedAt: '2026-12-16T09:00:00.000Z', reportName: 'patrol-20261216-0900-r78-s59.md', withSha: false });
    const result = checkReportAgainstSummary({ repoRoot: s.root, reportPath: s.reportPath, summaryPath: s.summaryPath });
    expect(codesOf(result)).toContain('REPORT_SHA_MISSING_IN_SUMMARY');
    rmSync(s.root, { recursive: true, force: true });
  });

  test('文件名时钟戳与摘要戳不符 → REPORT_PATH_STAMP_MISMATCH（r77 的 0535→0551 就是这样被抓住的）', () => {
    const root = mkdtempSync(join(tmpdir(), 'r78stamp-'));
    mkdirSync(join(root, 'reports', 'gate-runs'), { recursive: true });
    mkdirSync(join(root, 'reports', 'patrol'), { recursive: true });
    const reportName = 'patrol-20261216-0535-r77-s58.md';
    const summaryPath = join(root, 'reports', 'gate-runs', 'gate-all-20261216-0551.json');
    const reportPath = join(root, 'reports', 'patrol', reportName);
    const summary = summaryOf('2026-12-16T05:51:16.715Z', `reports/patrol/${reportName}`);
    writeFileSync(summaryPath, JSON.stringify(summary), 'utf8');
    writeFileSync(
      reportPath,
      `# 简报\n\n${renderGateSummaryBlock(summary, 'reports/gate-runs/gate-all-20261216-0551.json')}\n`,
      'utf8',
    );
    summary.reportSync = { ...summary.reportSync!, reportSha256: sha256(reportPath), reportBytes: statSync(reportPath).size };
    writeFileSync(summaryPath, JSON.stringify(summary), 'utf8');

    const result = checkReportAgainstSummary({ repoRoot: root, reportPath, summaryPath });
    expect(codesOf(result)).toContain('REPORT_PATH_STAMP_MISMATCH');
    rmSync(root, { recursive: true, force: true });
  });

  test('不带时钟戳的命名（date-only）不判戳（避免"必须先知道门禁戳"的死结）', () => {
    const s = scaffold({ stamp: '20261216-0900', generatedAt: '2026-12-16T09:00:00.000Z', reportName: 'patrol-20261216-r78-s59.md' });
    const result = checkReportAgainstSummary({ repoRoot: s.root, reportPath: s.reportPath, summaryPath: s.summaryPath });
    expect(codesOf(result)).not.toContain('REPORT_PATH_STAMP_MISMATCH');
    rmSync(s.root, { recursive: true, force: true });
  });

  test('C3①：摘要里的绝对路径指向别的机器也不影响判定（判据是 reportPathRepo）', () => {
    const s = scaffold({ stamp: '20261216-0900', generatedAt: '2026-12-16T09:00:00.000Z', reportName: 'patrol-20261216-0900-r78-s59.md' });
    // scaffold 已把 reportPath 写成 `D:\some-other-machine\...`，reportPathRepo 才是仓库相对路径
    expect(s.summary.reportSync!.reportPath).toContain('some-other-machine');
    const result = checkReportAgainstSummary({ repoRoot: s.root, reportPath: s.reportPath, summaryPath: s.summaryPath });
    expect(codesOf(result)).toEqual([]);
    rmSync(s.root, { recursive: true, force: true });
  });

  test('C3①：repo 相对路径不一致即判 REPORT_MUTATED_AFTER_GATE（绝对路径相同也没用）', () => {
    const s = scaffold({ stamp: '20261216-0900', generatedAt: '2026-12-16T09:00:00.000Z', reportName: 'patrol-20261216-0900-r78-s59.md' });
    const tampered: GateSummary = {
      ...s.summary,
      reportSync: {
        ...s.summary.reportSync!,
        reportPath: s.reportPath, // 绝对路径"看起来正确"
        reportPathRepo: 'reports/patrol/patrol-20261216-0900-renamed.md', // 相对路径才是判据
      },
    };
    writeFileSync(s.summaryPath, `${JSON.stringify(tampered, null, 2)}\n`, 'utf8');
    const result = checkReportAgainstSummary({ repoRoot: s.root, reportPath: s.reportPath, summaryPath: s.summaryPath });
    expect(codesOf(result)).toContain('REPORT_MUTATED_AFTER_GATE');
    rmSync(s.root, { recursive: true, force: true });
  });
});
