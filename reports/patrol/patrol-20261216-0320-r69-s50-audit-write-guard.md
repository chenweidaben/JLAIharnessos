# 巡检简报 r69 / S50 —— 审计写目标守卫（代码不变式）+ 环境解封手册 + PHI 收窄五端点

> 生成时间：2026-12-16 03:20（UTC+8）
> 仓库：`D:\jianlan-repos\JLAIharnessos`｜分支 `consult-agent-m86`｜起点 HEAD `a6c2cb93cc0c171d11504fa37b4dd7584d34f1cb`
> 环境：`client:1044603:1413332163127116`（Windows，PowerShell 7.6.4）｜PG `127.0.0.1:5433` **停机**

## 1. 本轮结论

r67 红线（单测连真库写入 809 行 `audit.events`）的处置，本轮从"环境层"进一步钉进**代码不变式**：任何 `audit.*` 写入在 INSERT 之前必须先判定"目标库是谁"，命中院内主库集合即拒绝并 fail-closed，报错文案不含任何具体库名。守卫是纯判定函数、判定码表化、只拒绝不做任何库操作，并已用两次实测反证证明"改坏/摘掉即红且 exit≠0"。

三块交付：C1 审计写目标守卫（代码 + 12 例单测 + 2 次反证）、C2 环境解封执行手册（`docs/ops/env-unblock-runbook.md`，只写不跑）、C3 PHI 收窄开关补齐五个只读端点（off 态与 r68 冻结 fixture 逐字对拍）。

**本轮无法取得任何库读数**：PG 5433 已停机（connection refused），看门狗逐步读数全部 `WATCH_UNAVAILABLE`，`zeroWrite` **不可判定**（按 `false` 记录），不得以任何历史读数替代，详见 §7。

**门禁结论（如实）**：验收跑 `gate:all` = **FAIL**（steps=30 / pass=4 / fail=1 / blocked=3 / skipped=22），唯一红步 `gate-3` 是测试库预检连不上 `jl_s10_it`（PG 停机，环境侧），非代码红；因 fail-fast 其余 22 步未跑。另做一次 `--keep-going` 诊断跑（仅取证、不作验收）显示代码侧 26 步全部通过、唯红仍是 `gate-3`，详见 §8。PG 停机期间不具备 30 步全部通过的验收条件。

## 2. 上轮基线与本轮环境事实

- r68 收口 HEAD `a6c2cb93`，三端一致（local = origin = mirror），已由用户复核确认。
- r68 的红因判定已获认可：`getDb()` 在模块顶层建句柄，fail-closed 若放在建池期就必然砸在**加载阶段**；改为**拒绝型客户端**（建句柄无副作用、任何 `query/transaction/unsafe/end` 都抛）语义未放宽。
- 本轮 PG 状态变化：停机（`connection refused`）。因此 `pg-integration`、`java-monolith-it`、`monolith-mvn-test` 继续如实 `blocked:env`，任何库侧结论本轮均不可得。

## 3. C1：审计写目标守卫（代码不变式）

**新增模块** `src/db/auditWriteGuard.ts`：

| 构件 | 内容 |
| --- | --- |
| `HOSPITAL_DATABASES` | `['jlmedaios']`；**只用于拒绝**，永不充当"回退默认库" |
| `AUDIT_WRITE_GUARD_CODES` | 闭集四码：`AUDIT_TARGET_OK` / `AUDIT_TARGET_HOSPITAL_DATABASE` / `AUDIT_TARGET_UNRESOLVED` / `AUDIT_TARGET_EMPTY` |
| `decideAuditWriteTarget(db)` | 纯判定：非字符串或 null → `UNRESOLVED`；空串/纯空白 → `EMPTY`；大小写与空白归一后命中黑名单 → `HOSPITAL_DATABASE`；其余 → `OK` |
| `resolveAuditTargetDatabase(exec)` | `SELECT current_database() AS db` 只读判定；按执行器对象 `WeakMap` 缓存；**读失败不缓存**（库刚起来时不被一次瞬时失败永久判死） |
| `guardAuditWrite(exec)` | 读身份 → 判定 → 不合格抛 `AuditWriteGuardError`（只带 code） |
| `AuditWriteGuardError` | message = `[audit-write-guard] fail-closed：审计写入目标库身份未通过守卫（code=…）；拒绝写入，未执行任何 INSERT/DDL`，**刻意不含任何具体库名** |

