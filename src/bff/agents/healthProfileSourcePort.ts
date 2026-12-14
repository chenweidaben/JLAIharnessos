/**
 * 健康画像域 · 数据源端口契约（S31-C1：为「FHIR 网关 vs 直连只读库」拍板做**无决策前提**的工程准备）
 *
 * 定位：把「取画像原始包」抽象成一个端口（port），让拍板结果只体现为**换一行装配**
 * （`resolveHealthProfileSourcePort` 的 kind），而不是重构。本模块**不选型、不预设**：
 *  - `memory` → 零 IO 演示源（`MemoryHealthProfileSource` 适配）；
 *  - `test-db-readonly` → 只读库源（`TestDbReadOnlyHealthProfileSource` 适配，铁律不变）；
 *  - `fhir-gateway` → HTTP 实现（S31 交付契约+桩，S32-C1 补上真实传输层 `healthProfileFhirTransport`）：
 *    只 GET、禁重定向、只吃 `application/fhir+json`、响应体上限、分页跳数上限、令牌不进错误；
 *    未配置抛 `SOURCE_NOT_CONFIGURED`（零请求），**默认不装配**（kind 默认 memory），路由行为不变。
 *
 * 共同不变量（`tests/unit/healthProfileSourcePort.test.ts` 对三个实现逐一断言）：
 *  1) fail-closed：配置非法/缺失一律显式抛错，绝不静默降级成「看起来能用」的数据源；
 *  2) 零写入：实现侧不得产生写语句/写方法（只读事务 + 语句白名单 + HTTP 只用 GET）；
 *  3) 超时上限：`descriptor.timeoutMs` ∈ (0, PROFILE_READ_TIMEOUT_MAX_MS]，超上限回落默认；
 *  4) 错误分类一致：任何失败都收敛成 `HealthProfileSourceError`，且 `classifyProfileReadFailure`
 *     能归入既有六类原因码（不新增「未分类」通道）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import {
  createFetchFhirTransport,
  FHIR_HTTP_ACCEPT,
  FHIR_HTTP_MAX_PAGINATION_HOPS,
  FHIR_HTTP_STATUS_TO_CODE,
  FHIR_PAGINATION_BUNDLE_MULTIPLE_NEXT_REASON,
  FHIR_PAGINATION_MULTIPLE_NEXT_REASON,
  type FhirHttpTransport,
  isSameOrigin,
  mapFhirHttpStatus,
  parseHttpLinkHeaderNext,
  sanitizeUrlForMessage,
} from './healthProfileFhirTransport.js';
import { markFhirTransportAssembled, recordFhirTransportOperationOutcome } from './healthProfileFhirTransportMetrics.js';
import { recordProfileEvidenceBucket } from './healthProfileEvidenceBuckets.js';
import { operationOutcomeEvidenceCode, parseOperationOutcome } from './healthProfileOperationOutcome.js';
import {
  type HealthProfileBundleRead,
  type HealthProfileSource,
  HealthProfileSourceError,
  type HealthProfileSourceErrorCode,
  isHealthProfileSourceError,
  PROFILE_READ_TIMEOUT_MAX_MS,
  type ProfileReadLimits,
  type ProfileSourceKind,
  resolveProfileReadLimits,
} from './healthProfileSource.js';

export type HealthProfilePortKind = ProfileSourceKind | 'fhir-gateway';

/** 传输方式：零 IO / PG 只读事务 / FHIR HTTP（桩阶段尚未发出） */
export type HealthProfileTransport = 'none' | 'pg-readonly' | 'http-fhir';

export type HealthProfileAuthMode = 'none' | 'bearer-token';

export interface HealthProfileSourceDescriptor {
  readonly kind: HealthProfilePortKind;
  /** 是否已具备可用配置（false 时 read() 必抛 SOURCE_NOT_CONFIGURED / 构造期抛错） */
  readonly configured: boolean;
  readonly transport: HealthProfileTransport;
  readonly authMode: HealthProfileAuthMode;
  readonly timeoutMs: number;
  readonly maxRows: number;
  /** 只读承诺（所有实现一致；测试逐一断言） */
  readonly writePolicy: 'read-only';
}

