# API 统一层迁移 第 1 批（pages/admin 手工鉴权头子集）

- 批次：r81 / S62 第 8 批
- 日期：2026-12-23
- 范围：`web/src/pages/admin/**` 中「手工补鉴权头」的页面（首批实际落地 31 个文件）
- 目标：把页面里手写的 `fetch('/api/v1/…')`（自拼 prefix、自拼 `Authorization`/`Content-Type`/`X-CSRF-Token`、自解 `code!==0` 信封、自写 401 处理）统一收敛到 `web/src/api/client.ts`，并把「直连只许降不许升」变成机器守门。

## 1. 为什么先做这批（口径要先说清楚）

直连台账（`reports/ci/legacy-prefix-inventory-20261223.json` / `docs/ops/legacy-prefix-inventory-20261223.md`）把 `web/src` 里的 raw fetch 直连拆成两类：

| 类别 | 文件 | 直连点 | 特征 |
| --- | --- | --- | --- |
| A：**手工补鉴权头** | 490 | 830 | 每个调用点自己拼 `Authorization`/`Content-Type`/`X-CSRF-Token`，自己解信封、自己处理 401 |
| B：其余 | 942 | 合计 1432 文件 | 依赖后端会话/Cookie 兜底，或纯拼 URL 不带头 |

**先做 A 类的理由（可验证，不是口味问题）**：A 类是被重写最严重、最容易和后端契约分叉的子集——同一套鉴权/信封/401 语义在 490 个文件里各写一遍，任何一次后端口径调整都要在这 490 处逐个人工对齐；把它收敛到 `client.ts` 之后，这套语义只剩一处定义。

**首批又只取了 A 类里的 `pages/admin` 子集**：同一目录内的语义最接近（都是管理台只读 + 少量写），便于一次把「行为差异」结论钉住，避免跨目录口径混杂导致回滚时无法定位。

## 2. 为什么其余 942 处押后（不是漏做）

B 类的收敛方式**取决于一个还没确认的外部前提**：这些页面当前的鉴权/身份是靠后端会话或 Cookie 兜底，而不是显式 Bearer。`client.ts` 走的是 Bearer + `X-CSRF-Token` 语义，在前提未确认前强行迁过去会**改变浏览器的实际凭据来源**（从 Cookie/会话变成 localStorage token），这类改动一旦错就是"整页静默 401"，且难以在小步回滚中定位。

因此 B 类押后的前置条件写死为：**先确认「后端会话/Cookie 兜底方式」**（是维持 Cookie、还是统一到 Bearer），确认后才动 B 类。该前提属待拍板口径之外的技术确认项，本批不代答。

## 3. 本批落地内容

### 3.1 守门判据（先落，再迁代码）

- 新增 `scripts/ci/fetchAbsoluteRatchet.ts`：基线**唯一来源** = `reports/ci/fetch-absolute-baseline.json`（schema `fetch-absolute-ratchet@1`）。判据：
  - 基线缺失/损坏 → 红（不允许用「无基线」冒充零违规）；
  - 实测 > 基线 → 红；
  - 实测 = 基线 → 绿；
  - 实测 < 基线 → 绿，并输出「可下调」建议（**不自动改**，基线变动必须留在 git 里）；
  - `history` 出现回抬、或 `baseline` 与 `history` 末条不同源 → 红；
  - `planFetchAbsoluteBaselineUpdate()` 拒绝任何抬升。
- 接线进既有门禁步骤（**不新增门禁步骤**）：`scripts/ci/legacyApiPrefixCodemod.ts --gate` 末尾读基线并打印 `[ratchet] fetch 直连基线=…｜实测=…｜差额=…｜PASS/FAIL`，失败 exit 1。
- 定向单测：`tests/unit/fetchAbsoluteRatchet.test.ts`（会红 / 会绿 / 拒抬 / 防洗白四组）。
- 单一来源与防洗白：模块源码内**不得出现基线数值本身**（单测直接扫模块源码断言），基线只能读 JSON。

### 3.2 迁移代码（31 个文件）

| 组 | 文件数 | 迁走调用点 | 保留（按设计） |
| --- | --- | --- | --- |
| 前段 | 16 | 30 | 3 |
| 后段 | 15 | 31 | 0 |
| 合计 | 31 | 61 | 3 |

与门禁读数交叉核对：`fetch` 直连由 1783 降到 1722，差额 **-61**，与"迁走 61 处"逐值一致（读数见 `reports/ci/fetch-absolute-ratchet-evidence-20261223.json`）。

**保留的 3 处及理由（写在代码注释里，不遮掩）**：

| 文件 | 调用 | 为什么必须保留 raw fetch |
| --- | --- | --- |
| `pages/admin/Backup/index.tsx` | `GET /admin/backup/export` | 返回备份文件 Blob，需要读 `Content-Disposition` 头取文件名；统一层只按 JSON 信封解析 |
| `pages/admin/Backup/index.tsx` | `POST /admin/backup/import` | 后端按 `c.rawBody` 透传原始 JSON 文本；统一层固定 `JSON.stringify` 会改报文格式 |
| `pages/admin/Import/index.tsx` | `POST /admin/import/patients` | 同上，rawBody 透传 |

迁移文件清单（31 个，全部为 `index.tsx`）：

