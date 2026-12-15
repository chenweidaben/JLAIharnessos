# 巡检简报 r63 / S44 续（C3 收口）—— 端点鉴权同源性 · PHI 角色不直通 · 执行器反证 · 全门禁复跑

- 时间：2026-12-15 16:32（Asia/Shanghai，UTC+8）
- 阶段：r63 / S44（承接同轮 `b5731859` 已推的三笔：`44a2b6df` 代码、`55d200b6` 第 12 条门禁、`b5731859` 简报）
- 本简报补的是**同轮 3.1 的收口结果**：`patrol-20261215-1524-r63-s44-triage-dispatch-watch-ci-gate.md` 把「PHI 收窄」登记为待拍板项并留在工作区；
  本轮任务书（C3：`/source`、`/transport`、`/metrics` 与 `/api/v1` 前缀同源、**admin 直通不得发生**、与 S16 `decidePermission` 唯一判定）
  已就该项给出明确指令，故本轮按指令落地并全量复跑取证。
- 代码提交：`ee17e1f4`（C3 鉴权同源 + PHI 收窄）；简报提交见文末
- 开关默认零改动：`HEALTH_PROFILE_SOURCE=memory`、`MEDMUSE_FHIR_MAPPING=off`、`MEDMUSE_PROFILE_ACCESS_LOG=off`、
  `PROFILE_READ_BREAKER=off`、并发默认 2、FHIR `configured=false`

## 一、C3 交付（口径变更 + 真实安全缺口修复）

### 1.1 发现的真实缺口

`decidePermission` 原判定顺序为「admin → 显式码 → `report:*` → 拒绝」，`isAdminSubject(subject)` 恒真即放行，
即**任意 admin 账号无 `patient_profile:read` 也能读全量患者画像**，且 JWT 中不留授权痕迹。
`healthProfileEndpointAuthz.test.ts` 首轮 5 端点 × 4 身份实跑，4 例「admin 缺码 → 期望 403，实得 200」把该缺口打成实证（不是推测）。

### 1.2 收窄实现（`src/bff/authz.ts`）

| 项 | 内容 |
| --- | --- |
| 常量 | `PHI_EXPLICIT_ONLY_CODES = ['patient_profile:read']`（当前仅画像读路径） |
| 判定顺序 | 显式码（含 `permissions:['*']` 显式全授）→ **PHI 收窄（admin 不直通，`basis:'none'`）** → admin 直通 → `report:*` 分组通配 → 拒绝 |
| 收窄范围 | 只作用于 PHI 清单内的码；非 PHI 码的 admin 直通**逐字不变**（`rolePolicyNoBypass` / `authzSingleEntry` 回归取证） |
| 演示链路 | `auth.ts` 演示账号持 `permissions:['*']`，按「显式全授」放行，画像可读行为不回退（回归用例实跑 200） |
| 单入口 | 仍是唯一判定点 `decidePermission`；路由层未新增任何内联角色判断（旁路扫描 3/3 齐全、内联违规 0） |

### 1.3 端点鉴权一致性（`tests/unit/healthProfileEndpointAuthz.test.ts`，24 例全绿）

| 断言层 | 内容 | 结果 |
| --- | --- | --- |
| 结构 | 5 端点（`/api/v1/patient-profile/{:patientRef,source,transport,metrics,contract}`）全 `auth:true`、全在 `/api/v1/patient-profile/` 前缀下、路由数=5 | PASS |
| 结构 | 「同一码面」由源码断言给出：`requirePermissionCode(c, HEALTH_PROFILE_PERMISSIONS.READ)` 恰好 5 处、其他码 0 处 | PASS |
| 运行期 | 5 端点 × 4 身份：无令牌 401 / 医生缺码 403 / **admin 缺码 403** / 持码 200 | PASS（20 例） |
| 越权 | `report:*`、`patient_profile:write`、`patient_profile:read:*` 均 403 | PASS |
| 反内联 | 源码不得出现 `roles.includes` / `role === 'admin'` / `isAdmin` / `user.role ===` 等判定 | PASS |

> 结构性修正（重要）：先前 2 条结构断言假设 `RouteDef` 携带 `permissionCode` 字段 —— 实测 `allHealthProfileRoutes` 的 5 条定义只有
> `method/path/auth`，权限码判定发生在 handler 内 `requirePermissionCode(c, ...)`。故断言改为
> 「路由定义 `auth:true` + 源码级同码计数 + 运行期 403/200 实证」，不改被测代码去迁就断言。