export interface HealthProfileSourcePort {
  readonly descriptor: HealthProfileSourceDescriptor;
  /**
   * 取「快照前的原始包 + 元信息」。
   * `asOf` 为本次读取口径时点（ISO-8601）：直连库实现用于审计对齐，网关实现用作 `asOf` 查询参数。
   */
  read(patientRef: string, asOf: string): Promise<HealthProfileBundleRead>;
}

/** 患者引用口径（与路由 `PATIENT_REF_RE` 一致）：字母数字与 . _ : -，长度 1-64 */
const PATIENT_REF_RE = /^[A-Za-z0-9._:-]{1,64}$/;

export function assertPortPatientRef(patientRef: string): void {
  if (!PATIENT_REF_RE.test(patientRef)) {
    throw new HealthProfileSourceError('PROFILE_READ_QUERY', `patientRef 非法：${JSON.stringify(patientRef)}`);
  }
}

export function assertPortAsOf(asOf: string): void {
  if (typeof asOf !== 'string' || asOf.trim() === '' || Number.isNaN(Date.parse(asOf))) {
    throw new HealthProfileSourceError('PROFILE_READ_QUERY', `asOf 必须是 ISO-8601 时点，收到 ${JSON.stringify(asOf)}`);
  }
}

/** 超时上限不变量：descriptor 与 limits 必须落在 (0, 上限] */
function assertTimeoutBound(limits: ProfileReadLimits): ProfileReadLimits {
  if (!Number.isInteger(limits.timeoutMs) || limits.timeoutMs <= 0 || limits.timeoutMs > PROFILE_READ_TIMEOUT_MAX_MS) {
    throw new HealthProfileSourceError(
      'PROFILE_READ_TIMEOUT',
      `超时配置越界：${limits.timeoutMs}ms（允许范围 1..${PROFILE_READ_TIMEOUT_MAX_MS}）`,
    );
  }
  if (!Number.isInteger(limits.maxRows) || limits.maxRows <= 0) {
    throw new HealthProfileSourceError('PROFILE_READ_LIMIT_EXCEEDED', `行数上限非法：${limits.maxRows}`);
  }
  return limits;
}

// ---------------------------------------------------------------------------
// 既有实现的端口适配（不改既有类，只加一层「同一契约」外壳：拍板后换装配即可）
// ---------------------------------------------------------------------------

const ADAPTER_DESCRIPTOR: Record<ProfileSourceKind, Omit<HealthProfileSourceDescriptor, 'timeoutMs' | 'maxRows'>> = {
  memory: { kind: 'memory', configured: true, transport: 'none', authMode: 'none', writePolicy: 'read-only' },
  'test-db-readonly': {
    kind: 'test-db-readonly',
    configured: true,
    transport: 'pg-readonly',
    authMode: 'none',
    writePolicy: 'read-only',
  },
  // S36-C2：网关端口经 `asReadSource()` 适配成路由可读源时，descriptor 口径与端口实现一致
  'fhir-gateway': {
    kind: 'fhir-gateway',
    configured: true,
    transport: 'http-fhir',
    authMode: 'bearer-token',
    writePolicy: 'read-only',
  },
};

export class SourceAdapterPort implements HealthProfileSourcePort {
  readonly descriptor: HealthProfileSourceDescriptor;

  constructor(
    private readonly source: HealthProfileSource,
    limits: ProfileReadLimits = resolveProfileReadLimits(),
  ) {
    const bounded = assertTimeoutBound(limits);
    this.descriptor = {
      ...ADAPTER_DESCRIPTOR[source.kind],
      timeoutMs: bounded.timeoutMs,
      maxRows: bounded.maxRows,
    };
  }

  async read(patientRef: string, asOf: string): Promise<HealthProfileBundleRead> {
    assertPortPatientRef(patientRef);
    assertPortAsOf(asOf);
    return this.source.read(patientRef);
  }
}

