# 第五批 pages/admin 直连迁移 + 统一请求层非 JSON 能力（r81/S62 第 12 批 · 2026-12-27）

## 1 结论

| 项 | 实测 |
| --- | --- |
| 收掉的直连 | `pages/admin` 内 6 处字面量直连：`Migrations` 2（GET 状态 + POST 执行）、`reports/Export` 1（Blob 下载 + 响应头计数）、`Backup` 2（Blob 导出 + rawBody 导入）、`Import` 1（rawBody 透传） |
| 迁移文件数 | **4**（`Migrations`、`reports/Export`、`Backup`、`Import`） |
| 棘轮读数 | `fetch 直连基线=1622｜实测=1622｜差额=0｜PASS`（1628 → 1622，下降 6） |
| 可判定豁免清单 | **0 条 / 命中 0 / 漂移 0 / PASS**（原 3 条全部退役，不再是"豁免长期挂着"） |
| `pages/admin` 字面量残留 | **0** |
| web tsc / 根 tsc | 均 **exit 0** |
| 定向单测 | `web/src/api` + `web/src/pages/admin` + `web/src/router` + 画像域 = **23 文件 210 例全绿**；根侧 `tests/unit` 三个相关文件 **20 pass / 0 fail** |

产出命令（计数不手写）：

```powershell
# 棘轮 + 豁免（同时打印实测与基线）
bun run scripts/ci/legacyApiPrefixCodemod.ts --gate

# pages/admin 字面量残留（应为 0）
Get-ChildItem -Recurse -File -Include *.tsx,*.ts -Path web\src\pages\admin |
  Where-Object { $_.FullName -notmatch '__tests__' } |
  Select-String -Pattern 'fetch\s*\(\s*[''"`]/api/v1'
```

## 2 为什么这次能把「整文件跳过」的两个文件也迁掉

上一批的跳过理由是**技术能力缺口**，不是业务差异：统一层只会 `resp.json()` 解信封，拿不到响应头、也发不了非 JSON body。本批先补能力，再谈迁移，顺序不能反。

`web/src/api/client.ts` 新增（既有 `request/get/post/put/del` 语义与错误契约零改动）：

| 能力 | 签名 | 用途 |
| --- | --- | --- |
| 二进制响应 | `requestFile(path, opts) → { blob, filename, status, headers }`、快捷 `getFile(path, query?, signal?)` | Blob 下载；`filename` 由 `filenameFromContentDisposition` 解析（同时认 RFC 5987 `filename*=UTF-8''…` 与 `filename="x"`）；响应头原样保留供 `X-Report-Row-Count` 等自定义头读取 |
| 文本响应 | `requestText(path, opts) → { text, status, headers }` | 非 JSON 文本端点 |
| 流式响应 | `requestStream(path, opts) → { body, status, headers }` | 大文件边下边处理，不经 blob 整块进内存 |
| 原始 body 直通 | `postRaw<T>(path, rawBody, opts)` | `rawBody` 直通（字符串/FormData/Blob/URLSearchParams/ArrayBuffer），不被 `JSON.stringify` 改写；字符串默认 `application/json`，`contentType` 可覆盖，结构化 body 不硬塞 Content-Type 交给运行时带 boundary |
| 请求头覆盖 | `RequestOptions.headers / contentType` | 调用方需要附加头时使用，`Authorization` 与 `X-CSRF-Token` 双提交语义保留 |

**错误语义同源**：`throwIfNotOk` 对非 2xx 先尝试按信封取 `message`/`code`/`traceId`（网关返回 HTML 时回落到状态码文案），401 与业务未认证仍清令牌跳登录——所以二进制/文本路径的失败不会把错误页当文件交给页面。

## 3 逐文件迁移与行为差异

| 文件 | 改动 | 行为差异（写清，不用"看起来一样"带过） |
| --- | --- | --- |
| `Migrations/index.tsx` | GET → `get<MigrationSummary>('/admin/migrations')`；POST → `post('/admin/migrate/run', { dryRun })` | 业务码失败原本由页面判 `code !== 0` 并 `message.error`，现在统一层抛 `ApiError`，页面 catch 后同一处 `message.error`；文案来源从信封 `message` 变成 `ApiError.message`（内容同源） |
| `Migrations` 写路径 | 新增「演练（dry-run）」；「执行」受 `ADMIN_WRITE_ACTIONS_ENABLED` 控制 | 写动作默认开启（保持既有行为），`VITE_ADMIN_WRITE_ACTIONS=0` 一行环境变量即回退只读：执行按钮置灰 + 说明文案，只读面板与演练不受影响 |
| `reports/Export/index.tsx` | `getFile('/admin/reports/export', { type, format, pageSize, startDate, endDate, department })` | 原页面自己判 `resp.ok` / 解析 `Content-Disposition` 正则 / 读 `X-Report-*` 头；现在头与文件名由统一层解析后回传，非 2xx 由统一层抛 `ApiError`（服务端信封 `message` 优先），页面只 `setNotice` |
| `Backup/index.tsx` | 导出 → `getFile('/admin/backup/export')`；导入 → `postRaw('/admin/backup/import', text, { contentType: 'application/json' })` | 报文格式不变（rawBody 仍是原始 JSON 文本，不再被 `JSON.stringify` 二次序列化——这也是当初豁免的理由，能力补齐后理由消失） |
| `Import/index.tsx` | 导入 → `postRaw('/admin/import/patients', text, { contentType: 'application/json' })` | 同上；模板下载链路原本就走 `get`，未动 |

## 4 只读侧与 dry-run（写动作批次的开局）

- **只读侧**：`reports/Export` 新增「报表口径（只读）」块，数据来自 BFF 既有 `GET /admin/reports/export/meta`（`{ reportTypes, formats }`），失败只在口径区提示、不阻塞导出。
- **dry-run**：`POST /migrate/run` 支持 `{ "dryRun": true }`，只做 `buildMigrationDescriptors` 取待执行清单，返回 `{ dryRun, planned: [{version, filename}], summary, message }`；**不调用** `runSingleMigration` / `runPendingMigrations`，**不写** `schema_migrations`，**不登记**失败。缺省（缺体 / `false` / 非 JSON）保持原执行行为。
- **可回退**：写按钮由 `ADMIN_WRITE_ACTIONS_ENABLED` 统一控制（单一来源 `web/src/config.ts`），回退不改代码。

## 5 遗留与下一批候选

- **棘轮盲区：变量式 `fetch(url)` 20 处**（`pages/admin` 下 `BudgetDeep`、`DigitalTwin`、`finance/Report`、`PerformanceDeep` 等）。它们拼出的 URL 是变量，棘轮的「字面量」正则扫不到，属**已知盲区**而非已迁移；本批未动，登记为下一批候选（需先把 URL 构造收敛到一处再迁移）。
- `ApiDocs` 的 `fetch('/api/openapi.json')` 不在 `/api/v1` 命名空间下，属 OpenAPI 文档静态资源，未纳入。
- 变量式之外的裸 `fetch` 在 `web/src` 其他非 admin 页面仍有存量，由历史前缀门禁与棘轮持续压降。

## 6 红线遵守

只 loopback、零院内库写入、只追加 + ff、不改门禁阈值与 `gateBaseline`、不删用例不改断言、未跑不写成通过；豁免清单的退役是**能力补齐**后的结果，不是放宽判据（`scripts/ci/apiClientExemptionCheck.ts` 判红规则一字未改）。
