# 外部 RAG 提供者对接说明（RAGFlow / FastGPT）

- 所属：健澜AI原生医院操作系统OS · 编排层适配器
- 关联 ADR：[017-外部RAG与智能体平台选型决策](../adr/017-外部RAG与智能体平台选型决策.md)
- 代码：`src/orchestrator/adapters/externalRagAdapter.ts`
- 测试：`tests/unit/orchestrator/externalRagAdapter.test.ts`

## 1. 定位

外部 RAG 适配器实现编排层 SPI `IRagRetriever`，把外部开源 RAG 引擎的 HTTP 检索结果映射为内核 `RagChunk`。适配器是**可插拔提供者**：装配层按配置注入，未配置外部 RAG 时工作流走自研检索或 Mock，零外网不发任何请求。

```
编排内核（合规 / 收口）
  └─ IRagRetriever ──┬─ RetrievalEngineRagAdapter（自研检索引擎）
                      ├─ MockRagRetriever（演示 / 测试）
                      └─ ExternalRagAdapter ── HTTP ── RAGFlow（首选）
                                          └─ FastGPT（预留，未接端点）
```

## 2. SPI 契约（来自 engine/runtime.ts）

| 接口 | 方法 | 说明 |
|---|---|---|
| `IRagRetriever` | `retrieve(query: RagQuery): Promise<RagChunk[]>` | 按查询返回候选片段；失败降级为空数组 |
| `IRagRetriever` | `hasKnowledgeBase(name: string): boolean` | 知识库登记判定 |
| `RagQuery` | `knowledgeBases / query / topK / scoreThreshold / strategy / authoritativeOnly` | 检索入参 |
| `RagChunk` | `id / content / score(0-1) / source / title? / authorityLevel? / metadata?` | 归一后的片段 |

## 3. 配置项

适配器不直接读取环境变量；配置由装配层解析后构造注入（便于多租户隔离与测试替换）。

| 配置项 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `provider` | `'ragflow' \| 'fastgpt'` | 是 | — | 提供者；`fastgpt` 为预留位，本轮不发请求 |
| `baseUrl` | `string` | 是 | — | 服务根地址，内网 / loopback，如 `http://127.0.0.1:9380` |
| `apiKey` | `string` | 否 | — | 仅用于 `Authorization: Bearer` 头，不入元数据、不落日志 |
| `knowledgeBaseMap` | `Record<string,string>` | 否 | — | 本地知识库名 → 外部数据集 ID；未配置按原名透传 |
| `timeoutMs` | `number` | 否 | `8000` | 调用超时（毫秒） |
| `fetchImpl` | `typeof fetch` | 否 | 全局 `fetch` | 测试注入 mock；生产无需传 |
| `onError` | `(error) => void` | 否 | — | 失败观测回调，仅携带阶段 / 状态 / 消息，不含医疗正文 |

### 推荐环境变量（装配层读取，前缀 `EXTERNAL_RAG_`）

| 环境变量 | 对应配置 | 示例 |
|---|---|---|
| `EXTERNAL_RAG_PROVIDER` | `provider` | `ragflow` |
| `EXTERNAL_RAG_BASE_URL` | `baseUrl` | `http://127.0.0.1:9380` |
| `EXTERNAL_RAG_API_KEY` | `apiKey` | `ragflow-xxxxxxxx` |
| `EXTERNAL_RAG_TIMEOUT_MS` | `timeoutMs` | `8000` |
| `EXTERNAL_RAG_KB_MAP` | `knowledgeBaseMap` | `{"kb1":"ds-100","kb2":"ds-200"}`（JSON） |

未设置 `EXTERNAL_RAG_BASE_URL` 时，装配层应**跳过**外部适配器，回退自研 / Mock。

## 4. RAGFlow 对接（已固化）

### 4.1 部署依赖（私有化）

RAGFlow 1.0 单二进制运行，依赖以下中间件（以官方 compose 为准）：

- 文档引擎：Elasticsearch / Infinity / OceanBase 之一
- 元数据：MySQL
- 对象存储：MinIO
- 缓存：Kvrocks
- 消息：NATS JetStream
- 分析：ClickHouse
- 硬件：4c16g、50GB 磁盘；DeepDoc 版式 / OCR / 表格识别为 CPU 推理