**四条 `audit.*` 写路径全部接上**（都在 INSERT/DDL 之前）：

1. `src/bff/aggregators/auditEventStore.ts` → `PgAuditStore.append()`
2. `src/db/repositories/auditRepo.ts` → `writeAuditLog()`
3. `src/db/repositories/auditChainRepo.ts` → `recordChainAudit()`（传 tx 用 tx 句柄判定，未传用 `getDb()`）
4. `src/bff/middleware/audit.ts` → `ensureOperationLogTable()`（DDL 也须过闸）与 `recordOperationLog()`（每次写都过，不靠 ensure 早退兜底）

`append()` 里的守卫**刻意放在 `try` 之外**：若放进 try，拒绝会被"pg 故障 → 文件 fallback"吞掉，红线再次漏掉。另有结构棘轮用例把这一位置关系钉死（守卫早于 `try {`、早于 `INSERT INTO ${this.qualifiedTable}`）。

**边界（明确）**：守卫**不做**任何库操作——不改库、不删库、不建库，只读一次 `current_database()` 并拒绝。它不替代 r68 的 env 隔离闸，两者是叠加关系。

**语义边界（如实登记，待拍板）**：按口径字面实现后，生产若要把审计写进院内主库 `jlmedaios`，同样会被拒绝——等于要求审计库与院内主库物理分离（或后续由用户拍板放开）。本轮**不代拍**。

## 4. C1 验证（实测）

| 项 | 实测结果 |
| --- | --- |
| 新增单测 `tests/unit/auditWriteGuard.test.ts` | **12 pass / 0 fail**，56 次 expect，exit 0（四层：判定表 / 拒绝文案不含库名 / 身份读取与缓存 / 接线与结构棘轮） |
| 既有 audit 用例回归 | `auditEventStore` 9/9；`auditEvents`+`auditEventHook`+`backfillTruncation`+`auditReport` 44/44 |
| 兼容性处理 | `tests/unit/auditEventStore.test.ts` 的 `makeFakeSql` 增加 `database` 选项（默认 `jl_s10_it`）回答 `current_database()`；**断言未动** |
| 根 tsc | `node node_modules/typescript/bin/tsc --noEmit` → exit 0 |
| eslint（仅新增/改动的 src 文件） | 0 error（仅既有 warning） |
| **反证 1：把主库判定改坏**（黑名单清空） | 单测 **8 pass / 4 fail**，`exit=1` |
| **反证 2：把守卫从 `append()` 摘掉** | 单测 **9 pass / 3 fail**，`exit=1`（结构棘轮与"主库被拦下"同时红） |
| 还原核对 | 两处均已还原，`await guardAuditWrite(this.sql as unknown as DbExecutor);` 回到原位，单测回到 12/12 |

## 5. C2：环境解封执行手册（只写不跑）

产物：`docs/ops/env-unblock-runbook.md`。**作者未执行其中任何一条命令**（未装 winget 包、未改 SAC、未启 PG、未跑 `gate:all`），只做了 Read/Grep/目录列举级别的只读核实。

