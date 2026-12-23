/**
 * r81/S62 第 7 批：简报正文「禁写 token」的机器约束（正负单测 + 白名单反证）
 *
 * 起因：第 6 批 `gate-all-20261223-0513.json` 的唯一红因，是简报正文里写了 `2/24 分片`
 * 被年报校验器当成「24 分钟」耗时主张（报错语义错位：真正原因是"手写了过程读数"，报的却是"耗时不可回溯"）。
 * 结论很硬：**教训只写进文档，换个模型/换个人照样踩**。所以把它做成可判定的规则：
 *   ① 正文（gate-summary 区块之外）出现 `N/M 分片`、`计划=N`/`入表=N`（含 planned/inReport）→ 报 `REPORT_PROSE_FORBIDDEN_TOKEN`；
 *   ② `steps=N` 与 `N 步` 仍由既有 `REPORT_STEP_COUNT_HARDCODED` 管（同一处不重复报两条）；
 *   ③ 已判红的 token 先遮蔽再算「带单位数字主张」，避免同处报两条互相矛盾的问题；
 *   ④ 豁免只能是「sha 冻结基线」：登记 + sha 一致才豁免；文件被改写 → 豁免失效并判红；生效日当批及以后一律不得登记。
 *
 * 本文件就是「负向必红、正向必绿、白名单不许洗稿」这三条的自证。
 */
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ALL_PROBLEM_CODES,
  GATE_REPORT_PROBLEM_CODES,
  PROSE_BASELINE_PATH,
  PROSE_RULE_EFFECTIVE_FROM,
  PROSE_TOKEN_RULES,
  buildProseBaseline,
  checkReportAgainstSummary,
  extractProseTokenViolations,
  loadProseBaseline,
  maskProseTokenViolations,
  proseRulesApplyTo,
  sweepProseRules,
  type ProseBaseline,
} from '../../scripts/ci/gateSummaryReportCheck';
import { computeTotals, renderGateSummaryBlock, type GateSummary } from '../../scripts/ci/gateSummary';

