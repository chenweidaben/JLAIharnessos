# r41 / S22 巡检简报 — ops 端到端验收 + SLA 阈值同源 + 多语言权限门禁固化

- 时间：2026-12-13 12:57（Asia/Shanghai）
- 阶段：S22（C1–C4）
- 代码提交：`42a12806249b9d43edd8c9169998357d9adb7b6b`（父 `3e9d349863388fedc3147c7bbd7c924d10626fa1` = r40 简报）
- 推送：origin(gitcode) + mirror(GitHub)，仅 fast-forward 追加提交，无 `--amend`、无强推
- 三端 SHA 实测：local = origin = mirror = `42a12806249b9d43edd8c9169998357d9adb7b6b`（MATCH）

## 一、C1 `/metrics/ops` 端到端验收 + 批次清单登记

新增 `tests/integration/anchor-ops-e2e.test.ts`（独占批次，真实 PG `jl_s10_it`，4 例）：

1. **鉴权**：未登录 401（40100）；缺 `anchor_gap:metrics` 403（40300）——三段均在鉴权后才可见。
2. **空表基线**：`live.view.rows === []`（视图不产行＝**不补零**）；`delivery.available=false` /
   `reason=no-scans-yet` / `window=null`（不是全 0 的假窗口）；专用 `/metrics/delivery` 仍 503/50300，
   聚合端点恒 200；`sla.snapshot.slaOverdueByPriority={P0:0,P1:0,P2:0}` 来自空数据本身，`thresholds` 恒在。
3. **SLA 边界（24h/72h/168h）+ 零外发**：每个优先级各造「阈值内 −60s」与「超阈值 +60s」两条，
   扫描后 `slaOverdueByPriority={P0:1,P1:1,P2:1}`、`slaOverdue.length=3`、`p0Backlog=2`（严格大于才算超期）；
   投递开关默认关闭 → `mode=off`、`attempted=0`、`delivered=0`、`successRate===null`（不编造 0%/100%）、
   熔断器 `tripped=false / consecutiveFailures=0 / alertsEmitted=0 / lastSuccessAt=null / lastFailureAt=null`
   （开关关闭时零外发、零告警信封）；`/metrics/delivery` 此时 200 且与聚合段逐字段相等。
4. **逐字段同源**：`ops.live.view ≡ /metrics/live` 数据段、`ops.delivery ≡ /metrics/delivery`、
   `ops.sla.snapshot` 与 `/alerts` 的 `slaOverdue / slaOverdueByPriority / p0Backlog / backlog / truncated`
   逐字段一致；`ops.sla.thresholds` 与 `anchorGapMetrics.SLA_HOURS` 的 P0/P1/P2 投影**全等**，键恰为 `P0,P1,P2`。

**可跑清单固化**（解决「只存在于本地脚本」）：

- 新增 `scripts/ci/integrationBatches.ts`：`INTEGRATION_BATCHES`（`anchor-a` 8 文件 / `anchor-b` 独占 1 /
  `anchor-cd` 5 / `anchor-e` 独占 1）、`batchByName`、`checkRegistryCompleteness`（磁盘上每个
  `anchor-*.test.ts` 必须恰好登记一次，登记了但不存在也报错）、`resolveTargets`。
- `scripts/ci/run-integration-tests.ts` 支持 `--batch=<name>`、`--list-batches`，`--timeout` 原样透传；
  未知批次、`--batch` 与显式文件混用、空批次名一律非零退出（实测 `--batch=nope` → exit 1）。
- 新增 `tests/unit/integrationBatchRegistry.test.ts`（6 例）：登记完整性、anchor-e 独占且含 ops E2E、
  四个批次不得倒退、解析语义、清单打印。

## 二、C2 SLA 口径接入 ops 视图与前端值班卡片（同源、禁止第二套计算）

- 服务端 `src/bff/routes/anchorReview.ts`：`SLA_THRESHOLDS_HOURS` **直接从 `anchorGapMetrics.SLA_HOURS`
  投影**（`SLA_HOURS.P0 ?? 24` 等，本文件不另写一份数字）；`OpsSlaSection` 增加 `thresholds`，
  **available 与降级两条路径都下发**（它是配置不是数据）。
