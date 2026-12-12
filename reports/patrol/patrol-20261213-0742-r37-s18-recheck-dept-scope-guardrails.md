# r37 巡检简报 · S18 复核与补口收尾（C1 dept scope / C2 护栏棘轮 / C3 已固化 / C4 门禁复跑）

- 时间：2026-12-13 07:42（Asia/Shanghai）
- 复核起点：HEAD `dd30920c4458e9ff045b281836732587e9a042f1`（r36 简报提交，三端 MATCH）
- **复核结论（先纠正快照偏差）**：本轮唤醒描述「S18 处中段、快照停在 06:33」与仓库实际不符。
  实测 `git log`：`f8167f19`（S18 代码，07:06）、`dd30920c`（r36 简报，07:07）；S18-C1/C2/C3/C4 已在 r36 全部落地并推送，
  三端 SHA 逐字 MATCH。本轮因此按「复核 + 补口 + 门禁复跑」执行，并把 C4 全量门禁按本轮最终状态重跑了一遍（数字见第四节）。
- 本轮补口提交：`a7b3a0d6148934ea7cf61ab8bf22d242d148a406`（`S18 补口：/metrics/live dept scope 同源用例 + superadmin 护栏棘轮`）
- 最终 HEAD（含本简报）见文末三端核对

---

## 一、C1 值班单页：现状 + 本轮补口

**现状（r36 已落地）**：`src/bff/notify/deliveryHealth.ts`（近窗 50 轮环形缓冲；未扫描时 `available=false / reason='no-scans-yet' / window=null`，**不返回假零**）；
`/metrics/live` 两分支下发 `delivery` 段；`GET /metrics/delivery` 缺数 **503/50300**；前端卡片三分支（null→503 降级警告 / 不可用→暂无数据 / 正常→熔断态+近窗计数+回落计数+一次性告警次数+最近成功失败），**只展示、不重算**。

**本轮补口（新增用例）**：`tests/integration/anchor-delivery-health.test.ts` 新增第 5 例
「`scope=dept`（含科室下钻）与 hospital 共享同一份 delivery 快照；非法 scope 不静默回落」：
- `GET /metrics/live?scope=dept` → 200，`data.scope='dept'`、`departments/rows` 均为数组；
- `delivery` 段与同进程 hospital 视图 **逐字段相等**（`toEqual`），证明两 scope 不各算一套、前端无需重算；
- `scope=dept&department=no-such-dept-s18` → 200，`delivery` 仍与 hospital 相等；
- `scope=ward` → **400 / 40000**，不得静默回落成 hospital。

**熔断态可核对字段**（快照 `DeliveryBreakerSnapshot`）：`threshold / cooldownMs / consecutiveFailures / tripped / trippedAt / cooldownRemainingMs / alertsEmitted / lastFailureAt / lastSuccessAt`；
集成用例断言 `view.breaker` 与 `getAnchorDeliveryBreaker().snapshot()` 逐字段相等（含 `tripped=true` 时 `cooldownRemainingMs > 0`）。
**前端展示值 = 服务端快照**：前端组件用例以同一份 mock 断言（缺数不展示任何计数；熔断态展示 3/3 与剩余冷却）。

## 二、C2 角色策略收口：口径 + 迁移清单（逐处 file:line）

**口径（与 r37 要求逐条对齐）**
- 散落的 `roles.includes('admin')` **全部收敛到 authz 出口**：`hasAdminRole(roles)`（等价 `isAdminSubject({roles})` 的主体识别），
  其它角色成员判定收敛到 `hasRole(roles, code)`；多角色「任一命中」收敛到 `hasAnyRole(subject, roles)`（内部委托 `decideRoleAccess`）。
- **角色判定门禁不做 admin 豁免**：`decideRoleAccess` 实现体内不得出现 `isAdminSubject`（单测断言）；admin 豁免只存在于 `decidePermission` 的权限码判定；
  `middleware/auth.ts` 的 `requireRole` 只做 401/403 映射，本轮删除了误导性注释「admin 直通」，并在棘轮里禁止该字样回归。
