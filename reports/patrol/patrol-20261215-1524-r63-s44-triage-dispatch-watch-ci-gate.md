# 巡检简报 r63 / S44 —— 切换闸值班分流映射 · 执行器状态机 · 观测窗回滚判据 · CI 第 12 条门禁

- 时间：2026-12-15 15:24（Asia/Shanghai，UTC+8）
- 阶段：r63 / S44（承接 r62 / S43 收口 `4a4210a1`）
- 代码提交：`44a2b6df`（三模块纯函数 + 第 11 条追加断言）、`55d200b6`（第 12 条执行器机检接线）
- 分支：`consult-agent-m86`；远端：origin（gitcode）/ mirror（ssh.github.com）；`heagentos` 不推
- 本轮开关默认零改动：`HEALTH_PROFILE_SOURCE=memory`、`MEDMUSE_FHIR_MAPPING=off`、
  `MEDMUSE_PROFILE_ACCESS_LOG=off`、`PROFILE_READ_BREAKER=off`、并发默认 2、FHIR `configured=false`

## 一、本轮交付（C1 分流映射 + 执行层/观测窗 + 门禁接线）

### C1 切换闸阻断项「值班分流映射（triage）」— 任务书确定项

| 项 | 内容 |
| --- | --- |
| 模块 | `src/bff/agents/healthProfileSwitchTriage.ts`（新建） |
| 入口 | `dispatchSwitchPlan(plan)` → `{ decision, blockingReason, assignments[], allResolved }`；单条 `dispatchAssignmentFor(reason)` |
| 覆盖 | 18 个决策层 reason 码逐项映射固定责任方 / SLA / 处置动作；非阻断码 `PLAN_ALLOW`/`PLAN_NOOP` 空动作 |
| 责任方 | `platform-ops`（平台值班：上限区间 / 回滚演练 / 目标源种类）、`data-governance`（证据 / 时效）、`security`（零外发探针 / 网关基址 / 令牌）、`backend-ops`（错误分类映射覆盖） |
| SLA | `P1` 红线阻断（外发 / 网关配置 / 回滚不可达）；`P2` 当班处置（补证据 / 回区间 / 补映射） |
| fail-closed | 未登记阻断码兜底 `platform-ops / P1 / 转人工复核`，绝不静默归到低 SLA |
| 配置块补挂 | `FHIR_BASE_URL_INVALID` / `FHIR_TOKEN_MISSING` 不出现在六项 items，分流时按 `blockingReason` 补挂一条（`itemId=null`）；同 reason 按码去重 |
| 不触网 | 纯函数：无 fetch / DB / fs / 时钟；动作为固定常量，不回显 host / 配置 / 令牌 / 患者标识；不进快照 12 键 / 9 键信封 / `/contract` |
| 单测 | `tests/unit/healthProfileSwitchTriage.test.ts` 7 例全 pass |

### 执行器状态机（dispatch）— 并发扩展，纯函数落库待接线

| 项 | 内容 |
| --- | --- |
| 模块 | `src/bff/agents/healthProfileSwitchDispatch.ts`（新建） |
| 状态相位 | `idle → armed → dispatched → rolled-back`（单向；`rolled-back` 不可再前向） |
| 模式 | `dry-run`（缺省）/ `apply` / `rollback`；`networkUsed` 恒 false |
| fail-closed | 计划非 PASS（block）任何模式一律 `refused`，步骤中不得出现装配类动作（`assemble` / `verify-read` / `rollback-memory`） |
| 幂等重放 | 同 `attemptId` 同目标重放 → `replayed` 零步骤；非法迁移（已装配后换 attempt、rollback 从 idle、状态损坏缺幂等键）→ `refused` 并回初始态 |
| 端点守卫 | 端点 host 必须回环（`127.0.0.1` / `::1`），公网 host 或空数组 → `refused` |
| 单测 | `tests/unit/healthProfileSwitchDispatch.test.ts` 12 例全 pass |

### 观测窗回滚判据（watch）— 并发扩展，纯函数落库待接线

| 项 | 内容 |
| --- | --- |
| 模块 | `src/bff/agents/healthProfileSwitchWatch.ts`（新建） |
| 判据 | 切后有界窗口内 `keep / rollback` 判定；失败计数上限、失败预算、冷却时长全部复用既有熔断常量，不新设魔数 |
| 不变量 | 纯函数、`now` 显式传入；无触网 / 无环境副作用 |
| 单测 | `tests/unit/healthProfileSwitchWatch.test.ts` 12 例全 pass |

### CI 门禁接线

