# 第四批 pages/admin 直连迁移（r81/S62 第 11 批 · 2026-12-27）

## 1 结论

| 项 | 实测 |
| --- | --- |
| 迁移文件数 | **35**（全部在 `web/src/pages/admin`，均为受版本管理文件） |
| 迁移调用点 | **39** 处（38 处为棘轮计数的字面量 `fetch('/api/v1/...')` / 模板串；1 处为变量式 `fetch(url)`，不计入棘轮） |
| 棘轮读数 | `legacyApiPrefixCodemod --gate`：`fetch 绝对路径=1628`，基线 1666 → **-38**，差额 0，**PASS** |
| 豁免清单 | 3 条 / 命中 3 / **漂移 0**，PASS（本批未新增豁免） |
| web tsc | `node ..\node_modules\typescript\bin\tsc --noEmit` → **exit 0** |
| 残留（保留点） | `pages/admin` 内仍有 **6** 处直连字面量：Backup 2、Import 1、Migrations 2、reports/Export 1（见 §4） |

### 1.1 「35 文件 / 39 调用点」的产出命令（口径唯一来源）

这两个数**不再手写**，由下面两条命令产出，可随时复跑复核：

```powershell
# ① 文件数：fc2e0966 改动的 web/src 文件共 36 行，其中 1 个是本批带来的测试文件
#    web/src/pages/admin/__tests__/logsPageIsolation.test.ts，故迁移文件数 = 35
git show fc2e0966 --name-only --pretty=format: | Select-String '^web/src/'

# ② 调用点数：本次提交删除的含 fetch( 的行共 39 条，新增 0 条
git show fc2e0966 --unified=0 --pretty=format: -- 'web/src/**' | Select-String '^-' | Select-String 'fetch\(' | Measure-Object
```

棘轮只降 **38** 而不是 39，是因为其中 1 条是变量式 `fetch(url)`（`Twin3DInpatient`），不匹配棘轮的「字面量」正则；该差异在基线与闸门读数是同一口径，不构成矛盾。第 11 批的基线 note 与简报曾出现「34 文件 / 38 调用点」的写法，已在第 12 批按上述命令统一更正为 **35 / 39**（棘轮差额 -38 不变）。


可复现命令（cwd = `D:\jianlan-repos\JLAIharnessos`）：

```powershell
& 'C:\Users\lenovo\.bun\bin\bun.exe' run scripts/ci/legacyApiPrefixCodemod.ts --gate   # exit 0
cd web; & 'C:\Program Files\nodejs\node.exe' ..\node_modules\typescript\bin\tsc --noEmit  # exit 0
```

## 2 迁移写法（与第三批同一范式）

```ts
import { get } from '@/api/client';
// ...
try {
  setData(await get<ResponseType>('/admin/xxx'));
} catch (e) {
  setError(e instanceof Error ? e.message : '加载失败');
  setData(null);
} finally {
  setLoading(false);
}
```

- 路径剥掉 `/api/v1` 前缀（`normalizeApiPath` 幂等，两种写法等价）；模板串 query 原样保留。
- 删除 `resp.json()` + `code !== 0` 分支：`get` 已解信封，`code !== 0` 抛 `ApiError`，`message` 即业务文案。
- try/catch/finally、loading/error 切换、置空行为原样保留；catch 兜底文案取原 `code !== 0` 分支的页面专属文案。

## 3 逐文件清单（35 个文件 / 39 个调用点）

| # | 文件（`web/src/pages/admin/`） | 调用点 | 迁移后残留 `fetch(` |
| --- | --- | --- | --- |
| 1 | `DataMartDeep/index.tsx` | 2 | 0 |
| 2 | `Performance/SlowQueries/index.tsx` | 1 | 0 |
| 3 | `PerformanceOptimizations/index.tsx` | 1 | 0 |
| 4 | `PharmacyDeep/index.tsx` | 1 | 0 |
| 5 | `PharmacyMgmt/index.tsx` | 1 | 0 |
| 6 | `QualitySafety/index.tsx` | 1 | 0 |
| 7 | `RoadmapV5/index.tsx` | 1 | 0 |
| 8 | `SecurityCompliance/index.tsx` | 1 | 0 |
| 9 | `SecurityFix/index.tsx` | 1 | 0 |
| 10 | `SecurityRecheck/index.tsx` | 1 | 0 |
| 11 | `SecurityScan/index.tsx` | 1 | 0 |
| 12 | `SmartAssets/index.tsx` | 1 | 0 |
| 13 | `SystemMap/index.tsx` | 1 | 0 |
| 14 | `SystemMapV2/index.tsx` | 1 | 0 |
| 15 | `TalentDeep/index.tsx` | 1 | 0 |
| 16 | `Trends/index.tsx` | 1 | 0 |
| 17 | `Twin3DInpatient/index.tsx` | 2 | 0 |
| 18 | `TwinDeep/index.tsx` | 1 | 0 |
| 19 | `privacy/Compliance/index.tsx` | 1 | 0 |
| 20 | `satisfaction/AiReport/index.tsx` | 1 | 0 |
| 21 | `security/Report/index.tsx` | 1 | 0 |
| 22 | `selfLearning/Monitor/index.tsx` | 1 | 0 |
| 23 | `wisdom/Dashboard/index.tsx` | 1 | 0 |
| 24 | `ui/AccessibilityVerify/index.tsx` | 1 | 0 |
| 25 | `ui/Consistency/index.tsx` | 1 | 0 |
| 26 | `test/Coverage/index.tsx` | 1 | 0 |
| 27 | `test/CoverageDetail/index.tsx` | 1 | 0 |
| 28 | `test/E2E/index.tsx` | 1 | 0 |
| 29 | `test/Optimizations/index.tsx` | 1 | 0 |
| 30 | `test/Performance/index.tsx` | 1 | 0 |
| 31 | `test/Security/index.tsx` | 1 | 0 |
| 32 | `test/Smoke/index.tsx` | 1 | 0 |
| 33 | `test/UI/index.tsx` | 1 | 0 |
| 34 | `satisfaction/Report/index.tsx` | 1 | 0 |
| 35 | `dataMart/List/index.tsx` | 3（2 GET + 1 POST） | 0 |

