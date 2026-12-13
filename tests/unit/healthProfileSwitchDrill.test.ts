/**
 * S34-C3 切换演练脚本的可执行性棘轮
 *
 * 断言：6 项全 PASS、host 仅 127.0.0.1、外部请求 0、结束恢复 memory、环境变量无残留。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, it } from 'bun:test';

import { runSwitchDrill } from '../../scripts/ci/healthProfileSwitchDrill';

const ENV_KEYS = [
  'HEALTH_PROFILE_SOURCE',
  'FHIR_GATEWAY_BASE_URL',
  'FHIR_GATEWAY_TOKEN',
  'TEST_DATABASE_URL',
  'PROFILE_READ_TIMEOUT_MS',
  'PROFILE_READ_MAX_ROWS',
] as const;

describe('S34-C3 切换演练', () => {
  it('6 项逐项 PASS，演练期真实外网 0 次，host 仅 127.0.0.1', async () => {
    const result = await runSwitchDrill();
    expect(result.rows.map((row) => row.item)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(result.rows.every((row) => row.pass)).toBe(true);
    expect(result.externalRequests).toBe(0);
    expect(result.hosts.length).toBeGreaterThan(0);
    expect(result.hosts.every((host) => host === '127.0.0.1')).toBe(true);
    expect(result.passed).toBe(true);
  });

  it('演练结束恢复 memory，且临时环境变量全部还原（不落 .env）', async () => {
    const before = new Map<string, string | undefined>();
    for (const key of ENV_KEYS) before.set(key, process.env[key]);
    const result = await runSwitchDrill();
    expect(result.restoredKind).toBe('memory');
    for (const key of ENV_KEYS) expect(process.env[key]).toBe(before.get(key));
  });

  it('每行证据非空（PASS 不是口号，必须带可读证据）', async () => {
    const result = await runSwitchDrill();
    for (const row of result.rows) {
      expect(row.name.length).toBeGreaterThan(0);
      expect(row.evidence.length).toBeGreaterThan(0);
    }
    expect(result.rows[3].evidence).toContain('127.0.0.1');
    expect(result.rows[4].evidence).toContain('CONNECTION');
  });
});
