# 巡检简报 r38 / S19：旁路扫描前移 CI + helper 调用面基线 + 值班可观测趋势维度

- 时间：2026-12-13 09:35 (Asia/Shanghai)
- 仓库：`D:\jianlan-repos\JLAIharnessos` 分支 `consult-agent-m86`
- 代码提交：`14fb8eb7e1219d37fc8e11057bdb482929f5a13a`（S19：旁路扫描前移 CI + helper 调用面基线 + 值班可观测趋势维度）
- 起点 HEAD：`636ccd2b315d4356d00ef5f9225c5ac7d97f8672`
- 三端 SHA（`git ls-remote` 逐字核对，refs/heads/consult-agent-m86）：origin=mirror=local=`14fb8eb7e1219d37fc8e11057bdb482929f5a13a`（MATCH）

## C1 旁路扫描前移到 CI（失败即中止）

- 新增 `scripts/ci/authzBypassPolicy.ts` 作为单一真相：`BYPASS_RE`、`AUTHZ_FILE`、`WEB_UI_WHITELIST`（仅 `web/src/store/authStore.ts`）、`AUTHZ_SELF_BYPASS_COUNT=1`、`HELPER_NAMES`、`HELPER_CALL_BASELINE`、`ROLE_POLICY_INVARIANTS`，导出 `scanAuthzBypass(repoRoot)` 与 `checkRolePolicyInvariants(repoRoot)`。
- 新增 CLI `scripts/ci/authz-bypass-scan.ts`：打印摘要与逐条违规，失败 `process.exit(1)`。
  - **命名偏差（如实登记）**：需求写的是 `authz-bypass-scan.mjs`，实际落成 `.ts`。原因：CLI 必须 import 同一份 TS 策略模块以保证「同源」，而 node 直跑 `.mjs` 无法 import TS；仓库既有 `scripts/ci/check-test-db.ts` / `run-integration-tests.ts` 同为 `.ts` 由 bun 运行，取一致约定。
- `.github/workflows/ci.yml`：`unit-test` 作业内，在「安装依赖 (bun install)」与「运行后端单元测试 (bun run test:unit)」之间插入 step「权限旁路扫描（authz 单一出口棘轮）」，`run: bun run scripts/ci/authz-bypass-scan.ts`；注释声明失败即中止、不允许 `continue-on-error`/`if`/`|| true`，规则与单测棘轮同源。
- `tests/unit/authzBypassCiStep.test.ts`（4 pass）：step 唯一存在、名称含「权限旁路扫描」、位于 `bun run test:unit` 之前、块内无任何跳过写法（含跨行反证）、依赖链（checkout@v4 / setup-bun@v2 / bun install）完整且在前。

**旁路扫描实测基线（本轮实跑）**：`内联旁路违规=0（文件 0），authz 自身=1/1，helper 调用点=78/78（文件 42/42），导出面违规=0` → `PASS`，exit=0。

## C2 helper 调用面基线 + 导出面棘轮

- `tests/unit/rolePolicyNoBypass.test.ts` 整体重写为消费 `scripts/ci/authzBypassPolicy.ts`——CI 脚本与单测棘轮**共用同一份正则/白名单/基线**，不再各写一套（12 pass / 146 expect）。
- 断言面：src 零内联 `roles.includes/some` 旁路；`authz.ts` 自身恰好 1 处（`isAdminSubject`）；helper 调用点/文件数 == 基线（78/42）；`SCAN.callSites` 出现的 helper 名必须属于 `HELPER_NAMES`（`isAdminSubject/hasAdminRole/hasRole/hasAnyRole/decideRoleAccess`），新增内联 admin 判定即失败；`SCAN.exportViolations` 为空且 authz 导出五个函数（helper 只允许从 authz 导出，防复制粘贴实现）。
- 保留 4 条角色策略不变量：admin 对 superadmin 拒绝但 `decidePermission` basis='admin'；`decideRoleAccess` 体内无 `isAdminSubject`；middleware 委托且无「admin 直通」；superadmin 入口守卫数量 == 端点数。
- **基线口径校准（重要）**：r37 简报所述「75 处 / 40 文件」只统计三个 `has*` 成员判定助手；把 `decideRoleAccess` 与 `isAdminSubject` 纳入后为 **78 处 / 42 文件**（+3 处 / +2 文件）。首次运行因基线写 75 而 FAIL，校准为 78/42 后 PASS；该口径与差异已写进策略文件注释，避免后续再被误读为"放宽"。

## C3 值班可观测再深化（趋势维度）

- `src/bff/notify/deliveryHealth.ts` 近窗聚合新增三个字段：
  - `tripEvents`：跳闸事件数，与 `breakerAlerted` 1:1（一次跳闸只发一次告警，半开再跳闸属新事件）；
  - `degradedScans`：回落 off 的轮数 = `fallbackTargetNotReady + fallbackCircuitOpen`；
  - `successRate`：`delivered / attempted`，`attempted=0` 时返回 `null`（不补 0% 也不补 100%）。
