# 直连迁移第三批（pages/admin）· r81/S62 第 10 批

- 批次：r81/S62 第 10 批（B10-1）
- 日期：2026-12-25
- 范围：`web/src/pages/admin` 下 28 个受版本管理的页面文件 + 1 个被 `.gitignore` 忽略的历史页面，共 **29 个 raw `fetch` 调用点**
- 结论：29 个调用点全部改走统一请求层 `@/api/client` 的 `get<T>()`；门禁实测 `fetch` 绝对路径 **1695 → 1666（-29）**，基线显式下调到 1666，差额 0

## 1. 迁移规则（沿用第一批口径）

| 项 | 处理 |
|---|---|
| `const resp = await fetch('/api/v1/x')` + `resp.json()` + `json.code !== 0` 判定 | 整体删除，替换为 `await get<T>('/x')`（`get` 自带 `/api/v1` 前缀、Bearer、X-CSRF-Token、信封 `code===0` 解包、401 清令牌跳登录、非 0 抛 `ApiError`） |
| 查询串 | 原样保留在 path 里（模板字符串或字面量），不做二次编码改造 |
| `catch` 分支与 `finally` | 原样保留：兜底文案、`setError(...)`、`setData(null)` / `setReport(null)` 一律不动 |
| 手写 `Authorization` / `Bearer` | 本批 29 个调用点原本 **0 处**，无需删除 |
| `AbortController` / `signal` | 本批原本 **0 处**，无需向 `get` 传第三参 |
| Blob 下载 / SSE / rawBody 透传 / upload | 本批 **0 处**，仍按设计保留在 fetch 上，不进迁移面 |
| 方法 | 全部 GET，仅 `import { get } from '@/api/client'`，未引入 `post/put/del` |

## 2. 清单（29 个调用点 / 类型参数）

