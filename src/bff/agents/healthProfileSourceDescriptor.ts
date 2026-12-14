/**
 * 健康画像域 · 数据源 descriptor（S34-C1：只读运维可见性，不选型、不预设结论）
 *
 * 为什么需要它：
 *  - 值班要知道「路由当前到底在用哪个源、是否具备可用配置」，而不是靠翻环境变量；
 *  - 但排障页面**绝不能**变成凭据出口：token、连接串原文、查询串一律不出现在响应里。
 *
 * 输出口径（与 `healthProfileSourcePort.ts` 的 descriptor 同字段，另加运维态三项）：
 *  - `kind / transport / authMode / configured / timeoutMs / maxRows / writePolicy`：与端口 descriptor 同义；
 *  - `baseOrigin`：只保留 `protocol//host:port`（**去 userinfo、去查询串、去片段、去路径**）；
 *  - `tokenPresent`：只报「有没有」布尔，绝不报长度与内容；
 *  - `servingReads`：该源是否正在接真实读流量（`fhir-gateway` 目前仍默认未装配 → false）；
 *  - `reasonCode`：配置不可用时的**稳定机器码**（`HealthProfileSourceErrorCode` 或
 *    `FHIR_GATEWAY_CONFIG_PROBLEMS` 之一），不含任何配置原文；
 *  - `limitsEnforced`：该源是否真的应用 `PROFILE_READ_*` 护栏（memory 源不落护栏）。
 *
 * 本模块是纯函数（只做 URL 解析与既有校验器调用），不建连接、不发请求、不写日志。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import {
  parseTestDatabaseUrl,
  resolveProfileReadLimits,
  HealthProfileSourceError,
  type HealthProfileSourceErrorCode,
} from './healthProfileSource.js';
import {
  checkFhirGatewayConfig,
  type FhirGatewayConfigProblem,
  type HealthProfileAuthMode,
  type HealthProfilePortKind,
  type HealthProfileTransport,
} from './healthProfileSourcePort.js';

export interface ProfileSourceDescriptorReport {
  readonly kind: HealthProfilePortKind | 'unknown';
  readonly transport: HealthProfileTransport;
  readonly authMode: HealthProfileAuthMode;
  readonly configured: boolean;
  /** 是否正在接真实读流量（memory / test-db-readonly 为 true；fhir-gateway 尚未装配为 false） */
  readonly servingReads: boolean;
  readonly timeoutMs: number;
  readonly maxRows: number;
  /** 该源是否真的应用读取护栏（memory 源零 IO，不落护栏） */
  readonly limitsEnforced: boolean;
  readonly writePolicy: 'read-only';
  readonly baseOrigin: string | null;
  readonly tokenPresent: boolean;
  readonly reasonCode: HealthProfileSourceErrorCode | FhirGatewayConfigProblem | null;
}

/**
 * descriptor 响应键全集（S36-C3：契约文档与代码同源的唯一清单；顺序即响应键序）。
 * 双向守护：清单每个值都必须是 `ProfileSourceDescriptorReport` 的键，接口加键而清单不加即编译失败。
 */
export const PROFILE_SOURCE_DESCRIPTOR_KEYS = [
  'kind',
  'transport',
  'authMode',
  'configured',
  'servingReads',
  'timeoutMs',
  'maxRows',
  'limitsEnforced',
  'writePolicy',
  'baseOrigin',
  'tokenPresent',
  'reasonCode',
] as const;

export type ProfileSourceDescriptorKey = (typeof PROFILE_SOURCE_DESCRIPTOR_KEYS)[number];

const _PROFILE_SOURCE_DESCRIPTOR_KEY_GUARD: Record<keyof ProfileSourceDescriptorReport, ProfileSourceDescriptorKey> = {
  kind: 'kind',
  transport: 'transport',
  authMode: 'authMode',
  configured: 'configured',
  servingReads: 'servingReads',
  timeoutMs: 'timeoutMs',
  maxRows: 'maxRows',
  limitsEnforced: 'limitsEnforced',
  writePolicy: 'writePolicy',
  baseOrigin: 'baseOrigin',
  tokenPresent: 'tokenPresent',
  reasonCode: 'reasonCode',
};
void _PROFILE_SOURCE_DESCRIPTOR_KEY_GUARD;

const _PROFILE_SOURCE_DESCRIPTOR_KEY_REVERSE: Record<ProfileSourceDescriptorKey, keyof ProfileSourceDescriptorReport> = {
  kind: 'kind',
  transport: 'transport',
  authMode: 'authMode',
  configured: 'configured',
  servingReads: 'servingReads',
  timeoutMs: 'timeoutMs',
  maxRows: 'maxRows',
  limitsEnforced: 'limitsEnforced',
  writePolicy: 'writePolicy',
  baseOrigin: 'baseOrigin',
  tokenPresent: 'tokenPresent',
  reasonCode: 'reasonCode',
};
void _PROFILE_SOURCE_DESCRIPTOR_KEY_REVERSE;

