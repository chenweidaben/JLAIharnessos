/**
 * S22-C1 集成测试「可跑清单」登记完整性
 *
 * 目的：不让任何 anchor 集成测试只存在于本地脚本/聊天记录里——
 *  - 磁盘上每个 `tests/integration/anchor-*.test.ts` 必须在 `scripts/ci/integrationBatches.ts` 登记且只登记一次；
 *  - 清单里登记的文件必须真实存在（改名后不得留残影）；
 *  - `--batch` 解析语义：未知批次抛错、`--batch` 不许和显式文件混用、独占批次必须标出来。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, it } from 'bun:test';
import { join } from 'node:path';

import {
  INTEGRATION_BATCHES,
  IntegrationBatchError,
  batchByName,
  checkRegistryCompleteness,
  formatBatchList,
  registeredFiles,
  resolveTargets,
} from '../../scripts/ci/integrationBatches';

const REPO_ROOT = join(import.meta.dir, '..', '..');

describe('S22-C1 集成批次清单：登记完整性', () => {
  it('每个 anchor-*.test.ts 恰好登记一次，且清单文件全部存在', () => {
    const result = checkRegistryCompleteness(REPO_ROOT);
    expect(result.problems).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.missing).toEqual([]);
    expect(result.duplicated).toEqual([]);
    expect(result.unknown).toEqual([]);
  }, 30000);

  it('S22 新增的 /metrics/ops 端到端已登记为独占批次 anchor-e', () => {
    const batch = batchByName('anchor-e');
    expect(batch.exclusive).toBe(true);
    expect(batch.files).toContain('tests/integration/anchor-ops-e2e.test.ts');
    expect(registeredFiles()).toContain('tests/integration/anchor-ops-e2e.test.ts');
  });

  it('批次清单覆盖既有 A/B/CD 三个入口（防止倒退成只剩新批次）', () => {
    const names = INTEGRATION_BATCHES.map((b) => b.name);
    expect(names).toContain('anchor-a');
    expect(names).toContain('anchor-b');
    expect(names).toContain('anchor-cd');
    expect(names).toContain('anchor-e');
  });
});

describe('S22-C1 集成批次清单：参数解析语义', () => {
  it('--batch=anchor-a 展开为该批次 8 个文件；未知批次抛错', () => {
    const resolved = resolveTargets(['--batch=anchor-a']);
    expect(resolved.kind).toBe('batch');
    expect(resolved.batch).toBe('anchor-a');
    expect(resolved.exclusive).toBe(false);
    expect(resolved.targets.length).toBe(8);
    expect(resolved.targets).toContain('tests/integration/anchor-metrics-ops.test.ts');

    expect(() => resolveTargets(['--batch=nope'])).toThrow(IntegrationBatchError);
  });

  it('--batch 与显式文件不能混用；空批次名报错；无参数仍走全量目录', () => {
    expect(() => resolveTargets(['--batch=anchor-a', 'tests/integration/anchor-alert-ledger.test.ts']))
      .toThrow(IntegrationBatchError);
    expect(() => resolveTargets(['--batch='])).toThrow(IntegrationBatchError);

    const all = resolveTargets([]);
    expect(all.kind).toBe('all');
    expect(all.targets).toEqual(['tests/integration']);

    const files = resolveTargets(['tests/integration/anchor-alert-ledger.test.ts']);
    expect(files.kind).toBe('files');
    expect(files.targets).toEqual(['tests/integration/anchor-alert-ledger.test.ts']);
  });

  it('formatBatchList 打印独占标记（便于值班按独占批次串行跑）', () => {
    const text = formatBatchList();
    expect(text).toContain('anchor-e [独占]');
    expect(text).toContain('anchor-a');
  });
});