| # | 文件 | path（去掉 `/api/v1` 前缀后） | 泛型 |
|---|---|---|---|
| 1 | `web/src/pages/admin/AIBrainV2Outpatient/index.tsx` | `/ai-brain/v2/outpatient` | `OutpatientView` |
| 2 | `web/src/pages/admin/AnesthesiaDeep/index.tsx` | `/surgery/anesthesia/deep` | `DeepAnesthesiaMgmt` |
| 3 | `web/src/pages/admin/AntibioticDeep/index.tsx` | `` `/pharmacy/antibiotic/deep?${qs}` `` | `DeepData` |
| 4 | `web/src/pages/admin/BloodClosureSla/index.tsx` | `/blood/closure-sla` | `ClosureSlaResp` |
| 5 | `web/src/pages/admin/BloodDeep/index.tsx` | `` `/blood/deep?${qs}` `` | `DeepResp` |
| 6 | `web/src/pages/admin/ConsumableSpd/index.tsx` | `/consumable/spd` | `DeepConsumableMgmt` |
| 7 | `web/src/pages/admin/CoverageFix/index.tsx` | `/admin/test/coverage-fix` | `CoverageFixPayload` |
| 8 | `web/src/pages/admin/CoverageGap/index.tsx` | `/admin/test/coverage-gap` | `CoverageGapPayload` |
| 9 | `web/src/pages/admin/EquipmentDeep/index.tsx` | `/equipment/deep` | `DeepEquipmentMgmt` |
| 10 | `web/src/pages/admin/HrDeep/index.tsx` | `/hr/deep` | `HrDeepResponse` |
| 11 | `web/src/pages/admin/InfectionDeep/index.tsx` | `` `/infection/deep?${qs}` `` | `DeepData` |
| 12 | `web/src/pages/admin/LogSecurity/index.tsx` | `/admin/security/log-verify` | `LogSecurityView` |
| 13 | `web/src/pages/admin/MaskConfig/index.tsx` | `/admin/security/mask-config` | `MaskConfigSnapshot` |
| 14 | `web/src/pages/admin/NursingDeep/index.tsx` | `/nursing/deep` | `NursingDeepResponse` |
| 15 | `web/src/pages/admin/OpsMonitor/index.tsx` | `/admin/ops/monitoring` | `OpsMonitorView` |
| 16 | `web/src/pages/admin/PartyCulture/index.tsx` | `/party/culture` | `CultureView` |
| 17 | `web/src/pages/admin/Performance/Benchmark/index.tsx` | `/admin/performance/benchmark` | `BenchmarkResponse` |
| 18 | `web/src/pages/admin/Performance/FirstLoad/index.tsx` | `/admin/performance/firstload` | `FirstLoadResponse` |
| 19 | `web/src/pages/admin/Performance/Frontend/index.tsx` | `/admin/performance/frontend` | `FrontendPerformanceView` |
| 20 | `web/src/pages/admin/Performance/Optimize/index.tsx` | `/admin/performance/optimize` | `PerfOptimizeResponse` |
| 21 | `web/src/pages/admin/Performance/index.tsx` | `/admin/performance` | `PerformanceSummary` |
| 22 | `web/src/pages/admin/forecast/Trend/index.tsx` | `/admin/forecast?days=7` | `ForecastResponse` |
| 23 | `web/src/pages/admin/group/Dashboard/index.tsx` | `/admin/group/dashboard` | `DashboardResponse` |
| 24 | `web/src/pages/admin/healthCheckup/Report/index.tsx` | `` `/patient/checkup/${encodeURIComponent(checkupId)}` `` | `CheckupReport` |
| 25 | `web/src/pages/admin/infection/Realtime/index.tsx` | `/admin/infection/realtime` | `RealtimeView` |
| 26 | `web/src/pages/admin/jciReview/Checklist/index.tsx` | `/admin/review/checklist` | `ChecklistResp` |
| 27 | `web/src/pages/admin/kpi/Dashboard/index.tsx` | `/admin/kpi?period=2026&prevPeriod=2025` | `KpiResponse` |
| 28 | `web/src/pages/admin/metrics/Dashboard/index.tsx` | `/admin/metrics` | `MetricsDashboard` |
| 29 | `web/src/pages/admin/Logs/index.tsx`（**被忽略页，见 §5**） | `` `/admin/logs?${q}` `` | `LogsResponse` |

## 3. 行为差异（逐条可判定，非"看起来一样"）

| 场景 | 迁移前 | 迁移后 | 判定 |
|---|---|---|---|
| 信封 `code !== 0` | 页面自己判 `json.code !== 0`，走 `setError(json.message \|\| '兜底文案')` + 置空数据 + `return` | `get()` 抛 `ApiError`，被同一 `catch` 接住，走 `setError(e.message)` + 置空数据 | 等价（错误分支与数据置空一致）；差异仅在文案来源：优先取信封 `message`，信封无 `message` 时取 `ApiError` 的默认文案，页面的硬编码兜底文案不再兜这一路。本批未逐页改动兜底文案，属可接受差异并在此备案 |
| HTTP 非 2xx / 网络异常 | `resp.json()` 在 5xx HTML 上抛 SyntaxError，`e.message` 为解析错误 | `get()` 抛 `ApiError`（带状态码与信封 message） | 变更：错误文案更准确，`catch` 分支与置空行为不变 |
| 401 | 各页自己渲染"加载失败"，令牌不清 | 统一层清令牌并跳登录，页面 `catch` 仍会跑一次 `setError`（跳转覆盖） | 变更且为预期：鉴权失效统一处理 |
| 成功态取数 | `setData(json.data as T)` | `setData(await get<T>(path))` | 等价（同一 `data` 字段，`T` 类型未改） |

未改动：所有类型定义、UI 结构、文案常量、`qs`/`q` 构造逻辑、`useCallback` 依赖数组、`finally` 里的 `setLoading(false)`。

## 4. 实测证据（本机实跑，非推断）

