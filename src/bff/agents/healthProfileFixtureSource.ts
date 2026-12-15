/**
 * 健康画像域 · 本地合成 FHIR 源（S46-C1：真实数据源拍板前的「全链路真跑」载体）
 *
 * 定位（重要，先说清边界）：
 *  - 这不是「新的数据源类型」，而是**用本地合成 FHIR 服务把既有网关读取链路跑满**：
 *    端口类型仍是 `HealthProfileSourcePort`（`FhirGatewayHealthProfileSource`），`descriptor.kind`
 *    如实为 `fhir-gateway`、`transport='http-fhir'`、`writePolicy='read-only'`；
 *    区别于真实网关的只有一点——**注入的传输层是进程内合成实现**，不发任何网络请求。
 *  - 因此它真实驱动的是生产代码路径：配置自检 → 分页 `next` 裁决（bundle 侧优先 / 多个 next 拒绝 /
 *    同源校验 / 跳数上限 / 循环检测）→ 响应类型与 JSON 形状校验 → 状态码→错误码映射 →
 *    OperationOutcome 证据码 → 证据分桶 → 快照构建（`buildHealthProfile` / enforce 映射 /
 *    lookback 窗口）→ 字段级来源标注（`buildFieldProvenance`）。
 *
 * 为什么不做成 `HEALTH_PROFILE_SOURCE=fixture`：
 *  - 开关默认必须全关、且合成源**不得进入现网装配**（`defaultHealthProfileSource()` 不认识它）；
 *  - 新增 kind 会牵动 `ProfileSourceKind` 联合、切换闸登记表、前端类别字典与契约文档，
 *    为「只在测试/演练启用」的能力付契约代价不值得。装配入口只有本模块的工厂函数。
 *
 * 三条与 memory 源对齐的硬约束（测试逐条断言，不是注释承诺）：
 *  1) fail-closed：定义非法（空 bundles / 非 Bundle / 页大小非正整数 / 越界分页 / 未知页）
 *     一律显式抛 `HealthProfileSourceError`，绝不静默降级成空 Bundle；
 *     配置（loopback 基址 + 本地令牌）在构造期自检，不合法直接抛 `SOURCE_NOT_CONFIGURED`；
 *  2) 零网络：传输层纯内存、零 `fetch`；`networkUsed` 恒 `false` 且由测试用「替换 globalThis.fetch
 *     为抛错桩后再读」反向证明；
 *  3) 不泄漏 PHI：错误消息只带 URL（去 query）与机器码，绝不带 patientRef、令牌、
 *     OperationOutcome 的 `diagnostic` / `details.text`；合成包里的姓名/证件/电话只作为
 *     「被剥离」的反证材料进入夹具。
 *
 * 与真实传输层的分工（避免观测口径被污染）：合成传输**不写**传输层计数
 * （`healthProfileFhirTransportMetrics` 的 requests/bytes 只由真实 fetch 传输写），
 * 但会经过 `FhirGatewayHealthProfileSource` 里真实的非 2xx 分支，因此 OperationOutcome 证据码
 * 与分页拒绝分桶仍是真实副作用——测试按需 `resetFhirTransportMetrics()` / `resetProfileEvidenceBuckets()`。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { readFileSync } from 'node:fs';

import {
  FHIR_HTTP_ACCEPT,
  FHIR_HTTP_MAX_BODY_BYTES,
  type FhirHttpRequest,
  type FhirHttpResponse,
  type FhirHttpTransport,
} from './healthProfileFhirTransport.js';
import {
  type HealthProfilePortKind,
  type HealthProfileSourcePort,
  type HealthProfileSourceDescriptor,
  FhirGatewayHealthProfileSource,
} from './healthProfileSourcePort.js';
import { HealthProfileSourceError, type ProfileReadLimits } from './healthProfileSource.js';

/**
 * 合成基址：loopback + 固定路径（不含 userinfo/查询串/片段/双斜杠），能通过
 * `checkFhirGatewayConfig()` 的配置自检。端口只作占位——传输层是进程内的，从不真正连接。
 */
export const FIXTURE_BASE_URL = 'http://127.0.0.1:9/fhir-fixture';

/** 本地合成令牌（仅进程内使用，长度 ≥ 网关自检下限；绝不写 `.env`、绝不进错误/日志） */
export const FIXTURE_LOCAL_TOKEN = 'fixture-local-synthetic-only';

/** 默认每页条目数（3 → 8 条目的富包恰好 3 页，覆盖「首页 + 2 次 next」） */
export const FIXTURE_DEFAULT_PAGE_SIZE = 3;

