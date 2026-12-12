# r36 巡检简报 · S18（值班单页 + 角色策略逐域收口 + 熔断重启语义）

- 时间：2026-12-13 07:07（Asia/Shanghai）
- 阶段：S18（C1 值班单页 / C2 角色策略全仓收口 / C3 可观测深化 / C4 门禁与交付）
- 起点 HEAD：`45c840a1b3d6367d621c724facba9e0f3c2a7630`（r35 简报提交，三端 MATCH）
- 本轮代码提交：`f8167f19bd0ad6dd07ea66b01b4e6e2ec5c825f1`（`S18: 值班健康度汇入 metrics + 角色策略全仓收口 + 熔断重启语义`）
- 本简报提交后最终 HEAD 见 `git log -1`（简报为追加提交，三端逐字核对见文末）

---

## 一、S18-C1 值班单页：投递健康度汇入 `/metrics/live`

**服务端（聚合在服务端，前端不重算）**

| 文件 | 变更 |
| --- | --- |
| `src/bff/notify/deliveryHealth.ts`（新增） | 近窗 50 轮环形缓冲（按轮滚动，非时间衰减）；`recordDeliveryScan` / `resetDeliveryHealth` / `deliveryHealthSampleCount` / 纯函数 `aggregateDeliveryWindow` / `getDeliveryHealthReport(breaker)`；类型 `DeliveryScanSample / DeliveryHealthWindowStats / DeliveryHealthReport` |
| `src/bff/notify/anchorAlertDelivery.ts` | `deliverAnchorAlerts` 改为薄包装，调用 `deliverAnchorAlertsInner` 后写一条样本（mode/attempted/delivered/deduped/failed/skippedByBreaker/fallback/breakerAlerted/at） |
| `src/bff/routes/anchorReview.ts` | `/metrics/live` 的 hospital 与 dept 两个分支响应都加 `delivery` 段；新增 `GET /api/v1/anchor-review/metrics/delivery`（`auth:true` + `anchor_gap:metrics`） |

**缺数据语义（关键）**：进程启动后尚未执行 `/alerts/scan` 时 → `available=false`、`reason='no-scans-yet'`、`window=null`，
`/metrics/delivery` 直接返回 **503 / 50300**（消息「投递健康度暂不可用：进程启动后尚未执行 /alerts/scan，暂无可信近窗数据」），
**绝不返回假零**。`breaker` 段与 `/alerts/scan` 同源（同一 `getAnchorDeliveryBreaker().snapshot()`）。
字段：熔断状态 + 剩余冷却、近窗 `attempted / succeeded / suppressed / skippedByBreaker`、`lastSuccessAt`、回落 `off` 计数（`fallbackTargetNotReady / fallbackCircuitOpen`）、`breakerAlerted` 次数、`scans`。

**前端（只展示）**：`web/src/api/anchorReview.ts` 增 `AnchorDeliveryHealth*` 类型与 `getAnchorMetricsDelivery()`；
`useAnchorReviewBoard.ts` 在 `Promise.all` 里 `catch(() => null)`（503 → null）；
`AnchorReviewBoard.tsx` 新增卡片「值班健康度（近窗聚合 · 服务端返回 · 前端不重算）」三分支：
null → 警告「服务端 /metrics/delivery 返回 503」+「本卡片不补零、不推算」；`available=false / window=null` → 「暂无投递数据」；正常 → 熔断态 + 近窗计数 + 回落两计数 + 一次性告警次数 + 最近成功/失败 + 「进程重启后计数清零（内存态），不做持久化」。

**用例**：`tests/unit/deliveryHealth.test.ts` **7 pass**（空态不编造、逐字段求和、环形滚动 55 轮→scans=50、`report.breaker` 与 `breaker.snapshot()` 逐字段相等、reset 只清近窗不动熔断）；
`tests/integration/anchor-delivery-health.test.ts` **4 pass（真实 PG）**（未登录 401；未扫描 503 + `/metrics/live` 段不可用；off 模式扫描一轮后两端点可用且 breaker 相等；连续 3 轮失败适配器 → 跳闸、`breakerAlerted` 一次，第 4 轮 `attempted=0 / fallback='circuit-open' / skippedByBreaker=1 / mockCalls=3`，窗内 scans=5/failed=3/skipped=1/fallbackCircuitOpen=1）。

## 二、S18-C2 角色策略逐域收口（全仓零旁路）

**新增两个只做成员判定的出口（`src/bff/authz.ts`）**：`hasAdminRole(roles)`、`hasRole(roles, code)`，与既有 `hasAnyRole(subject, roles)`（→ `decideRoleAccess`）同源。
`authz.ts` 内 `roles.includes(...)` 现在**有且仅有 1 处**（`isAdminSubject` 的 `subject?.roles.includes('admin')`）；其余全是 `roles?.includes(...)` 出口形态。