| 项 | 命令 | 结果 |
|---|---|---|
| 类型检查 | `web` 下 `node ..\node_modules\typescript\bin\tsc --noEmit` | **EXIT=0**（无 `error TS`；本批 28 个文件零报错） |
| 组件测试 | `bun x vitest run src/components/healthProfile/__tests__/ProvenanceTrendCard.test.tsx` | **7 passed** |
| 直连棘轮 | `bun run scripts/ci/legacyApiPrefixCodemod.ts --gate` | 自检 PASS；`fetch` 绝对路径 **1666**；`[ratchet] 基线=1666｜实测=1666｜差额=0｜PASS`；`[exempt] 清单 3｜命中 3｜漂移 0｜PASS` |
| 迁移残留 | 28 个改动文件逐文件 `Select-String 'fetch\('` | **0 处**（`resp.json` / `json.code` / `json.data` 亦 0） |
| 存量口径复核 | `git archive HEAD web/src` 快照后 `--root=` 复扫 HEAD 版本 | HEAD 受管文件实测 **1694**；磁盘口径 1695（+1 为 §5 的忽略页 `Logs/index.tsx`），与上批记录基线 1695 对齐 |

## 5. 本批发现的存量问题（只登记，未擅自处置）

`web/src/pages/admin/Logs/index.tsx`（M132-C 管理员系统日志查询页）**从未入库**：`web/.gitignore:12` 的 `logs` 规则（本意忽略日志输出目录）在 Windows 上按大小写不敏感命中 `Logs/` 目录，导致该页面自创建起一直被忽略。

事实：

1. `git ls-tree -r HEAD -- web/src` 中无该文件；`git check-ignore -v` 命中 `web/.gitignore:12:logs`；
2. 全仓 `web/src` 无任何 import/路由引用该页面（孤立页，当前不参与构建产物路由）；
3. codemod 门禁按磁盘扫描，因此该页在迁移前为基线贡献 1 处 `fetch` 绝对路径（1694 + 1 = 1695）。本批已把它一并迁到 `get`，使其不再污染磁盘口径读数。

处置建议（**待拍板，本批不代答**）：是否修正 ignore 规则（如 `logs/` 改为根锚定或加 `!src/pages/admin/Logs/`）并把该页正式入库，或确认其为废弃页后删除。两者都会改变门禁扫描面与仓库文件集，不宜由巡检单方面决定。

**第 11 批（2026-12-27）补记：** 该页状态登记为「**存在（工作树有）但未入库、无路由引用**」，处置仍未拍板；同时新增守卫用例 `web/src/pages/admin/__tests__/logsPageIsolation.test.ts`（3 断言），一旦有人给它挂路由（含 `lazy import`、相对路径、`import.meta.glob`）即判红，防止「本机能跑、其他克隆 404」。详见 `docs/ops/api-layer-consolidation-batch4-20261227.md` §7。

## 6. 与基线/豁免清单的关系

- `reports/ci/fetch-absolute-baseline.json`：`baseline` 1695 → **1666**，`updatedAt` 2026-12-25，`history` 追加第 10 批条目，`evidence.batch3MigrationDoc` 指向本文。
- 棘轮语义不变：**只降不抬**，本次为下降方向，属允许变更；未改动 `gateBaseline`、未删用例、未放宽断言。
- 豁免清单 `reports/ci/api-client-exemptions.json` 仍为 3 条、命中 3、漂移 0；本批未新增豁免，也未把任何调用点塞进豁免来凑数。

## 7. 下一批（第 4 批）口径提示

- 台账 `reports/ci/fetch-absolute-inventory-20261223.json` 里无标记、单调用、非 Blob/SSE/rawBody/upload 的页面仍是主力面；本批已消化 29 处，剩余同一形态约 1.0k 量级，可按每批 30 左右推进。
- 继续遵守：每批必跑 `pg-integration`（见 `docs/ops/patrol-brief-template.md`）、棘轮基线随批显式下调、简报不手抄数字。

Copyright (c) 2026 杭州健澜科技有限公司