| 条 | 内容 | 结果 |
| --- | --- | --- |
| 第 11 条（追加段） | `healthProfileSwitchPlanCheck.ts` 追加「分流映射全覆盖」断言：每个阻断码有登记 owner/SLA/动作，非阻断码空动作 | `--check` EXIT=0 |
| 第 12 条（新增） | `healthProfileSwitchDispatchCheck.ts`：15 场景表（allow/block/noop × dry-run/apply/rollback × 相位/端点/目标/状态损坏）+ fail-closed 零装配不变式 + 纯函数性 + 11 结果码枚举覆盖 + 常量自洽 | `--check` EXIT=0 |
| 棘轮护栏 | `authzBypassCiStep.test.ts`：GATE_STEPS 11→12；step 存在性 / `continue-on-error` / 挪序三类反证回归 | 5 pass / 0 fail |

## 二、门禁实跑（逐条真实命令与结果）

| # | 门禁 | 结果 | 退出码 |
| --- | --- | --- | --- |
| 1 | 根 tsc `node node_modules/typescript/bin/tsc --noEmit` | 无错误 | 0 |
| 2 | web tsc（`web` 目录同命令） | 无错误 | 0 |
| 3 | 三件套单测（Triage 7 + Dispatch 12 + Watch 12） | 31 pass / 0 fail | 0 |
| 4 | 第 11 条 `healthProfileSwitchPlanCheck.ts --check` | 6 项对齐 + 11 场景 + `networkUsed=false` | 0 |
| 5 | 第 12 条 `healthProfileSwitchDispatchCheck.ts --check` | 15 场景全绿 / 11 结果码全覆盖 / block 3 模式零装配动作 | 0 |
| 6 | `authzBypassCiStep.test.ts` 棘轮 | 5 pass / 0 fail | 0 |
| 7 | 画像域既有单测（40 文件，不含新增 endpointAuthz） | 487 pass / 2 fail（见下节待拍板） | — |
| 8 | 既有 authz 护栏 `authzSingleEntry` + `superAdmin` | 22 pass / 0 fail | 0 |

**未跑（不得写成通过）**
- 后端 bun 全量单测大桶（`test:unit`，基线 2270 文件 / 18017 例）：本轮仅按子目录显式分桶，未跑全量。
- Java `mvn -B compile -DskipTests`、monolith `test-compile`；Python `services-python` pytest：本轮未执行。
- PG 三批（anchor-a 42 / anchor-b 6 / anchor-cd 45）与 profile-a：SAC 环境阻塞，未盲跑（见第四节）。

## 三、待拍板变更（本轮未入库，保留在工作区）

### 3.1 PHI 权限码取消 admin 直通（与 S24 既有护栏口径对立）

并发智能体在工作区落盘两处相关改动，**尚未提交、未推双仓**：

- `src/bff/authz.ts`（M）：新增 `PHI_EXPLICIT_ONLY_CODES = ['patient_profile:read']`，`decidePermission` 调整为
  显式码 → PHI 收窄（admin 也不直通，返回 `basis:'none'`）→ admin 直通 → report 分组通配 → 拒绝。
- `tests/unit/healthProfileEndpointAuthz.test.ts`（未跟踪）：五端点鉴权一致性 + 越权回归。

**口径冲突事实**（实跑取证）：
- 既有 S24 护栏 `healthProfileRoute.test.ts` 两条显式断言 admin 对画像码直通：
  `decidePermission(admin, READ) → { allowed:true, basis:'admin' }`；admin 角色无码访问画像端点 → 200。
  收窄改动后这两条实得 403 / `basis:'none'`，即画像域既有 40 文件 487 pass 中仅有的 2 条 fail。
- 该新测试另含 2 个结构断言按「路由 `def.permissionCode` 元数据字段已上移路由表」的模型编写；
  既有 `RouteDef` 仅有 `method/path/handle/auth?`，权限码判定在 handler 内调 `requirePermissionCode`，
  该字段模型尚未落地，故这 2 条结构断言当前也不成立。

**两条路线（需产品 / 安全拍板后再落地，本轮不擅自选定）**：
- 路线 A（回退收窄，守既有护栏）：还原 `authz.ts` 到基线，移除新测试；既有 S24 语义与护栏全绿。
- 路线 B（采纳 PHI 最小必要收窄）：保留 `authz.ts` 收窄；同步改写 `healthProfileRoute.test.ts` 两条旧护栏为
  「admin 无显式码 → 403 / none」；并把权限码元数据上移路由表（扩 `RouteDef`、`decideAccess` 读字段、守卫层统一收口），
  或调整新测试结构断言贴合既有 handler 内守卫模型。
- 合规视角：PHI 读取最小必要、运维身份不直通患者数据，方向上符合等保 / 医疗合规；但属既有权限口径反转，
  且演示 `admin` 账号（`*` 全权限）登录后画像可读行为会随之改变，需一并核对前端演示链路。

