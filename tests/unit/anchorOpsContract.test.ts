/**
 * S23-C3 `/metrics/ops` 信封契约棘轮
 *
 * 规则（缺一条就失败）：
 *  1) `buildOpsEnvelope` 实际产出的顶层键必须与 `OPS_ENVELOPE_KEYS` **完全相等**（顺序即契约）；
 *  2) 每个键都必须在一份契约测试文件里被实际断言（静态扫描 `ops.live` / `ops.delivery` / `ops.sla` /
 *     `data.generatedAt` 这类引用）——**新增子域却没补契约用例 → CI 失败**；
 *  3) 路由层只允许经 `buildOpsEnvelope` 产出该信封，不得回到就地拼对象字面量；
 *  4) 该契约用例已在 `scripts/ci/integrationBatches.ts` 登记批次里可跑（anchor-e / anchor-a）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { OPS_ENVELOPE_KEYS, buildOpsEnvelope } from '../../src/bff/agents/anchorOpsEnvelope';
import { registeredFiles } from '../../scripts/ci/integrationBatches';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const ROUTE_FILE = 'src/bff/routes/anchorReview.ts';
/** 允许为信封键提供断言证据的契约测试文件（真实 PG E2E 与聚合契约） */
const CONTRACT_TEST_FILES = [
  'tests/integration/anchor-ops-e2e.test.ts',
  'tests/integration/anchor-metrics-ops.test.ts',
];

function read(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), 'utf8');
}

describe('S23-C3 ops 信封契约棘轮', () => {
  it('信封顶层键与 OPS_ENVELOPE_KEYS 完全相等（顺序即契约）', () => {
    const envelope = buildOpsEnvelope({
      generatedAt: '2026-12-13T05:00:00.000Z',
      live: { available: true },
      delivery: { available: false },
      sla: { available: false },
    });
    expect(Object.keys(envelope)).toEqual([...OPS_ENVELOPE_KEYS]);
    expect(OPS_ENVELOPE_KEYS).toEqual(['generatedAt', 'live', 'delivery', 'sla']);
  });

  it('每个信封键都在契约测试里被真实断言（新增子域必须补用例）', () => {
    const sources = CONTRACT_TEST_FILES.map(read).join('\n');
    const evidence: Record<string, RegExp> = {
      generatedAt: /generatedAt/,
      live: /\.live\b/,
      delivery: /\.delivery\b/,
      sla: /\.sla\b/,
    };
    const uncovered = OPS_ENVELOPE_KEYS.filter((key) => {
      const re = evidence[key];
      return re === undefined || !re.test(sources);
    });
    expect(uncovered).toEqual([]);
  });

  it('路由层只经 buildOpsEnvelope 产出该信封（不允许回到就地拼对象）', () => {
    const route = read(ROUTE_FILE);
    expect(route).toContain('buildOpsEnvelope({');
    // 旧写法必须彻底消失：ok({ generatedAt: …, live, delivery, sla }) 这类内联字面量不得再出现
    expect(/ok\(\{\s*generatedAt:\s*new Date\(\)\.toISOString\(\)\s*,\s*live\s*,/m.test(route)).toBe(false);
  });

  it('该契约用例在可跑清单里（anchor-e 真实 PG E2E + anchor-a 聚合契约）', () => {
    const files = registeredFiles();
    for (const file of CONTRACT_TEST_FILES) {
      expect(files).toContain(file);
    }
  });
});