`APIGateway`、`ApiKeys`、`Backup`、`CDSSDeep`、`Config`、`DigitalTwinDeep`、`Emergency`、`I18nManage`、`Import`、`InsuranceReview`、`IntegrationDeep`、`OpsPredict`、`RecordQuality`、`ResourceOptimize`、`StatReport`、`SurgerySchedule`、`Webhooks`、`dispute/List`、`equipment/List`、`infectionControl/Monitor`、`logistics`、`logistics/Request`、`partyUnion/List`、`referral/List`、`regionalCoop/Map`、`remoteConsult/List`、`research/List`、`schedule/Calendar`、`supply/List`、`teaching/List`、`vaccination/Records`（均在 `web/src/pages/admin/` 下）。

### 3.3 统一层语义（迁移后页面继承的契约）

`web/src/api/client.ts`：`get/post/put/del/request`，负责 `API_BASE_URL`（默认 `/api/v1`）、`Authorization: Bearer`（`tokenStorage`，localStorage 键 `jianlan:auth_tokens`）、`X-CSRF-Token`、`JSON.stringify`、信封解析（`code===0` 返 `data`，否则抛 `ApiError{code,message,traceId}`）、HTTP 401 清 token 并跳 `/login`、`AbortController` 超时。页面只写资源路径（如 `/admin/api-keys`），前缀由 `web/src/api/apiPath.ts` 幂等处理。

## 4. 已知行为差异（不遮，写进提交信息）

1. **写操作失败提示标题**：原实现按业务码分支弹「申请失败 / 接受失败 / 登记失败」等标题；迁移后业务错误统一走 `catch`，标题沿用原 catch 文案（如「网络异常」），**正文仍为后端 `ApiError.message`**（业务码与 traceId 都在异常对象里，不丢）。
2. **三态与字段名未变**：loading / error / empty 三态、表格列名与业务字段名、`.catch(() => null)` 的「辅助接口失败不阻断主列表」语义全部保持。
3. **头部不再由页面拼**：`Content-Type`/`Authorization`/`X-CSRF-Token` 从页面移除，统一层负责；这就是本批要收敛的那部分重复代码。

## 5. 验收证据（全部实跑，读数各自见证据文件）

| 验收项 | 方式 | 证据 |
| --- | --- | --- |
| 定向单测 | `bun test tests/unit/fetchAbsoluteRatchet.test.ts`（15 例） | 本文件第 3.1 节；读数见 `reports/ci/fetch-absolute-ratchet-evidence-20261223.json` |
| 类型检查 | 根 `tsc --noEmit` 与 `web` `tsc --noEmit` 均 exit 0 | 门禁摘要 |
| 接口级实跑 | 演示模式 BFF（仅 loopback、无 DATABASE_URL、零库写入、零真实出网）逐端点实跑，覆盖本批页面调用的读端点 | `reports/ci/admin-api-migration-probe-20261223.json` |
| 真浏览器抽样 | 生产构建 + 本地静态服务 + 真 BFF，Chromium 打开页面对照后端真值 | `reports/ci/admin-pages-browser-20261223.json`（含截图目录 `reports/ci/browser-shots/`） |
| 401 反证 | 无令牌调 `/admin/api-keys` → 401；无令牌访问受限页 → 跳 `/login` | 前者见 `admin-api-migration-probe` 的 `rejections`，后者见浏览器证据 JSON 的 `rejections` |
| PHI 403 反证 | 非授权角色调 PHI 端点 → 403；管理员 → 200（演示内存源，`realDataSourceConnected=false` 如实标注） | `reports/ci/admin-api-migration-probe-20261223.json` 的 `rejections` |
| 门禁 PASS | `bun run scripts/ci/legacyApiPrefixCodemod.ts --gate` → `差额=0 PASS` | `reports/ci/fetch-absolute-ratchet-evidence-20261223.json` |
| 负向举证 | 临时插 1 处 raw fetch → 实测 1723 > 基线 1722 → exit 1 判红；精确回滚 → exit 0 判绿 | 同上 |
| 迁移前后下降对得上文件清单 | 1783 → 1722 = -61 = 迁走点数 | 同上 |

## 6. 一个必须写清的发现（本批新发现，影响后续批次排期）

按生产构建后的路由表实测：**全站只有 3 个已挂载路由页在使用 `@/api/client`**——`admin/logistics`（本批迁移）、`security/crypto-assess-cn`、`graph/visualizer`（均为前批已迁移）。也就是说：

- 本批 31 个迁移文件里，**只有 `admin/logistics` 在路由中可达**（`admin/logistics` 路由 → `pages/admin/logistics/index.tsx`）；
- 其余 30 个文件是**未挂载到路由的历史子页**（`router/index.tsx` 中没有它们的 import/Route），在浏览器里不可达。

因此「真浏览器抽样 ≥3 页」的取样口径只能是：**本批可达页 + 同层既有可达页**（3 页全覆盖且都是统一层页面），而不是"31 个文件里抽 3 个"。这 30 个未挂载页的等价证据由「接口级实跑（其调用端点逐个实跑）+ 逐文件静态核对（零 `fetch(`、零 `/api/v1` 字面量）」承担。

**是否把这些历史子页挂回路由**（会改变管理台可见面与导航口径），属**待拍板**，本批不代答、不擅自加路由。
