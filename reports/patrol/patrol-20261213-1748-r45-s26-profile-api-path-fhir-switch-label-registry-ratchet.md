# 巡检简报 · r45 / S26 · 画像 API 调用路径打通 + FHIR 映射开关 + 标签 registry 契约化

- 生成时间：2026-12-13 17:48（UTC+8，PowerShell 7.6.4）
- 代码提交时点 HEAD：`6b4c1d969bad7fa73f2d246b443d42e6bf4aee8d`
- 基线 HEAD（本轮起点）：`1eba0802c2ab783e4cb87dae9c02856e04af73a6`（r44 简报，三端 MATCH）
- 仓库：`D:\jianlan-repos\JLAIharnessos` · 分支 `consult-agent-m86`
- 门禁命令全部实跑，以下数字均为本次输出，未引用历史值充当「本轮已跑」

---

## 1. 本轮范围（C1–C4）

| 项 | 内容 | 状态 |
|---|---|---|
| C1 | 画像读取真实调用路径 + 错误语义映射（禁空对象兜底）+ 路由级完整 HTTP 栈测试 | 完成 |
| C2 | `MEDMUSE_FHIR_MAPPING` 开关（默认 off）+ off 逐字对照 fixture + enforce 映射原因码 | 完成 |
| C3 | 标签 registry 契约化（前端取 registry 键，禁硬编码）+ 三处一致性棘轮 | 完成 |
| C4 | 全量门禁、三端推送实测核对、本简报 | 完成（profile-a 例外，见 §4.4） |

> 说明：用户已两次声明上一条末尾「鹅鹅鹅…」为输入残留噪声，本轮未将其作为要求。

---

## 2. 交付清单

### 2.1 S26-C1 调用路径与错误语义
- `web/src/api/healthProfile.ts`
  - 新增 `ProfileFailure`（`ok:false` + `reason` + `message` + `status?` + `traceId?`）与
    `ProfileLoadResult = {ok:true;payload} | ProfileFailure`；
  - `profileFailureFromError`：**HTTP 状态优先、业务码次之、无状态归网络类**。
    401/403/40100/40101/40300 → `PERMISSION_DENIED`；404/40400 → `NO_ENTRIES`；
    503/50300 → `SERVICE_NOT_READY`；`status===undefined` → `NETWORK`；其余 → `UNKNOWN`；
  - `PROFILE_FAILURE_TEXT` 固定文案，逐条写明「不以空对象兜底渲染 / 不降级展示缓存 / 不做推测性展示」；
  - `loadPatientProfile(patientRef, signal?)` 为唯一读入口；失败结果**不含 `payload` 字段**（类型与运行时双重隔离）。
- `web/src/components/healthProfile/HealthProfilePanel.tsx`
  - 容器改走 `loadPatientProfile`；失败态 `Alert` 带 `data-testid="profile-load-error"` 与 `data-reason`，
    展示固定文案 + 原始信息 + traceId + 重试按钮；失败态不渲染任何六维卡片、不出现「未接真实数据源」横幅。
- 路由级「完整 HTTP 栈」测试：`tests/unit/healthProfileHttp.test.ts`（11 例）
  - 生产 `src/bff/server.ts` 在模块顶层 `Bun.serve`（第 424 行）且 `handleFetch`（第 91 行）未导出，
    直接 import 会绑端口；本测试按 server.ts **同一中间件顺序**组装进程内 dispatcher：
    `newCtx → attachUser → matchRoute → decideAccess → requireAuth/requireRole → 权限码 → handler
    → withErrorHandler/withIdempotency → withSecurityHeaders`；
  - 刻意去掉只依赖 PG/Redis 的四段（限流 / 租户上下文 / 会话台账 / 操作审计），
    这几段已有独立测试，**不替换任何判定层**；
  - 覆盖：无令牌 401、登录但缺码 403、`report:*` 通配不可读 PHI（403）、持码 200、
    `realDataSourceConnected=false` 恒带、`/contract` 与快照字段集逐字一致（顶层键序 + demographics/labs 字段序）、
    `/contract` 缺码 403、未登记患者 200 + 全维 absent + `NO_ENTRIES`、非法 patientRef 400、未知路径 404、
    路由层接通开关（off 无映射码、enforce 追加 `unit-not-declared:mmol/L`）。
  - 事实澄清：`patientRef` 路由段不允许含 `/`（`PATIENT_REF_RE`），故测试用 `p-rich`；
    快照里的 `Patient/p-rich` 来自 `Patient.id`，两者不矛盾。

