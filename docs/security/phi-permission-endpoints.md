# PHI 权限码 → 端点映射表（S45-C1）

> 本表是**机检输入**，不是说明性文档：`scripts/ci/healthProfilePhiAuthzAudit.ts --check`
> 会逐行解析下面的表格，要求「表里每一行的端点都真实存在、都恰好挂一次该权限码」、
> 「源码里每个 PHI 端点都在表里有一行」。改端点忘了改表 → 报红；改表忘了改端点 → 报红。
>
> Copyright (c) 2026 杭州健澜科技有限公司

## 为什么要这张表

S44-C3 把 `patient_profile:read` 收窄成「必须显式持有」（admin 不直通）。收窄之后，攻击面从
「谁能拿到 admin 角色」变成「**哪个端点忘了挂码**」—— 一个漏挂 `requirePermissionCode` 的端点，
等于把全量患者画像直接开在公网上，而现有测试只覆盖已经挂码的那几个端点。

因此本表把「PHI 权限码 → 端点」这一层关系固化成**可机器断言的数据**，配合同名 CI 脚本三向对齐：

| 方向 | 断言 | 挡住的错误 |
| --- | --- | --- |
| 源码 → 表 | 源码每个 PHI 端点必须在表里有一行 | 新增端点漏登记 |
| 表 → 源码 | 表里每行端点必须在源码存在 | 删端点留死行、表被手改成"看起来有码" |
| 单端点内 | 每个端点片段**恰好** 1 处 `requirePermissionCode` + 0 处其他权限码 | 漏挂（0 处）、重挂（2 处）、塞第二个码（旁路） |
| 清单层 | `WILDCARD_EXEMPT_CODES` 派生自 `PHI_EXPLICIT_ONLY_CODES` | 维护两份名单后只改一份 |
| 角色层 | `ROLE_PERMISSIONS` 任何角色都**不含** PHI 码 | 把码塞进角色映射 = 换壳直通 |
| 字面层 | `patient_profile:read` 字面只出现在 `authz.ts` / `permissions.ts` | 在路由或 JWT 签发处硬编码该码 |

## 映射表（机检逐行解析）

表列约定：`端点` 用源码里的**路由定义路径**（动态段写 `:patientRef`，常量写解析后的字面值）；
`权限码` 必须是 `PHI_EXPLICIT_ONLY_CODES` 里的码；`门禁处数` 必须是 `1`。

| 端点 | 权限码 | 门禁处数 |
| --- | --- | --- |
| `/api/v1/patient-profile/:patientRef` | `patient_profile:read` | 1 |
| `/api/v1/patient-profile/provenance-summary` | `patient_profile:read` | 1 |
| `/api/v1/patient-profile/provenance-trend` | `patient_profile:read` | 1 |
| `/api/v1/patient-profile/source` | `patient_profile:read` | 1 |
| `/api/v1/patient-profile/transport` | `patient_profile:read` | 1 |
| `/api/v1/patient-profile/metrics` | `patient_profile:read` | 1 |
| `/api/v1/patient-profile/contract` | `patient_profile:read` | 1 |
| `/api/v1/patient-profile/authz-metrics` | `patient_profile:read` | 1 |

> `/authz-metrics` 是 S45-C2 新增的「判定可观测」端点：只下发计数（依据档位 / 拒绝原因 / 权限码，
> 无主体标识、无患者标识）。它**复用**同一个 PHI 码而不是新立一个码 —— 视图只给「能读画像的人」看，
> 且新码会让权限注册表与旁路策略各多一处同步点，违背单一来源。该端点不在契约文档覆盖范围内，
> 因此 `docs/api/health-profile-contract.generated.md` 的 366 行与前 177 行指纹不受影响。

> `/provenance-summary` 是 r81/S62 第 7 批新增的「来源可信度与覆盖度」只读端点（P2 产品项）：按维度给出
> 有无数据与字段级归因计数，**响应不含患者标识、姓名与任何字段取值**；患者引用走 query 而非路径段，
> 因此可以注册在 `:patientRef` 之前而不与之争路径段。它同样**复用** `patient_profile:read` 而不新立码，
> 与主读路径共用同一套权限码、收窄闸、并发闸与熔断器；也不进 `docs/api/health-profile-contract.generated.md`
> （该文档的 12 键快照 / 9 键信封口径本批未动）。
>
> **登记这件事本身是被门禁逼出来的**：该端点首次入 `gate:all` 时，第 13 条 PHI 权限面审计以
> 「源码端点未在映射表登记（新增端点漏登记 = 漏审计）+ 集合大小不等」两项判红（红摘要
> `reports/gate-runs/gate-all-20261223-0636.json` 已入库）。这正是该机检存在的意义：**新端点漏登记
> 不会被单测发现**。本表补行后同一条门禁转绿。

> `/provenance-trend` 是 r81/S62 第 8 批新增的「来源可信度趋势 / 时间轴」只读端点（P2-B 产品项）：
> 以 `asOf` 为终点向过去取 `windows` 个窗口、每窗口一步长 `stepDays`，逐窗口给出有无数据与字段归因
> 计数（判定复用 `provenance-summary` 同一套 `buildTrustSummary`）。**响应不含患者标识、姓名与任何字段
> 取值**；患者引用与窗口参数走 query。它同样**复用** `patient_profile:read` 而不新立码，与主读路径
> 共用同一套权限码、收窄闸、并发闸与熔断器；也不进 `docs/api/health-profile-contract.generated.md`
> （该文档的 12 键快照 / 9 键信封口径本批未动）。读取失败的窗口标 `degraded`（账本置 null，不当成 0），
> 无数据窗口如实报 `absent`（不补零伪造趋势）。

## 已知残余风险（不在本表能挡住的范围，需处置决策）

1. **`permissions: ['*']` 仍能读 PHI**：判定层把 `*` 视为「显式全授」（与 `hasPermission` 通配语义同源），
   而演示登录路由 `src/bff/routes/auth.ts` 对 `admin` 直接签发 `['*']`。
   于是「admin 无码 → 403」的收窄真正生效的对象，是**没有** `*` 的 admin 令牌；
   带 `*` 的 admin 令牌走 `basis: 'explicit'`（观测侧归类为 `wildcard`，可在 `/authz-metrics` 看到）。
   处置待用户拍板，见 `reports/design/2026-12-13-health-profile-top-design.md` 安全章节的三种方案。
2. **`docs/api` 契约文档不覆盖本表**：契约文档冻结的是快照/信封结构，不含端点权限面；
   端点权限面由本表 + CI 脚本守护。
3. **本表不含 `jlmedaios` 院内端点**：院内库零读写，本仓不登记、不扫描其端点。

## 维护规则

- 新增 PHI 端点：先在 `PHI_EXPLICIT_ONLY_CODES` 登记码（若是新码），再在路由挂 `requirePermissionCode`，
  最后在本表加一行 —— 三步齐了 CI 才绿。
- 删除 PHI 端点：删行与删路由必须同批，否则「表 → 源码」方向报红。
- **禁止**为了绕过红而改本表的列语义（如把 `门禁处数` 写 0 或加 `豁免` 列）：脚本对列名与取值都有断言。
