/**
 * 收口门禁证据判定（gateClosureCheck）纯函数单测
 *
 * 不依赖 git 与网络：所有事实快照（HEAD / 工作区 / 祖先关系 / diff 路径 / 远端读数）由用例注入。
 * 每条反证都断言稳定 reason code，保证判据在出错时一定会红。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, test } from 'bun:test';

import {
  classifyClosurePath,
  evaluateClosureSummary,
  type ClosureFacts,
  type ClosureReasonCode,
} from '../../scripts/ci/gateClosureCheck';
import { computeTotals, validateGateSummary, type GateSummary } from '../../scripts/ci/gateSummary';

const HEAD_A = 'a'.repeat(40);
const HEAD_B = 'b'.repeat(40);

function baseSummary(overrides: Partial<GateSummary> = {}): GateSummary {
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

function baseFacts(overrides: Partial<ClosureFacts> = {}): ClosureFacts {
  return {
    currentHead: HEAD_A,
    worktreePorcelain: '',
    headExists: true,
    headIsAncestor: true,
    diffPaths: [
      'docs/ops/closure-evidence-20261223.md',
      'reports/ci/closure-selftest-20261223.json',
    ],
    remotes: { origin: HEAD_A, mirror: HEAD_A },
    ...overrides,
  };
}

function codesOf(verdict: ReturnType<typeof evaluateClosureSummary>): ClosureReasonCode[] {
  return verdict.issues.map((issue) => issue.code);
}

describe('记账路径分类（判据 4）', () => {
  test('reports/**、docs/** 放行', () => {
    expect(classifyClosurePath('reports/ci/x.json').allowed).toBe(true);
    expect(classifyClosurePath('docs/ops/y.md').allowed).toBe(true);
  });

  test('源码/脚本/测试/部署路径判红并带标签', () => {
    const forbidden = [
      ['src/bff/routes/x.ts', 'src/'],
      ['web/src/pages/admin/Index.tsx', 'web/'],
      ['services-java/monolith/Application.java', 'services-java/'],
      ['services-python/api/main.py', 'services-python/'],
      ['scripts/ci/gateAll.ts', 'scripts/'],
      ['tests/unit/x.test.ts', 'tests/'],
      ['deploy/nginx.conf', 'deploy/'],
    ] as const;
    for (const [path, label] of forbidden) {
      const result = classifyClosurePath(path);
      expect(result.allowed).toBe(false);
      expect(result.forbiddenLabel).toBe(label);
    }
  });

  test('包清单 / 配置文件 / pom.xml 判红', () => {
    expect(classifyClosurePath('package.json').forbiddenLabel).toBe('package.json');
    expect(classifyClosurePath('eslint.config.mjs').forbiddenLabel).toBe('*.config.*');
    expect(classifyClosurePath('services-java/pom.xml').forbiddenLabel).toBe('pom.xml');
  });

  test('记账路径之外的未登记路径归为 outside-accounting-paths', () => {
    const result = classifyClosurePath('README.md');
    expect(result.allowed).toBe(false);
    expect(result.forbiddenLabel).toBe('outside-accounting-paths');
  });
});

describe('收口档：判据逐条证伪', () => {
  test('正样本：仅记账路径改动 + 干净树 + head 祖先 + 三方一致 → GREEN', () => {
    const verdict = evaluateClosureSummary(baseSummary(), baseFacts(), {
      tier: 'closure',
      noRemote: true,
    });
    expect(verdict.ok).toBe(true);
    expect(verdict.issues).toEqual([]);
  });

  test('判据 1：摘要 ok=false → CLOSURE_SUMMARY_NOT_OK', () => {
    const verdict = evaluateClosureSummary(
      baseSummary({ ok: false, failed: ['gate-1'] }),
      baseFacts(),
      { tier: 'closure', noRemote: true },
    );
    expect(codesOf(verdict)).toContain('CLOSURE_SUMMARY_NOT_OK');
    expect(verdict.ok).toBe(false);
  });

  test('判据 1：reportSync.status≠ok → CLOSURE_REPORT_SYNC_NOT_OK', () => {
    const verdict = evaluateClosureSummary(
      baseSummary({ reportSync: { reportPath: 'reports/patrol/x.md', status: 'fail' } }),
      baseFacts(),
      { tier: 'closure', noRemote: true },
    );
    expect(codesOf(verdict)).toContain('CLOSURE_REPORT_SYNC_NOT_OK');
  });

  test('判据 2：摘要 dirty=true 无豁免 → CLOSURE_DIRTY_TREE', () => {
    const verdict = evaluateClosureSummary(baseSummary({ dirty: true }), baseFacts(), {
      tier: 'closure',
      noRemote: true,
    });
    expect(codesOf(verdict)).toContain('CLOSURE_DIRTY_TREE');
  });

  test('判据 2：摘要携带 dirtyWaiver=true → CLOSURE_WAIVER_PRESENT（收口档拒绝任何豁免）', () => {
    const verdict = evaluateClosureSummary(
      baseSummary({ dirty: true, dirtyWaiver: true }),
      baseFacts(),
      { tier: 'closure', noRemote: true },
    );
    expect(codesOf(verdict)).toContain('CLOSURE_WAIVER_PRESENT');
  });

  test('判据 3：head 格式非法 → CLOSURE_HEAD_FORMAT', () => {
    const verdict = evaluateClosureSummary(baseSummary({ head: 'not-a-sha' }), baseFacts(), {
      tier: 'closure',
      noRemote: true,
    });
    expect(codesOf(verdict)).toContain('CLOSURE_HEAD_FORMAT');
  });

  test('判据 3：head 不存在 → CLOSURE_HEAD_MISSING', () => {
    const verdict = evaluateClosureSummary(
      baseSummary({ head: HEAD_B }),
      baseFacts({ headExists: false }),
      { tier: 'closure', noRemote: true },
    );
    expect(codesOf(verdict)).toContain('CLOSURE_HEAD_MISSING');
  });

  test('判据 3：head 非祖先 → CLOSURE_HEAD_NOT_ANCESTOR', () => {
    const verdict = evaluateClosureSummary(
      baseSummary({ head: HEAD_B }),
      baseFacts({ headExists: true, headIsAncestor: false }),
      { tier: 'closure', noRemote: true },
    );
    expect(codesOf(verdict)).toContain('CLOSURE_HEAD_NOT_ANCESTOR');
  });

  test('判据 4：head..HEAD 改到 web/ 下 → CLOSURE_FORBIDDEN_PATH', () => {
    const verdict = evaluateClosureSummary(
      baseSummary(),
      baseFacts({ diffPaths: ['web/src/pages/admin/Index.tsx', 'docs/ops/ok.md'] }),
      { tier: 'closure', noRemote: true },
    );
    expect(codesOf(verdict)).toContain('CLOSURE_FORBIDDEN_PATH');
  });

  test('判据 5：远端读数与本地不等 → CLOSURE_REMOTE_MISMATCH', () => {
    const verdict = evaluateClosureSummary(
      baseSummary(),
      baseFacts({ remotes: { origin: HEAD_B, mirror: HEAD_A } }),
      { tier: 'closure', noRemote: false },
    );
    expect(codesOf(verdict)).toContain('CLOSURE_REMOTE_MISMATCH');
  });

  test('判据 5：远端读不到 → CLOSURE_REMOTE_UNREADABLE', () => {
    const verdict = evaluateClosureSummary(
      baseSummary(),
      baseFacts({ remotes: { origin: null, mirror: HEAD_A } }),
      { tier: 'closure', noRemote: false },
    );
    expect(codesOf(verdict)).toContain('CLOSURE_REMOTE_UNREADABLE');
  });

  test('判据 5：--no-remote 时该条记 skipped，不算绿也不算红', () => {
    const verdict = evaluateClosureSummary(
      baseSummary(),
      baseFacts({ remotes: { origin: HEAD_B, mirror: HEAD_B } }),
      { tier: 'closure', noRemote: true },
    );
    expect(verdict.skipped.join(' ')).toContain('remote-sync');
    expect(codesOf(verdict)).not.toContain('CLOSURE_REMOTE_MISMATCH');
  });

  test('判据 6：当前工作区脏 → CLOSURE_DIRTY_WORKTREE', () => {
    const verdict = evaluateClosureSummary(
      baseSummary(),
      baseFacts({ worktreePorcelain: 'M src/bff/routes/x.ts' }),
      { tier: 'closure', noRemote: true },
    );
    expect(codesOf(verdict)).toContain('CLOSURE_DIRTY_WORKTREE');
  });
});

describe('dev 中间态档', () => {
  test('允许 dirty：exit 0，但明确不可作为收口证据', () => {
    const verdict = evaluateClosureSummary(
      baseSummary({ dirty: true }),
      baseFacts(),
      { tier: 'dev', noRemote: true },
    );
    expect(verdict.ok).toBe(true);
    expect(verdict.intermediateOnly).toBe(true);
    expect(codesOf(verdict)).toContain('CLOSURE_DIRTY_TREE');
  });
});

describe('摘要自洽校验（dirtyWaiver）', () => {
  test('脏树无豁免 → SUMMARY_DIRTY_WAIVER_INCONSISTENT', () => {
    const result = validateGateSummary(baseSummary({ dirty: true }));
    expect(result.ok).toBe(false);
    expect(result.problems.map((p) => p.code)).toContain('SUMMARY_DIRTY_WAIVER_INCONSISTENT');
  });

  test('脏树带豁免 → 自洽，不抛该问题码', () => {
    const result = validateGateSummary(baseSummary({ dirty: true, dirtyWaiver: true }));
    expect(result.problems.map((p) => p.code)).not.toContain('SUMMARY_DIRTY_WAIVER_INCONSISTENT');
  });

  test('干净树无豁免 → 自洽', () => {
    const result = validateGateSummary(baseSummary());
    expect(result.ok).toBe(true);
  });
});