### 2.2 S26-C2 FHIR 映射开关
- `src/bff/agents/healthProfileEnforce.ts`
  - `resolveFhirMappingMode`：只认 `enforce`（trim + 小写）；未设置 / 空串 / 拼写错误一律 `off`（fail-safe 关闭）；
  - `collectBundleCodeDrafts`：快照 `labs[]` 不带 `system`（r43 契约字段集固定 6 字段），
    故实验室编码体系白名单判定回到原始 Bundle 只读扫描（仅 `category` 含 `laboratory` 的 Observation）；
  - `applyFhirMappingEnforcement`：**只追加原因码**（同 `dimension+code+detail` 去重），
    已有条目的维度由 `present` 降 `partial`，`absent` 不被「无条目类」原因升级；
    **不改六维结构、不回写 value/unit**（换算结果只用于判定可归一性，避免展示层丢原始单位）；
    纯函数，不修改入参快照。
- `src/bff/agents/healthProfile.ts`：`BuildHealthProfileOptions.mapping?: 'off' | 'enforce'`；
  末尾仅在 `enforce` 时进入映射校验；`off` / 缺省完全不走新模块。
- `src/bff/routes/healthProfile.ts`：`buildHealthProfile(..., { mapping: resolveFhirMappingMode() })`。
- 冻结基线：`tests/fixtures/healthProfileRichBundle.ts` + `tests/fixtures/health-profile-r43-baseline.json`（1881 B，
  由 r44 代码对富 Bundle 生成后冻结，测试内断言文件末尾换行与 `JSON.stringify(...,2)` 逐字可复原）。
- `tests/unit/healthProfileMapping.test.ts`（11 例）：开关解析、off 与基线 `JSON.stringify` 逐字相等、
  结构同构、未知体系 → `UNSUPPORTED_RESOURCE`（原串带回）、维度白名单不匹配 → `CODE_SYSTEM_NOT_ALLOWED`、
  `mmol/L`/`g/dL` 差异（前者 `UNMAPPED_UNIT`、后者可归一不产码）、时点非法/晚于 asOf、去重、纯函数性。
- 已知边界（诚实登记）：`enforce` 目前覆盖 diagnoses/medications 的编码体系、labs 的编码体系（回源扫描）、
  单位与检验时点；`risk` / `followups` 的编码体系不在快照字段集内，本轮不校验。

### 2.3 S26-C3 标签 registry 契约化
- `web/src/components/healthProfile/profileLabelKeys.ts`：9 条 v1 标签渲染映射
  （key / displayName / dimension / sensitive / requiresSecondaryAuth / status），逐条 `Object.freeze`。
- 面板新增「标签目录（registry v1，结构登记 9 条）」卡：`data-testid="profile-label-<key>"`，
  reserved 标「结构预留」、risk 标「敏感待授权」；卡内明示「不做患者级命中计算」。
- `tests/unit/profileLabelContract.test.ts`（6 例）三处一致性棘轮：
  ① `PROFILE_LABELS_V1` 键集 ② `tests/unit/healthProfileContract.test.ts` 显式清单 ③ 前端映射键集，
  三者逐字全等（顺序一致）；另断言文案/维度/sensitive/status 逐条一致、键版本段统一为 `v1`、
  **面板内不得出现任何标签键字面量**且必须 `import from './profileLabelKeys'`、映射表无额外键且无重复。
- `tests/unit/healthProfileContract.test.ts` 增 3 例：9 键显式清单全等、双重冻结、
  敏感标签仅 `risk:high_risk:v1` 且权限码与默认角色零变化。

### 2.4 前端测试增量
- `web/src/components/healthProfile/__tests__/HealthProfilePanel.test.tsx`：原 5 例保留（改为 mock
  `loadPatientProfile`，`vi.mock` 用 `importOriginal` 保留真实常量），新增 403/404/503 三分支文案断言、
  网络失败分支、标签目录 9 条渲染断言 → 共 10 例。