**不变量（r35 事故固化，继续生效）**：角色判定**不做 admin 豁免**（院内 admin 对 `superadmin` 必须拒绝）；admin 豁免只在 `decidePermission` 存在。

**迁移范围（37 个历史模块，语义 1:1）**
- `src/bff/aggregators/*`（16）：clinicalSignature / emergency / emrVersions / federatedKnowledge / fhirR4Resources / icuNotes / inpatientConcierge / medicationVerification / orderCpoe / orderSheetPrint / securityCompliance / securityRecheck / surgeryWorkflow / transfusionWorkflow / vitalsSheet / wardRoundSignoff；
- `src/bff/routes/*`（17）：admin/permissions、adminMuse、auditEvents、cdsChecks、engagement、inpatientDepositSettleTrade、museAdmin、museHome、museHospital、museNurse、musePharma、nqi、nurseMuse、patientMuse、patientPortalV2、patientTimelineAggregated、rateLimitAdmin、selfScheduling、smartTriageV2、strategyEvolution；
- `src/orchestrator/engine/toolQuota.ts`（策略声明集合 → `hasRole`）；
- `src/security/auth/AdminPermissionService.ts`（覆盖层 `hasAnyRole` + `assertAdmin` 用 `hasRole`）；
- `src/skills/executor.ts`、`src/skills/registry.ts`（→ `hasAnyRole`）。

**两处专项处理（避免语义漂移）**
1. `securityComplianceAggregator`：`profile.roles.some((r) => MFA_REQUIRED_ROLES.has(r))` → `hasAnyRole({ roles: profile.roles }, [...MFA_REQUIRED_ROLES])`（原来是 Set 的 `has`，不是数组成员判定）；
2. 4 个 `requireRole(s)` 辅助函数（icuNotes / surgeryWorkflow / transfusionWorkflow / wardRoundSignoff）显式保留旧语义「`allowed` 为空即不放行」：`allowed.length > 0 && hasAnyRole(...)`，
   因为 `decideRoleAccess` 对空 `requiredRoles` 的定义是「不限制」，直接套用会把「空名单」从拒绝变成放行。

**棘轮**：新增 `tests/unit/rolePolicyNoBypass.test.ts`（**8 pass**）：
- `src/**` 内 `roles.includes/some` 只允许 `src/bff/authz.ts` 一处；web 侧只允许 `web/src/store/authStore.ts`（UI 显隐，须含「仅 UI 显隐判定 / 非授权」字句）；
- `authz.ts` 旁路写法恰好 1 处且含 `subject?.roles.includes('admin')`，并断言 `roles?.includes('admin')` / `roles?.includes(code)` / `requiredRoles.includes(role)` 存在；
- 逐域收口抽样 9 个关键文件必须含对应 helper 且导入 `/authz.js`；
- 回归不变量 3 例（admin 对 superadmin 拒绝但 `decidePermission` basis='admin'；`decideRoleAccess` 实现体不含 `isAdminSubject`；`middleware/auth.ts` 无旁路）。

## 三、S18-C3 可观测深化：熔断重启语义明确化

`src/bff/notify/deliveryCircuitBreaker.ts` 头注释新增「进程重启语义」段，写清取舍：
1. **重启即清零**：`failures / trippedAtMs / alertsEmitted / lastFailureAtMs / lastSuccessAtMs` 全为实例字段，新进程从「未熔断、0 次失败、0 次告警」开始，`cooldownRemainingMs` 恒为 0（不存在跨重启冷却窗口）；
2. **不做持久化**（与 `/metrics/live` 近窗数据同口径），三条理由：熔断只保护单进程内出口带宽与日志噪声、重启后首轮 `/alerts/scan` 会重新真实探测；持久化会把「陈旧跳闸」跨重启粘住，出口已修好仍被阻断，等于放大故障；本轮硬约束是院内库零写入 + 审计链未授权，不引入新持久化面；
3. **一次性告警口径**：`alertsEmitted` 按「跳闸事件」计数——同一跳闸期间的后续失败只累加 `failures`、`recordFailure` 返回 false 不重复告警；冷却半开后再失败构成**新的跳闸事件**，计数 +1（非重复发旧告警）；重启后计数从 0 重算；
4. 观测侧：重启后 `/metrics/delivery` → 503（`no-scans-yet`）、`/metrics/live` 的 `delivery` 段 `available=false / window=null`，前端不补零。

用例：`tests/unit/deliveryCircuitBreaker.test.ts` 由 8 例扩到 **13 pass**，新增 5 例（新实例全字段不继承、冷却不跨重启、同事件告警至多 1 次（6 轮 → `[false,false,true,false,false,false]`、alertsEmitted=1）、半开再跳闸 alertsEmitted=2、重启后新进程再次跳闸返回 true）。

## 四、S18-C4 门禁实跑（全部本机取证）

