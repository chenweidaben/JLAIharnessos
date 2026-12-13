/**
 * S30-C2 画像域运维手册棘轮：开关登记双向一致 + 处置口径齐备
 *
 * 断言链：
 *  1) runbook「开关与环境变量矩阵」的每个名字都在画像域代码里被真实读取（拼错即红）；
 *  2) 画像域代码里的每个环境变量都在矩阵里登记（新增开关不登记即红）；
 *  3) 六类读失败原因码逐个在处置表里有行（且 HTTP 状态与代码一致：503/500）；
 *  4) 503/500 客户可见语义、回滚（fast-forward + 不可回退项）、值班 5 分钟清单齐备；
 *  5) 反证：矩阵写一个代码里不存在的名字 → 红；矩阵漏登一个真实开关 → 红。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  checkRunbook,
  checkRunbookText,
  collectProfileEnvNames,
  ENV_MATRIX_SECTION,
  parseRunbookEnvNames,
  RUNBOOK_PATH,
} from '../../scripts/ci/healthProfileRunbookPolicy';
import { PROFILE_READ_FAILURE_REASONS, PROFILE_READ_TIMEOUT_MAX_MS } from '../../src/bff/agents/healthProfileSource';

const REPO_ROOT = join(import.meta.dir, '..', '..');

function readRunbook(): string {
  return readFileSync(join(REPO_ROOT, RUNBOOK_PATH), 'utf8');
}

describe('S30-C2 画像域运维手册 · 开关登记双向棘轮', () => {
  it('runbook 存在且矩阵节齐备，双向校验全绿', () => {
    const result = checkRunbook(REPO_ROOT);
    expect(result.problems).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.documentedEnvNames.length).toBe(result.codeEnvNames.length);
  });

  it('矩阵登记了他域必需开关：数据源 / 读护栏 / 映射 / 访问审计 / FHIR 网关桩', () => {
    const names = parseRunbookEnvNames(readRunbook());
    for (const name of [
      'HEALTH_PROFILE_SOURCE',
      'TEST_DATABASE_URL',
      'PROFILE_READ_TIMEOUT_MS',
      'PROFILE_READ_MAX_ROWS',
      'MEDMUSE_FHIR_MAPPING',
      'MEDMUSE_PROFILE_ACCESS_LOG',
      'FHIR_GATEWAY_BASE_URL',
      'FHIR_GATEWAY_TOKEN',
    ]) {
      expect(names).toContain(name);
    }
    expect(names.length).toBe(8);
  });

  it('超时硬上限写进手册：30000 上限与「超过即回落」与代码常量一致', () => {
    const doc = readRunbook();
    expect(PROFILE_READ_TIMEOUT_MAX_MS).toBe(30_000);
    expect(doc).toContain('`30000`（硬上限）');
    expect(doc).toContain('超过 30000** 一律回落默认');
  });

  it('默认值即生产口径：矩阵里 3000 / 500 / off / memory 逐字出现', () => {
    const doc = readRunbook();
    expect(doc).toContain('| `PROFILE_READ_TIMEOUT_MS` | `3000` |');
    expect(doc).toContain('| `PROFILE_READ_MAX_ROWS` | `500` |');
    expect(doc).toContain('| `MEDMUSE_FHIR_MAPPING` | `off` |');
    expect(doc).toContain('| `MEDMUSE_PROFILE_ACCESS_LOG` | `off` |');
    expect(doc).toContain('| `HEALTH_PROFILE_SOURCE` | `memory`');
    // FHIR 网关桩两个开关默认「未配置」，不在矩阵里写成已启用
    expect(doc).toContain('| `FHIR_GATEWAY_BASE_URL` | 空（未配置） |');
    expect(doc).toContain('| `FHIR_GATEWAY_TOKEN` | 空（未配置） |');
  });

  it('六类读失败原因码在处置表里逐行出现，且 503/500 划分与代码一致', () => {
    const doc = readRunbook();
    const serviceNotReady = ['TIMEOUT', 'CONNECTION', 'CLOSE', 'SOURCE_CLOSED'];
    const internalError = ['QUERY', 'TRUNCATED'];
    for (const reason of PROFILE_READ_FAILURE_REASONS) {
      expect(doc).toContain(`| \`${reason}\` |`);
    }
    expect(PROFILE_READ_FAILURE_REASONS.length).toBe(6);
    for (const reason of serviceNotReady) expect(doc).toContain(`| \`${reason}\` | 503 / \`SERVICE_NOT_READY\` |`);
    for (const reason of internalError) expect(doc).toContain(`| \`${reason}\` | 500 / \`INTERNAL_ERROR\` |`);
    // 处置表必须给出「谁看 / 看什么 / 做什么」三列
    expect(doc).toContain('| 原因码 | HTTP / 业务码 | 谁看 | 看什么 | 做什么 |');
  });

  it('客户可见语义 / 回滚步骤 / 值班清单齐备', () => {
    const doc = readRunbook();
    expect(doc).toContain('## 客户可见语义（503 / 500）');
    expect(doc).toContain('## 回滚步骤');
    expect(doc).toContain('reset --hard');
    expect(doc).toContain('revert --no-edit');
    expect(doc).toContain('merge --ff-only');
    expect(doc).toContain('不可回退项');
    expect(doc).toContain('## 值班 5 分钟检查清单');
    expect(doc).toContain('尚无读取样本');
    expect(doc).toContain('服务未就绪');
  });

  it('反证：矩阵写一个代码里不存在的开关 → 红', () => {
    const drifted = readRunbook().replace(
      '| `PROFILE_READ_MAX_ROWS` |',
      '| `PROFILE_READ_MAX_ROWS_TYPO` |',
    );
    const result = checkRunbookText(drifted, REPO_ROOT);
    expect(result.ok).toBe(false);
    expect(result.problems.join('\n')).toContain('PROFILE_READ_MAX_ROWS_TYPO');
  });

  it('反证：矩阵漏登一个真实开关 → 红（新增开关不同步手册必被发现）', () => {
    const drifted = readRunbook()
      .split('\n')
      .filter((line) => !line.startsWith('| `MEDMUSE_PROFILE_ACCESS_LOG` |'))
      .join('\n');
    const result = checkRunbookText(drifted, REPO_ROOT);
    expect(result.ok).toBe(false);
    expect(result.problems.join('\n')).toContain('代码里的开关未登记到 runbook：MEDMUSE_PROFILE_ACCESS_LOG');
  });

  it('反证：删掉矩阵节 → 红', () => {
    const drifted = readRunbook().replace(`${ENV_MATRIX_SECTION}\n`, '');
    const result = checkRunbookText(drifted, REPO_ROOT);
    expect(result.ok).toBe(false);
    expect(result.problems.join('\n')).toContain('缺少');
  });

  it('代码扫描出的开关全集稳定（新增开关会让本用例与 runbook 断言同时变红）', () => {
    expect(collectProfileEnvNames(REPO_ROOT)).toEqual([
      'FHIR_GATEWAY_BASE_URL',
      'FHIR_GATEWAY_TOKEN',
      'HEALTH_PROFILE_SOURCE',
      'MEDMUSE_FHIR_MAPPING',
      'MEDMUSE_PROFILE_ACCESS_LOG',
      'PROFILE_READ_MAX_ROWS',
      'PROFILE_READ_TIMEOUT_MS',
      'TEST_DATABASE_URL',
    ]);
  });
});