| 章节 | 内容 | 关键口径 |
| --- | --- | --- |
| §1 JDK21 | `winget install --id Microsoft.OpenJDK.21 --exact`；装后列目录 + `java -version` 首行须为 `21.`；新增 `JAVA_HOME_21` 仅作引用，**不覆盖**仓库 `JAVA_HOME_17` 常量；开闸两条（聚合 `mvn -B verify` 走 17、单体 `test-compile`→`test` 走 21）；回滚 `winget uninstall` + 清变量 | 会话级 `$env:JAVA_HOME` 覆盖，关窗即失效 |
| §2 SAC 三路径 | A 关闭 SAC：UI 入口 + `reg add ...VerifiedAndReputablePolicyState /d 0`，**显式标注不可逆**（恢复须重装/重置，动手前先确认本机版本是否允许回切）；B 按文件允许：**结论不可行**（SAC 无单文件/目录/发行方/哈希允许清单，企业策略属整体关闭）；C 换受信任发行版重装实例：停旧实例 → 冷备 `data2` / `pg_dump` 测试库 → EDB 官方 PG16 → 新数据目录 → 恢复 → 预检，**院内主库零接触** | 每条都给代价、可逆性、对 5433 与数据的影响、回滚动作；§2.4 三路径并列对比表 |
| §3 PG 启动与三批复跑 | `pg_ctl -D C:\postgres\data2 -l startup.log start -w`；两道就绪判据（`pg_isready` 回 `accepting connections`、`psql -d <本地回环连接串> -A -t -c 'select 1'` 输出 1）；三批 `--batch=anchor-a`（非独占）/`anchor-b`（独占）/`profile-a`（独占）串行；`check-test-db.ts` 预检；停库 `pg_ctl stop -w` | 批次名、独占标记、命令均从 `scripts/ci/integrationBatches.ts`、`run-integration-tests.ts`、`ciWorkflowPolicy.ts` 逐条核实 |
| §4/§5 | 门禁口径附录（31 步计划、三批 `blocked:env`）+ 命令来源表 + 只能人工核对的系统级项（SAC UI 行为、EDB 安装包来源、winget 落地目录后缀） | 全文无密码/token/连接串明文，连接位置一律 `<本地回环连接串>` |

## 6. C3：PHI 收窄开关补齐五个端点

改动仅三处：`src/bff/routes/healthProfile.ts`（接线）、新增 `tests/unit/healthProfilePhiNarrowingEndpoints.test.ts`、新增 `tests/unit/fixtures/healthProfilePhiOff.r68.json`（r68 行为事实基准，捕获于改代码之前）。

| 端点 | 码门禁后收窄判定 | 拒绝留痕 |
| --- | --- | --- |
| `SOURCE_ENDPOINT_PATH`（/source） | 行 397 | 复用既有 `PERMISSION_DENIED` |
| `TRANSPORT_ENDPOINT_PATH`（/transport） | 行 443 | 同上 |
| `/api/v1/patient-profile/metrics` | 行 465 | 同上 |
| `/api/v1/patient-profile/contract` | 行 481 | 同上 |
| `AUTHZ_METRICS_ENDPOINT_PATH`（/authz-metrics） | 行 510 | 同上 |

- **off 态逐字不变**：不是肉眼判断，而是与 `healthProfilePhiOff.r68.json` 做 `status` + 规范 body 的**深比较对拍**（仅剥离天然易变字段：信封 `timestamp`/`traceId`、观测窗 `lastDecisionAt`/`lastReadAt`）。五端点 off 对拍全部逐字通过。
- **on 态**：`explicit-code` 与 `admin-phi-role` 两模式 × 五端点，各覆盖"无对应授权 → 403"与"有对应授权 → 200 且 body 与 off fixture 一致"；另加 `step-up-confirm` 运行期命中用例（显式持码但未二次确认 → 403，文案含 `PHI 收窄拒绝[step-up-confirm]`），证明收窄闸确实挂在码门禁之后。
- **结构棘轮**：五个 handler 块内 `requirePermissionCode` 在前、`denyPhiNarrowing(c)` 在后，拒绝行含 `PERMISSION_DENIED`。
- 路由内**零内联角色/权限判定**（无 `roles.includes` / `permissions.includes` / `isAdmin`），判定仍走 `authz.ts` 单一入口；`permissions:['*']` 的 admin 现状与第 13 条 `[WARN]` 口径**一字不动**。
- 实测：新增用例 31/31 绿；相关回归 5 文件合计 **125 pass / 0 fail**。