/** 把任意既有实现包成端口（拍板前/后的装配差异只在这里） */
export function asHealthProfileSourcePort(
  source: HealthProfileSource,
  limits?: ProfileReadLimits,
): HealthProfileSourcePort {
  return new SourceAdapterPort(source, limits);
}

/**
 * S36-C2：端口 → 路由只读接口的适配（端口 `read(patientRef, asOf)`，路由只传 `patientRef`）。
 *
 * `asOf` 由调用方时钟给出（路由用请求时刻），不在这里编造；`kind` 取端口 descriptor，
 * 读结果的 `kind` 仍由实现如实返回（网关恒 `fhir-gateway`）。适配层不加任何 IO、不改任何取值。
 */
export class PortReadSource implements HealthProfileSource {
  readonly kind: ProfileSourceKind;

  constructor(
    private readonly port: HealthProfileSourcePort,
    private readonly clock: () => string = () => new Date().toISOString(),
  ) {
    this.kind = port.descriptor.kind;
  }

  read(patientRef: string): Promise<HealthProfileBundleRead> {
    return this.port.read(patientRef, this.clock());
  }
}

/** 把端口包成路由可读源（S36-C2：装配点只在这里，路由代码不出现端口细节） */
export function asReadSource(
  port: HealthProfileSourcePort,
  clock?: () => string,
): HealthProfileSource {
  return new PortReadSource(port, clock);
}

// ---------------------------------------------------------------------------
// FHIR 网关桩：HTTP 契约 + 错误码映射（零网络调用）
// ---------------------------------------------------------------------------

/** 网关 HTTP 契约（**声明**，不执行；传输层等拍板） */
export const FHIR_GATEWAY_HTTP_CONTRACT = {
  method: 'GET',
  /** FHIR R4 `$everything` 操作：取该患者的整包（等价现有「取整包」能力） */
  pathTemplate: '/Patient/{patientRef}/$everything',
  queryParams: ['asOf'] as const,
  accept: 'application/fhir+json',
  /** 鉴权头占位：真实令牌由 `FHIR_GATEWAY_TOKEN` 注入，日志/描述里一律以 `***` 呈现 */
  authHeader: 'Authorization',
  authScheme: 'Bearer',
  /** 只读承诺：唯一允许的方法 */
  allowedMethods: ['GET'] as const,
} as const;

/** 网关 HTTP 状态 → 既有错误码（**错误分类一致**不变量的唯一出口；S32-C1 起与传输层同一张表） */
export const FHIR_GATEWAY_STATUS_TO_CODE: Readonly<Record<number, HealthProfileSourceErrorCode>> = FHIR_HTTP_STATUS_TO_CODE;

export function mapFhirGatewayStatus(status: number): HealthProfileSourceErrorCode {
  return mapFhirHttpStatus(status);
}

export interface FhirGatewayOptions {
  readonly baseUrl?: string | null;
  readonly token?: string | null;
  readonly limits?: ProfileReadLimits;
  /**
   * 注入 HTTP 传输（单测指向 loopback mock / 探-headed 探针）；缺省用真实 `fetch` 实现。
   * 仍不改变「默认未配置即零外发」：未配置时 read() 在构造请求前就抛 `SOURCE_NOT_CONFIGURED`。
   */
  readonly transport?: FhirHttpTransport;
  /** 分页 `next` 最大跟随跳数（默认 3） */
  readonly maxPaginationHops?: number;
}

export interface FhirGatewayRequestPlan {
  readonly method: 'GET';
  readonly url: string;
  readonly headers: { readonly Accept: string; readonly Authorization: string };
  readonly timeoutMs: number;
}

/**
 * S33-C2 配置启动自检（纯函数，**永不回显令牌明文/长度**）：
 *  - 协议：`https://` 任意主机；`http://` 仅 loopback（127.0.0.1 / localhost / ::1）；
 *  - 禁止 userinfo（`user:pass@`）、禁止查询串与片段（避免把令牌/参数写进基址）；
 *  - 尾斜杠归一：去掉全部尾部 `/`，且归一后路径不得出现 `//`（拼接请求路径时才不会出现双斜杠）；
 *  - 令牌：非空且长度 ≥ `FHIR_GATEWAY_TOKEN_MIN_LENGTH`（**只判长度，不判内容、不落明文**）。
 * 返回的 `problems` 只含机器可读原因串，绝不含 baseUrl 原文中的凭据或令牌。
 */
