/**
 * r81 / S62-C2 补齐：fuzz 证据自洽性 —— 纯函数单测 + 已交付证据文件机检
 *
 * 起因（如实登记）：12-18 那次收口用 `--limit` 小样本跑（200 例，只覆盖两个维度）覆盖了
 * `reports/ci/profile-bundle-fuzz-r81.json`，而证据里 `dimensions` 仍声明十维共 1070 例，
 * 于是在「文件自身不自洽 + 简报写成『全量 200/200』」的情况下被判为完成。
 * 本用例把「声明 = 实跑」变成机检：既测纯函数，也直接校验已交付的证据文件本身。
 *
 * 覆盖：
 *  - 全量模式：实跑数 = 声明总和且每维相等 → complete；少跑/维度不足/未登记维度/摘要数不符 → 判不自洽；
 *  - 限量模式（--limit）：允许维度不足，但实跑数必须等于 min(limit, 声明总和)，否则仍判不自洽；
 *  - 证据文件机检：schema、十维声明、逐维实跑数、summary 与 cases 一致、四条恒定断言的聚合读数。
 *
 * 不连 BFF、不触网、不碰库。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, it } from 'bun:test';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

import { assessEvidenceCompleteness, DIMENSIONS } from '../../scripts/ci/profileBundleFuzzCore.js';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const EVIDENCE_REL = 'reports/ci/profile-bundle-fuzz-r81.json';

function dims(): { id: string; count: number }[] {
  return DIMENSIONS.map((d) => ({ id: d.id, count: d.count }));
}

/** 按维度声明铺满的用例（只保留 dimension 字段，够判自洽性） */
function fullCases(): { dimension: string }[] {
  const out: { dimension: string }[] = [];
  for (const d of DIMENSIONS) for (let i = 0; i < d.count; i += 1) out.push({ dimension: d.id });
  return out;
}

describe('S62-C2 证据自洽性：全量模式', () => {
  it('跑满十维声明总和 → complete，expected/target/actual 三者一致', () => {
    const cases = fullCases();
    const verdict = assessEvidenceCompleteness({
      dimensions: dims(),
      cases,
      summary: { total: cases.length },
      limit: null,
    });
    expect(verdict.complete).toBe(true);
    expect(verdict.problems).toEqual([]);
    expect(verdict.declaredTotal).toBeGreaterThanOrEqual(1000);
    expect(verdict.targetTotal).toBe(verdict.declaredTotal);
    expect(verdict.actualTotal).toBe(verdict.declaredTotal);
    expect(verdict.perDimension.every((d) => d.actual === d.declared)).toBe(true);
  });

  it('只跑了前两维（200 例）冒充全量 → 判不自洽，且逐维指出缺口', () => {
    const cases = fullCases().slice(0, 200);
    const verdict = assessEvidenceCompleteness({
      dimensions: dims(),
      cases,
      summary: { total: cases.length },
      limit: null,
    });
    expect(verdict.complete).toBe(false);
    expect(verdict.actualTotal).toBe(200);
    expect(verdict.problems.some((p) => p.includes('200') && p.includes('1070'))).toBe(true);
    const short = verdict.perDimension.filter((d) => d.actual !== d.declared).map((d) => d.id);
    expect(short.length).toBeGreaterThan(0);
  });

  it('少跑一例也判不自洽（不四舍五入、不近似）', () => {
    const cases = fullCases().slice(0, fullCases().length - 1);
    const verdict = assessEvidenceCompleteness({
      dimensions: dims(),
      cases,
      summary: { total: cases.length },
      limit: null,
    });
    expect(verdict.complete).toBe(false);
  });

  it('summary.total 与 cases 条数不一致 → 判不自洽', () => {
    const cases = fullCases();
    const verdict = assessEvidenceCompleteness({
      dimensions: dims(),
      cases,
      summary: { total: cases.length + 7 },
      limit: null,
    });
    expect(verdict.complete).toBe(false);
    expect(verdict.problems.some((p) => p.includes('summary.total'))).toBe(true);
  });

  it('出现未登记维度 → 判不自洽', () => {
    const cases = fullCases().concat([{ dimension: 'not-a-dimension' }]);
    const verdict = assessEvidenceCompleteness({
      dimensions: dims(),
      cases,
      summary: { total: cases.length },
      limit: null,
    });
    expect(verdict.complete).toBe(false);
    expect(verdict.problems.some((p) => p.includes('未登记维度'))).toBe(true);
  });
});

