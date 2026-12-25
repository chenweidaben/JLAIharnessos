# 统一层收敛 · 第二批迁移说明（2026-12-23 · 第 9 批）

## 1. 背景与判据

第一批（第 8 批）已迁 31 个 `pages/admin` 文件、61 处调用点，保留 3 处 raw fetch。
本批先做鉴权兜底可判定实验（见 `auth-fallback-experiment-20261223.md`），结论：BFF 只认
`Authorization: Bearer`，**不存在 Cookie 会话兜底**；未带 Bearer 的直连受保护端点一律 401。
因此迁移必须把鉴权一并收进统一层 `@/api/client`，不能留“裸 fetch”。

本批选点判据（与实验结论一致）：

1. raw fetch 目标全部在 `/api/v1/...`；
2. 无 Blob 下载、无流式 / SSE、无 `rawBody` 原始 JSON 透传、无文件上传；
3. 简单 JSON 请求（GET 只读为主）；
4. 演示态实测端点 200 / `code=0`，反证无令牌 401、非授权角色 403。

## 2. 迁移文件表（27 个文件 / 27 个调用点）

| # | 文件 | 统一层相对路径 | 类型 |
| --- | --- | --- | --- |
| 1 | `web/src/pages/admin/Alerts/index.tsx` | `/admin/alerts` | `AlertsResponse` |
| 2 | `web/src/pages/admin/Dashboard/index.tsx` | `/admin/dashboard` | `DashboardView` |
| 3 | `web/src/pages/admin/Health/index.tsx` | `/admin/health` | `HealthResponse` |
| 4 | `web/src/pages/admin/DataAsset/index.tsx` | `/admin/data-asset/inventory` | `InventoryResponse` |
| 5 | `web/src/pages/admin/DataGovernance/index.tsx` | `/admin/data/governance` | `DeepResponse` |
| 6 | `web/src/pages/admin/Errors/index.tsx` | `/admin/errors` | `ErrorsResponse` |
| 7 | `web/src/pages/admin/FeedbackAnalysis/index.tsx` | `/admin/feedback/analysis` | `FeedbackAnalysis` |
| 8 | `web/src/pages/admin/IntelligenceScore/index.tsx` | `/admin/intelligence-score?days=30` | `ScoreResponse` |
| 9 | `web/src/pages/admin/InfectionAlerts/index.tsx` | `/admin/infection/alerts` | `AlertsView` |
| 10 | `web/src/pages/admin/AutoLearn/index.tsx` | `/admin/auto-learn/report?days=7` | `LearningReport` |
| 11 | `web/src/pages/admin/EmergencyDeep/index.tsx` | `/admin/emergency/deep` | `DeepResponse` |
| 12 | `web/src/pages/admin/Errors/Monitor/index.tsx` | `/admin/errors/stats?minutes=${win}` | `ErrorStatsView` |
| 13 | `web/src/pages/admin/AutoLearnDeep/index.tsx` | `/admin/auto-learn/deep?days=7` | `EvolutionReport` |
| 14 | `web/src/pages/admin/AuthFix/index.tsx` | `/admin/security/auth-verify` | `AuthFixView` |
| 15 | `web/src/pages/admin/PerfDeep/index.tsx` | `/admin/performance/deep-audit` | `PerfDeepView` |
| 16 | `web/src/pages/admin/PerfOptimize/index.tsx` | `/admin/performance/deep-optimize` | `PerfDeepOptimizeView` |
| 17 | `web/src/pages/admin/PerfOptV2/index.tsx` | `/admin/performance/v2` | `PerfOptV2View` |
| 18 | `web/src/pages/admin/QualityDeep/index.tsx` | `/admin/quality/deep?dept=${encodeURIComponent(d)}` | `DeepResponse` |
| 19 | `web/src/pages/admin/QualityMonitor/index.tsx` | `/admin/quality/monitor` | `QualityMonitor` |
| 20 | `web/src/pages/admin/Roadmap/index.tsx` | `/admin/roadmap` | `RoadmapView` |
| 21 | `web/src/pages/admin/CodeQuality/index.tsx` | `/admin/quality/code` | `QualityView \| null` |
| 22 | `web/src/pages/admin/CodeQualityDeep/index.tsx` | `/admin/code/deep-quality` | `DeepQualityView \| null` |
| 23 | `web/src/pages/admin/code/Quality/index.tsx` | `/admin/code/quality` | `QualityView \| null` |
| 24 | `web/src/pages/admin/QualityGate/index.tsx` | `/admin/quality-gate` | `QualityGateView \| null` |
| 25 | `web/src/pages/admin/QualityGateV2/index.tsx` | `/admin/quality-gate/v2` | `QualityGateV2View \| null` |
| 26 | `web/src/pages/admin/DataQuality/index.tsx` | `/admin/data-quality/report?table=${table}&period=${period}` | `QualityReportData` |
| 27 | `web/src/pages/admin/AuditLog/index.tsx` | `/admin/audit/logs${qs ? `?${qs}` : ''}` | `AuditLogResponse` |