const HEAD = 'a'.repeat(40);

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** 造一个最小合规摘要 + 简报（区块逐字渲染，正文由调用方给） */
function harness(outsideBody: string, reportName = 'patrol-20261223-0600.md'): { code: string[] } {
  const dir = mkdtempSync(join(tmpdir(), 'prose-'));
  try {
    const summaryPath = join(dir, 'gate-all-20261223-0600.json');
    const reportPath = join(dir, reportName);
    const steps = [
      { id: 'typecheck-root', kind: 'toolchain' as const, name: '根 tsc', run: 'tsc', exitCode: 0, durationMs: 1, status: 'pass' as const, inReport: true },
      { id: 'gate-1', kind: 'gate' as const, name: '门禁一', run: 'x', exitCode: 0, durationMs: 1, status: 'pass' as const, inReport: true },
    ];
    const summary: GateSummary = {
      schemaVersion: 'gate-all/v1',
      generatedAt: '2026-12-23T06:00:00.000Z',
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
      reportSync: { reportPath, status: 'ok' },
    };
    const block = renderGateSummaryBlock(summary, 'gate-all-20261223-0600.json');
    writeFileSync(reportPath, `${outsideBody}\n\n${block}\n`, 'utf8');
    const bytes = readFileSync(reportPath);
    summary.reportSync = {
      reportPath,
      status: 'ok',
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

describe('规则登记（防止新码漏登记导致下游按 code 过滤时静默漏检）', () => {
  test('REPORT_PROSE_FORBIDDEN_TOKEN 同时进了 GATE_REPORT_PROBLEM_CODES 与 ALL_PROBLEM_CODES', () => {
    expect(GATE_REPORT_PROBLEM_CODES).toContain('REPORT_PROSE_FORBIDDEN_TOKEN');
    expect(ALL_PROBLEM_CODES).toContain('REPORT_PROSE_FORBIDDEN_TOKEN');
  });

  test('规则表覆盖「分片分数」与「计划/入表硬写」两类形态', () => {
    expect(PROSE_TOKEN_RULES.map((r) => r.id).sort()).toEqual(['SHARD_FRACTION', 'STEP_TABLE_HARDCODE']);
  });
});

describe('负向：正文写过程读数 → 必红', () => {
  test('`2/24 分片` → REPORT_PROSE_FORBIDDEN_TOKEN（且不再被误报成耗时不可回溯）', () => {
    const codes = harness('# 简报\n\n单元测试按 2/24 分片跑完。').code;
    expect(codes).toContain('REPORT_PROSE_FORBIDDEN_TOKEN');
    // 遮蔽生效：同一处不再额外报「耗时不可回溯」这类语义错位的码
    expect(codes).not.toContain('REPORT_COUNT_UNTRACEABLE');
  });

  test('`计划=35` / `入表：34` → REPORT_PROSE_FORBIDDEN_TOKEN', () => {
    expect(harness('# 简报\n\n计划=35、入表：34。').code).toContain('REPORT_PROSE_FORBIDDEN_TOKEN');
  });

  test('英文 `planned=35` 与 `inReport:34` 同样判红', () => {
    expect(harness('# 简报\n\nplanned=35, inReport:34.').code).toContain('REPORT_PROSE_FORBIDDEN_TOKEN');
  });

  test('`steps=34` 仍归既有 REPORT_STEP_COUNT_HARDCODED 管（不同处重复报新码）', () => {
    const codes = harness('# 简报\n\n摘要里 steps=34。').code;
    expect(codes).toContain('REPORT_STEP_COUNT_HARDCODED');
    expect(codes).not.toContain('REPORT_PROSE_FORBIDDEN_TOKEN');
  });
});

describe('正向：合规写法 → 必绿（不许把规则做成"写啥都红"）', () => {
  test('「分片进度逐值见摘要 JSON」+「计划/入表步数见区块首行」→ 零问题', () => {
    const body = [
      '# 简报',
      '',
      '单元测试分片进度各批逐值见摘要 JSON，此处不复述。',
      '计划/入表步数见下方区块首行（三个数都在那里）。',
    ].join('\n');
    expect(harness(body).code).toEqual([]);
  });

  test('纯函数层：合规文本抽不出任何禁写 token', () => {
    expect(extractProseTokenViolations('分片进度见摘要；计划与入表步数见区块口径行。')).toHaveLength(0);
  });

  test('遮蔽函数：命中片段被替换后，不会再被下游数字主张规则二次命中', () => {
    const masked = maskProseTokenViolations('按 2/24 分片跑完，计划=35。');
    expect(masked).not.toContain('2/24');
    expect(masked).not.toContain('计划=35');
  });
});

describe('白名单只能「sha 冻结」，不许拿基线洗稿', () => {
  function tempRepo(reportName: string, body: string): { repoRoot: string; cleanup: () => void } {
    const repoRoot = mkdtempSync(join(tmpdir(), 'prose-baseline-'));
    mkdirSync(join(repoRoot, 'reports', 'patrol'), { recursive: true });
    mkdirSync(join(repoRoot, 'reports', 'ci'), { recursive: true });
    writeFileSync(join(repoRoot, 'reports', 'patrol', reportName), body, 'utf8');
    return { repoRoot, cleanup: () => rmSync(repoRoot, { recursive: true, force: true }) };
  }

  test('生效日之后的简报无条件受约束（登记进基线也照样判红，且基线被认定非法）', () => {
    const { repoRoot, cleanup } = tempRepo('patrol-20261223-0600.md', '按 3/24 分片跑完。\n');
    try {
      const baseline: ProseBaseline = {
        effectiveFrom: PROSE_RULE_EFFECTIVE_FROM,
        note: 'test',
        entries: [
          {
            report: 'patrol-20261223-0600.md',
            sha256: sha256('按 3/24 分片跑完。\n'),
            violations: [{ ruleId: 'SHARD_FRACTION', count: 1 }],
          },
        ],
      };
      writeFileSync(join(repoRoot, PROSE_BASELINE_PATH), JSON.stringify(baseline), 'utf8');
      const scope = proseRulesApplyTo('reports/patrol/patrol-20261223-0600.md', { repoRoot });
      expect(scope.apply).toBe(true);
      const sweep = sweepProseRules({ repoRoot });
      expect(sweep.entries.find((e) => e.report === 'patrol-20261223-0600.md')?.ok).toBe(false);
      expect(sweep.integrity.join('\n')).toContain('生效日之后');
    } finally {
      cleanup();
    }
  });

  test('历史简报：登记 + sha 一致 → 豁免（并如实记账）', () => {
    const body = '按 3/24 分片跑完。\n';
    const { repoRoot, cleanup } = tempRepo('patrol-20261222-r81-s62-c7.md', body);
    try {
      const baseline: ProseBaseline = {
        effectiveFrom: PROSE_RULE_EFFECTIVE_FROM,
        note: 'test',
        entries: [
          {
            report: 'patrol-20261222-r81-s62-c7.md',
            sha256: sha256(body),
            violations: [{ ruleId: 'SHARD_FRACTION', count: 1 }],
          },
        ],
      };
      writeFileSync(join(repoRoot, PROSE_BASELINE_PATH), JSON.stringify(baseline), 'utf8');
      const scope = proseRulesApplyTo('reports/patrol/patrol-20261222-r81-s62-c7.md', { repoRoot });
      expect(scope.apply).toBe(false);
      expect(scope.reason).toContain('sha 冻结豁免');
      const sweep = sweepProseRules({ repoRoot });
      expect(sweep.entries[0]?.ok).toBe(true);
      expect(sweep.integrity).toHaveLength(0);
    } finally {
      cleanup();
    }
  });

  test('历史简报被改写（sha 失配）→ 豁免失效并判红，基线同时报失配', () => {
    const frozen = '按 3/24 分片跑完。\n';
    const { repoRoot, cleanup } = tempRepo('patrol-20261222-r81-s62-c7.md', frozen);
    try {
      const baseline: ProseBaseline = {
        effectiveFrom: PROSE_RULE_EFFECTIVE_FROM,
        note: 'test',
        entries: [
          {
            report: 'patrol-20261222-r81-s62-c7.md',
            sha256: sha256(frozen),
            violations: [{ ruleId: 'SHARD_FRACTION', count: 1 }],
          },
        ],
      };
      writeFileSync(join(repoRoot, PROSE_BASELINE_PATH), JSON.stringify(baseline), 'utf8');
      // 放水手法：改写被锁定的历史简报，把新违规藏在"已豁免"的壳里
      writeFileSync(join(repoRoot, 'reports', 'patrol', 'patrol-20261222-r81-s62-c7.md'), '按 5/24 分片跑完，计划=35。\n', 'utf8');
      const scope = proseRulesApplyTo('reports/patrol/patrol-20261222-r81-s62-c7.md', { repoRoot });
      expect(scope.apply).toBe(true);
      expect(scope.reason).toContain('sha256 与磁盘不一致');
      const sweep = sweepProseRules({ repoRoot });
      expect(sweep.entries[0]?.ok).toBe(false);
      expect(sweep.integrity.join('\n')).toContain('sha256 失配');
    } finally {
      cleanup();
    }
  });

  test('基线写入器拒收生效日当批及以后的违规简报（不许自我加白）', () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'prose-build-'));
    try {
      mkdirSync(join(repoRoot, 'reports', 'patrol'), { recursive: true });
      writeFileSync(join(repoRoot, 'reports', 'patrol', 'patrol-20261222-old.md'), '按 2/24 分片跑完。\n', 'utf8');
      writeFileSync(join(repoRoot, 'reports', 'patrol', 'patrol-20261223-new.md'), '按 2/24 分片跑完。\n', 'utf8');
      writeFileSync(join(repoRoot, 'reports', 'patrol', 'patrol-20261222-clean.md'), '分片进度见摘要。\n', 'utf8');
      const { baseline, rejected } = buildProseBaseline(repoRoot);
      expect(baseline.entries.map((e) => e.report)).toEqual(['patrol-20261222-old.md']);
      expect(rejected.join('\n')).toContain('patrol-20261223-new.md');
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });
});

describe('现网棘轮：仓库里所有简报在新增规则下必须全绿，且基线不得登记新批次', () => {
  test('sweepProseRules(真实仓库) → 零违规、零完整性错误', () => {
    const sweep = sweepProseRules();
    expect(sweep.baselineMissing).toBe(false);
    expect(sweep.integrity).toHaveLength(0);
    const bad = sweep.entries.filter((e) => !e.ok).map((e) => `${e.report}：${e.violations.map((v) => v.ruleId).join(',')}`);
    expect(bad).toEqual([]);
    expect(sweep.entries.length).toBeGreaterThan(0);
  });

  test('基线文件在仓里且生效日与常量一致（口径单一来源）', () => {
    const loaded = loadProseBaseline(join(import.meta.dir, '..', '..'));
    expect(loaded.missing).toBe(false);
    expect(loaded.baseline.effectiveFrom).toBe(PROSE_RULE_EFFECTIVE_FROM);
    expect(existsSync(loaded.path)).toBe(true);
  });
});
