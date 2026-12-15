/**
 * S42-C3 画像域「敏感字面扫描」门禁单测：
 *  1) 违规检出：patientRef / token 明文拼进错误消息即命中，且无法归入三类白名单；
 *  2) 类别推断：测试文件 → test；出站请求头构造 → outbound-header；类型 / 字段 / 形参 → type；
 *  3) 白名单注释校验：空 reason、占位词、非法类别、缺类别推断均判不合规；
 *  4) 基线棘轮：显式 allow 条数与 ALLOW_BASELINE 必须逐条相等（总数 + 分类别）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, it } from 'bun:test';
import { join } from 'node:path';

import { runPiiScan, scanFileText } from '../../scripts/ci/healthProfilePiiScan';

const ROOT = join(import.meta.dir, '..', '..');

describe('违规检出（合成文本）', () => {
  it('patientRef 裸插值进 throw new Error → patientRef-leak 违规', () => {
    const result = scanFileText('src/bff/routes/healthProfile.ts', [
      'const patientRef = c.params.patientRef ?? "";',
      'throw new Error(`profile read failed for ${patientRef}`);',
    ].join('\n'));
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]?.kind).toBe('violation');
    expect(result.problems[0]?.detail).toContain('patientRef-leak');
  });

  it('token 裸插值进错误消息 → token-leak 违规', () => {
    const result = scanFileText('src/bff/agents/healthProfileSourcePort.ts', [
      'const token = options.token ?? "";',
      'throw new HealthProfileSourceError("QUERY", `bad token ${token}`);',
    ].join('\n'));
    expect(result.problems.some((p) => p.detail.includes('token-leak'))).toBe(true);
  });

  it('diagnostic / details.text 拼进错误消息 → 违规', () => {
    const result = scanFileText('src/bff/agents/healthProfileSourcePort.ts', [
      'throw new Error(`upstream said: ${body.issue[0].diagnostic}`);',
    ].join('\n'));
    expect(result.problems.some((p) => p.detail.includes('diagnostic'))).toBe(true);
  });
});

describe('类别推断', () => {
  it('测试文件一律归 test 类别', () => {
    const result = scanFileText(
      'web/src/components/healthProfile/__tests__/ProfileSourceTransportCard.test.tsx',
      "const forbidden = ['Authorization', 'diagnostic'];",
    );
    expect(result.findings).toHaveLength(2);
    expect(result.findings.every((f) => f.category === 'test')).toBe(true);
    expect(result.problems).toHaveLength(0);
  });

  it('出站请求头构造行归 outbound-header', () => {
    const result = scanFileText('src/bff/agents/healthProfileSourcePort.ts', [
      'headers: {',
      "  Authorization: `${FHIR_GATEWAY_HTTP_CONTRACT.authScheme} ${this.token}`,",
      '}',
    ].join('\n'));
    expect(result.findings.some((f) => f.category === 'outbound-header')).toBe(true);
    expect(result.problems).toHaveLength(0);
  });

  it('类型字段 / 形参归 type 类别', () => {
    const result = scanFileText('src/bff/agents/healthProfileSourcePort.ts', [
      'export interface FhirGatewayRequestPlan {',
      '  readonly headers: { readonly Authorization: string };',
      '}',
      'read(patientRef: string): Promise<unknown>;',
    ].join('\n'));
    expect(result.findings.every((f) => f.category === 'type')).toBe(true);
    expect(result.problems).toHaveLength(0);
  });
});

describe('白名单注释校验', () => {
  it('缺 reason 的裸 marker → invalid-allow', () => {
    const result = scanFileText('src/bff/routes/healthProfile.ts', [
      'const patientRef = ""; // pii-scan-allow',
    ].join('\n'));
    expect(result.problems.some((p) => p.kind === 'invalid-allow' && p.detail.includes('reason 为空'))).toBe(true);
  });

  it('占位词 / 过短 reason → invalid-allow', () => {
    const result = scanFileText('src/bff/routes/healthProfile.ts', [
      'const patientRef = ""; // pii-scan-allow: [type] ok',
    ].join('\n'));
    expect(result.problems.some((p) => p.kind === 'invalid-allow')).toBe(true);
  });

  it('非法类别前缀 → invalid-allow', () => {
    const result = scanFileText('src/bff/routes/healthProfile.ts', [
      'const patientRef = ""; // pii-scan-allow: [runtime] 仅作内部运行时取值不对外暴露',
    ].join('\n'));
    expect(result.problems.some((p) => p.detail.includes('不在白名单集合'))).toBe(true);
  });
});

describe('基线棘轮（真实仓库）', () => {
  it('当前仓库扫描 0 违规，且显式 allow 数与基线一致', () => {
    const result = runPiiScan(ROOT);
    expect(result.problems).toEqual([]);
    expect(result.allows.length).toBe(0);
    expect(result.scannedFiles).toBeGreaterThan(0);
  });
});