> 第 27 条为本批**落地时补迁**：补丁内 26 处只能把实测从 1722 降到 1696，与基线 1695 差 1
> （原文档把「26 处」写成「−27」，属未跑先写的口径错误，见 §4）。为使「实测 = 基线」同时继续下降，
> 额外迁移审计日志查询页 1 处（同一套机械替换，管理端点，admin Bearer 可读）。

## 3. 改法（逐文件同一套机械替换）

- 新增 `import { get } from '@/api/client';`；
- 删除页面内手写的 `fetch` → `resp.json()` → `code !== 0` 信封判定；
- 改为 `setData(await get<TYPE>('<rel>'))`（或 `setReport(...)` / `setData(await get<TYPE | null>(...))`）；
- 前缀、Bearer、CSRF、信封 `code===0`、401 清令牌跳登录统一由 `@/api/client` 承接。

### 行为差异（不遮掩）

- **错误展示**：原页面在 `code !== 0` 时取 `json.message`；统一层在非 0 时抛 `ApiError{code,message,traceId}`，
  页面 `catch` 展示 `e.message`，语义等价；`message` 兜底文案沿用原页面。
- **401 处理**：原页面不感知令牌失效；统一层在 401 时清令牌并跳 `/login`（既有统一层行为）。
- **CSRF**：只读 GET 不强制 CSRF；统一层在写方法上自动带 `X-CSRF-Token`。
- **未迁的反例**：`/admin/feedback/analysis` 在演示态 nurse 角色也可读（权限码 `feedback:view` 对护士开放），
  这是权限面事实，不影响本次迁移正确性，探针证据已如实记录。

## 4. 读数对照

| 口径 | 迁移前 | 迁移后 | 差额 |
| --- | --- | --- | --- |
| 起点 HEAD `f3a1d048` 干净树实测 | 1722 | — | — |
| 补丁内 26 处迁移后实测（本地实跑） | 1722 | 1696 | -26 |
| 补迁 `AuditLog` 1 处后实测（最终） | 1722 | 1695 | -27 |
| 棘轮基线（history 末条） | 1722 | 1695 | -27 |

- 本批最终迁移 **27 个文件 / 27 个调用点**，实测 = 基线 = 1695，`[ratchet] 基线=1695｜实测=1695｜差额=0｜PASS`。
- **口径纠错留痕**：原稿把 26 处写成「1722→1695（−27）」，属算术/实测不一致；落地时先测到 1696，
  才补迁第 27 处使数字成立。此类「文档先写、实测后补」正是本批 P0 收口门禁要防的失效模式，故在此保留原文错误与修正过程。
- 基线已走既有 `planFetchAbsoluteBaselineUpdate()` 下调到 **1695**，history 追加「r81/S62 第 9 批」条目，
  未抬升、未加豁免表。

## 5. 保留点（不迁，纳入可判定豁免清单）

- `web/src/pages/admin/Backup/index.tsx`：GET `/admin/backup/export`（Blob 下载，读 `Content-Disposition`）；
- `web/src/pages/admin/Backup/index.tsx`：POST `/admin/backup/import`（`rawBody` 原始 JSON 透传）；
- `web/src/pages/admin/Import/index.tsx`：POST `/admin/import/patients`（`rawBody` 原始 JSON 透传）。

其余尚未迁移且带特殊语义的页面（SSE 流式、Blob 导出、文件上传）留在后续批次，
清单标记见 `reports/ci/fetch-absolute-inventory-20261223.json` 的 `flags`。

## 6. 证据

- 迁移探针：`reports/ci/admin-api-migration-batch2-probe-20261223.json`
  （26 端点 admin Bearer 200 / `code=0`；无令牌 401；nurse 反证 25 例 403/401、1 例权限开放；PHI admin 200 / nurse 403）。
- 兜底实验：`reports/ci/cookie-fallback-probe-20261223.json`。
- 直连台账：`reports/ci/fetch-absolute-inventory-20261223.json`。