/** 单页故障注入（只在合成传输里生效；语义与真实上游异常一一对应） */
export interface FixturePageFault {
  /** 非 2xx 状态码（429 / 503 / 500 等，按 `FHIR_HTTP_STATUS_TO_CODE` 映射） */
  readonly status?: number;
  /** 与状态码配套的 `Retry-After`（毫秒；仅用于让错误消息带上可读的等待说明） */
  readonly retryAfterMs?: number | null;
  /** 覆盖响应类型（传非 `application/fhir+json` 可反证「类型不符即拒」） */
  readonly contentType?: string | null;
  /** 覆盖整页正文（畸形 JSON / 非 Bundle 形状反证用） */
  readonly bodyText?: string;
  /** 错误体里的 OperationOutcome 证据码（**只带 code**，不带任何原文） */
  readonly operationOutcomeCode?: string;
  /** 声明耗时；`>= 请求超时上限` 时按传输超时处理（不 sleep 真实时长，避免 CI 计时抖动） */
  readonly delayMs?: number;
  /** 在本页 bundle 里再追加 N 个 `rel=next`（反证「多个 next 直接拒绝」） */
  readonly extraNextLinks?: number;
  /** 把 next 指向别的 origin（反证同源校验） */
  readonly crossOriginNext?: string;
  /** 让 next 指回本页（反证循环检测；真实链路上由 visited 集合拦住） */
  readonly loopNext?: boolean;
}

/** 合成源定义：患者引用 → 完整 Bundle；按 `pageSize` 切片成分页 */
export interface FixtureSourceDefinition {
  readonly bundles: Readonly<Record<string, Record<string, unknown>>>;
  readonly pageSize?: number;
  /** 页序号（0 基）→ 故障；只对当次 read 的页序列生效 */
  readonly faults?: Readonly<Record<number, FixturePageFault>>;
}

/** 合成传输的调用记录（只含 URL 与页序号，不含任何请求头/令牌） */
export interface FixtureTransportCall {
  readonly url: string;
  readonly hopIndex: number;
}

export interface FixtureFhirTransport extends FhirHttpTransport {
  readonly calls: () => readonly FixtureTransportCall[];
  /** 恒 false：合成传输没有任何真实出网路径（常量，不是「观测到的结果」） */
  readonly networkUsed: false;
  /** 已服务的页数（成功返回 2xx 正文的页） */
  readonly servedPages: () => number;
  /** 最近一次 read 的分页页数（首页 + next 跟随数） */
  readonly pageCount: (patientRef: string) => number;
}

type FixtureBundle = Record<string, unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertDefinition(def: FixtureSourceDefinition): { pageSize: number } {
  const refs = Object.keys(def.bundles ?? {});
  if (refs.length === 0) {
    throw new HealthProfileSourceError('PROFILE_READ_QUERY', '合成源定义非法：bundles 为空（拒绝装配成「看起来能用」的空源）');
  }
  const pageSize = def.pageSize ?? FIXTURE_DEFAULT_PAGE_SIZE;
  if (!Number.isInteger(pageSize) || pageSize <= 0) {
    throw new HealthProfileSourceError('PROFILE_READ_QUERY', `合成源定义非法：pageSize 必须是正整数，收到 ${String(pageSize)}`);
  }
  for (const bundle of Object.values(def.bundles)) {
    if (!isRecord(bundle) || bundle.resourceType !== 'Bundle' || !Array.isArray(bundle.entry)) {
      throw new HealthProfileSourceError(
        'PROFILE_READ_QUERY',
        '合成源定义非法：每个条目必须是 resourceType=Bundle 且带 entry 数组的 FHIR Bundle',
      );
    }
  }
  return { pageSize };
}

/** 把整包切成若干页（每页是一个只含该切片 entry 的 Bundle；非末页带 `rel=next`） */
export function fixturePageBundles(
  def: FixtureSourceDefinition,
  patientRef: string,
): readonly FixtureBundle[] {
  const { pageSize } = assertDefinition(def);
  const bundle = def.bundles[patientRef];
  if (bundle === undefined) {
    throw new HealthProfileSourceError(
      'PROFILE_READ_QUERY',
      '合成源未登记该患者引用（未知引用不返回空 Bundle，避免把「没配」看成「没数据」）',
    );
  }
  const entries = Array.isArray(bundle.entry) ? bundle.entry : [];
  const pageCount = Math.max(1, Math.ceil(entries.length / pageSize));
  const pages: FixtureBundle[] = [];
  for (let index = 0; index < pageCount; index += 1) {
    const slice = entries.slice(index * pageSize, (index + 1) * pageSize);
    const page: FixtureBundle = {
      resourceType: 'Bundle',
      type: 'collection',
      entry: slice,
    };
    if (index + 1 < pageCount) {
      page.link = [{ relation: 'next', url: `${FIXTURE_BASE_URL}/Patient/${encodeURIComponent(patientRef)}/$everything?page=${index + 1}` }];
    }
    pages.push(page);
  }
  return pages;
}