### 1.4 旧护栏改写（口径对齐，非放宽）

`tests/unit/healthProfileRoute.test.ts` 两条 S24 断言（`admin → basis:'admin'` 直通、admin 无码访问 200）改为收窄后的口径：
admin 无码 → `{allowed:false, basis:'none'}` / HTTP 403；admin 显式持码 → 200；`permissions:['*']` → 200；
并新增「非 PHI 码 `anchor_review:read` 的 admin 直通仍为 `basis:'admin'`」，证明收窄只作用于 PHI。

### 1.5 运维口径入册（`docs/ops/health-profile-runbook.md` 新增节）

新增 `## PHI 权限码收窄与端点鉴权一致性（S44-C3）`：admin 读画像 403 属**预期**、放行方式只有显式授予、
单一判定点与机检口径、以及「不得改回 admin 恒通过 / 不得把码塞进 `ROLE_PERMISSIONS['admin']`」四条禁令。
runbook 棘轮 `healthProfileRunbook.test.ts` 31 例全绿（167 → 177 行）。

## 二、C1 执行器真实反证（本轮补做）

- 工具：`scripts/ci/healthProfileSwitchDispatchCheck.ts --check`（第 12 条门禁，15 场景 + fail-closed 零装配不变式 + 纯函数性 + 11 结果码枚举覆盖）。
- 反证手法：`[System.IO.File]::ReadAllText/WriteAllText` 逐字改坏决策层判据 `ok: input.evidence.constructFailClosedProven` → `ok: true`。
- 实测：改坏后 `exit=1`，失败明细 `block 计划被放行：outcome=dry-run`、`mode=dry-run/apply 在 block 计划下仍产出装配动作 assemble/verify-read`、
  `mode=apply 在 block 计划下改了状态 dispatched`；逐字还原后 SHA-256 与改前一致（`3921671D…B0F16FFE`），`--check` `exit=0`。
- 结论：fail-closed 不是文档承诺，而是「改坏决策层就立刻红」的可反证不变量。

## 三、门禁实跑（逐条，全部真实命令）

| # | 门禁 | 实测 | 退出码 |
| --- | --- | --- | --- |
| 1 | 根 tsc `node node_modules/typescript/bin/tsc --noEmit` | 0 行诊断 | 0 |
| 2 | web tsc（`web` 目录同命令） | 0 行诊断 | 0 |
| 3 | lint `eslint-gate.mjs` | **1291 error / 511 文件**（与基线持平，修掉新增文件 1 处 `consistent-type-definitions`） | 0 |
| 4 | 根单测全量 `run-unit-tests.mjs` | **files=2274/2274，tests=18072，pass=18072，fail=0，310.2s** | 0 |
| 5 | 第 1 条 `authz-bypass-scan.ts` | 画像门禁 3/3 齐全；内联违规 0 | 0 |
| 6 | 第 2 条 `gen-health-profile-contract-doc.ts --check` | 366 行，与代码同源 | 0 |
| 7 | 第 3 条 `check-test-db.ts`（`TEST_DATABASE_URL` 指向 `jl_s10_it`） | 必需对象齐备 / 迁移一致 | 0 |
| 8 | 第 4 条 `authz-bypass-scan.ts --only=python` | python 内联违规 0 | 0 |
| 9 | 第 5 条 `healthProfileSwitchDrill.ts` | hosts=127.0.0.1 externalRequests=0 restored=memory | 0 |
| 10 | 第 6 条 `profileAccessLogCountCheck.ts --fixture` | 3=3 | 0 |
| 11 | 第 7 条 `healthProfileContractCompat.ts --check` | surfaces=10 enums=15 semantics=19 | 0 |
| 12 | 第 8 条 `healthProfileInvariantSmoke.ts` | 13 项 PASS，externalRequests=0 | 0 |
| 13 | 第 9 条 `healthProfileContractBaselineSync.ts --range=4a4210a1..HEAD` | 4 提交；产物变更 0；配对=none | 0 |
| 14 | 第 10 条 `healthProfilePiiScan.ts --check` | 36 文件，违规 0 | 0 |
| 15 | 第 11 条 `healthProfileSwitchPlanCheck.ts --check` | 6 项对齐 + 11 场景 + 分流全覆盖 | 0 |
| 16 | 第 12 条 `healthProfileSwitchDispatchCheck.ts --check` | 15 场景全绿 / 11 码覆盖 / block 3 模式零装配 | 0 |
| 17 | `authzBypassCiStep.test.ts`（GATE_STEPS=12） | 5 pass / 0 fail | 0 |
| 18 | `authzSingleEntry` 10 / `rolePolicyNoBypass` 16 / `healthProfileHttp` 38 | 全 pass | 0 |
| 19 | `healthProfileRunbook.test.ts` | 31 pass / 0 fail | 0 |
| 20 | golden `eval:golden`（clinic-gate-v1） | 结论 PASS | 0 |
| 21 | pytest `services-python` | 46 passed | 0 |
| 22 | Java `mvn -B compile -DskipTests` | 15 模块 BUILD SUCCESS | 0 |
| 23 | monolith `clean compile` + `test-compile`（release=17） | BUILD SUCCESS / BUILD SUCCESS | 0 |
| 24 | `healthProfileBuildBench.ts --assert` | frozen p95 0.226ms / synthetic p95 2.883ms，PASS | 0 |
| 25 | `healthProfileConcurrencyBench.ts --assert` | 8 配置 PASS（off-c8 p95 16.888ms、on-c8 31.541ms） | 0 |
| 26 | web 画像五套 vitest | 5 files / 53 tests pass | 0 |
| 27 | `PatientProfilePage.test.tsx` | 13 pass | 0 |
| 28 | `AnchorReviewBoard.test.tsx`（单独跑） | 27 pass，196.46s | 0 |
| 29 | 契约冻结 | 366 行；前 177 行 SHA-256 `256ffe67c32f20a659b00de699a52230dba440bfec2bbdbfad2661d4f3723701` 逐字未变；12 键快照 / 9 键信封未动 | — |