- `web/src/api/__tests__/healthProfile.loadError.test.ts`（6 例）：401/403/40100/40101/40300 归权限不足、
  404/40400 归 NO_ENTRIES、503 与 50300 归未就绪、无状态归网络、其余归未知、固定文案自检、
  失败结果无 `payload` 键。

---

## 3. 安全与边界口径（本轮未越线）

- `MEDMUSE_FHIR_MAPPING` 默认 `off`；未知取值回落 `off`；四个既有开关（`ANCHOR_ALERT_DELIVERY` /
  `MEDMUSE_ANCHOR_REFUSAL` / `anchorSla` / `anchorP0Backlog`）未动。
- 未连院内主库 `jlmedaios`（本轮仅用 `jl_s10_it` 集成库，且画像 E2E 未写任何表、未 TRUNCATE）。
- 未写 `audit.*`（审计链仍等 seq1647 备份授权）；未建新表；未改 `.env`。
- 未放宽超时/断言、未删用例；新增 harness 不改被测代码迁就环境。
- 未向院内/外网地址发任何 webhook 测试请求；未回显任何 token/密码。

---

## 4. 门禁实跑结论（本轮输出）

### 4.1 TypeScript / lint
- 根 `tsc --noEmit`：`ROOT_TSC_EXIT=0`
- web `tsc --noEmit`：`WEB_TSC_EXIT=0`
- lint 棘轮：`基线 1291 个 error / 511 个文件；当前 1291 个 error / 511 个文件`，`LINT_EXIT=0`（零新增债）

### 4.2 单测 / golden / pytest
- 根单测：`files=2238/2238 tests=17597 pass=17597 fail=0 skip=0 todo=0 耗时=215.6s`，`UNIT_EXIT=0`
  （基线 r44：files=2235 / tests=17566 → 本轮 **+3 文件 +31 例**）
- golden：`[golden-gate] 结论 PASS，exit=0`
- pytest：`46 passed, 1 warning in 4.56s`，`PYTEST_EXIT=0`

### 4.3 Java
- 聚合 `mvn -B compile -DskipTests`：15 模块全部 SUCCESS，`JAVA_AGG_EXIT=0`（32.861 s）
- monolith `clean compile -DskipTests -Dmaven.compiler.release=17`：BUILD SUCCESS，`MONO_MAIN_EXIT=0`（01:34 min）；
  源文件计数实测 **655**（`Get-ChildItem -Recurse -Filter *.java src\main\java`）
- monolith `test-compile -DskipTests -Dmaven.compiler.release=17`：`Compiling 119 source files`，BUILD SUCCESS，`MONO_TEST_EXIT=0`（46.386 s）
- 未跑 `mvn -B test` / `java-monolith-it`：本机仅 JDK17，JDK21 未装，按口径**不写成已通过**。

### 4.4 真实 PG 集成（`jl_s10_it`，5433，`PGSSLMODE=disable`）
| 批次 | 结果 | exit |
|---|---|---|
| anchor-a | 42 tests，0 fail（8 files，21.82s） | 0 |
| anchor-b | 6 tests，0 fail（11.50s） | 0 |
| anchor-cd | 45 tests，0 fail（5 files，18.87s） | 0 |
| anchor-e | 4 tests，0 fail（10.08s） | 0 |
| profile-a | **未绿**：前 2 例 pass 后进程崩溃 | 116 / `0xC0000374` |

**profile-a 阻塞取证（不写成绿灯）**：
- 直接 `bun test tests/integration/profile-e2e.test.ts`：第 1、2 例 pass，第 3 例未执行即 `exit=-1073740940`
  （`0xC0000374` STATUS_HEAP_CORRUPTION），跑两次均稳定复现；
- 单跑第 3 例（纯构造函数抛错，不连库）pass；单跑第 4 例（路由权限面）pass；
- 单跑第 2 例（只读事务兜底）pass 后退出时崩溃 → **崩溃点在 `bun test` 运行器退出阶段，与用例断言无关**；
- 生产路径同逻辑用 `bun run` 最小脚本复现：两步全通过、`exit=0`（`makePostgresReadOnlyExecutor` 行为正常）；
- **基线对照**：`git stash -u` 回到 HEAD `1eba0802` 后单跑同一用例，同样 `exit=-1073740940`，
  已 `git stash pop` 完整恢复工作区 → 结论：**与本轮 S26 改动无关的既有环境阻塞**
  （bun 测试运行时 1.2.0 + postgres.js 退出期堆损坏）。
