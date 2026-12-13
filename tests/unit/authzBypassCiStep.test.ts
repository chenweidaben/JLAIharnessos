/**
 * S19-C1 CI 结构棘轮：权限旁路扫描必须是「前置 step」
 *
 * 断言（任何一条不满足即失败）：
 *  1) `.github/workflows/ci.yml` 里恰好一个 step 执行 `scripts/ci/authz-bypass-scan.ts`；
 *  2) 该 step 出现在 `bun run test:unit` **之前**（前移而非事后）；
 *  3) 该 step 块内不得出现 `continue-on-error` / `if:` / `|| true`（失败即中止，绝不 skip）；
 *  4) 该 step 名称必须明确写出「权限旁路扫描」与「错误不被吞」的口径。
 *
 * 规则与白名单本身不在这里重复断言——它们与脚本同源（`scripts/ci/authzBypassPolicy.ts`），
 * 由 `rolePolicyNoBypass.test.ts` 与 CI step 共同消费同一份定义。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'bun:test';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const CI_YML = readFileSync(join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');
const SCAN_CMD = 'scripts/ci/authz-bypass-scan.ts';
const UNIT_CMD = 'bun run test:unit';

/** 取包含目标命令的 step 块（从 `- name:` 起，到下一个 `- name:` 或作业边界止） */
function stepBlockContaining(command: string): string | null {
  const lines = CI_YML.split('\n');
  const idx = lines.findIndex((l) => l.includes(command));
  if (idx < 0) return null;
  let start = idx;
  while (start > 0 && !/^\s*-\s+name:/.test(lines[start])) start -= 1;
  let end = idx + 1;
  while (end < lines.length && !/^\s*-\s+(name:|uses:)/.test(lines[end]) && !/^\s{0,4}\w[\w-]*:\s*$/.test(lines[end])) end += 1;
  return lines.slice(start, end).join('\n');
}

describe('CI 结构棘轮：权限旁路扫描前移为前置 step', () => {
  it('恰好一个 step 执行 authz-bypass-scan，且命名为「权限旁路扫描」', () => {
    const occurrences = CI_YML.match(new RegExp(SCAN_CMD.replace(/[.]/g, '\\.'), 'g')) ?? [];
    expect(occurrences.length).toBe(1);
    const block = stepBlockContaining(SCAN_CMD);
    expect(block).not.toBeNull();
    expect(block ?? '').toContain('权限旁路扫描');
    expect(block ?? '').toContain('bun run');
  });

  it('扫描 step 位于单元测试之前（前移而非事后补跑）', () => {
    const scanIdx = CI_YML.indexOf(SCAN_CMD);
    const unitIdx = CI_YML.indexOf(UNIT_CMD);
    expect(scanIdx).toBeGreaterThan(-1);
    expect(unitIdx).toBeGreaterThan(-1);
    expect(scanIdx).toBeLessThan(unitIdx);
  });

  it('扫描 step 不得被吞错：无 continue-on-error / 无 if: / 无 || true', () => {
    const block = stepBlockContaining(SCAN_CMD) ?? '';
    expect(block).not.toContain('continue-on-error');
    expect(block).not.toMatch(/^\s*if:/m);
    expect(block).not.toContain('|| true');
    // 反证：整个 ci.yml 不得为扫描 step 单独开启容错
    expect(CI_YML).not.toMatch(/authz-bypass-scan[^\n]*\n(?:[^\n]*\n){0,3}[^\n]*continue-on-error/);
  });

  it('扫描 step 的依赖链完整（检出 + Bun + 安装依赖都在同一作业内、位于其前）', () => {
    const block = stepBlockContaining(SCAN_CMD) ?? '';
    const jobStart = CI_YML.lastIndexOf('\n  unit-test:', CI_YML.indexOf(SCAN_CMD));
    expect(jobStart).toBeGreaterThan(-1);
    const jobSlice = CI_YML.slice(jobStart, CI_YML.indexOf(SCAN_CMD));
    expect(jobSlice).toContain('actions/checkout@v4');
    expect(jobSlice).toContain('oven-sh/setup-bun@v2');
    expect(jobSlice).toContain('bun install');
    expect(block).toContain(SCAN_CMD);
  });
});