- 头注释固化**三态语义**：A = 200 + `available=true`；B = 200 + `available=false` + `window=null`（仅 `/metrics/live`）；C = 503 + `50300` 且响应体不带 `window`（仅 `/metrics/delivery`）；**永不使用 501**。501/503 与 available 三态不混用。
- 路由无需改动：`/metrics/delivery` 直接返回 report，`/metrics/live` 的 `delivery` 段同源。
- 前端：`web/src/api/anchorReview.ts` 类型补三字段；`AnchorReviewBoard.tsx` 新增 `formatRate()`，卡片展示「近窗成功率（null → 明示"近窗无投递尝试（服务端返回 null，不补百分比）"）」「跳闸 N 次 / 一次性告警发出 M 次」「降级轮数 X（回落 off：出口未就绪 a / 熔断打开 b）」，口径脚注改为「服务端按轮求和与求比，前端只展示、不重算」。
- 用例：
  - `tests/unit/deliveryHealth.test.ts` 7 → **10 pass**：新增「attempted=0 → successRate 必须 null」「successRate = delivered/attempted、跳闸与告警 1:1、降级=两种回落之和」「滚动后重算不沿用旧值」，并在既有求和用例补三字段断言。
  - `tests/integration/anchor-delivery-health.test.ts` 5 → **6 pass**：新增三态语义正反例（`/metrics/live` 200 且 `available=false`；`/metrics/delivery` 503/50300 且响应体无 window；两者永不为 501 且 code 不以 501 开头），并在「off 模式扫描一轮」「连续失败跳闸」两例补 `successRate`/`tripEvents`/`degradedScans` 断言（2/6→33.3%、失败→0）。
  - 前端 `AnchorReviewBoard.test.tsx` 19 → **20 pass**：mock 工厂补三字段，新增「成功率缺数：null 只显式说明无尝试，不补 0%/100%」，并更新熔断态用例断言新文案（33.3%、跳闸/告警计数、降级轮数）。

## 门禁实跑（全部通过，逐项取证）

| 门禁 | 命令要点 | 结果 |
| --- | --- | --- |
| 根 tsc | node node_modules/typescript/bin/tsc --noEmit | exit 0，无输出 |
| web tsc | web 目录同命令 | exit 0，无输出 |
| lint 棘轮 | scripts/ci/eslint-gate.mjs | 基线 1291 error / 511 文件 → 当前 1291 / 511，零新增债 |
| 根单测 | scripts/ci/run-unit-tests.mjs | files=2225/2225，tests=17477 pass，fail=0（r37 17467 → +1 文件 / +10 例） |
| golden | eval:golden clinic-gate-v1 | 结论 PASS，exit=0（P0/P1/P2 各 100%） |
| pytest | services-python .venv python -m pytest tests/ -q | 28 passed |
| Java 聚合 | mvn -B compile -DskipTests（JDK17） | BUILD SUCCESS（33.3s） |
| PG 集成 A | 7 文件（含 anchor-delivery-health）/ jl_s10_it | 38 pass，0 fail |
| PG 集成 B | anchor-e2e-acceptance 独占 | 6 pass，0 fail（清理后 queue/events/ledger/metrics_daily 全 0） |
| PG 集成 C+D | 5 文件（alert-delivery / permission-matrix / permission-surface / -ext / alert-permission） | 45 pass，0 fail |
| 前端定向 | vitest AnchorReviewBoard.test.tsx | 20 passed（154.9s） |
| 旁路扫描 CLI | bun run scripts/ci/authz-bypass-scan.ts | PASS，exit=0 |

## 院内主库零写入取证（r38 末态）

- `jlmedaios`（5433）：`medmuse.anchor_review_queue|anchor_review_events|anchor_alert_ledger|anchor_gap_metrics_daily = 0|0|0|0`；`audit.events=2894`、`audit.audit_logs=10`（与 r37 完全一致）。
- 集成库 `jl_s10_it`：`0|0|3|2`（与 r37 一致，B 批清理后归零、A/C+D 批留 3/2）。

## 边界遵守

- 审计链未授权：全程零 `audit.*` 写入，seq1647 备份仍待授权。
- `ANCHOR_ALERT_DELIVERY` 保持默认 off；`anchorSla` / `anchorP0Backlog` 保持关闭；webhook 测试仅 loopback mock（「off 模式扫描一轮（零外发）」用例实跑通过）。
- 漂移 DDL 仍只读，未做任何 A/B/C 选型；`.env` 未改动；`java-monolith-it` 未执行；`pgcrypto.dll`/`createdb.exe` 拦截如实登记。
- 提交仅追加、无 `--amend`、无强推；`_s10_it_setup.sql` 保持未跟踪。

## 待拍板（仍需用户决策，不代劳）

1. 审计链 seq1647 备份授权（未授权前不写 `audit.*`）。
2. GitCode token 轮换（历史明文 token 曾落 `.git/config`）。
3. pagefile 迁 D 盘或固定大小（C 盘 ENOSPC 风险）。
4. 本机是否安装 JDK21（`winget install --id Microsoft.OpenJDK.21 -e`），或仅依赖 CI `java-monolith-it`。
5. `pgcrypto.dll` 被 Application Control 拦截（SQLSTATE 58P01）：加白名单 / 换签名 DLL。
6. `.env` 的 `DATABASE_URL` 是否由 `jlmedaios` 改为 `jl_s10_it`（多轮明确"不要擅自改"）。
7. 四套漂移 DDL（256/339/349/350/369）与 339 选型 A/B/C。
8. 既有清单：web TS6 试点 D1–D6、`role_permissions` 全量镜像语义、medical-qc 契约与权限口径、限流选项 B、`formatMoney` 抽共享、Switch 文案 UX、Bun 升级版本与隔离模型。

## 本轮新增阻塞

- 无新增环境阻塞。唯一偏差为 C1 的 `.mjs` → `.ts` 文件名（原因与取舍见上），如需严格 `.mjs` 可改由 `bun` shim 包装，但会失去"同一份 TS 策略模块"的同源保证。

Copyright (c) 2026 杭州健澜科技有限公司