describe('S62-C2 证据自洽性：限量模式（--limit）', () => {
  it('--limit=200 跑满 200 例 → 自洽（但调用方必须把 limit 写进证据，不得当全量交付）', () => {
    const cases = fullCases().slice(0, 200);
    const verdict = assessEvidenceCompleteness({
      dimensions: dims(),
      cases,
      summary: { total: cases.length },
      limit: 200,
    });
    expect(verdict.complete).toBe(true);
    expect(verdict.targetTotal).toBe(200);
    expect(verdict.declaredTotal).toBe(1070);
  });

  it('--limit=200 却只跑 150 例 → 判不自洽', () => {
    const cases = fullCases().slice(0, 150);
    const verdict = assessEvidenceCompleteness({
      dimensions: dims(),
      cases,
      summary: { total: cases.length },
      limit: 200,
    });
    expect(verdict.complete).toBe(false);
  });

  it('--limit 大于声明总和时，目标回落为声明总和', () => {
    const cases = fullCases();
    const verdict = assessEvidenceCompleteness({
      dimensions: dims(),
      cases,
      summary: { total: cases.length },
      limit: 99_999,
    });
    expect(verdict.targetTotal).toBe(verdict.declaredTotal);
    expect(verdict.complete).toBe(true);
  });
});

describe('S62-C2 已交付证据文件机检（reports/ci/profile-bundle-fuzz-r81.json）', () => {
  const path = join(REPO_ROOT, EVIDENCE_REL);

  it('证据文件存在且为 r81 fuzz schema（@1/@2）', () => {
    expect(existsSync(path)).toBe(true);
    const evidence = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    expect(String(evidence.schema)).toMatch(/^profile-bundle-fuzz-r81@[12]$/);
  });

  it('证据自洽：十维声明总和 = 逐维实跑数 = summary.total，且 ≥1000', () => {
    const evidence = JSON.parse(readFileSync(path, 'utf8')) as {
      dimensions: { id: string; count: number }[];
      cases: { dimension: string; assertions?: { pass: boolean }[] }[];
      summary: { total: number; passed: number; failed: number; unregisteredCodes: unknown[]; crashes: string[]; startupFailures: unknown[]; externalRequests: number; dbConnections: number };
      negatives: { id: string; observedRed: boolean }[];
      policy: { thresholdsNotTouched: boolean; gateBaselineNotTouched: boolean };
    };
    const verdict = assessEvidenceCompleteness({
      dimensions: evidence.dimensions,
      cases: evidence.cases,
      summary: { total: evidence.summary.total },
      limit: null,
    });
    expect(verdict.problems).toEqual([]);
    expect(verdict.complete).toBe(true);
    expect(verdict.declaredTotal).toBeGreaterThanOrEqual(1000);
    expect(verdict.perDimension.filter((d) => d.declared < 100)).toEqual([]);
  });

  it('四条件无红：failed=0、无未登记码、无崩溃/启动失败、零出网零库连，且两组反向对照均判红', () => {
    const evidence = JSON.parse(readFileSync(path, 'utf8')) as {
      summary: { total: number; passed: number; failed: number; unregisteredCodes: unknown[]; crashes: string[]; startupFailures: unknown[]; externalRequests: number; dbConnections: number };
      negatives: { id: string; observedRed: boolean }[];
      policy: { thresholdsNotTouched: boolean; gateBaselineNotTouched: boolean };
    };
    expect(evidence.summary.failed).toBe(0);
    expect(evidence.summary.passed).toBe(evidence.summary.total);
    expect(evidence.summary.unregisteredCodes).toEqual([]);
    expect(evidence.summary.crashes).toEqual([]);
    expect(evidence.summary.startupFailures).toEqual([]);
    expect(evidence.summary.externalRequests).toBe(0);
    expect(evidence.summary.dbConnections).toBe(0);
    expect(evidence.negatives.length).toBeGreaterThanOrEqual(2);
    expect(evidence.negatives.every((n) => n.observedRed)).toBe(true);
    expect(evidence.policy.thresholdsNotTouched).toBe(true);
    expect(evidence.policy.gateBaselineNotTouched).toBe(true);
  });
});