## 四、未跑（不得写成通过）

- `java-monolith-it`、monolith `mvn -B test`：**未跑**，环境无 JDK21，不得记为通过。
- PG 集成三批（anchor-a 42 / anchor-cd 45 / profile-a 4）：**未跑**（SAC 阻塞）。
  `anchor-b`（6 例）本轮按「最多一次取证复跑」执行一次：`0 pass / 6 fail`，错误原文
  `PostgresError: 无法加载库 "C:/postgres/pgsql/lib/plpgsql.dll": An Application Control policy has blocked this file.`（`pg_isready` 返回 accepting connections）。
  SAC 策略未改、未盲跑第二轮。
- 本轮未改动 CI 阈值、`gateBaseline`、`testTimeout`，未删任何用例。

## 五、口径变更登记（需你确认）

**PHI 收窄属权限口径反转**，已按本轮 C3 指令落地：`admin` 读画像从此必须显式持有 `patient_profile:read`（或 `permissions:['*']`）。
影响面：任何以「admin 角色」为唯一凭据访问画像的服务账号，现在会拿到 403；演示账号因持 `['*']` 不受影响。
如需改为「仅限部分 admin 角色」或「admin 需二次确认」，属策略细化，等你拍板后再动；我没有自行加白名单。

## 六、提交与三端 SHA

- 代码 `ee17e1f4`：5 路径（`authz.ts`、`healthProfileSwitchWatch.ts`、`healthProfileEndpointAuthz.test.ts`（新增）、
  `healthProfileRoute.test.ts`、`healthProfileSwitchWatch.test.ts`）。
- 简报/文档 `bcd16cd4`：`docs/ops/health-profile-runbook.md` + 本文件。
- 三端逐字核对（`git rev-parse HEAD` + `git ls-remote`，推送后实测）：

| 端 | SHA |
| --- | --- |
| local `HEAD` | `bcd16cd4297541de6ef9c4e682494361ad735b91` |
| origin（gitcode）`consult-agent-m86` | `bcd16cd4297541de6ef9c4e682494361ad735b91` |
| mirror（github）`consult-agent-m86` | `bcd16cd4297541de6ef9c4e682494361ad735b91` |

- 推送均为 fast-forward（`b5731859..bcd16cd4`），无 `--amend`、无强推；`heagentos` 未推。
- 工作区剩余仅 `_s10_it_setup.sql`（临时 SQL，惯例不入库、非本轮产物）。
