/**
 * 健澜AI原生医院操作系统OS - 外部 RAG 知识库提供者适配器（可插拔）
 *
 * 把外部 RAG 引擎（HTTP 检索型提供者；另预留外部可视化编排面）的 HTTP 检索结果，
 * 适配为编排层 SPI `IRagRetriever`。编排内核、医疗工具注册表、PHI 隔离与证据收口
 * 全部留在本系统，外部引擎只提供候选知识片段，不参与医疗结论判定。
 *
 * 边界与安全：
 *  - 外部片段权威级别统一记为 `general`，不冒充指南/药典；`authoritativeOnly` 下会被剔除；
 *  - 外部服务不可用（网络/超时/非 2xx/解析失败）降级为空片段，不抛断链、不臆造结果；
 *  - API Key 仅用于 Authorization 头，不写进片段元数据、不落日志；
 *  - 适配器不直接读取环境变量，配置由装配层注入（便于测试与多租户隔离）。
 *
 * 外部 HTTP 检索接口（见 docs/ops/external-rag-integration.md）：
 *   POST {baseUrl}/api/v1/retrieval
 *   Header: Authorization: Bearer <apiKey>
 *   Body:   { question, dataset_ids: string[], page_size, similarity_threshold }
 *   Resp:   { code: 0, data: { chunks: [{ id, content, document_keyword,
 *             document_id, kb_id, similarity, term_similarity, vector_similarity }] } }
 *
 * Copyright (c) 2026 健澜科技. All rights reserved.
 */

import type { IRagRetriever, RagChunk, RagQuery } from '../engine/runtime.js';

/**
 * 外部提供者类型：
 *  - `http-rag`：已接入的 HTTP 型 RAG 检索引擎；
 *  - `visual-flow`：预留的外部可视化编排面，独立检索端点固化前不发请求。
 */
export type ExternalRagProvider = 'http-rag' | 'visual-flow';

/** 外部 RAG 装配配置（由装配层从环境/配置中心解析后注入） */
export interface ExternalRagConfig {
  /** 提供者标识 */
  provider: ExternalRagProvider;
  /** 服务根地址，如 http://127.0.0.1:9380（内网/loopback，不指向公网） */
  baseUrl: string;
  /** 外部 API Key；仅用于鉴权头 */
  apiKey?: string;
  /** 本地知识库名 -> 外部数据集/知识库 ID 映射；未配置时按原名透传 */
  knowledgeBaseMap?: Record<string, string>;
  /** 调用超时（毫秒），默认 8000 */
  timeoutMs?: number;
  /** 可注入 fetch 实现（测试用）；缺省用全局 fetch */
  fetchImpl?: ExternalRagFetch;
  /** 外部调用失败观测回调（不携带医疗正文，仅阶段/状态/消息） */
  onError?: (error: ExternalRagError) => void;
}

export interface ExternalRagError {
  stage: 'request' | 'status' | 'parse';
  message: string;
  upstreamStatus?: number;
}

/** 外部分块原始结构（字段均可缺省，宽松子集） */
interface RawExternalChunk {
  id?: string;
  chunk_id?: string;
  content?: string;
  similarity?: number;
  score?: number;
  term_similarity?: number;
  vector_similarity?: number;
  document_keyword?: string;
  doc_name?: string;
  document_id?: string;
  kb_id?: string;
  title?: string;
}

/** 外部 HTTP 响应最小形状（不绑定完整 DOM/Node Response，便于测试注入桩） */
export interface ExternalRagHttpResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
}

/** 外部 fetch 最小签名（测试可注入桩；生产取全局 fetch） */
export type ExternalRagFetch = (url: string, init: RequestInit) => Promise<ExternalRagHttpResponse>;

/** 外部检索响应（外层 code 非 0 视为业务失败） */
interface ExternalRetrievalResponse {
  code?: number;
  message?: string;
  data?: {
    chunks?: RawExternalChunk[];
  };
}

const DEFAULT_TIMEOUT_MS = 8_000;

