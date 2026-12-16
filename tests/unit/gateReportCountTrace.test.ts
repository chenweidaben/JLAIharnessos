/**
 * r77 / S58-C3：简报正文"带单位数字"必须可回溯到事实集（且正确引用不罚）
 *
 * 覆盖四类：耗时、文件数、用例数、条数/次数；外加时刻（`HH:MMZ` / `HH:MM CST`）。
 * 正向对照（值确实取自摘要/基线/看门狗/自声明定稿时间）必须 PASS —— 不许把"引用"罚成"手抄"。
 */
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  checkReportAgainstSummary,
  collectFacts,
  extractCountClaims,
} from '../../scripts/ci/gateSummaryReportCheck';
import { computeTotals, renderGateSummaryBlock, type GateSummary } from '../../scripts/ci/gateSummary';

const HEAD = 'a'.repeat(40);

function buildSummary(durationMs = 529286.0893, generatedAt = '2026-12-16T04:49:00.606Z'): GateSummary {
  const steps = [
    { id: 'typecheck-root', kind: 'toolchain' as const, name: '根 tsc', run: 'tsc', exitCode: 0, durationMs: 1.5, status: 'pass' as const, inReport: true },
    { id: 'gate-1', kind: 'gate' as const, name: '门禁一', run: 'x', exitCode: 0, durationMs: 2.5, status: 'pass' as const, inReport: true },
  ];
  const totals = computeTotals(steps);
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
    totals: { ...totals, durationMs },
    stepCounts: { planned: 3, inReport: 2, selfReferential: 1, gates: 1, blocked: 0 },
    reportSync: { reportPath: 'reports/patrol/p.md', status: 'ok' },
  };
}