export const FHIR_GATEWAY_TOKEN_MIN_LENGTH = 16;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export const FHIR_GATEWAY_CONFIG_PROBLEMS = {
  baseMissing: 'base-url-missing',
  baseUnparsable: 'base-url-unparsable',
  scheme: 'base-url-scheme-not-https-or-loopback',
  userinfo: 'base-url-has-userinfo',
  query: 'base-url-has-query',
  fragment: 'base-url-has-fragment',
  doubleSlash: 'base-url-has-double-slash',
  tokenMissing: 'token-missing',
  tokenTooShort: `token-too-short-min-${FHIR_GATEWAY_TOKEN_MIN_LENGTH}`,
} as const;

/** 配置问题机器码（与数组同源，供 descriptor 的 reasonCode 与三侧断言复用） */
export type FhirGatewayConfigProblem = (typeof FHIR_GATEWAY_CONFIG_PROBLEMS)[keyof typeof FHIR_GATEWAY_CONFIG_PROBLEMS];

export interface FhirGatewayConfigCheck {
  readonly ok: boolean;
  /** 归一后的基址（尾斜杠已去掉；不可解析时为空串） */
  readonly baseUrl: string;
  readonly problems: readonly FhirGatewayConfigProblem[];
}

export function checkFhirGatewayConfig(baseUrlRaw: string | null | undefined, tokenRaw: string | null | undefined): FhirGatewayConfigCheck {
  const problems: FhirGatewayConfigProblem[] = [];
  const rawBase = (baseUrlRaw ?? '').trim();
  let baseUrl = '';
  if (rawBase === '') {
    problems.push(FHIR_GATEWAY_CONFIG_PROBLEMS.baseMissing);
  } else {
    let parsed: URL | null = null;
    try {
      parsed = new URL(rawBase);
    } catch {
      problems.push(FHIR_GATEWAY_CONFIG_PROBLEMS.baseUnparsable);
    }
    if (parsed !== null) {
      const loopback = LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
      const schemeOk = parsed.protocol === 'https:' || (parsed.protocol === 'http:' && loopback);
      if (!schemeOk) problems.push(FHIR_GATEWAY_CONFIG_PROBLEMS.scheme);
      if (parsed.username !== '' || parsed.password !== '') problems.push(FHIR_GATEWAY_CONFIG_PROBLEMS.userinfo);
      if (parsed.search !== '') problems.push(FHIR_GATEWAY_CONFIG_PROBLEMS.query);
      if (parsed.hash !== '') problems.push(FHIR_GATEWAY_CONFIG_PROBLEMS.fragment);
      const path = parsed.pathname.replace(/\/+$/, '');
      if (path.includes('//')) problems.push(FHIR_GATEWAY_CONFIG_PROBLEMS.doubleSlash);
      baseUrl = `${parsed.origin}${path}`;
    }
  }

  const token = (tokenRaw ?? '').trim();
  if (token === '') problems.push(FHIR_GATEWAY_CONFIG_PROBLEMS.tokenMissing);
  else if (token.length < FHIR_GATEWAY_TOKEN_MIN_LENGTH) problems.push(FHIR_GATEWAY_CONFIG_PROBLEMS.tokenTooShort);

  return { ok: problems.length === 0, baseUrl: problems.length === 0 ? baseUrl : '', problems };
}

export interface FhirGatewayStartupLog {
  readonly event: 'health_profile_fhir_gateway_startup';
  readonly configured: boolean;
  /** 归一后的基址（不含 userinfo/查询串；未配置为 null） */
  readonly baseUrl: string | null;
  /** 令牌永远只以 `***` 出现（绝不落明文、不落长度） */
  readonly tokenMasked: string | null;
  readonly timeoutMs: number;
  readonly maxRows: number;
  readonly problems: readonly string[];
}