function clamp01(n: number): number {
  if (Number.isNaN(n) || !Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

/** 提取外部分块相关度：优先 similarity，回退 score/term/vector，缺省 0 */
function rawScore(chunk: RawExternalChunk): number {
  const v = chunk.similarity ?? chunk.score ?? chunk.term_similarity ?? chunk.vector_similarity;
  return typeof v === 'number' ? v : 0;
}

/**
 * 外部分块 -> 编排层 RagChunk（纯函数，便于单测）。
 * 外部片段权威级别固定为 general，不提升为指南/标准。
 */
export function mapExternalChunk(raw: RawExternalChunk, datasetId: string, provider: ExternalRagProvider): RagChunk {
  const content = raw.content ?? '';
  const source = raw.document_keyword ?? raw.doc_name ?? raw.title ?? datasetId;
  return {
    id: raw.id ?? raw.chunk_id ?? `${datasetId}-${hashString(content)}`,
    content,
    score: clamp01(rawScore(raw)),
    source,
    title: raw.title,
    authorityLevel: 'general',
    metadata: {
      provider,
      datasetId,
      documentId: raw.document_id,
      kbId: raw.kb_id,
      rawScore: rawScore(raw),
    },
  };
}

/** 确定性短哈希（仅用于缺省分块 id，不做安全用途） */
function hashString(input: string): string {
  let h = 5381;
  for (let i = 0; i < input.length; i += 1) h = ((h << 5) + h + input.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

/**
 * 外部 RAG 提供者适配器。
 *
 * 实现 SPI `IRagRetriever`：`hasKnowledgeBase` 按登记集合判定；`retrieve` 走外部 HTTP 检索，
 * 失败降级为空片段。
 */
export class ExternalRagAdapter implements IRagRetriever {
  private readonly cfg: Required<Omit<ExternalRagConfig, 'apiKey' | 'knowledgeBaseMap' | 'fetchImpl' | 'onError'>> &
    Pick<ExternalRagConfig, 'apiKey' | 'knowledgeBaseMap' | 'fetchImpl' | 'onError'>;

  constructor(config: ExternalRagConfig) {
    if (!config.baseUrl || config.baseUrl.trim() === '') {
      throw new Error('ExternalRagAdapter: baseUrl 不能为空');
    }
    if (config.provider !== 'http-rag' && config.provider !== 'visual-flow') {
      throw new Error(`ExternalRagAdapter: 不支持的 provider ${String(config.provider)}`);
    }
    this.cfg = {
      ...config,
      provider: config.provider,
      baseUrl: config.baseUrl.replace(/\/$/, ''),
      timeoutMs: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    };
  }

  /** 知识库登记判定：配置了映射表则按表命中，未配置默认放行（与自研适配器同口径） */
  hasKnowledgeBase(name: string): boolean {
    const map = this.cfg.knowledgeBaseMap;
    if (!map || Object.keys(map).length === 0) return true;
    return Object.prototype.hasOwnProperty.call(map, name);
  }

  async retrieve(query: RagQuery): Promise<RagChunk[]> {
    const externalIds = this.resolveDatasetIds(query.knowledgeBases);
    if (externalIds.length === 0 || query.query.trim() === '') return [];

    const raw = await this.callRetrieval(query, externalIds);
    if (!raw) return [];

    const chunks = (raw.data?.chunks ?? [])
      .map((c) => mapExternalChunk(c, externalIds[0], this.cfg.provider))
      .filter((c) => c.content.trim() !== '' && c.score >= query.scoreThreshold);

    const filtered = query.authoritativeOnly
      ? chunks.filter((c) => c.authorityLevel && c.authorityLevel !== 'general')
      : chunks;

    return filtered.slice(0, query.topK);
  }

  /** 本地知识库名 -> 外部数据集 ID；映射表命中优先，否则原名透传 */
  private resolveDatasetIds(localBases: readonly string[]): string[] {
    const map = this.cfg.knowledgeBaseMap;
    const ids = localBases
      .map((name) => (map && Object.prototype.hasOwnProperty.call(map, name) ? map[name] : name))
      .filter((id): id is string => Boolean(id && id.trim() !== ''));
    return [...new Set(ids)];
  }

  /** 调用外部检索；失败返回 null（由上层降级为空片段） */
  private async callRetrieval(query: RagQuery, datasetIds: string[]): Promise<ExternalRetrievalResponse | null> {
    if (this.cfg.provider === 'visual-flow') {
      // 预留的外部可视化编排面检索端点尚未在本仓固化；接入时补请求/映射。
      this.reportError({ stage: 'request', message: 'visual-flow provider 检索端点尚未接入，本轮不发请求' });
      return null;
    }

    const fetchImpl: ExternalRagFetch = this.cfg.fetchImpl ?? globalThis.fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.cfg.timeoutMs);
    let res: ExternalRagHttpResponse;
    try {
      res = await fetchImpl(`${this.cfg.baseUrl}/api/v1/retrieval`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(this.cfg.apiKey ? { Authorization: `Bearer ${this.cfg.apiKey}` } : {}),
        },
        body: JSON.stringify({
          question: query.query,
          dataset_ids: datasetIds,
          page_size: query.topK,
          similarity_threshold: query.scoreThreshold,
        }),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      this.reportError({ stage: 'request', message: (err as Error).message });
      return null;
    }
    clearTimeout(timer);

    if (!res.ok) {
      this.reportError({ stage: 'status', message: `HTTP ${res.status}`, upstreamStatus: res.status });
      return null;
    }

    let body: ExternalRetrievalResponse;
    try {
      body = (await res.json()) as ExternalRetrievalResponse;
    } catch (err) {
      this.reportError({ stage: 'parse', message: (err as Error).message });
      return null;
    }

    if (typeof body.code === 'number' && body.code !== 0) {
      this.reportError({ stage: 'parse', message: `业务码 ${body.code}${body.message ? `：${body.message}` : ''}` });
      return null;
    }
    return body;
  }

  private reportError(error: ExternalRagError): void {
    this.cfg.onError?.(error);
  }
}

/** 装配工厂：按配置构造外部 RAG 检索适配器 */
export function createExternalRagRetriever(config: ExternalRagConfig): IRagRetriever {
  return new ExternalRagAdapter(config);
}