function harness(outsideBody: string, opts: { durationMs?: number; extraFacts?: Record<string, unknown> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'counttrace-'));
  try {
    const summaryPath = join(dir, 'gate-all-20261216-0449.json');
    const reportPath = join(dir, 'patrol-20261216-0449.md');
    const summary = buildSummary(opts.durationMs);
    // r78/S59-C2：记真实路径 + 简报字节 sha256（否则会先红在 REPORT_PATH_MISSING / REPORT_SHA_MISSING_IN_SUMMARY）
    summary.reportSync = { reportPath, status: 'ok' };
    writeFileSync(join(dir, 'facts.json'), JSON.stringify(opts.extraFacts ?? {}, null, 2), 'utf8');
    const block = renderGateSummaryBlock(summary, 'gate-all-20261216-0449.json');
    writeFileSync(reportPath, `${outsideBody}\n\n${block}\n`, 'utf8');
    const bytes = readFileSync(reportPath);
    summary.reportSync = {
      ...summary.reportSync,
      reportSha256: createHash('sha256').update(bytes).digest('hex'),
      reportBytes: bytes.byteLength,
    };
    writeFileSync(summaryPath, JSON.stringify(summary, null, 2), 'utf8');
    const result = checkReportAgainstSummary({
      reportPath,
      summaryPath,
      repoRoot: dir,
      factPaths: [join(dir, 'facts.json')],
    });
    return { codes: result.problems.map((p) => p.code), problems: result.problems, facts: result.facts };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('extractCountClaims：只抓带单位的数字', () => {
  test('耗时/文件/用例/条数/时刻全被抓到', () => {
    const claims = extractCountClaims('门禁 529.3s 结束；改了 14 个文件；跑 18420 个用例；3 条 blocked；04:49Z 起跑；13:00 CST 定稿。');
    expect(claims.filter((c) => c.unit === '耗时(秒)').map((c) => c.values[0])).toEqual(['529.3']);
    expect(claims.filter((c) => c.unit === '文件数').map((c) => c.values[0])).toEqual(['14']);
    expect(claims.filter((c) => c.unit === '用例数').map((c) => c.values[0])).toEqual(['18420']);
    expect(claims.filter((c) => c.unit === '条数').map((c) => c.values[0])).toEqual(['3']);
    expect(claims.filter((c) => c.kind === 'time').map((c) => c.values[0])).toEqual(['04:49', '13:00']);
  });

  test('门禁编号「第 14 条」不当条数（避免误红）', () => {
    const claims = extractCountClaims('第 14 条环境隔离前置断言、第 3 项证据均成立。');
    expect(claims.filter((c) => c.unit === '条数')).toHaveLength(0);
  });

  test('裸数字（年份/seq/sha）不进主张集', () => {
    const claims = extractCountClaims('2026-12-16 提交，seq=3703，head 29a12698。');
    expect(claims).toHaveLength(0);
  });
});

describe('collectFacts：可回溯池的构成', () => {
  test('durationMs 能派生 529.3s 与整秒/分钟', () => {
    const book = collectFacts([], [529286.0893]);
    expect(book.numbers.has('529.3')).toBe(true);
    expect(book.numbers.has('529')).toBe(true);
    expect(book.numbers.has('8.8')).toBe(true);
  });

  test('generatedAt 同时进 UTC/CST 池（04:49Z 与 12:49 CST）', () => {
    const book = collectFacts(['2026-12-16T04:49:00.606Z']);
    expect(book.utcTimes.has('04:49')).toBe(true);
    expect(book.cstTimes.has('12:49')).toBe(true);
  });

  test('超过 50 项的数组不收（bulk seq 清单不许把判定池泡软）', () => {
    const book = collectFacts([{ breakSeqs: Array.from({ length: 300 }, (_, i) => i + 4), maxSeq: 3703 }]);
    expect(book.numbers.has('3703')).toBe(true);
    expect(book.numbers.has('4')).toBe(false);
    expect(book.numbers.has('300')).toBe(false);
  });
});

describe('正文计数必须可回溯（找不到即红）', () => {
  test('手写「14 个文件」「18420 个用例」「3 条 blocked」→ REPORT_COUNT_UNTRACEABLE', () => {
    const r = harness('# 简报\n\n改了 14 个文件，跑 18420 个用例，3 条 blocked。');
    expect(r.codes).toContain('REPORT_COUNT_UNTRACEABLE');
  });

  test('耗时与摘要 durationMs 一致 → 不红（正向对照）', () => {
    const r = harness('# 简报\n\n门禁 529.3s 结束。');
    expect(r.codes).toEqual([]);
    expect(r.facts.claimsChecked).toBe(1);
  });

  test('耗时写错（摘要 529.3s 写成 541.8s）→ 红', () => {
    expect(harness('# 简报\n\n门禁 541.8s 结束。').codes).toContain('REPORT_COUNT_UNTRACEABLE');
  });

  test('条数取摘要 totals.blocked 同值 → 不红', () => {
    expect(harness('# 简报\n\n本轮 0 条 blocked。').codes).toEqual([]);
  });

  test('外部读数（如 pytest 用例数）经 --facts 证据文件登记后不红', () => {
    const r = harness('# 简报\n\npytest 46 个用例通过。', { extraFacts: { pytest: { passed: 46 } } });
    expect(r.codes).toEqual([]);
  });

  test('同样的外部读数不经 --facts 登记 → 红（不许凭空引用）', () => {
    expect(harness('# 简报\n\npytest 46 个用例通过。').codes).toContain('REPORT_COUNT_UNTRACEABLE');
  });
});

describe('时刻必须可回溯', () => {
  test('04:49Z 取自摘要 generatedAt → 不红（r76 标题那种写法可保留）', () => {
    expect(harness('# 简报\n\n门禁 2026-12-16T04:49Z 起跑，529.3s 结束。').codes).toEqual([]);
  });

  test('04:50Z 与摘要不符 → REPORT_TIME_UNTRACEABLE', () => {
    expect(harness('# 简报\n\n门禁 04:50Z 起跑。').codes).toContain('REPORT_TIME_UNTRACEABLE');
  });

  test('CST 时刻经自声明「定稿时间：<ISO>」后可回溯 → 不红', () => {
    const body = '# 简报\n\n定稿时间：`2026-12-16T13:00:00+08:00`\n\n11:55 CST 起草，13:00 CST 定稿。';
    // 11:55 CST 无来源 → 仍红；只声明了 13:00
    const r = harness(body);
    expect(r.codes).toContain('REPORT_TIME_UNTRACEABLE');
    expect(r.problems.filter((p) => p.code === 'REPORT_TIME_UNTRACEABLE').map((p) => p.message).join('')).toContain('11:55');
  });

  test('声明了定稿时间且正文只引用该时刻 → 不红', () => {
    const body = '# 简报\n\n定稿时间：`2026-12-16T13:00:00+08:00`\n\n13:00 CST 定稿（起跑见摘要 04:49Z）。';
    expect(harness(body).codes).toEqual([]);
  });

  test('UTC 与 CST 池不串用：13:00Z 不能用 13:00 CST 的声明顶替', () => {
    const body = '# 简报\n\n定稿时间：`2026-12-16T13:00:00+08:00`\n\n13:00Z 起跑。';
    expect(harness(body).codes).toContain('REPORT_TIME_UNTRACEABLE');
  });
});