/** 启动自检的结构化日志对象（纯函数；`logFhirGatewayStartup` 负责打印） */
export function describeFhirGatewayStartup(options: FhirGatewayOptions = {}): FhirGatewayStartupLog {
  const limits = assertTimeoutBound(options.limits ?? resolveProfileReadLimits());
  const check = checkFhirGatewayConfig(options.baseUrl ?? null, options.token ?? null);
  const tokenPresent = (options.token ?? '').trim() !== '';
  return {
    event: 'health_profile_fhir_gateway_startup',
    configured: check.ok,
    baseUrl: check.ok ? check.baseUrl : null,
    tokenMasked: tokenPresent ? '***' : null,
    timeoutMs: limits.timeoutMs,
    maxRows: limits.maxRows,
    problems: check.problems,
  };
}

/**
 * 打印启动自检日志（默认走 `console.info`，可注入 sink 做测试）。
 * 日志只含 `***` 与机器可读问题码：任何令牌子串都不会出现在输出里。
 */
export function logFhirGatewayStartup(
  options: FhirGatewayOptions = {},
  log: (line: string) => void = (line) => console.info(line),
): FhirGatewayStartupLog {
  const entry = describeFhirGatewayStartup(options);
  log(JSON.stringify(entry));
  return entry;
}


/**
 * FHIR 网关实现：S31 交付「契约 + 桩」，S32-C1 补上**可测的 HTTP 传输层**，S33-C2 补**配置启动自检**。
 * - 未配置/配置不合法（baseUrl 非 https 且非 loopback、含 userinfo/查询串/片段、令牌 <16）→ `configured=false`，read() 抛 `SOURCE_NOT_CONFIGURED`，**零请求**；
 * - 已配置 → 走 `GET /Patient/{patientRef}/$everything?asOf=`，严守「只 GET / 禁重定向 / 只吃
 *   `application/fhir+json` / 响应体上限 / 分页跳数上限 / 令牌不进错误」；**默认装配仍是 memory**，本类不会被路由实例化。
 */
export class FhirGatewayHealthProfileSource implements HealthProfileSourcePort {
  readonly descriptor: HealthProfileSourceDescriptor;
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly transport: FhirHttpTransport;
  private readonly maxPaginationHops: number;

  constructor(options: FhirGatewayOptions = {}) {
    const limits = assertTimeoutBound(options.limits ?? resolveProfileReadLimits());
    const check = checkFhirGatewayConfig(options.baseUrl ?? null, options.token ?? null);
    this.baseUrl = check.baseUrl;
    this.token = (options.token ?? '').trim();
    this.transport = options.transport ?? createFetchFhirTransport();
    this.maxPaginationHops = options.maxPaginationHops ?? FHIR_HTTP_MAX_PAGINATION_HOPS;
    this.descriptor = {
      kind: 'fhir-gateway',
      configured: check.ok,
      transport: 'http-fhir',
      authMode: 'bearer-token',
      timeoutMs: limits.timeoutMs,
      maxRows: limits.maxRows,
      writePolicy: 'read-only',
    };
  }

  /** 纯函数：产出请求计划（不触碰网络；Authorization 只给占位 `Bearer ***`） */
  buildRequestPlan(patientRef: string, asOf: string): FhirGatewayRequestPlan {
    assertPortPatientRef(patientRef);
    assertPortAsOf(asOf);
    const path = FHIR_GATEWAY_HTTP_CONTRACT.pathTemplate.replace('{patientRef}', encodeURIComponent(patientRef));
    const query = `${FHIR_GATEWAY_HTTP_CONTRACT.queryParams[0]}=${encodeURIComponent(asOf)}`;
    return {
      method: FHIR_GATEWAY_HTTP_CONTRACT.method,
      url: `${this.baseUrl}${path}?${query}`,
      headers: {
        Accept: FHIR_GATEWAY_HTTP_CONTRACT.accept,
        Authorization: `${FHIR_GATEWAY_HTTP_CONTRACT.authScheme} ***`,
      },
      timeoutMs: this.descriptor.timeoutMs,
    };
  }

