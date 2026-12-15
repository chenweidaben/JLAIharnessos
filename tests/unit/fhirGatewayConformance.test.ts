/**
 * FHIR 网关一致性验收器 · 单元自检
 *
 * 覆盖口径：
 *  - 自检主判定零真实出网（`externalRequests=0`）、无 FAIL；
 *  - 反证（内置劣质网关）缺陷被咬住为 FAIL / UNSUPPORTED，不得静默 PASS；
 *  - loopback 白名单与状态码分类口径；
 *  - 参数错误抛 `CliError`（CLI 落 `exitCode=2`）。
 *
 * 本文件只新增，不改任何既有用例；不连数据库、不读 DSN、不下载依赖。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, it } from 'bun:test';

import {
  isLoopbackHost,
  mapStatusToClass,
  parseArgs,
  runSelfTest,
} from '../../scripts/ci/fhir-gateway-conformance';

describe('FHIR 网关一致性验收器 · 自检主判定', () => {
  it('零真实出网、主判定无 FAIL，反证咬住劣质网关缺陷', async () => {
    const report = await runSelfTest();

    expect(report.mode).toBe('self-test');
    expect(report.loopback).toBe(true);
    expect(report.externalRequests).toBe(0);
    expect(report.summary.fail).toBe(0);

    for (const check of report.checks) {
      expect(check.status).toBe('PASS');
      expect(check.evidence.requestsMade).toBeGreaterThan(0);
      expect(check.evidence.verdictCode).not.toBe('');
      expect(check.consequence).not.toBe('');
    }

    expect(report.negativeControl).not.toBeNull();
    const findings = report.negativeControl?.findings ?? [];
    expect(findings.length).toBe(report.checks.length);
    expect(findings.some((finding) => finding.status === 'FAIL')).toBe(true);
    expect(findings.some((finding) => finding.status === 'UNSUPPORTED')).toBe(true);
    // 反证不得静默通过：劣质网关的每一项都必须判 FAIL 或 UNSUPPORTED
    expect(findings.every((finding) => finding.status !== 'PASS')).toBe(true);
    expect(report.negativeControl?.detected).toBe(true);
  });
});

describe('loopback 白名单判定', () => {
  it('127.0.0.1 / localhost / ::1 / [::1] 为回环', () => {
    expect(isLoopbackHost('127.0.0.1')).toBe(true);
    expect(isLoopbackHost('localhost')).toBe(true);
    expect(isLoopbackHost('::1')).toBe(true);
    expect(isLoopbackHost('[::1]')).toBe(true);
  });

  it('非回环主机不计入 loopback', () => {
    expect(isLoopbackHost('example.com')).toBe(false);
    expect(isLoopbackHost('10.0.0.5')).toBe(false);
    expect(isLoopbackHost('192.168.1.10')).toBe(false);
  });
});

describe('状态码 → 验收分类', () => {
  it('401/403→AUTH，404→NOT_FOUND，429→RATE_LIMIT，500→SERVER_ERROR；未登记归 UNKNOWN', () => {
    expect(mapStatusToClass(401)).toBe('AUTH');
    expect(mapStatusToClass(403)).toBe('AUTH');
    expect(mapStatusToClass(404)).toBe('NOT_FOUND');
    expect(mapStatusToClass(429)).toBe('RATE_LIMIT');
    expect(mapStatusToClass(500)).toBe('SERVER_ERROR');
    expect(mapStatusToClass(503)).toBe('UNKNOWN');
    expect(mapStatusToClass(418)).toBe('UNKNOWN');
  });
});

describe('CLI 参数解析', () => {
  it('非法协议、未知参数、互斥参数抛 CliError（CLI 落 exitCode=2）', () => {
    expect(() => parseArgs(['--base-url=ftp://example.com'])).toThrow();
    expect(() => parseArgs(['--unknown-flag'])).toThrow();
    expect(() => parseArgs(['--self-test', '--base-url=http://127.0.0.1:1'])).toThrow();
  });

  it('默认无参数按自检模式解析，不携带 baseUrl', () => {
    const options = parseArgs([]);
    expect(options.mode).toBe('self-test');
    expect(options.baseUrl).toBeNull();
    expect(options.jsonPath).toBeNull();
  });

  it('--base-url 显式给出 http 地址时按 base-url 模式解析', () => {
    const options = parseArgs(['--base-url=http://127.0.0.1:9090/r4']);
    expect(options.mode).toBe('base-url');
    expect(options.baseUrl).toBe('http://127.0.0.1:9090/r4');
  });
});