- 全仓静态棘轮：`src/**` 内 `roles.includes/some` **仅允许 `src/bff/authz.ts` 一处**（即 `isAdminSubject` 的 `subject?.roles.includes('admin')`）；web 侧仅允许 `web/src/store/authStore.ts`（UI 显隐，须注明「非授权」）。

**不变量回归用例（r35 越权事故固化 + 本轮加护栏的护栏）**
1. `decideRoleAccess({roles:['admin']}, ['superadmin'])` → `allowed=false / basis='none'`，同时 `decidePermission(admin,'anchor_review:manage').basis='admin'`；
2. `decideRoleAccess` 实现体不含 `isAdminSubject`；
3. `middleware/auth.ts` 含 `decideRoleAccess(`、无旁路、不含「admin 直通」；
4. （本轮新增）`superAdminHospitals` 中 `requireRole(c, 'superadmin')` 数量 == `/api/v1/superadmin/hospitals` 端点数、无旁路，
   且 `tests/unit/superAdmin.test.ts` 仍覆盖「普通 admin → 403」（护栏的护栏）。

**迁移清单（75 处调用点 / 40 文件，摘自 `src/**` 实际 grep，行号为本轮实测）**

| 文件 | 行号 |
| --- | --- |
| `src/bff/aggregators/clinicalSignatureAggregator.ts` | 93, 95, 101 |
| `src/bff/aggregators/emergencyAggregator.ts` | 87 |
| `src/bff/aggregators/emrVersionsAggregator.ts` | 70, 73 |
| `src/bff/aggregators/federatedKnowledgeAggregator.ts` | 242 |
| `src/bff/aggregators/fhirR4ResourcesAggregator.ts` | 71, 72, 113 |
| `src/bff/aggregators/icuNotesAggregator.ts` | 68, 70 |
| `src/bff/aggregators/inpatientConciergeAggregator.ts` | 100, 101, 106, 142, 178, 229 |
| `src/bff/aggregators/medicationVerificationAggregator.ts` | 75, 83 |
| `src/bff/aggregators/orderCpoeAggregator.ts` | 159, 167, 178, 179 |
| `src/bff/aggregators/orderSheetPrintAggregator.ts` | 51, 52 |
| `src/bff/aggregators/securityComplianceAggregator.ts` | 233（Set→`hasAnyRole`，原为 `MFA_REQUIRED_ROLES.has`） |
| `src/bff/aggregators/securityRecheckAggregator.ts` | 249（`['admin',...].some((r)=>u.roles.includes(r))` → `hasAnyRole`） |
| `src/bff/aggregators/surgeryWorkflowAggregator.ts` | 81, 83 |
| `src/bff/aggregators/transfusionWorkflowAggregator.ts` | 66, 68 |
| `src/bff/aggregators/vitalsSheetAggregator.ts` | 56, 58, 62 |
| `src/bff/aggregators/wardRoundSignoffAggregator.ts` | 81, 83 |
| `src/bff/routes/adminMuse.ts` | 72 |
| `src/bff/routes/auditEvents.ts` | 35, 36, 56, 91, 113, 126 |
| `src/bff/routes/cdsChecks.ts` | 47 |
| `src/bff/routes/engagement.ts` | 40, 126, 145 |
| `src/bff/routes/inpatientDepositSettleTrade.ts` | 66 |
| `src/bff/routes/museAdmin.ts` | 59 |
| `src/bff/routes/museHome.ts` | 62 |
| `src/bff/routes/museHospital.ts` | 57 |
| `src/bff/routes/museNurse.ts` | 59 |
| `src/bff/routes/musePharma.ts` | 60 |
| `src/bff/routes/nqi.ts` | 40, 41（`r === 'nurse' \|\| r === 'admin'` → `hasAnyRole(['nurse','admin'])`） |
| `src/bff/routes/nurseMuse.ts` | 53 |
| `src/bff/routes/patientMuse.ts` | 71, 72 |
| `src/bff/routes/patientPortalV2.ts` | 47, 51 |
| `src/bff/routes/patientTimelineAggregated.ts` | 36 |
| `src/bff/routes/rateLimitAdmin.ts` | 23 |
| `src/bff/routes/selfScheduling.ts` | 39, 95 |
| `src/bff/routes/smartTriageV2.ts` | 41, 54, 105（`r === 'doctor' \|\| r === 'admin'` → `hasAnyRole(['doctor','admin'])`） |
| `src/bff/routes/strategyEvolution.ts` | 468（`c.user?.roles.includes('admin')` → `hasAdminRole(c.user?.roles)`） |
| `src/bff/routes/admin/permissions.ts` | 75（`roles: hasAdminRole(c.user!.roles) ? [SYSTEM_ADMIN] : []`） |
| `src/orchestrator/engine/toolQuota.ts` | 63（策略声明集合 → `hasRole(policy.roles, role)`） |
| `src/security/auth/AdminPermissionService.ts` | 278（覆盖层 `hasAnyRole`）、318（`assertAdmin` → `hasRole(operator.roles, RoleCode.SYSTEM_ADMIN)`） |
| `src/skills/executor.ts` | 240 |
| `src/skills/registry.ts` | 173 |