  /** 真实请求头：令牌只在这里出现一次，永不进入错误消息/日志 */
  private authorizedHeaders(): Record<string, string> {
    return {
      Accept: FHIR_HTTP_ACCEPT,
      Authorization: `${FHIR_GATEWAY_HTTP_CONTRACT.authScheme} ${this.token}`,
    };
  }

  async read(patientRef: string, asOf: string): Promise<HealthProfileBundleRead> {
    assertPortPatientRef(patientRef);
    assertPortAsOf(asOf);
    if (!this.descriptor.configured) {
      throw new HealthProfileSourceError(
        'SOURCE_NOT_CONFIGURED',
        'FHIR 网关未配置或配置不合法：FHIR_GATEWAY_BASE_URL 必须为 https:// 或 loopback http://（127.0.0.1/localhost，禁 userinfo/查询串/片段），且 FHIR_GATEWAY_TOKEN 长度 ≥16；未配置时不发起任何网络请求',
      );
    }

    const plan = this.buildRequestPlan(patientRef, asOf);
    const headers = this.authorizedHeaders();
    const visited = new Set<string>();
    const entries: unknown[] = [];
    let nextUrl: string | null = plan.url;
    let pageIndex = 0;

    while (nextUrl !== null) {
      if (pageIndex > this.maxPaginationHops) {
        throw new HealthProfileSourceError(
          'PROFILE_READ_LIMIT_EXCEEDED',
          `FHIR 网关分页超过 ${this.maxPaginationHops} 跳上限（已取 ${pageIndex} 页）：${sanitizeUrlForMessage(plan.url)}`,
        );
      }
      if (visited.has(nextUrl)) {
        throw new HealthProfileSourceError('PROFILE_READ_QUERY', `FHIR 网关分页出现循环（next 指回已取页）：${sanitizeUrlForMessage(nextUrl)}`);
      }
      if (!isSameOrigin(nextUrl, plan.url)) {
        throw new HealthProfileSourceError(
          'PROFILE_READ_QUERY',
          `FHIR 网关分页 next 指向其它 origin，拒绝跟随：${sanitizeUrlForMessage(nextUrl)}`,
        );
      }
      visited.add(nextUrl);

      const response = await this.transport.get({
        method: 'GET',
        url: nextUrl,
        headers,
        timeoutMs: this.descriptor.timeoutMs,
        hopIndex: pageIndex,
      });

      if (response.status < 200 || response.status >= 300) {
        // S39-C1：错误体里的 OperationOutcome 只作证据（白名单 code / verdict），绝不取 diagnostic 等原文；
        // 权威错误码仍是下面的 mapFhirGatewayStatus(response.status)，两者互不替代。
        recordFhirTransportOperationOutcome(operationOutcomeEvidenceCode(parseOperationOutcome(response.bodyText)));
        const code = mapFhirGatewayStatus(response.status);
        const retry = response.retryAfterMs === null ? '' : `，Retry-After ${Math.ceil(response.retryAfterMs / 1000)}s 后可重试`;
        throw new HealthProfileSourceError(
          code,
          `FHIR 网关返回 HTTP ${response.status}：GET ${sanitizeUrlForMessage(nextUrl)}${retry}`,
        );
      }
      if (response.contentType !== FHIR_HTTP_ACCEPT) {
        throw new HealthProfileSourceError(
          'PROFILE_READ_QUERY',
          `FHIR 网关响应类型必须是 ${FHIR_HTTP_ACCEPT}，收到 ${response.contentType ?? '(none)'}：${sanitizeUrlForMessage(nextUrl)}`,
        );
      }

      let page: unknown;
      try {
        page = JSON.parse(response.bodyText);
      } catch {
        throw new HealthProfileSourceError('PROFILE_READ_QUERY', `FHIR 网关响应不是合法 JSON：${sanitizeUrlForMessage(nextUrl)}`);
      }
      const bundle = asBundleRecord(page);
      if (bundle === null) {
        throw new HealthProfileSourceError('PROFILE_READ_QUERY', `FHIR 网关响应不是 FHIR Bundle：${sanitizeUrlForMessage(nextUrl)}`);
      }
      const pageEntries = asEntryList(bundle.entry);
      entries.push(...pageEntries);
      // S40-C2：分页拒绝码进入有界分桶（只在被拒时记录；拒绝即抛，绝不静默丢一页）。
      // 纯函数 `resolveNextPageUrl` 保持无副作用，计数只在这里做（唯一调用点）。
      try {
        nextUrl = resolveNextPageUrl(bundle, nextUrl, response.linkHeader ?? null);
      } catch (error) {
        recordPaginationEvidenceBucket(error);
        throw error;
      }
      pageIndex += 1;
    }

    return {
      kind: 'fhir-gateway',
      bundle: { resourceType: 'Bundle', type: 'collection', entry: entries },
      statements: [],
      realDataSourceConnected: false,
      stats: null,
    };
  }
}

