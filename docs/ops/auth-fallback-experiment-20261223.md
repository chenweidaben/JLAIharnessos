# 鉴权兜底实验结论（2026-12-23 · 第 9 批）

## 1. 问题

第 8 批把 31 个 admin 页面的直连 `fetch` 迁到统一层 `@/api/client`，保留 3 处 raw fetch。
收口前需要判定：**未携带 `Authorization: Bearer` 的直连请求，后端是否存在 Cookie 会话兜底**——
若存在，迁移顺序可以放宽；若不存在，任何不带 Bearer 的 raw fetch 在受保护端点上必然 401，
迁移必须把鉴权一并收进统一层，不能留“裸 fetch”。

## 2. 实验方法（可复跑）

- 探针脚本：`scripts/ci/authFallbackProbe.mjs`
- 运行环境：演示 BFF（`DEMO_MODE=1` / `AUDIT_STORE=memory` / 无 `DATABASE_URL`，零院内库、零真实出网）；
  浏览器经静态反代同源访问（页面 origin `127.0.0.1:18501`，上游 `127.0.0.1:18500`）。
- 证据：`reports/ci/cookie-fallback-probe-20261223.json`（`dataSource=demo-memory`、`realDataSourceConnected=false`、`ok=true`）。
- 每个采样端点发四列请求：
  1. **cookieFallback**：无 `Authorization`，先种一条同源 Cookie（模拟“后端 Cookie 兜底”假设）；
  2. **noCookie**：无 `Authorization`、无 Cookie（裸请求基线）；
  3. **bearer**：真 Bearer（`demo-login` 换得 admin JWT）；
  4. **unified**：Bearer + `X-CSRF-Token` 语义（统一层 `@/api/client` 等价路径；GET 只读不强制 CSRF）。
- 采样端点：12 个清单高频 admin 只读 GET + 2 个 PHI 端点（`provenance-summary` / `provenance-trend`）+ 1 个公开探活 `/health`。
- 分类枚举：`COOKIE_FALLBACK_OK` / `BEARER_ONLY_401` / `FORBIDDEN_403` / `PUBLIC_200` / `OTHER`。

## 3. 实测结果

| 分类 | 数量 | 说明 |
| --- | --- | --- |
| `COOKIE_FALLBACK_OK` | 0 | **Cookie 未在任何受保护端点兜底成功** |
| `BEARER_ONLY_401` | 12 | 无令牌 40100，admin Bearer 200 / `code=0`，统一层等价路径同为 200 / `code=0` |
| `FORBIDDEN_403` | 2 | PHI 端点：admin（`*` 权限）200；nurse 40300（缺 `patient_profile:read`） |
| `PUBLIC_200` | 1 | `/health` 纯文本探活，无需鉴权 |
| `OTHER` | 0 | — |

逐端点读数（状态 / 业务 code）：

| 端点 | cookie | noCookie | bearer | unified | nurse（反证） |
| --- | --- | --- | --- | --- | --- |
| `/api/v1/admin/alerts` | 401/40100 | 401/40100 | 200/0 | 200/0 | — |
| `/api/v1/admin/dashboard` | 401/40100 | 401/40100 | 200/0 | 200/0 | — |
| `/api/v1/admin/health` | 401/40100 | 401/40100 | 200/0 | 200/0 | — |
| `/api/v1/admin/data-asset/inventory` | 401/40100 | 401/40100 | 200/0 | 200/0 | — |
| `/api/v1/admin/data/governance` | 401/40100 | 401/40100 | 200/0 | 200/0 | — |
| `/api/v1/admin/data-mart/catalog` | 401/40100 | 401/40100 | 200/0 | 200/0 | — |
| `/api/v1/admin/quality/code` | 401/40100 | 401/40100 | 200/0 | 200/0 | — |
| `/api/v1/admin/errors` | 401/40100 | 401/40100 | 200/0 | 200/0 | — |
| `/api/v1/admin/feedback/analysis` | 401/40100 | 401/40100 | 200/0 | 200/0 | — |
| `/api/v1/admin/intelligence-score` | 401/40100 | 401/40100 | 200/0 | 200/0 | — |
| `/api/v1/admin/infection/alerts` | 401/40100 | 401/40100 | 200/0 | 200/0 | — |
| `/api/v1/admin/auto-learn/report?days=7` | 401/40100 | 401/40100 | 200/0 | 200/0 | — |
| `/api/v1/patient-profile/provenance-summary` | 401/40100 | 401/40100 | 200/0 | 200/0 | 403/40300 |
| `/api/v1/patient-profile/provenance-trend` | 401/40100 | 401/40100 | 400/40000 | 400/40000 | 403/40300 |
| `/health` | 200/— | 200/— | 200/— | 200/— | — |

> 注：`provenance-trend` 在演示内存态返回 400/40000（参数/演示数据限制），未取得 200；
> 该端点的鉴权反证仍由 nurse 403 咬住。此点在迁移证据中如实记录，不写成通过。

## 4. 代码级佐证

`src/bff/middleware/auth.ts` 鉴权只从请求头解析令牌：

- 第 144 行：`const auth = c.req.headers.get('Authorization') ?? '';`
- 全文件**未发现任何读取 Cookie / Cookie 会话的分支**；演示模式下“无 Authorization 即注入 demo/super-admin”的短路已在 P0-7 彻底移除（第 184 行注释）。

## 5. 结论与迁移策略

1. **Cookie 兜底不存在**：受保护端点只认 `Authorization: Bearer <JWT>`；种 Cookie 与裸请求结果一致，均为 401。
2. **迁移到统一层是安全收敛方向**：统一层 `@/api/client` 统一承接前缀、Bearer、CSRF、信封 `code===0` 与 401 跳转；
   实测 Bearer 列与 unified 列读数一致，未出现行为分叉。
3. **本批可安全迁移的文件判据**：
   - raw fetch 目标全部在 `/api/v1/...`；
   - 无 Blob 下载、无流式 / SSE、无 `rawBody` 原始 JSON 透传、无文件上传；
   - 简单 JSON 请求（GET 为主，简单 POST）；
   - 单文件多处调用点优先。
4. **本批不迁移、须列入可判定豁免的保留点**：
   - Blob 下载（读 `Content-Disposition`、响应体是文件流，不走 JSON 信封）；
   - `rawBody` 原始 JSON 透传（后端按原始 body 解析，统一层信封包装会破坏语义）；
   - 流式 / SSE 通道（统一层当前只承接一次性 JSON 响应）；
   - 文件上传（`FormData`/文件体语义特殊）。
5. 清单中其余未迁移文件按上述判据分批收敛；任何“注释说明”都必须升级为可判定豁免条目（文件 + 锚点 + 理由码），
   防止注释随代码漂移。

## 6. 边界声明（未验证项，不得写成通过）

- **Java monolith 侧的 Cookie 会话 / 会话粘滞本轮未验证**：本实验只覆盖 Bun 实现的 BFF 演示内存态；
  若存在 Java 单体网关或反向代理在其侧做 Cookie 换 JWT，其行为不在本次证据内。
- 未连接真实 PostgreSQL、未对接真实 LLM / HIS / EMR / LIS / PACS；`realDataSourceConnected=false`。
- 生产环境配置、会话服务端失效策略、刷新令牌轮换均未在本实验范围。
- 本结论仅对上述采样端点与演示版本有效；版本升级后须重跑探针复核。