## 7. 看门狗逐步读数（PG 停机 → 全部不可用）

本轮 PG 5433 停机，`readMaxSeq` 每次都读不到 → `WATCH_UNAVAILABLE`（`psql` 原文：`Connection refused (0x0000274D/10061)`）。

**读数点计数**：基线 1 次 + 每步之后 27 次（诊断跑执行了全部 27 个可执行步骤，每步后都读一次）+ 收尾 1 次。**每一次都不可用，无一取得数值**。

| 读数点 | 时点 | 取得的值 | 判定码 |
| --- | --- | --- | --- |
| 基线快照 | `gate:all` 开跑前（`2026-12-15T19:32:19.895Z`） | `baselineSeq = null`、`baselineOk = false` | `WATCH_UNAVAILABLE` |
| 逐步 1 | `typecheck-root` 之后 | 无 | `WATCH_UNAVAILABLE` |
| 逐步 2–16 | `typecheck-web` / `gate-1`…`gate-13` 之后（各一次） | 无 | `WATCH_UNAVAILABLE` |
| 逐步 17–27 | `gate-14` / `lint-baseline` / `unit-full` / `web-vitest-profile` / `pytest` / `mvn-compile` / `monolith-compile` / `monolith-test-compile` / `contract-freeze` / `bench-build` / `bench-concurrency` / `golden` 之后 | 无 | `WATCH_UNAVAILABLE` |
| 收尾 | 末步（`golden`）之后 | `finalSeq = null` | `WATCH_UNAVAILABLE` |

摘要 `auditWatch` 实测（验收跑 `gate-all-20261215-1929.json`）：`baselineSeq=null`、`baselineCode=WATCH_UNAVAILABLE`、`finalSeq=null`、`finalCode=WATCH_UNAVAILABLE`、`hits=[]`、`zeroWrite=false`。基线快照 `audit-watch-20261215-1932.json` 记 `baselineOk=false`，`baselineDetail` 为 psql 的 connection refused。

**硬口径声明**：本轮**没有拿到任何 `max(seq)` 数值**，`hits=[]` 是"没读成"而不是"读到没变化"；`zeroWrite` 记 `false`（不可判定 ≠ 零写）。**未使用** r68 的 `3703` 冒充本轮读数，也**没有**把"没查成"写成"零写"。

**监控对象核对**：看门狗 target 经 `redactDsn` 抹为 `postgres://***@127.0.0.1:5433/jlmedaios`（保留主机/端口/库名便于核对监控对象，无凭据），与 r68 口径一致。

## 8. 门禁全量

**验收跑**：`bun run gate:all -- --report=<本简报路径>`，30 步、无 `--skip`、无调试过滤。结果 **FAIL**，唯一红步 `gate-3`（测试库预检）：

- 根因是**环境**：`check-test-db` 连 `jl_s10_it` 失败（`Failed to connect`，PG 5433 停机），迁移文件一致性检查本身通过；不是代码红。
- 按门禁策略"门禁不得因环境因素标 blocked（环境不支持不等于通过）"，gate-3 只能记 FAIL；因此 **PG 停机期间不存在 30 步全部通过的验收可能**，本轮如实记 FAIL。
- 因为 fail-fast，另有 22 步未执行（摘要表格里显示为 `skipped（调试过滤）`，这是 syncReportBlock 的既有标签；本轮实际原因是 fail-fast 停止，非调试过滤）。
- 机器摘要（`reports/gate-runs/gate-all-20261215-1929.json`）如下，勿手改：