**语义防漂移专项（3 处，已有注释留痕）**
1. `securityComplianceAggregator`：原为 `profile.roles.some((r) => MFA_REQUIRED_ROLES.has(r))`（Set 成员），改为 `hasAnyRole({roles: profile.roles}, [...MFA_REQUIRED_ROLES])`；
2. 4 个 `requireRole(s)` 辅助函数（`icuNotes:68`、`surgeryWorkflow:81`、`transfusionWorkflow:66`、`wardRoundSignoff:81`）显式保留「`allowed` 为空即不放行」：
   `allowed.length > 0 && hasAnyRole(...)`，因为 `decideRoleAccess` 对空 `requiredRoles` 的语义是「不限制」，直接套会把「空名单」从拒绝变放行；
3. `rolePolicyNoBypass.test.ts` 例外口径：`authz.ts` 内旁路写法**恰好 1 处**（`subject?.roles.includes('admin')`），新增即红。

**迁移前后行为一致性**：迁移前基线（r35）根单测 files=2222 / tests=17446 全通过；迁移后本轮实测 files=**2224** / tests=**17467** / fail=0（+2 文件，新增用例 7+4+13+8+9 等），
`superAdmin.test.ts` 的「普通 admin → 403」仍绿，未见行为漂移。

## 三、C3 熔断重启语义（已固化，本轮复核）

`src/bff/notify/deliveryCircuitBreaker.ts` 头注释「进程重启语义（S18-C3）」：
1. **重启即清零**：`failures / trippedAtMs / alertsEmitted / lastFailureAtMs / lastSuccessAtMs` 全为实例字段，新进程从「未熔断、0 失败、0 告警」开始，`cooldownRemainingMs` 恒为 0；
2. **不做持久化**（与 `/metrics/live` 近窗数据同口径）：熔断只保护单进程内出口带宽与日志噪声、重启后首轮 `/alerts/scan` 会重新真实探测；持久化会把「陈旧跳闸」跨重启粘住（出口修好仍被阻断，需人工复位，等于放大故障）；院内库零写入 + 审计链未授权，不引入新持久化面；
3. **一次性告警口径**：按「跳闸事件」计数——同一跳闸期间后续失败只累加 `failures`、`recordFailure` 返回 false 不重复告警；冷却半开后再失败属**新的跳闸事件**，`alertsEmitted` +1（非重复发旧告警）；重启后从 0 重算；`breakerAlerted` 只在该次迁移为 true。

用例：`tests/unit/deliveryCircuitBreaker.test.ts` **13 pass**（8 原有 + 5 重启语义：新实例全字段不继承 / 冷却不跨重启 / 6 轮仅 1 次告警 `[false,false,true,false,false,false]` / 半开再跳闸 `alertsEmitted=2` / 重启后新进程再跳闸返回 true）。
集成佐证：`anchor-delivery-health.test.ts` 断言第 4 轮 `breakerAlerted=false`、`alertsEmitted` 保持 1、`mockCalls=3`（熔断后不再触达适配器）。