| 门禁 | 命令 | 结果 |
| --- | --- | --- |
| 根 tsc | `node node_modules/typescript/bin/tsc --noEmit` | **exit 0** |
| web tsc | `web` 目录同命令 | **exit 0** |
| lint 棘轮 | `node scripts/ci/eslint-gate.mjs` | 基线 1291 error / 511 文件 → 当前 **1291 / 511**，零新增 |
| 根单测 | `node scripts/ci/run-unit-tests.mjs` | files=**2224/2224** tests=**17466** pass=**17466** fail=0（150.7s；r35 基线 2222/17446 → +2 文件 / +20 例） |
| golden | `bun run eval:golden ...` | **PASS**，exit=0（P0/P1/P2 全 100%，成本 0.0950 元） |
| pytest | `services-python\.venv\Scripts\python.exe -m pytest tests/ -q` | **28 passed**（4.31s） |
| Java 聚合 | `mvn -B compile -DskipTests`（JAVA_HOME=Microsoft JDK 17.0.19.10） | **BUILD SUCCESS**（32.9s） |
| PG 集成 A | 6 个锚定用例 + `anchor-delivery-health` | **36 pass / 0 fail**（7 文件，17.5s，测试库 `jl_s10_it`，预检「必需对象齐备 / 迁移文件一致」✓） |
| PG 集成 B | `anchor-e2e-acceptance`（独占，timeout 30000） | **6 pass / 0 fail**（9.6s） |
| PG 集成 C+D | `anchor-alert-delivery` + `anchor-permission-matrix` + `anchor-permission-surface` + `anchor-permission-surface-ext` + `anchor-alert-permission` | **45 pass / 0 fail**（5 文件，17.5s） |
| 前端定向 | `web: bun x vitest run src/components/medicalQc/__tests__/AnchorReviewBoard.test.tsx` | **19 passed**（154.4s） |

**院内主库零写入（r36 末实测）**：`jlmedaios` → `anchor_review_queue|anchor_review_events|anchor_alert_ledger|anchor_gap_metrics_daily = 0|0|0|0`，`audit.events=2894`、`audit.audit_logs=10`（与 r35 末完全一致，无写入）。
**集成库** `jl_s10_it` 末态 `0|0|0|0`（用例 afterAll 精确清理）。

**边界复核**：审计链仍挂起（未写任何 `audit.*`）；`ANCHOR_ALERT_DELIVERY` 默认 off、`MEDMUSE_ANCHOR_REFUSAL` 与 `anchorSla`/`anchorP0Backlog` 保持默认关闭；webhook 测试只用 loopback mock / 进程内失败适配器（零外发）；四套漂移 DDL 只读未动库；`java-monolith-it` 未执行；`pgcrypto.dll`（58P01）与 `createdb.exe` 拦截照旧如实登记。

## 五、三端推送与 SHA 逐字核对

- 代码提交 `f8167f19bd0ad6dd07ea66b01b4e6e2ec5c825f1`，`push origin` + `push mirror` 均 fast-forward（`45c840a1..f8167f19`）。
- 逐字核对 `refs/heads/consult-agent-m86`：
  - `origin` = `f8167f19bd0ad6dd07ea66b01b4e6e2ec5c825f1` → **MATCH**
  - `mirror`(GitHub) = `f8167f19bd0ad6dd07ea66b01b4e6e2ec5c825f1` → **MATCH**
  - `gitcode` = `f8167f19bd0ad6dd07ea66b01b4e6e2ec5c825f1` → **MATCH**
- 本简报为追加提交，最终 HEAD 与三端 SHA 以 `git log -1` 与 `git ls-remote` 复核结果为准（见提交后核对记录）。

## 六、待拍板（继续上报，未擅自处置）

1. 审计链 **seq1647 备份授权**（未授权前不写 `audit.*`）；
2. GitCode token 轮换（历史明文 token 曾落 `.git/config`，现走 SSH）；
3. pagefile（`C:\pagefile.sys` 弹性膨胀曾致 C 盘 ENOSPC）迁 D 盘或固定大小；
4. 是否本机 `winget install --id Microsoft.OpenJDK.21 -e`（或仅依赖 CI 的 `java-monolith-it`）；
5. `pgcrypto.dll` 被 Application Control 拦截（58P01）：加白名单 / 换签名 DLL；
6. `.env` 的 `DATABASE_URL` 是否从 `jlmedaios` 改为 `jl_s10_it`（多轮明确「不要擅自改」）；
7. 四套漂移 DDL（256/339/349/350/369）A/B/C 选型（报告 `reports/design/2026-12-13-ddl-drift-readonly-report.md`）；
8. 既有清单：web TS6 试点 D1–D6、`role_permissions` 全量镜像语义、medical-qc 契约与权限口径、限流选项 B、`formatMoney` 抽共享、Switch 文案 UX、Bun 升级版本与隔离模型。