<!-- gate-summary:begin -->
摘要：`reports/gate-runs/gate-all-20261215-1929.json`｜HEAD `a6c2cb93`｜branch `consult-agent-m86`｜dirty=true｜partial=false｜steps=30｜pass=4｜fail=1｜blocked=3｜skipped=22｜总耗时=122.4s｜区间=a6c2cb93cc0c171d11504fa37b4dd7584d34f1cb..a6c2cb93cc0c171d11504fa37b4dd7584d34f1cb｜开始于 2026-12-15T19:29:14.960Z

| id | 步骤 | 结果 | exit | 耗时(ms) |
| --- | --- | --- | --- | --- |
| typecheck-root | 根 tsc --noEmit | PASS | 0 | 41602 |
| typecheck-web | web tsc --noEmit | PASS | 0 | 63452 |
| gate-1 | 权限旁路扫描（authz 单一出口棘轮） | PASS | 0 | 13386 |
| gate-2 | 画像契约文档同源门禁（生成器 --check，漂移即失败） | PASS | 0 | 3439 |
| gate-3 | 测试库预检（对象存在性 + 迁移文件一致性，只读） | FAIL | 1 | 550 |
| gate-4 | 权限旁路扫描（Python 侧，与 TS 同源策略） | skipped（调试过滤） | — | 0 |
| gate-5 | 数据源切换演练（loopback mock，6 项 PASS 表，任一项 FAIL 即失败） | skipped（调试过滤） | — | 0 |
| gate-6 | 画像事件条数比对固定夹具（进程内，不连库） | skipped（调试过滤） | — | 0 |
| gate-7 | 画像契约向后兼容门禁（基线只许加不许破，违者列出路径与新旧值） | skipped（调试过滤） | — | 0 |
| gate-8 | 画像关键不变量轻量 smoke（14 项断言表，含窗口边界与合成源全链路，任一项 FAIL 即失败） | skipped（调试过滤） | — | 0 |
| gate-9 | 画像契约产物随生成器同批（提交图机检，缺生成器即失败） | skipped（调试过滤） | — | 0 |
| gate-10 | 画像敏感字面扫描（六类禁止字面 + 分类白名单棘轮，违规即失败） | skipped（调试过滤） | — | 0 |
| gate-11 | 画像切换闸决策层（6 项计划 + 11 场景表，缺证据即失败） | skipped（调试过滤） | — | 0 |
| gate-12 | 画像切换闸执行器（15 场景表 + fail-closed 零装配不变式） | skipped（调试过滤） | — | 0 |
| gate-13 | PHI 权限面单一来源审计（端点门禁唯一 + 表↔源码对齐 + 角色映射零 PHI 码） | skipped（调试过滤） | — | 0 |
| gate-14 | 环境隔离前置断言（生效 DATABASE_URL 不得指向院内主库，命中即整条流水线失败） | skipped（调试过滤） | — | 0 |
| lint-baseline | lint 基线（1291 error / 511 文件，只许持平或下降） | skipped（调试过滤） | — | 0 |
| unit-full | 根全量单测（run-unit-tests.mjs） | skipped（调试过滤） | — | 0 |
| web-vitest-profile | 前端画像域定向测试（页面级 + 组件级） | skipped（调试过滤） | — | 0 |
| pytest | Python 单测（services-python） | skipped（调试过滤） | — | 0 |
| mvn-compile | Java 编译（services-java，15 模块，JDK17） | skipped（调试过滤） | — | 0 |
| monolith-compile | monolith clean compile（JDK17） | skipped（调试过滤） | — | 0 |
| monolith-test-compile | monolith test-compile（JDK17） | skipped（调试过滤） | — | 0 |
| contract-freeze | 契约冻结（366 行 + 前 177 行指纹 + 基线文件未改） | skipped（调试过滤） | — | 0 |
| bench-build | 构建性能断言（3× 基线） | skipped（调试过滤） | — | 0 |
| bench-concurrency | 并发性能断言（8 配置，3× 基线） | skipped（调试过滤） | — | 0 |
| golden | golden 评测门禁（P0 阻断） | skipped（调试过滤） | — | 0 |
| java-monolith-it | java-monolith-it（集成批次） | blocked:env（本机无 JDK21（monolith 集成批次要求 JDK21 运行时），本轮不跑，不得写成通过） | — | 0 |
| monolith-mvn-test | monolith mvn -B test | blocked:env（同上：无 JDK21） | — | 0 |
| pg-integration | PG 集成三批（anchor-a/b/profile） | blocked:env（Smart App Control 拦 C:/postgres/pgsql/lib/plpgsql.dll，本机不可解；最多一次取证复跑，不盲跑） | — | 0 |