/** 页码解析：只认 `page` 查询参数（缺省 0）；非整数一律按非法参数拒绝（不猜） */
function pageIndexOf(url: string): number {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new HealthProfileSourceError('PROFILE_READ_QUERY', '合成传输收到不可解析的 URL');
  }
  const raw = parsed.searchParams.get('page');
  if (raw === null) return 0;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new HealthProfileSourceError('PROFILE_READ_QUERY', `合成传输分页参数非法：page=${JSON.stringify(raw)}`);
  }
  return value;
}

function errorBodyOf(code: string): string {
  // 只带稳定 code，不带任何原文（OperationOutcome 解析器只取白名单 code 作证据）
  return JSON.stringify({ resourceType: 'OperationOutcome', issue: [{ severity: 'error', code }] });
}

/**
 * 合成传输层（纯内存）：按页号返回定义好的正文与故障。
 *
 * 与真实传输的等价点：响应形状（status / contentType / bodyText / retryAfterMs / linkHeader / finalUrl）
 * 和「类型不符即拒、正文超上限即拒」都在同类位置判定；不等价点（且故意不模拟）：
 * 真实网络的分块读流、TLS、重定向协商——合成源不追求网络保真，只追求**判定链保真**。
 */
export function createFixtureFhirTransport(def: FixtureSourceDefinition): FixtureFhirTransport {
  assertDefinition(def);
  const calls: FixtureTransportCall[] = [];
  let servedPages = 0;

  return {
    calls: (): readonly FixtureTransportCall[] => [...calls],
    networkUsed: false,
    servedPages: (): number => servedPages,
    pageCount: (patientRef: string): number => fixturePageBundles(def, patientRef).length,
    async get(request: FhirHttpRequest): Promise<FhirHttpResponse> {
      calls.push({ url: request.url, hopIndex: request.hopIndex });
      const pageIndex = pageIndexOf(request.url);
      const patientRef = (() => {
        const match = /\/Patient\/([^/]+)\/\$everything/.exec(new URL(request.url).pathname);
        return match === null ? '' : decodeURIComponent(match[1]);
      })();
      const pages = fixturePageBundles(def, patientRef);
      const page = pages[pageIndex];
      if (page === undefined) {
        throw new HealthProfileSourceError(
          'PROFILE_READ_QUERY',
          `合成传输分页越界：page=${pageIndex} 超出该患者页数 ${pages.length}`,
        );
      }
      const fault = def.faults?.[pageIndex] ?? {};

      const delayMs = fault.delayMs ?? 0;
      if (delayMs >= request.timeoutMs) {
        // 声明耗时已越过超时上限：按传输中止语义抛出（不真 sleep，保持 CI 确定性）
        throw new HealthProfileSourceError(
          'PROFILE_READ_TIMEOUT',
          `合成传输模拟超时：声明 ${delayMs}ms ≥ 上限 ${request.timeoutMs}ms（未发出真实请求）`,
        );
      }
      if (delayMs > 0) {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, delayMs);
        });
      }

      if (fault.bodyText !== undefined) {
        if (fault.bodyText.length > FHIR_HTTP_MAX_BODY_BYTES) {
          throw new HealthProfileSourceError(
            'PROFILE_READ_LIMIT_EXCEEDED',
            `合成传输响应体 ${fault.bodyText.length} 字节超过上限 ${FHIR_HTTP_MAX_BODY_BYTES}`,
          );
        }
        servedPages += fault.status !== undefined && (fault.status < 200 || fault.status >= 300) ? 0 : 1;
        return {
          status: fault.status ?? 200,
          contentType: fault.contentType === undefined ? FHIR_HTTP_ACCEPT : fault.contentType,
          bodyText: fault.bodyText,
          retryAfterMs: fault.retryAfterMs ?? null,
          linkHeader: null,
          finalUrl: request.url,
        };
      }

      if (fault.status !== undefined && (fault.status < 200 || fault.status >= 300)) {
        const bodyText = errorBodyOf(fault.operationOutcomeCode ?? 'processing');
        return {
          status: fault.status,
          contentType: fault.contentType === undefined ? FHIR_HTTP_ACCEPT : fault.contentType,
          bodyText,
          retryAfterMs: fault.retryAfterMs ?? null,
          linkHeader: null,
          finalUrl: request.url,
        };
      }

      const patched = applyLinkFaults(page, pageIndex, fault, patientRef);
      servedPages += 1;
      return {
        status: fault.status ?? 200,
        contentType: fault.contentType === undefined ? FHIR_HTTP_ACCEPT : fault.contentType,
        bodyText: JSON.stringify(patched),
        retryAfterMs: null,
        linkHeader: null,
        finalUrl: request.url,
      };
    },
  };
}