- 前端（4 文件）：`AnchorOpsSlaSection` 增加 `thresholds: {P0,P1,P2}`；SLA 区块阈值行恒渲染
  「SLA 阈值（服务端下发）：P0 x h · P1 y h · P2 z h」，实时指标卡脚注同源引用；超期计数仍取
  `sla.snapshot.slaOverdueByPriority`，快照为空时**不展示任何计数、不补 0**；helper `slaThresholdsText()`
  只拼字符串，无求和/求比/单位换算；hook 骨架期占位 `{0,0,0}` 仅用于类型完备（加载骨架不渲染）。
- 新增 2 例：降级时阈值仍按服务端值渲染且不显示计数；传入非默认 `P0=12/P1=48/P2=120` 时页面显示的
  就是服务端值（证明前端未硬编码 24/72/168）。旧 25 例一条未删。

## 三、C3 Java Spring 配置 + Python FastAPI 依赖门禁扫描（同一入口/退出码 + 真实反证）

`scripts/ci/authzBypassPolicy.ts` 扩展 `LanguageScanTarget.configRules` 与 `routeGateRule`：

- **Java**：`SecurityConfig` 只允许 `.access(new RoleGate(...))`；`.hasRole/.hasAnyRole/.hasAuthority`
  的内联字符串表达式、或绕开 RoleGate 的 `.access(...)`（如 `access(permissionEvaluator("ADMIN"))`）即违规。
- **Python**：`role == "任意角色"` / `roles != "…"` / `"admin" in roles` 等裸比较一律违规；
  文件声明了路由（`@router/@app`）且声明了角色要求（`roles:`/`role:`/`Depends(make_role_dependency…)`）
  却没挂 `enforce_role(`/`make_role_dependency(` → `[route-without-role-gate]` 违规。
- 两侧与 TS **共用** `scripts/ci/authz-bypass-scan.ts`（全量 / `--only=python`），失败统一 `exit 1`；
  CI 侧三条前置 step 结构棘轮未变（`authz-bypass-scan` PASS，3 条）。
- 反证（单测 + 真跑双证）：`tests/unit/authzLanguageConfigGate.test.ts`（4 例）在临时目录植入旁路必须失败、
  改走单一出口必须通过；另做真实反证——临时写入 `services-python/app/_tmp_s22_bypass_probe.py`
  （带 `roles:` 参数但无门禁）→ `--only=python` 输出 `[route-without-role-gate]` 且 **exit 1**；
  删除该文件后全量扫描恢复 `PASS / exit 0`，并确认文件已删除（`PROBE_REMOVED=True`）。

## 四、C4 门禁实跑（全部本机第一次执行取证）

| 门禁 | 命令 | 结果 |
|---|---|---|
| 根 tsc | `node node_modules/typescript/bin/tsc --noEmit` | exit 0 |
| web tsc | `web` 下同命令 | exit 0 |
| lint 棘轮 | `node scripts/ci/eslint-gate.mjs` | 基线 1291 error / 511 文件，当前 1291 / 511，exit 0 |
| 根单测 | `node scripts/ci/run-unit-tests.mjs` | files=2227/2227，tests=**17493** pass，fail=0（上轮 2225/17483） |
| golden | `bun run eval:golden …` | PASS（p0 4/4、p1 4/4、p2 2/2），exit 0 |
| pytest | `services-python` venv `pytest tests/ -q` | **40 passed** |
| Java 聚合 | `mvn -B compile -DskipTests`（JDK17） | 15 模块 BUILD SUCCESS，52s |
| monolith 主源 | `mvn -B clean compile -DskipTests -Dmaven.compiler.release=17` | 652 源 BUILD SUCCESS（仅 4 条 Lombok callSuper 警告 + 2 条 deprecation/unchecked 提示） |
| monolith 测试源 | `mvn -B test-compile … release=17` | 118 源 BUILD SUCCESS |
| PG 集成 A | `--batch=anchor-a`（8 文件） | **42 pass**，0 fail（基座预检 ✓ 必需对象齐备 ✓ 迁移一致 ✓） |
| PG 集成 B | `--batch=anchor-b`（独占） | **6 pass**，0 fail |
| PG 集成 CD | `--batch=anchor-cd`（5 文件） | **45 pass**，0 fail |
| PG 集成 E | `--batch=anchor-e`（新，独占） | **4 pass**，0 fail（52 expect） |
| 前端定向 | `vitest run …AnchorReviewBoard.test.tsx` | 隔离复跑 **27 passed / 27**，exit 0 |