/**
 * S40-C2：把「分页拒绝」这一次失败计入证据桶。
 *
 * 只在错误消息里**命中固定原因码标记**时记录（两个码来自 `healthProfileFhirTransport.ts` 常量，
 * 不按自由文本匹配）；其它异常原样放过。记录的是码表内的稳定原因码，不是 URL 或任何请求内容。
 */
function recordPaginationEvidenceBucket(error: unknown): void {
  if (!isHealthProfileSourceError(error) || error.code !== 'PROFILE_READ_QUERY') return;
  const message = error.message;
  for (const reason of [FHIR_PAGINATION_MULTIPLE_NEXT_REASON, FHIR_PAGINATION_BUNDLE_MULTIPLE_NEXT_REASON]) {
    if (message.includes(`[${reason}]`)) {
      recordProfileEvidenceBucket(reason);
      return;
    }
  }
}

function asBundleRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  return record.resourceType === 'Bundle' ? record : null;
}

/**
 * Bundle.entry 收敛为「对象数组」：剥掉 null / 标量 / 嵌套数组等脏形状。
 * 分页合并时逐页过滤，避免把非工具能识别的条目带进构建层（也让类型不再是 any[]）。
 */
function asEntryList(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is Record<string, unknown> => typeof item === 'object' && item !== null && !Array.isArray(item),
  );
}

/** Bundle.link[rel=next] 的候选列表（URL 非法一律视为无候选；**不猜**） */
function collectBundleNextLinks(bundle: Record<string, unknown>, currentUrl: string): string[] {
  const links = Array.isArray(bundle.link) ? bundle.link : [];
  const candidates: string[] = [];
  for (const link of links) {
    if (typeof link !== 'object' || link === null) continue;
    const record = link as Record<string, unknown>;
    if (record.relation !== 'next') continue;
    const raw = typeof record.url === 'string' ? record.url.trim() : '';
    if (raw === '') continue;
    try {
      candidates.push(new URL(raw, currentUrl).toString());
    } catch {
      return [];
    }
  }
  return candidates;
}

/**
 * 分页下一页的裁决（S39-C2，**优先级与冲突口径逐字固定**）：
 *  1) `bundle.link[rel=next]` 优先：恰好 1 个 → 直接采用（此时 HTTP `Link` 头即使也有 next 也被忽略，不参与合并）；
 *  2) `bundle` 侧多于 1 个 next → 拒绝（`[PAGINATION_BUNDLE_MULTIPLE_NEXT]`），不猜哪一个才是真的；
 *  3) `bundle` 无 next 时回退 HTTP `Link` 头：恰好 1 个 → 采用；多于 1 个 → 拒绝（`[PAGINATION_MULTIPLE_NEXT]`）；
 *  4) 头畸形（`malformed=true`）→ 视作单页（不跟随、不修补）；
 *  5) 两边都没有 → 单页结束。
 * 同源校验不在此处做——由调用方对最终 URL 统一过 `isSameOrigin`（相对 URL 已按当前页绝对化）。
 */