## 四、C4 门禁实跑（本轮按最终代码状态重跑，全部本机取证）

| 门禁 | 结果 |
| --- | --- |
| 根 tsc | **exit 0** |
| web tsc | **exit 0** |
| lint 棘轮 | 基线 1291 error / 511 文件 → 当前 **1291 / 511**，零新增 |
| 根单测 | files=**2224/2224** tests=**17467** pass=**17467** fail=0（152.2s，23 chunks） |
| golden | **PASS**（exit 0，P0/P1/P2 全 100%，成本 0.0950 元） |
| pytest | **28 passed**（4.63s） |
| Java 聚合 | `mvn -B compile -DskipTests`（`JAVA_HOME=Microsoft JDK 17.0.19.10`）**exit 0**（31.9s） |
| PG 集成 A | 6 锚定 + `anchor-delivery-health` → **37 pass / 0 fail**（7 文件，19.3s；预检「必需对象齐备 / 迁移文件一致」✓） |
| PG 集成 B | `anchor-e2e-acceptance`（独占，30000）→ **6 pass / 0 fail**（10.7s） |
| PG 集成 C+D | alert-delivery / permission-matrix / permission-surface / permission-surface-ext / alert-permission → **45 pass / 0 fail**（5 文件，18.2s） |
| 前端定向 | `AnchorReviewBoard.test.tsx` → **19 passed**（156.0s） |

**库状态实测**
- 院内 `jlmedaios`（**零写入**）：四表 `anchor_review_queue|anchor_review_events|anchor_alert_ledger|anchor_gap_metrics_daily = 0|0|0|0`，`audit.events=2894`、`audit.audit_logs=10`（与 r35/r36 完全一致）；
- 集成库 `jl_s10_it`：`0|0|3|2`（台账/快照行由集成用例创建，e2e 与 ledger 用例不清理是既有设计，非院内库）。

**边界复核**：审计链仍挂起（未写 `audit.*`）；`ANCHOR_ALERT_DELIVERY` 默认 off、`MEDMUSE_ANCHOR_REFUSAL`/`anchorSla`/`anchorP0Backlog` 保持关闭；webhook 仅 loopback mock / 进程内失败适配器（零外发）；漂移 DDL（256/339/349/350/369）只读未动库；`java-monolith-it` 未执行；`pgcrypto.dll`(58P01) 与 `createdb.exe` 拦截照旧登记。

## 五、三端推送与 SHA 逐字核对

- 本轮提交：`a7b3a0d6148934ea7cf61ab8bf22d242d148a406`，`push origin` + `push mirror` 均 fast-forward（`dd30920c..a7b3a0d6`）。
- 逐字核对 `refs/heads/consult-agent-m86`（提交后实测）：origin / mirror(GitHub) / gitcode **三者与本地 HEAD 完全一致**（详见文末核对行）。
- 本简报为追加提交，最终 HEAD 以 `git log -1` 为准，三端再核对一次。

## 六、待拍板（继续上报，未擅自处置）

1. 审计链 **seq1647 备份授权**（未授权前不写 `audit.*`）；
2. GitCode token 轮换（历史明文 token 曾落 `.git/config`，现走 SSH）；
3. pagefile（`C:\pagefile.sys` 弹性膨胀曾致 C 盘 ENOSPC）迁 D 盘或固定大小；
4. 是否本机装 JDK21（`winget install --id Microsoft.OpenJDK.21 -e`），或仅依赖 CI 的 `java-monolith-it`；
5. `pgcrypto.dll` 被 Application Control 拦截（58P01）：加白名单 / 换签名 DLL；
6. `.env` 的 `DATABASE_URL` 是否从 `jlmedaios` 改为 `jl_s10_it`；
7. 四套漂移 DDL 的 A/B/C 选型（`reports/design/2026-12-13-ddl-drift-readonly-report.md`）；
8. 既有清单：web TS6 试点 D1–D6、`role_permissions` 全量镜像语义、medical-qc 契约与权限口径、限流选项 B、`formatMoney` 抽共享、Switch 文案 UX、Bun 升级与隔离模型。