- 处置：不删用例、不改被测代码、不放宽断言；登记为待解决环境问题（候选：升级/替换 bun 测试运行时版本，
  或在独立进程逐例跑 profile-a）。下次巡检将继续复核。

### 4.5 前端定向（单独跑，避开 Java/PG 并发）
- `AnchorReviewBoard.test.tsx`：27 passed / 1 file，195.72s，`ANCHOR_WEB_EXIT=0`
- `HealthProfilePanel.test.tsx` + `healthProfile.loadError.test.ts`：16 passed / 2 files，22.72s，`PROFILE_WEB_EXIT=0`

### 4.6 三语言旁路扫描
```
[authz-bypass-scan] 内联旁路违规=0（文件 0），authz 自身=1/1，helper 调用点=78/78（文件 42/42），
导出面违规=0，画像门禁缺失=0/3，java: 内联违规=0，门禁调用点=5/5（文件 1/1），python: 内联违规=0
[authz-bypass-scan] CI 结构棘轮：PASS（前置门禁 step 3 条）
[authz-bypass-scan] 画像门禁：3/3 齐全
[authz-bypass-scan] PASS
```
`BYPASS_EXIT=0`；基线 `HELPER_CALL_BASELINE {78,42}`、Java `gateBaseline {5,1}` 均未变（无放宽）。

---

## 5. 提交与三端核对（实测）

- 代码提交：`6b4c1d969bad7fa73f2d246b443d42e6bf4aee8d`
  `feat(health-profile): S26 画像调用路径打通 + FHIR 映射开关 + 标签 registry 契约化`（13 文件：6 改 7 增）
- 推送：`origin 1eba0802..6b4c1d96`，`mirror 1eba0802..6b4c1d96`（均 fast-forward，无 amend、无强推）
- 实测核对：
```
git rev-parse HEAD   = 6b4c1d969bad7fa73f2d246b443d42e6bf4aee8d
git ls-remote origin refs/heads/consult-agent-m86 = 6b4c1d969bad7fa73f2d246b443d42e6bf4aee8d
git ls-remote mirror refs/heads/consult-agent-m86 = 6b4c1d969bad7fa73f2d246b443d42e6bf4aee8d
```
- 工作区剩余未跟踪：仅 `_s10_it_setup.sql`（历史遗留，不入库）。

---

## 6. 待拍板 / 未决（不代劳）

1. 画像域六项：①真实数据源接入方式（FHIR 网关 or 直连只读库）②`risk` 敏感维度是否二次授权
   ③标签版本治理归属 ④FHIR 网关选型 ⑤`birthDate` 是否直出 ⑥标签 slug 分隔符统一 `-` 还是 `_`
   （设计 §4.1 与 §4.3/§4.4 冲突，当前 registry 用 `_`，正则两者都接受）。
2. `MEDMUSE_FHIR_MAPPING` 何时允许切 `enforce`（本轮只交付开关与两路径测试，默认 off 不变）。
3. 环境：bun 测试运行时（1.2.0）退出期 heap corruption 的处置方案（升级/换运行时/逐例子进程）。
4. 既有：审计链 seq1647 备份授权；GitCode token 轮换；pagefile 迁 D 盘；本机是否装 JDK21；
   `pgcrypto.dll` 白名单（58P01）；`.env` 的 `DATABASE_URL` 是否改 `jl_s10_it`；
   漂移 DDL（256/339/349/350/369）选型；`MultiTenantService` 是否接真实 `iam.tenants`；
   4 条 Lombok `callSuper` 警告统一处理；`authz-bypass-scan` 的 `.ts` 命名偏差。

---

## 7. 下一轮（S27 建议）
- 先解 profile-a 运行器崩溃（独立进程逐例跑或以可复现的最小用例定因），恢复真实 PG 全批次绿灯；
- C1 收尾：把「BFF 侧代理客户端封装」落到实际调用面（当前错误语义落在 `web/src/api` 这一真实调用边界），
  并补 503/50300 的端到端（BFF 起服 + live 探活）证据；
- C2 深化：`risk`/`followups` 编码体系校验（需要契约字段集扩展 → 需先拍板）；
- 继续小步提交，三端 SHA 实测逐字核对。