**关于前端定向的一次失败（如实记录）**：我在 Java 编译与 PG 集成仍在并行跑的重负载窗口里第一次执行该用例，
出现 3 条失败（首屏加载骨架 / 空态 / S17-C1 半开恢复，均为等待型断言），耗时 468s；随后**无并行负载**单独复跑，
`27 passed / 27`、exit 0（327s）。判定为重负载下的等待超时，非代码缺陷；未调整任何超时或断言。

**未执行项（不得写成已通过）**：`java-monolith-it`（117 个 `@SpringBootTest`）仍未跑——本机仅 JDK17
且需测试数据源，仍依赖 CI（JDK21）；`mvn -B test` 未执行。

## 五、边界与安全

- 四个开关全部保持默认关闭：`ANCHOR_ALERT_DELIVERY`（off）、`anchorSla=false`、`anchorP0Backlog=false`、
  `MEDMUSE_ANCHOR_REFUSAL`（关闭）；E2E 断言即以该默认态取证「零外发、零告警信封、成功率 null」。
- webhook 未对任何真实院内/外网地址发请求（本轮零外发由 mode=off + attempted=0 + 熔断器零记录三证）。
- 院内主库 `jlmedaios` 零写入（只读计数）：`medmuse.anchor_review_queue|anchor_review_events|anchor_alert_ledger|anchor_gap_metrics_daily = 0|0|0|0`，
  `audit.events=2894`、`audit.audit_logs=10`（与 r40 一致）。
- 未写任何 `audit.*`；审计链仍等 seq1647 备份授权。集成造数只发生在 `jl_s10_it`。
- 未改 `.env`、未改 CI 阈值、未删/弱化任何既有用例；工作区仅剩未跟踪 `_s10_it_setup.sql`（历史文件）。

## 六、本轮环境事件

- 开跑前 PG 5433 未运行（`Test-NetConnection` false）。用 `pg_ctl -D C:\postgres\data2 start` 拉起，
  日志显示上次为**非正常关闭**、自动做 crash recovery（redo 至 0/A891AA8，checkpoint 完成）后「数据库系统准备好接受连接」。
  预检随后 ✓ 必需对象齐备、✓ 迁移文件一致。该集群为集成库 `jl_s10_it` 所在实例，未触碰其它集群。

## 七、仍上报待拍板（未代劳）

1. 审计链 seq1647 备份授权（未授权前不写 `audit.*`）。
2. GitCode token 轮换（历史明文曾落 `.git/config`，现走 SSH）。
3. pagefile 迁 D 盘或固定大小（C 盘 ENOSPC 风险）。
4. 本机是否装 JDK21（装上后才能跑 `java-monolith-it` 的 117 个 @SpringBootTest）。
5. `pgcrypto.dll` 白名单 / 换签名 DLL（`jlmedaios` 的 `audit.audit_logs` 写入仍被 58P01 拦截）。
6. `.env` 的 `DATABASE_URL` 是否改 `jl_s10_it`（多轮明确不擅改）。
7. 漂移 DDL（256/339/349/350/369）与 339 的 A/B/C 选型。
8. `authz-bypass-scan` 用 `.ts` 而非 `.mjs` 的命名偏差是否接受。
9. `MultiTenantService` 是否立项接真实 `iam.tenants`；4 条 Lombok `callSuper` 警告是否统一加
   `@EqualsAndHashCode(callSuper=false)`。
10. 既有清单：web TS6 试点 D1–D6、`role_permissions` 全量镜像语义、medical-qc 契约与权限口径、
    限流选项 B、`formatMoney` 抽共享、Switch 文案 UX、Bun 升级与隔离模型。