整体：FAIL｜红：gate-3｜阻塞（未跑）：java-monolith-it、monolith-mvn-test、pg-integration
<!-- gate-summary:end -->

**诊断跑（仅取证，不作为验收）**：`bun run gate:all -- --keep-going --out=<临时目录>`，摘要 `gate-all-20261215-1932.json`（未写入简报区块，只作旁证）：

| 项 | 实测 |
| --- | --- |
| 结果 | **FAIL**｜steps=30｜pass=**26**｜fail=**1**（仍为 `gate-3` 环境红）｜blocked=3｜skipped=0｜总耗时 482.3s |
| typecheck-root / typecheck-web | PASS（36.0s / 61.7s） |
| gate-1、gate-2 | PASS（12.5s / 0.8s） |
| gate-3 | FAIL（0.4s，根因 PG 停机） |
| gate-4…gate-14 | 均通过（0.4s–9.6s） |
| lint-baseline | PASS，基线 **1291 error / 511 文件**，当前 **1291 / 511**（持平，无新增 error） |
| unit-full | PASS，`files=2283/2283 tests=18258 pass=18258 fail=0 skip=0 todo=0`（较 r68 的 2281 文件 / 18214 例，增加 2 个文件、44 例） |
| web-vitest-profile / pytest | PASS（25.8s / 10.9s） |
| mvn-compile / monolith-compile / monolith-test-compile | PASS（14.2s / 37.4s / 17.9s，均 JDK17） |
| contract-freeze / bench-build / bench-concurrency / golden | PASS（0.8s / 0.4s / 2.1s / 0.5s；golden 10/10、准确率 100.0%） |

**结论**：代码侧 26 步在诊断跑中全部通过，唯一红步与阻塞类均为环境侧；验收口径下本轮仍记 FAIL，**不把诊断跑当验收**。验收跑内置的 `report-sync` 已通过：`[gate-report] PASS：简报区块与最新摘要逐字一致（数字无手抄）`（38 行比对）。

**恢复绿线的唯一前提**：按 C2 手册由值守人启动 PG 5433（`pg_ctl -D C:\postgres\data2 start`）+ 测试库 `jl_s10_it` 就绪，再重跑同一命令；届时 `gate-3` 才可能转绿。


## 9. 红线复核

- **809 行 A/B/C**：本轮未动、未执行；未编写任何待执行 DDL 之外的脚本。B 方案继续不批。
- 实验探针：无入库。
- 只 loopback：本轮无任何连库命令发起（PG 停机）。
- 三批 `java-monolith-it` / `monolith-mvn-test` / `pg-integration`：继续如实 `blocked:env`。
- 未删用例、未改断言、未放宽 `testTimeout`、未动 CI 阈值与 `gateBaseline`、未上调任何基线。

## 10. 基线与阈值声明

本轮**无基线变更、无阈值变更**，依据为诊断跑的实测输出：

