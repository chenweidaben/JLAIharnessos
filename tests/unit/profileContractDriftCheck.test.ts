/**
 * tests/unit/profileContractDriftCheck.test.ts
 *
 * 前端 ↔ 后端契约漂移机检（双向）单测：
 *  - 干净树 0 红；
 *  - 前端声明了契约不存在的键 → 红；
 *  - 契约必需键前端未引用且未登记豁免 → 红；
 *  - 豁免棘轮上调（新增豁免条目）→ 红；
 *  - 内存注入漂移键 → 反向确判红。
 *
 * 注意：本仓测试一律 `from 'bun:test'`，禁止使用 vitest。
 */

import { readFileSync } from 'node:fs';

import { expect, test } from 'bun:test';

import {
  EXEMPTIONS,
  EXEMPTION_BASELINE,
  compareDrift,
  contractKeysFromBaseline,
  extractFrontendKeys,
  parseProfileInterfaces,
  runCheck,
} from '../../scripts/ci/profileContractDriftCheck';

const repoRoot = process.cwd();

test('干净树：契约冻结匹配，0 条红判', () => {
  const evidence = runCheck({ repoRoot });

  expect(evidence.contract.lines).toBe(366);
  expect(evidence.contract.matchesFreeze).toBe(true);
  expect(evidence.ratchet.verdict).toBe('PASS');
  expect(evidence.findings.filter((f) => f.red)).toHaveLength(0);
  expect(evidence.verdict).toBe('PASS');
});

test('前端声明了契约/基线不存在的键 → frontend-only 红', () => {
  const result = compareDrift({
    frontendKeys: new Set(['snapshot.patientRef', 'snapshot.demographics.fooBar']),
    contractKeys: new Set(['snapshot.patientRef']),
    referencedKeys: new Set(['snapshot.patientRef']),
    exemptions: [],
    baseline: EXEMPTION_BASELINE,
    bypassFindings: [],
    scannedReads: 0,
  });

  expect(result.verdict).toBe('FAIL');
  expect(
    result.findings.some((f) => f.kind === 'frontend-only' && f.key === 'snapshot.demographics.fooBar'),
  ).toBe(true);
  expect(result.counts.pairedOnlyFrontend).toBe(1);
});

test('契约必需键前端既未声明也未读取、且未登记豁免 → contract-unreferenced 红', () => {
  const result = compareDrift({
    frontendKeys: new Set(['snapshot.patientRef']),
    contractKeys: new Set(['snapshot.patientRef', 'snapshot.demographics.ageYears']),
    referencedKeys: new Set(['snapshot.patientRef']),
    exemptions: [],
    baseline: EXEMPTION_BASELINE,
    bypassFindings: [],
    scannedReads: 0,
  });

  expect(result.verdict).toBe('FAIL');
  expect(
    result.findings.some(
      (f) => f.kind === 'contract-unreferenced' && f.key === 'snapshot.demographics.ageYears',
    ),
  ).toBe(true);
  expect(result.counts.onlyContract).toBe(1);
});

test('豁免棘轮：基准之外新增豁免条目 → exemption-ratchet 红', () => {
  const raisedExemptions = [
    ...EXEMPTIONS,
    { key: 'envelope.dimensionsExtra', reason: '棘轮上调反证', addedAt: '2026-12-16' },
  ];

  const result = compareDrift({
    frontendKeys: new Set(['snapshot.patientRef']),
    contractKeys: new Set(['snapshot.patientRef']),
    referencedKeys: new Set(['snapshot.patientRef']),
    exemptions: raisedExemptions,
    baseline: EXEMPTION_BASELINE,
    bypassFindings: [],
    scannedReads: 0,
  });

  expect(result.verdict).toBe('FAIL');
  expect(
    result.findings.some((f) => f.kind === 'exemption-ratchet' && f.red),
  ).toBe(true);
  expect(result.ratchet.verdict).toBe('FAIL');
});

test('反向对照：内存注入虚构漂移键 → observedRed=true、退出码 1（不落仓库文件）', () => {
  const evidence = runCheck({ repoRoot, injectDrift: 'snapshot.demographics.fooBar' });

  // 干净树结论保持 PASS；反向对照单独判红
  expect(evidence.verdict).toBe('PASS');
  expect(evidence.reverseControl.injectedKey).toBe('snapshot.demographics.fooBar');
  expect(evidence.reverseControl.observedRed).toBe(true);
  expect(evidence.reverseControl.exitCode).toBe(1);
  expect(
    evidence.reverseControl.findings.some(
      (f) => f.kind === 'frontend-only' && f.key === 'snapshot.demographics.fooBar',
    ),
  ).toBe(true);
});

test('前端接口键集合与冻结基线键集合可独立提取（口径一致、互不改写）', () => {
  const parsed = parseProfileInterfaces(
    readFileSync(`${repoRoot}/web/src/api/healthProfile.ts`, 'utf8'),
  );
  const frontendKeys = extractFrontendKeys(parsed);
  const baseline = JSON.parse(
    readFileSync(`${repoRoot}/tests/fixtures/health-profile-r43-baseline.json`, 'utf8'),
  ) as unknown;
  const baselineKeys = contractKeysFromBaseline(baseline);

  expect(frontendKeys.size).toBeGreaterThan(0);
  expect(baselineKeys.size).toBeGreaterThan(0);
  // 快照核心键两侧都应存在
  for (const key of ['snapshot.patientRef', 'snapshot.demographics.ageYears', 'snapshot.missing[].code']) {
    expect(frontendKeys.has(key)).toBe(true);
    expect(baselineKeys.has(key)).toBe(true);
  }
});