export function resolveNextPageUrl(
  bundle: Record<string, unknown>,
  currentUrl: string,
  linkHeader: string | null,
): string | null {
  const bundleNext = collectBundleNextLinks(bundle, currentUrl);
  if (bundleNext.length > 1) {
    throw new HealthProfileSourceError(
      'PROFILE_READ_QUERY',
      `FHIR 网关分页出现多个 next（[${FHIR_PAGINATION_BUNDLE_MULTIPLE_NEXT_REASON}] bundle 侧 ${bundleNext.length} 个）：${sanitizeUrlForMessage(currentUrl)}`,
    );
  }
  if (bundleNext.length === 1) return bundleNext[0];

  const header = parseHttpLinkHeaderNext(linkHeader, currentUrl);
  if (header.malformed) return null;
  if (header.next.length > 1) {
    throw new HealthProfileSourceError(
      'PROFILE_READ_QUERY',
      `FHIR 网关分页出现多个 next（[${FHIR_PAGINATION_MULTIPLE_NEXT_REASON}] Link 头 ${header.next.length} 个）：${sanitizeUrlForMessage(currentUrl)}`,
    );
  }
  return header.next[0] ?? null;
}

// ---------------------------------------------------------------------------
// 装配工厂（拍板点：只改这里的 kind；默认仍为 memory，不改变现网行为）
// ---------------------------------------------------------------------------

export interface HealthProfilePortEnv {
  readonly kind?: string | null;
  readonly source?: HealthProfileSource | null;
  readonly fhirBaseUrl?: string | null;
  readonly fhirToken?: string | null;
  readonly limits?: ProfileReadLimits;
}

/**
 * 按 kind 装配端口。
 * - 未指定或 `memory` → 既有内存源适配（默认）；
 * - `test-db-readonly` → 既有只读库源适配（须由调用方注入已构造的实例，铁律在构造期已校验）；
 * - `fhir-gateway` → FHIR 网关桩（零网络）；
 * - 其它取值 → 构造期抛 `INVALID_CONNECTION_STRING`（不静默降级）。
 */
export function resolveHealthProfileSourcePort(env: HealthProfilePortEnv): HealthProfileSourcePort {
  const kind = (env.kind ?? '').trim().toLowerCase();
  if (kind === '' || kind === 'memory') {
    if (env.source === null || env.source === undefined) {
      throw new HealthProfileSourceError('INVALID_CONNECTION_STRING', 'memory 端口需要注入内存源实例（显式装配，不隐式兜底）');
    }
    return asHealthProfileSourcePort(env.source, env.limits);
  }
  if (kind === 'test-db-readonly') {
    if (env.source?.kind !== 'test-db-readonly') {
      throw new HealthProfileSourceError('INVALID_CONNECTION_STRING', 'test-db-readonly 端口需要注入已构造的只读库源实例');
    }
    return asHealthProfileSourcePort(env.source, env.limits);
  }
  if (kind === 'fhir-gateway') {
    const baseUrl = env.fhirBaseUrl ?? process.env.FHIR_GATEWAY_BASE_URL ?? null;
    const token = env.fhirToken ?? process.env.FHIR_GATEWAY_TOKEN ?? null;
    // S33-C2：配置自检 fail-closed —— 非法配置在装配期即抛错，不返回「看起来能用」的端口
    const check = checkFhirGatewayConfig(baseUrl, token);
    if (!check.ok) {
      throw new HealthProfileSourceError(
        'SOURCE_NOT_CONFIGURED',
        `FHIR 网关配置不合法，拒绝装配：${check.problems.join('; ')}（不发起任何请求）`,
      );
    }
    // S34-C2：只有真正装配成功且配置合法，才把传输层标记为「已装配」；未装配时 /transport 恒 available=false
    markFhirTransportAssembled();
    return new FhirGatewayHealthProfileSource({ baseUrl: check.baseUrl, token, limits: env.limits });
  }
  throw new HealthProfileSourceError('INVALID_CONNECTION_STRING', `未知端口 kind="${env.kind}"；只支持 memory / test-db-readonly / fhir-gateway`);
}

/** 失败是否已收敛（供端口契约测试与路由共用，避免「裸字符串」漏网） */
export function isPortFailure(error: unknown): boolean {
  return isHealthProfileSourceError(error);
}