- `authz-bypass-scan`（gate-1）：`内联旁路违规=0（文件 0）`、`authz 自身=1/1`、`helper 调用点=80/80（文件 44/44）`、`导出面违规=0`、`画像门禁缺失=0/3`、`画像门禁：3/3 齐全`；即 r68 声明的 79→80 处 / 43→44 文件基线**持平**，本轮新增的守卫模块没有引入任何新的 `authz.*` 调用点。
- lint 基线：1291 error / 511 文件 → 当前 1291 / 511，持平；新增文件 `src/db/auditWriteGuard.ts` 零 error。
- `contract-freeze`：366 行 + 前 177 行指纹 + 基线文件未改，PASS。
- `bench-build`（基线 s31-v1，3×）、`bench-concurrency`（基线 s38-v1，8 配置，3×）PASS，阈值未动。
- `golden`：10/10、准确率 100.0%，与基线变化 0.0pt。
- 未删用例、未改断言、未放宽 `testTimeout`、未动 CI 阈值与 `gateBaseline`。


## 11. 待用户拍板（不代拍）

1. **809 行处置** A/B/C（建议 A：仅写 DDL 脚本 + 待执行标记，不入库执行）。
2. **C2 决策包三选**（数据源接入与 FHIR 网关 / PHI 收窄三选 / `Appointment.start` 是否计入 lookback）。
3. **是否再开测试运行窗口**（PG 停机状态下无库读数）。
4. **新增**：审计库是否与院内主库分离——C1 守卫按字面实现后，生产写 `jlmedaios` 的审计路径会被拒绝；是否需要为生产审计指定独立库，或放开该条。

## 12. 轮次元信息

- 轮次：r69 / S50｜日期 2026-12-16｜执行环境 `client:1044603:1413332163127116`
- 改动文件：`src/db/auditWriteGuard.ts`（新）、`src/bff/aggregators/auditEventStore.ts`、`src/db/repositories/auditRepo.ts`、`src/db/repositories/auditChainRepo.ts`、`src/bff/middleware/audit.ts`、`tests/unit/auditEventStore.test.ts`、`tests/unit/auditWriteGuard.test.ts`（新）、`src/bff/routes/healthProfile.ts`、`tests/unit/healthProfilePhiNarrowingEndpoints.test.ts`（新）、`tests/unit/fixtures/healthProfilePhiOff.r68.json`（新）、`docs/ops/env-unblock-runbook.md`（新）
- 未入库工作区文件：`_s10_it_setup.sql`（保持未跟踪）

## 13. 三端 SHA

本轮四笔追加提交（无 `--amend`、无强推、ff 推送）：

| 序 | 提交 | 内容 |
| --- | --- | --- |
| 1 | `f70a889ecf722332d9ea5129f06380e80291ef3f` | C1 审计写目标守卫 + 四条写路径接线 + 12 例单测 |
| 2 | `3f220368accf9860c3026ec59e539f551765ef04` | C3 PHI 收窄五端点接线 + off 对拍 fixture 与 31 例单测 |
| 3 | `fbef668f49e663c0d71667d15a3d3b4e8e087299` | C2 环境解封手册 + 本简报 + 验收门禁摘要 |
| 4 | `2e46ebf8d3ae8188c1f0d6c86782a93f33a49fde` | 验收跑看门狗基线快照 |

三端逐字核对（`git rev-parse HEAD` 与 `git ls-remote <remote> refs/heads/consult-agent-m86` 的 40 位 SHA 直接比对）：

- local = `2e46ebf8d3ae8188c1f0d6c86782a93f33a49fde`
- origin（`git@gitcode.com:weixin_46642356/JLMEDAIOS.git`）= `2e46ebf8d3ae8188c1f0d6c86782a93f33a49fde`
- mirror（`git@ssh.github.com:chenweidaben/JLAIharnessos.git`）= `2e46ebf8d3ae8188c1f0d6c86782a93f33a49fde`
- 三端一致：是（推送区间 `a6c2cb93..2e46ebf8`，两远端均报 fast-forward）。`heagentos` 未推。