/**
 * 分页链故障（三种互斥语义，避免「想测 A 却先被 B 拦住」）：
 *  - `extraNextLinks`：在原有 next 之外**追加** N 个 → 反证「多个 next 直接拒绝」；
 *  - `crossOriginNext`：**替换**原有 next 为跨 origin 地址 → 反证同源校验；
 *  - `loopNext`：**替换**原有 next 为指回本页的地址 → 反证循环检测。
 */
function applyLinkFaults(
  page: FixtureBundle,
  pageIndex: number,
  fault: FixturePageFault,
  patientRef: string,
): FixtureBundle {
  const extra = fault.extraNextLinks ?? 0;
  const cross = fault.crossOriginNext;
  const loop = fault.loopNext === true;
  if (extra === 0 && cross === undefined && loop !== true) return page;
  const self = `${FIXTURE_BASE_URL}/Patient/${encodeURIComponent(patientRef)}/$everything`;
  const base = Array.isArray(page.link) ? (page.link as { relation: string; url: string }[]) : [];
  if (extra > 0) {
    const appended: { relation: string; url: string }[] = [];
    for (let i = 0; i < extra; i += 1) {
      appended.push({ relation: 'next', url: `${self}?page=${pageIndex + 1}&n=${i}` });
    }
    return { ...page, link: [...base, ...appended] };
  }
  const replacement: { relation: string; url: string }[] = [];
  if (loop) {
    replacement.push({ relation: 'next', url: `${self}?page=${pageIndex}` });
  }
  if (cross !== undefined) {
    replacement.push({ relation: 'next', url: cross });
  }
  return { ...page, link: replacement };
}

export interface FixtureSourceBundleOptions {
  readonly definition: FixtureSourceDefinition;
  readonly limits?: ProfileReadLimits;
  readonly maxPaginationHops?: number;
}

export interface FixtureSource {
  readonly port: HealthProfileSourcePort;
  readonly descriptor: HealthProfileSourceDescriptor;
  readonly transport: FixtureFhirTransport;
}

/**
 * 装配合成源（**唯一入口**；`descriptor.kind` 如实为 `fhir-gateway`）。
 *
 * 构造期 fail-closed：定义非法 / 超时上限越界 / 配置自检不过 → 直接抛错，
 * 不返回「看起来能用」的端口。默认不会被任何生产装配点调用。
 */
export function createFixtureHealthProfileSource(options: FixtureSourceBundleOptions): FixtureSource {
  assertDefinition(options.definition);
  const transport = createFixtureFhirTransport(options.definition);
  const port = new FhirGatewayHealthProfileSource({
    baseUrl: FIXTURE_BASE_URL,
    token: FIXTURE_LOCAL_TOKEN,
    transport,
    ...(options.limits === undefined ? {} : { limits: options.limits }),
    ...(options.maxPaginationHops === undefined ? {} : { maxPaginationHops: options.maxPaginationHops }),
  });
  const descriptor: HealthProfileSourceDescriptor = port.descriptor;
  if (!descriptor.configured) {
    throw new HealthProfileSourceError(
      'SOURCE_NOT_CONFIGURED',
      '合成源配置自检未通过（基址必须为 loopback、令牌长度必须达标）；拒绝装配',
    );
  }
  return { port, descriptor, transport };
}

/** 端口类型收窄（编译期自证：合成源实现的确实是既有端口契约，而不是另一套接口） */
const _PORT_KIND_GUARD: HealthProfilePortKind = 'fhir-gateway';
void _PORT_KIND_GUARD;

/**
 * 从**本地 JSON 文件**装载合成包（零网络；文件缺失/形状非法一律抛错，不降级）。
 * 文件形如 `{ "patientRef": "p-fixture", "bundle": { ...FHIR Bundle... } }`。
 */
export function loadFixtureBundleFile(path: string, pageSize?: number): FixtureSourceDefinition {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new HealthProfileSourceError('PROFILE_READ_QUERY', '合成包文件不可读（只接受仓库内本地文件，零网络）');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HealthProfileSourceError('PROFILE_READ_QUERY', '合成包文件不是合法 JSON');
  }
  if (!isRecord(parsed)) {
    throw new HealthProfileSourceError('PROFILE_READ_QUERY', '合成包文件顶层必须是对象');
  }
  const patientRef = parsed.patientRef;
  const bundle = parsed.bundle;
  if (typeof patientRef !== 'string' || !isRecord(bundle)) {
    throw new HealthProfileSourceError('PROFILE_READ_QUERY', '合成包文件缺 patientRef 字符串或 bundle 对象');
  }
  return {
    bundles: { [patientRef]: bundle },
    ...(pageSize === undefined ? {} : { pageSize }),
  };
}