/**
 * `reasonCode` 的全部可能取值（13 个，顺序即文档表序）：
 * 9 个网关配置问题码（`FHIR_GATEWAY_CONFIG_PROBLEMS` 同源派生）+ 4 个装配/读取期错误码。
 * `satisfies` 保证每个值都真实存在于两套枚举之一，写错一个码即编译失败。
 */
export const PROFILE_SOURCE_DESCRIPTOR_REASON_CODES = [
  'TEST_DATABASE_URL_MISSING',
  'FORBIDDEN_DATABASE',
  'INVALID_CONNECTION_STRING',
  'SOURCE_NOT_CONFIGURED',
  'base-url-missing',
  'base-url-unparsable',
  'base-url-scheme-not-https-or-loopback',
  'base-url-has-userinfo',
  'base-url-has-query',
  'base-url-has-fragment',
  'base-url-has-double-slash',
  'token-missing',
  'token-too-short-min-16',
] as const satisfies readonly (HealthProfileSourceErrorCode | FhirGatewayConfigProblem)[];

/** 只保留 `protocol//host:port`：userinfo / path / query / fragment 全部丢弃；解析失败返回 null */
export function originOf(rawUrl: string | null | undefined): string | null {
  if (rawUrl === null || rawUrl === undefined || rawUrl.trim() === '') return null;
  try {
    const parsed = new URL(rawUrl.trim());
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return null;
  }
}

export interface DescribeProfileSourceOptions {
  readonly source: string | null | undefined;
  readonly testDatabaseUrl: string | null | undefined;
  readonly envFileText: string | null;
  readonly fhirBaseUrl: string | null | undefined;
  readonly fhirToken: string | null | undefined;
  /** 测试注入护栏（默认读 process.env，与真实读取路径同一口径） */
  readonly env?: Record<string, string | undefined>;
}

export function describeProfileSource(options: DescribeProfileSourceOptions): ProfileSourceDescriptorReport {
  const limits = resolveProfileReadLimits(options.env);
  const kind = (options.source ?? '').trim().toLowerCase();

  if (kind === '' || kind === 'memory') {
    return {
      kind: 'memory',
      transport: 'none',
      authMode: 'none',
      configured: true,
      servingReads: true,
      timeoutMs: limits.timeoutMs,
      maxRows: limits.maxRows,
      limitsEnforced: false,
      writePolicy: 'read-only',
      baseOrigin: null,
      tokenPresent: false,
      reasonCode: null,
    };
  }

  if (kind === 'test-db-readonly') {
    try {
      const target = parseTestDatabaseUrl(options.testDatabaseUrl, options.envFileText);
      return {
        kind: 'test-db-readonly',
        transport: 'pg-readonly',
        authMode: 'none',
        configured: true,
        servingReads: true,
        timeoutMs: limits.timeoutMs,
        maxRows: limits.maxRows,
        limitsEnforced: true,
        writePolicy: 'read-only',
        baseOrigin: originOf(target.url),
        tokenPresent: false,
        reasonCode: null,
      };
    } catch (error) {
      const code = error instanceof HealthProfileSourceError ? error.code : 'INVALID_CONNECTION_STRING';
      return {
        kind: 'test-db-readonly',
        transport: 'pg-readonly',
        authMode: 'none',
        configured: false,
        servingReads: false,
        timeoutMs: limits.timeoutMs,
        maxRows: limits.maxRows,
        limitsEnforced: true,
        writePolicy: 'read-only',
        baseOrigin: null,
        tokenPresent: false,
        reasonCode: code,
      };
    }
  }

  if (kind === 'fhir-gateway') {
    const check = checkFhirGatewayConfig(options.fhirBaseUrl ?? null, options.fhirToken ?? null);
    const tokenPresent = (options.fhirToken ?? '').trim() !== '';
    const reasonCode = check.ok ? null : (check.problems[0] ?? 'SOURCE_NOT_CONFIGURED');
    return {
      kind: 'fhir-gateway',
      transport: 'http-fhir',
      authMode: 'bearer-token',
      configured: check.ok,
      // 网关端口尚未接入路由装配（拍板前不改变现网行为）：即便配置合法也不接读流量
      servingReads: false,
      timeoutMs: limits.timeoutMs,
      maxRows: limits.maxRows,
      limitsEnforced: true,
      writePolicy: 'read-only',
      baseOrigin: check.ok ? originOf(check.baseUrl) : null,
      tokenPresent,
      reasonCode,
    };
  }

  return {
    kind: 'unknown',
    transport: 'none',
    authMode: 'none',
    configured: false,
    servingReads: false,
    timeoutMs: limits.timeoutMs,
    maxRows: limits.maxRows,
    limitsEnforced: false,
    writePolicy: 'read-only',
    baseOrigin: null,
    tokenPresent: false,
    reasonCode: 'INVALID_CONNECTION_STRING',
  };
}