### 4.2 检索请求

`POST {baseUrl}/api/v1/retrieval`

```json
{
  "question": "胸痛鉴别",
  "dataset_ids": ["ds-100"],
  "page_size": 5,
  "similarity_threshold": 0.5
}
```

Header：`Authorization: Bearer <apiKey>`、`Content-Type: application/json`。

### 4.3 字段映射

| RAGFlow 原始字段 | 内核 `RagChunk` | 备注 |
|---|---|---|
| `id` / `chunk_id` | `id` | 缺省按内容哈希生成 |
| `content` | `content` | 空内容片段剔除 |
| `similarity` / `score` / `term_similarity` / `vector_similarity` | `score` | 取首个存在值；clamp 到 0-1 |
| `document_keyword` / `doc_name` / `title` | `source` | 溯源引用 |
| `title` | `title` | 可缺省 |
| — | `authorityLevel` | 固定 `general`，不提升为指南 / 标准 |
| `document_id` / `kb_id` / `datasetId` / `rawScore` / `provider` | `metadata` | 不含 API Key |

### 4.4 响应结构

```json
{
  "code": 0,
  "data": {
    "chunks": [
      {
        "id": "d78435d1...",
        "content": "胸痛鉴别流程",
        "document_keyword": "胸痛指南.pdf",
        "document_id": "doc-1",
        "kb_id": "ds-100",
        "similarity": 0.967
      }
    ]
  }
}
```

外层 `code` 非 0 视为业务失败，返回空片段。

## 5. 降级与安全边界

- **网络 / 超时 / 非 2xx / JSON 解析失败 / 业务码非 0**：返回 `[]`，经 `onError` 记录阶段与状态，不抛断链、不臆造结果。
- **阈值过滤**：`score < scoreThreshold` 剔除。
- **权威限定**：`authoritativeOnly=true` 时，外部 `general` 片段全部剔除（外部片段不冒充权威来源）。
- **TopK**：达标片段按 `topK` 截断。
- **Key 保护**：API Key 仅用于鉴权头；不写入 `metadata`、不出现在错误消息或日志。
- **地址边界**：`baseUrl` 限定内网 / loopback；生产不得指向公网检索服务。

## 6. 装配示例

```ts
import { createExternalRagRetriever } from '@/orchestrator/adapters/externalRagAdapter.js';

// 装配层从环境变量解析后注入；baseUrl 为空则回退自研 / Mock
const rag = process.env.EXTERNAL_RAG_BASE_URL
  ? createExternalRagRetriever({
      provider: (process.env.EXTERNAL_RAG_PROVIDER ?? 'ragflow') as 'ragflow',
      baseUrl: process.env.EXTERNAL_RAG_BASE_URL,
      apiKey: process.env.EXTERNAL_RAG_API_KEY,
      timeoutMs: Number(process.env.EXTERNAL_RAG_TIMEOUT_MS) || undefined,
      knowledgeBaseMap: process.env.EXTERNAL_RAG_KB_MAP
        ? JSON.parse(process.env.EXTERNAL_RAG_KB_MAP)
        : undefined,
      onError: (e) => logger.warn({ stage: e.stage, status: e.upstreamStatus }, e.message),
    })
  : new RetrievalEngineRagAdapter(engine);
```

## 7. FastGPT 预留位

`fastgpt` provider 已在类型与构造校验中预留；其独立检索端点未在本仓固化前，`retrieve` 不发外部请求、返回空片段并经 `onError` 标注。待二期核验 FastGPT 稳定检索 / MCP 端点后，在适配器内补请求体与响应映射，不改动 SPI 与调用方。

## 8. 验证

- 单测：`bun test tests/unit/orchestrator/externalRagAdapter.test.ts`
- 覆盖：构造校验、知识库登记、请求组装与鉴权头、字段映射与归一、阈值 / 权威限定 / TopK 过滤、四类失败降级、空查询短路、FastGPT 预留不发请求。

## 9. 二期待办

1. RAGFlow 私有化部署 Compose 与数据集 ID 台账；
2. 文档接入与切片管道，引用溯源回链到内核片段；
3. 按知识库 / 场景在装配层开关外部提供者；
4. 核验 FastGPT 检索 / MCP 端点后补 `fastgpt` 映射。
