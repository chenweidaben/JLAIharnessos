/**
 * S19-C1 / S20-C3 CI 结构棘轮：前置门禁 step（旁路扫描 + 测试库预检）
 *
 * 结构规则**不在本文件重复实现**，全部来自 `scripts/ci/ciWorkflowPolicy.ts`：
 *  - 唯一性（run 命令在 ci.yml 恰好出现 1 次）；
 *  - 位置（必须排在 `bun run test:unit` / `bun run test:integration` 之前）；
 *  - 禁止跳过（step 内无 `continue-on-error` / `if:` / `|| true`）；
 *  - 依赖链（checkout@v4 / setup-bun@v2 / bun install 同作业且在前）；
 *  - 作业前置（needs 含 typecheck）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'bun:test';

import {
  checkCiGateSteps,
  checkCiGateText,
  CI_YML,
  GATE_STEPS,
} from '../../scripts/ci/ciWorkflowPolicy.js';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const REAL_CI = readFileSync(join(REPO_ROOT, CI_YML), 'utf8');

describe('CI 结构棘轮：前置门禁 step 与单测同源', () => {
  it('结构检查全绿：所有登记的前置 step 唯一、位置正确、无跳过、依赖链完整', () => {
    const result = checkCiGateSteps(REPO_ROOT);
    expect(result.problems).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.positions.length).toBe(GATE_STEPS.length);
  });

  it('前置门禁清单包含旁路扫描与测试库预检（新增前置 step 必须登记）', () => {
    expect(CI_YML).toBe('.github/workflows/ci.yml');
    const runs = GATE_STEPS.map((r) => r.run);
    expect(runs).toContain('bun run scripts/ci/authz-bypass-scan.ts');
    expect(runs).toContain('bun run scripts/ci/check-test-db.ts');

    const scan = GATE_STEPS.find((r) => r.run.includes('authz-bypass-scan'));
    expect(scan?.job).toBe('unit-test');
    expect(scan?.mustPrecede).toEqual(['bun run test:unit']);

    const preflight = GATE_STEPS.find((r) => r.run.includes('check-test-db'));
    expect(preflight?.job).toBe('integration-test');
    expect(preflight?.mustPrecede).toEqual(['bun run test:integration']);
  });

  it('位置断言：每一对（gate step, 其后步骤）在作业内的下标严格递增', () => {
    const result = checkCiGateSteps(REPO_ROOT);
    for (const pos of result.positions) {
      for (const next of pos.precedeIndexes) {
        expect(next).toBeGreaterThan(pos.index);
      }
    }
  });

  it('反证：gate step 被挪到测试之后或加了 continue-on-error，检查必须失败', () => {
    // 反证 1：把扫描 step 移到 bun run test:unit 之后（交换两个 step 的 run 行）
    const moved = REAL_CI.replace(
      /( *- name: 权限旁路扫描（authz 单一出口棘轮）\n *run: bun run scripts\/ci\/authz-bypass-scan\.ts\n)((?:.*\n)*? *- name: 运行后端单元测试\n *run: bun run test:unit\n)/,
      '$2$1',
    );
    const movedResult = checkCiGateText(moved);
    expect(movedResult.ok).toBe(false);
    expect(movedResult.problems.join('\n')).toContain('之前');

    // 反证 2：给扫描 step 加 continue-on-error
    const tolerated = REAL_CI.replace(
      '- name: 权限旁路扫描（authz 单一出口棘轮）\n        run: bun run scripts/ci/authz-bypass-scan.ts',
      '- name: 权限旁路扫描（authz 单一出口棘轮）\n        continue-on-error: true\n        run: bun run scripts/ci/authz-bypass-scan.ts',
    );
    const toleratedResult = checkCiGateText(tolerated);
    expect(toleratedResult.ok).toBe(false);
    expect(toleratedResult.problems.join('\n')).toContain('continue-on-error');

    // 反证 3：删掉测试库预检 step（唯一性/存在性必须报错）
    const removed = REAL_CI.replace(/\n      - name: 测试库预检（对象存在性 \+ 迁移文件一致性，只读）\n(?:.*\n)*?        run: bun run scripts\/ci\/check-test-db\.ts\n/, '\n');
    const removedResult = checkCiGateText(removed);
    expect(removedResult.ok).toBe(false);
    expect(removedResult.problems.join('\n')).toContain('check-test-db.ts');
  });
});