### 3.2 其余任务书待拍板项（沿 r62 登记，未自行臆断）

- **C2 深链入口来源**：患者台账记录 `id` 与画像 `patientRef` 口径尚未对齐（`id` vs `patientNo`），
  拍板前不把 `buildPatientProfileHref` 强行接入列表 / 详情页（否则跳过去读不到画像）。
- **C3 provenance BFF 装配路径**：是否装配、是否新增独立只读端点，与既定边界「不进 `/contract` 信封、不进 API 响应体」存在张力，待定。
- **环境阻塞待拍板**：SAC 处置（直接决定 PG 集成能否恢复）、`lookbackDays` 灰度取值、熔断阈值与开启时点、JDK21 安装。

## 四、环境阻塞与事故（如实登记）

### 4.1 Smart App Control 拦 `plpgsql.dll`（未解，沿用 r62）

- 策略态 `VerifiedAndReputablePolicyState=1`（SAC 开启，未改动）；`postgres.exe` 加载 `pgsql/plpgsql.dll` 被 CodeIntegrity 拦截。
- 处置三选（① 关闭 SAC；② 纳入允许；③ 换签名发行版）**待用户拍板**，拍板前 PG 三批记为「红 · 环境阻塞」，不反复盲跑。

### 4.2 已知前端遗留缺陷（本轮未复核修复）

- `/doctor/workbench` 运行时错误 `Cannot read properties of undefined (reading 'length')`：BFF 返回 KPI 概览结构，
  前端按 M674 待办清单 `doctor/dept/todo[]` 解析，契约脱节。
- `/personal-agent/doctor-muse` 404：路由表本无此路径，非产品缺陷（探测脚本路径过时）。

## 五、WEB 三端实测（供本轮人工测试）

| 端 | 地址 / 进程 | 实测 |
| --- | --- | --- |
| BFF | `http://127.0.0.1:8080`（bun pid 21984） | `/health` 200；`/api/v1/health` 200 |
| Vite | `http://127.0.0.1:5173`（node pid 38544） | 首页 200；代理 `/api/v1/health` 200；`/dashboard` 200 |
| PG | `127.0.0.1:5433`（postgres pid 648） | TCP 通 |
| 登录闭环 | `POST /api/v1/auth/login`（`admin` / `Demo@Admin1`） | HTTP 200，`code=0`，令牌 `data.tokens.accessToken`；带令牌取 `/auth/profile` 200 |

> 测试提示：登录响应令牌字段为 `data.tokens.accessToken`（非 `data.token` / `data.accessToken`）。
> 登录页口令预填与后端演示口令不一致，测试请用 `Demo@Admin1`。
> 当前 BFF 进程按基线语义运行（工作区 3.1 收窄改动未热加载、未提交）；待 3.1 拍板后再决定是否重启生效。

## 六、提交与双仓 SHA 核对

- 第一笔 `44a2b6df`：7 路径，Triage / Dispatch / Watch 三模块 + 三单测 + 第 11 条追加断言（1365 insertions）。
- 第二笔 `55d200b6`：4 路径，第 12 条 `healthProfileSwitchDispatchCheck.ts` + `ci.yml` + `ciWorkflowPolicy.ts` + 棘轮测试（450 insertions / 2 deletions）。
- 工作区剩余（未入库）：`src/bff/authz.ts`（3.1 待拍板收窄）、`tests/unit/healthProfileEndpointAuthz.test.ts`（3.1 待拍板）、`_s10_it_setup.sql`（临时 SQL，惯例不入库）。
- 三端核对（推送后 `git rev-parse HEAD` + `git ls-remote` 逐字比对）：

| 端 | SHA |
| --- | --- |
| local `HEAD` | `55d200b613ba19df5517486ae7ed548024548eb9` |
| origin（gitcode）`consult-agent-m86` | `55d200b613ba19df5517486ae7ed548024548eb9` |
| mirror（github）`consult-agent-m86` | `55d200b613ba19df5517486ae7ed548024548eb9` |

- 推送均为 fast-forward（`4a4210a1..55d200b6`），无 `--amend`、无强推；`heagentos` 未推。

## 七、下一阶段建议（S45）

1. 拍板 3.1 PHI 收窄路线：采纳则同步改既有护栏 + 收口权限码守卫模型；回退则还原 `authz.ts` 并移除新测试。
2. C2 入口来源（台账 `id` / `patientNo` → 画像 `patientRef`）对齐后，再接 `buildPatientProfileHref`。
3. C3 provenance 装配路径定案（独立只读端点 or 纯前端只读区块），保持不扩 9 键信封。
4. 待环境阻塞解除后，补跑 PG 三批、Java compile/test、Python pytest 与后端全量单测大桶回归。