## 4 保留点（为什么这 6 处仍直连）

| 文件 | 处数 | 原因 |
| --- | --- | --- |
| `Backup/index.tsx` | 2 | ① 备份导出是 Blob，需读 `Content-Disposition` 取文件名；② 备份导入以原始 JSON 文本作 body（后端 `c.rawBody` 透传），统一层固定 `JSON.stringify` 会改报文。两条均已在 `reports/ci/api-client-exemptions.json` 登记 |
| `Import/index.tsx` | 1 | 同上 rawBody 透传（已豁免） |
| `Migrations/index.tsx` | 2 | 一处是 **POST `/admin/migrate/run` 触发执行待执行迁移**（写动作、影响面大），一处是同页状态读取；写动作与读路径放在同一批里改会让「迁移执行」这件事的变更面不可控，留待写路径专项批次 |
| `reports/Export/index.tsx` | 1 | Blob 下载 + 读 `X-Report-Row-Count` / `X-Report-Total-Rows` 响应头 + 解析 `Content-Disposition`，统一层不暴露响应头 |

## 5 行为差异（逐条登记）

1. **统一鉴权与 CSRF**：迁走的 39 处原本手写 `fetch`，多数**未带** `Authorization`；走 `@/api/client` 后自动带 `Bearer`（有 token 时）与 `X-CSRF-Token`（双重提交）。对 GET 是补齐，对 `dataMart/List` 的写动作（见 §6）是修正。
2. **信封解析位置**：原先每页各写一遍 `json.code !== 0` 判断，现在统一在 `request()` 里判断并抛 `ApiError`；HTTP 401 会清 token 并跳登录（原页面无此分支）。
3. **错误文案来源**：`code !== 0` 时上屏文案从 `json.message || '<页面文案>'` 变为 `ApiError.message`；`catch` 兜底文案沿用原 `code !== 0` 分支的页面专属文案，空数据置空行为不变。
4. **超时**：统一层有 `API_TIMEOUT_MS` 超时控制（`AbortController`），原 raw `fetch` 无超时；超时表现为 `ApiError('请求超时，请稍后重试')`。
5. **baseURL**：统一层拼接 `API_BASE_URL`（默认 `/api/v1`），因此源码里的 `/admin/xxx` 与 `/api/v1/admin/xxx` 落到同一 URL；本批统一写无前缀形态，避免双前缀。

## 6 `dataMart/List` 的写动作：本批唯一一处「顺手修正」

该页「刷新集市」按钮原来是 `fetch('/api/v1/admin/data-mart/{name}/refresh', { method: 'POST' })`：**既不带 `Authorization`，也不带 `X-CSRF-Token`**，与同仓其他写路径（`api/client` 的 `post`）口径不一致 —— 这次随读路径一起改成 `post<T>(...)`，由统一层补 `Bearer` + 双重提交头并解信封。

- 影响面：只在管理端「数据中台 · 数据集市」页的刷新按钮；
- 判定口径：这是**修正**而非等价迁移，已在 `history` 与本文登记；若 BFF 侧对 CSRF 有更严格校验，该按钮从「大概率 401/403」变为「带齐凭据」，属预期方向；
- 未在本批做运行态点击验收（需要起 BFF + 登录态），属待验证项，不写成通过。

## 7 `pages/admin/Logs`：存在但未入库、无路由引用（登记 + 守卫）

该页在第三批已迁到 `get`，但被 `web/.gitignore:12` 的 `logs` 规则忽略，**从未入库**，因此**其他克隆里没有这个文件**。第 11 批的处理：

- **不动 `web/.gitignore`**（属待拍板项，见 §8），本批只做登记与防误挂；
- 新增守卫用例 `web/src/pages/admin/__tests__/logsPageIsolation.test.ts`（3 断言，`vitest run` 3 passed）：
  1. `web/src` 下除该页自身/其测试/守卫文件外，**无人引用** `pages/admin/Logs`（覆盖 `lazy import`、相对路径、glob 场景）；
  2. `web/src/router` 内不得出现 `admin/Logs` 字面量；
  3. 反证：守卫正则对真实引用形态必须判真、对相似但不同的页面（如 `DataMartDeep`）判假，防假绿。
- 该用例对两种结局都成立：将来若修 ignore 入档并挂路由，应同步删除本用例；若确认废弃删除，用例继续通过。

## 8 待拍板（本批只记录，不代答）

1. `pages/admin/Logs`：修 `web/.gitignore` 的 `logs` 规则（如锚定根目录或加 `!src/pages/admin/Logs/`）并入档，还是确认废弃后删除。
2. `Migrations` 与 `reports/Export` 的写动作/Blob 是否开一个「写路径 + 二进制」专项批次统一改造。
3. `dataMart/List` 刷新按钮改走统一层后的运行态验收（需 BFF + 登录态）由哪一批做。

Copyright (c) 2026 杭州健澜科技有限公司
