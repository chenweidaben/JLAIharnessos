/**
 * r72 / S53-C3：第 15 条门禁（PG 客户端身份前置断言）的用例
 *
 * 守四件事：
 *  1) 真仓五目录扫面必绿（`.github/workflows` / `deploy` / `scripts` / `docs` / `tests`），
 *     且扫面量不低于下限（防"零违规"伪绿）；
 *  2) 反证：在 docs 下植一条缺 `-U` 的 psql 命令，必须判红并点名文件与行；
 *  3) 扫面根缺失必须判红（路径改名不得静默变空扫）；
 *  4) 扫面量低于下限必须判红（不许把空扫读成"没有违规"）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  GATE_MIN_FILES,
  GATE_SCAN_DIRS,
  evaluateGateScan,
} from '../../scripts/ci/pgClientTarget';

const REPO_ROOT = join(import.meta.dir, '..', '..');

/** 造一棵"结构齐全"的最小仓库树：五个目录都在，各放一个无关文件 */
function makeFakeRepo(): string {
  const root = mkdtempSync(join(tmpdir(), 'pg-gate-'));
  for (const entry of GATE_SCAN_DIRS) {
    const abs = join(root, entry.dir);
    mkdirSync(abs, { recursive: true });
    writeFileSync(join(abs, 'README.md'), '# 占位\n', 'utf8');
  }
  return root;
}

describe('第 15 条门禁：真仓扫面', () => {
  it('真仓五目录零违规且扫面量达标（GATE_MIN_FILES 防伪绿）', () => {
    const result = evaluateGateScan(REPO_ROOT);
    expect(result.problems).toEqual([]);
    expect(result.violations).toEqual([]);
    expect(result.filesScanned).toBeGreaterThanOrEqual(GATE_MIN_FILES);
    expect(result.ok).toBe(true);
    expect(result.roots.map((r) => r.label)).toEqual(GATE_SCAN_DIRS.map((e) => e.label));
    // 反例夹具只在登记过的清单里放过，且必须是"数据不是命令"
    expect(result.exemptedFixtures.length).toBeGreaterThan(0);
    for (const fixture of result.exemptedFixtures) {
      expect(fixture.file.startsWith('tests/unit/pgClientTarget.test.ts')).toBe(true);
    }
  });
});

describe('第 15 条门禁：反证与防伪绿', () => {
  it('反证：植一条缺 -U 的 psql 命令 → 必红并点名文件行号', () => {
    const root = makeFakeRepo();
    try {
      writeFileSync(
        join(root, 'docs', 'probe.md'),
        '# 探针\n\npsql -h 127.0.0.1 -p 5433 -d jlmedaios -c "select 1"\n',
        'utf8',
      );
      const result = evaluateGateScan(root, 1);
      expect(result.violations).toHaveLength(1);
      expect(result.violations[0].file).toBe('docs/probe.md');
      expect(result.violations[0].line).toBe(3);
      expect(result.violations[0].reason).toContain('回落 OS 用户名');
      expect(result.ok).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('带上 -U 的同一条命令不判违规（只在"缺身份"时红，不误伤正确写法）', () => {
    const root = makeFakeRepo();
    try {
      writeFileSync(
        join(root, 'docs', 'ok.md'),
        '# 正确口径\n\npsql -U postgres -h 127.0.0.1 -p 5433 -d jlmedaios -c "select 1"\n',
        'utf8',
      );
      const result = evaluateGateScan(root, 1);
      expect(result.violations).toEqual([]);
      expect(result.ok).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('扫面根缺失 → 判红（路径改名不许静默空扫）', () => {
    const root = makeFakeRepo();
    try {
      rmSync(join(root, 'deploy'), { recursive: true, force: true });
      const result = evaluateGateScan(root, 1);
      expect(result.ok).toBe(false);
      expect(result.problems.join('\n')).toContain('扫面根缺失：deploy');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('扫面量低于下限 → 判红（空扫不许被读成"没有违规"）', () => {
    const root = makeFakeRepo();
    try {
      const result = evaluateGateScan(root, GATE_MIN_FILES);
      expect(result.ok).toBe(false);
      expect(result.problems.join('\n')).toContain('扫面量不足');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
