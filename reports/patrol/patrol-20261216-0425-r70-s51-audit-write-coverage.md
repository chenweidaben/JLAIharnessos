# 巡检简报 r70 / S51 —— 把 r69 的绿线真拿回来（PG 已恢复）+ 审计库分离决策包 + audit.* 写入口覆盖机检

> 生成时间：2026-12-16 04:25（UTC+8）
> 仓库：`D:\jianlan-repos\JLAIharnessos`｜分支 `consult-agent-m86`｜起点 HEAD `5cc8085cdaa4eb9d4cfa05a0ef82c8cd6c4db4e9`
> 环境：`client:1044603:1413332163127116`（Windows，PowerShell 7.6.4）｜PG `127.0.0.1:5433`

## 1. 本轮结论

PG 由用户恢复后，r69 的唯一环境红步 `gate-3` 转绿；本轮全量 `gate:all` **PASS**（`steps=30 / pass=27 / fail=0 / blocked=3 / skipped=0`，477.3s），无 `--skip`、无调试过滤。**看门狗这次读到了数**：基线 `3703`、27 个可执行步骤逐步读数全部 `3703（WATCH_OK）`、`hits=[]`、终值 `3703`、`zeroWrite=true`——即整轮门禁对院内主库 `audit.events` **零写入**，逐条读数见 §7。

另两块：C2 把"审计写目标守卫导致生产同库写被拒"这一新边界做成可选、可执行、可回滚的决策包（只写文档，不选边）；C3 把"是否还有漏网 `audit.*` 写入口"从记忆改成机检（6715 个源码/脚本/迁移文件全扫 + 5 条用例 + 一次植入反证）。

顺带补齐一处可观测性缺口：`gate:all` 原先只在异常时打印看门狗读数，逐条读数无法入册；本轮给编排器加了"每步一条读数日志"（`[gate-all] 看门狗读数（<step>）：max_seq=… （code）`），因此 §7 的每步数值是**日志里的原话**，不是事后推断。该改动不影响判定逻辑（`hits`/`zeroWrite` 口径未动），`gateAll.test.ts` 38 例仍全绿。


## 2. 环境事实（我方复核，与用户口述对齐）

| 项 | 用户口述 | 我方实测 |
| --- | --- | --- |
| PG 5433 | `pg_ctl start` → `server started`；`pg_isready` → accepting | 我复核时**服务已不在运行**：`pg_ctl status` → `no server running`、无 `postgres` 进程、无 5433 监听；`C:\postgres\data2\startup-r70.log` 有 04:14:13 启动、04:14:56「数据库系统准备接受连接」，随后 04:17:20 出现一条 `FATAL: 角色 "lenovo" 不存在`（某客户端以默认用户连库失败），日志到此为止 |
| 我的处置 | —— | 以同样的服务启动方式重启（**服务启动，不是数据操作**）：`pg_ctl -D C:\postgres\data2 -l C:\postgres\data2\startup-r70b.log -w start` → `server started`，`pg_isready` → `127.0.0.1:5433 - accepting connections`，`pg_ctl status` → `server is running (PID: 37308)`（04:19:11 就绪）；重启日志里同样出现一次 `角色 "lenovo" 不存在`，不影响服务存活 |
| 主库审计读数 | `max_seq=3703 / total=3703`，自 12-15 23:21 起零新增，809 行原样在库 | 只读复核（会话级 `default_transaction_read_only=on`）：`jlmedaios` → `max(seq)=3703`、`count=3703`，与用户读数一致 |
| `jl_s10_it` | 库存在 | 存在；`audit.events` 在该库**不存在**（预期：测试库用独立 `audit_e2e` schema 语义/或由批次自建），故未在该库做任何补对象动作 |
| `gate-3` 预检 | —— | 实测 `[check-test-db] 目标库 jl_s10_it（来源 TEST_DATABASE_URL）`；`✓ 必需对象齐备（队列 / 事件 / 实时视图 / 台账）`；`✓ 迁移文件一致`；`✓ 预检通过`，exit 0。**本轮无缺失项，未对任何库执行补对象/迁移** |

## 3. 门禁全量

验收命令：`bun run gate:all -- --report=<本简报路径>`（30 步、无 `--skip`、无调试过滤）。机器摘要如下，勿手改：

<!-- gate-summary:begin -->
摘要：`reports/gate-runs/gate-all-20261215-2036.json`｜HEAD `5cc8085c`｜branch `consult-agent-m86`｜dirty=true｜partial=false｜steps=30｜pass=27｜fail=0｜blocked=3｜skipped=0｜总耗时=477.3s｜区间=5cc8085cdaa4eb9d4cfa05a0ef82c8cd6c4db4e9..5cc8085cdaa4eb9d4cfa05a0ef82c8cd6c4db4e9｜开始于 2026-12-15T20:36:18.577Z

| id | 步骤 | 结果 | exit | 耗时(ms) |
| --- | --- | --- | --- | --- |
| typecheck-root | 根 tsc --noEmit | PASS | 0 | 38164 |
| typecheck-web | web tsc --noEmit | PASS | 0 | 61850 |
| gate-1 | 权限旁路扫描（authz 单一出口棘轮） | PASS | 0 | 11061 |
| gate-2 | 画像契约文档同源门禁（生成器 --check，漂移即失败） | PASS | 0 | 458 |
| gate-3 | 测试库预检（对象存在性 + 迁移文件一致性，只读） | PASS | 0 | 944 |
| gate-4 | 权限旁路扫描（Python 侧，与 TS 同源策略） | PASS | 0 | 9417 |
| gate-5 | 数据源切换演练（loopback mock，6 项 PASS 表，任一项 FAIL 即失败） | PASS | 0 | 476 |
| gate-6 | 画像事件条数比对固定夹具（进程内，不连库） | PASS | 0 | 453 |
| gate-7 | 画像契约向后兼容门禁（基线只许加不许破，违者列出路径与新旧值） | PASS | 0 | 408 |
| gate-8 | 画像关键不变量轻量 smoke（14 项断言表，含窗口边界与合成源全链路，任一项 FAIL 即失败） | PASS | 0 | 579 |
| gate-9 | 画像契约产物随生成器同批（提交图机检，缺生成器即失败） | PASS | 0 | 1284 |
| gate-10 | 画像敏感字面扫描（六类禁止字面 + 分类白名单棘轮，违规即失败） | PASS | 0 | 877 |
| gate-11 | 画像切换闸决策层（6 项计划 + 11 场景表，缺证据即失败） | PASS | 0 | 405 |
| gate-12 | 画像切换闸执行器（15 场景表 + fail-closed 零装配不变式） | PASS | 0 | 418 |
| gate-13 | PHI 权限面单一来源审计（端点门禁唯一 + 表↔源码对齐 + 角色映射零 PHI 码） | PASS | 0 | 7232 |
| gate-14 | 环境隔离前置断言（生效 DATABASE_URL 不得指向院内主库，命中即整条流水线失败） | PASS | 0 | 463 |
| lint-baseline | lint 基线（1291 error / 511 文件，只许持平或下降） | PASS | 0 | 119544 |
| unit-full | 根全量单测（run-unit-tests.mjs） | PASS | 0 | 120995 |
| web-vitest-profile | 前端画像域定向测试（页面级 + 组件级） | PASS | 0 | 23560 |
| pytest | Python 单测（services-python） | PASS | 0 | 4823 |
| mvn-compile | Java 编译（services-java，15 模块，JDK17） | PASS | 0 | 13700 |
| monolith-compile | monolith clean compile（JDK17） | PASS | 0 | 39232 |
| monolith-test-compile | monolith test-compile（JDK17） | PASS | 0 | 17430 |
| contract-freeze | 契约冻结（366 行 + 前 177 行指纹 + 基线文件未改） | PASS | 0 | 861 |
| bench-build | 构建性能断言（3× 基线） | PASS | 0 | 457 |
| bench-concurrency | 并发性能断言（8 配置，3× 基线） | PASS | 0 | 1658 |
| golden | golden 评测门禁（P0 阻断） | PASS | 0 | 572 |
| java-monolith-it | java-monolith-it（集成批次） | blocked:env（本机无 JDK21（monolith 集成批次要求 JDK21 运行时），本轮不跑，不得写成通过） | — | 0 |
| monolith-mvn-test | monolith mvn -B test | blocked:env（同上：无 JDK21） | — | 0 |
| pg-integration | PG 集成三批（anchor-a/b/profile） | blocked:env（Smart App Control 拦 C:/postgres/pgsql/lib/plpgsql.dll，本机不可解；最多一次取证复跑，不盲跑） | — | 0 |

整体：PASS｜阻塞（未跑）：java-monolith-it、monolith-mvn-test、pg-integration
<!-- gate-summary:end -->

补三点与摘要互相印证的实测（都来自本轮日志原文）：

- `gate-3` 转绿：`[check-test-db] 目标库 jl_s10_it（来源 TEST_DATABASE_URL）`；`✓ 必需对象齐备（队列 / 事件 / 实时视图 / 台账）`；`✓ 迁移文件一致`；`✓ 预检通过`（944ms，exit 0）。**本轮没有缺失对象，因此未在 `jl_s10_it` 做任何补对象/迁移动作，也没有触碰 `jlmedaios`。**
- `unit-full`：`files=2284/2284 tests=18263 pass=18263 fail=0 skip=0 todo=0`（较 r69 的 2283 文件 / 18258 例，增加 1 个文件 5 例，即本轮 C3 覆盖用例）。
- `lint-baseline`：基线 1291 error / 511 文件 → 当前 1291 / 511，持平；`contract-freeze`、`bench-build`（s31-v1）、`bench-concurrency`（s38-v1）、`golden`（10/10、100.0%）均 PASS。

**验收跑只跑了一次**（首跑因编排器尚未输出逐步读数而重跑；首跑同样 PASS，但其摘要与快照已删除，不作为证据，最终证据是本区块引用的这一份）。

## 4. C2：审计库分离决策包（只写文档）

产物：`reports/design/decisions-r70-audit-store-separation.md`（288 行）+ 配套操作卡 `docs/ops/audit-store-separation-runbook.md`（31 行）。要点：

- **口径 A（分离）**：审计落点走独立库（如 `jlmedaios_audit`）或同实例独立 schema；写了现有四张审计表的落点盘点（`audit.events` / `audit.audit_logs` / `audit.chain_state` / `audit.operation_log`，并指出 `audit.audit_log`（单数）在 init SQL 里没有定义、去向待确认）、先建后切的迁移路径、应用指向（拟议 `AUDIT_DATABASE_URL`；现状只有 `AUDIT_DB_SCHEMA` 默认 `audit`）、双写窗口评估与回滚。**关键差别已写明**：守卫只读 `current_database()` 判身份、与 schema 无关，所以"同库换 schema"照样被拒，真正能过闸的是换库。
- **口径 B（同库可写）**：拟议开关 `AUDIT_ALLOW_HOSPITAL_DATABASE_WRITE` + 必填 `AUDIT_WRITE_OVERRIDE_REASON`，默认拒绝、非法值不视为开启、启动留痕、不可静默；留痕不依赖被放宽的那条路径自证；并明确它**只作用于闸 2（审计写主库）**，不得连带放宽闸 1（测试/集成连主库）——809 行红线是另一道闸。
- 两口径七列对比表（改动面 / 单测成本 / 集成批次影响 / CI 影响 / 上线窗口 / 回滚动作 / 残留风险）+ 命令级"一键执行"附录（标注执行前需拍板、文档不执行）。
- 文档还列了 6 项无法从代码确认、需人工核实的点（51 号迁移在空库的幂等性、跨库事务改法选型、`audit.audit_log` 去留等），未替拍板人做假设。

**我不选边**：A/B 都摆到可一键执行的程度，等你拍板。


## 5. C3：`audit.*` 写入口覆盖机检

新增 `tests/unit/auditWriteCoverage.test.ts`（5 例，扫 6715 个文件）：

| 用例 | 判据 |
| --- | --- |
| 扫描面已建立 | 5 个根（`src`/`scripts`/`deploy`/`services-java`/`services-python`）均在面内，文件数 > 1000 |
| `src` 下命中只许在已接闸清单 | 命中 `audit.*` 写语句（INSERT/CREATE/ALTER/TRUNCATE/DELETE/UPDATE）或动态表名写的文件必须在四条登记路径内，否则列出文件名红 |
| 登记文件必须真接闸 | 四个文件都必须含 `guardAuditWrite(` 且确实有写语句 |
| `src` 之外命中必须落在豁免前缀 | `deploy/postgres/init/`（迁移 DDL）、`scripts/audit/`（运维脚本）、`tests/`（测试夹具，受 `_guard.ts` 拦主库）、`docs/`（文档示例）四条豁免均须写明理由 |
| 动态表名写独占 | `.${qualifiedTable}` 写只允许出现在 `PgAuditStore`，且在 `append()` 里守卫位置早于该写 |

**扫描结论**：`src` 下只有四条已接闸路径；`services-java` / `services-python` 零 `audit.*` 写；`src` 之外命中全部落在豁免前缀内（含 `scripts/ci/envIsolation.ts` 注释里提到的历史写法，注释行不计入）。**未发现漏网写入口**。

**反证（实测）**：临时植入 `src/db/__audit_probe_tmp.ts`（`INSERT INTO audit.audit_logs`）→ 覆盖用例 **4 pass / 1 fail、exit=1**；删除探针后回到 **5 pass / 0 fail**。探针未入库。

## 6. 与守卫的边界（本轮复核确认）

- 守卫与 schema 无关：`PgAuditStore` 的 `AUDIT_DB_SCHEMA`（默认 `audit`，E2E 可 `audit_e2e`）只决定写在哪个 schema，判定始终看 `current_database()`；因此"同库换 schema"不能绕闸。
- `ensureOperationLogTable()` 的 DDL 与 `recordOperationLog()` 的 DML 双处都过闸，建表本身也不会落在主库。
- 守卫不做任何库操作：只读一次身份，然后拒绝或放行。

## 7. 看门狗逐步读数

本轮看门狗可读（PG 在用）。基线、逐步、收尾三段全部有值，**27 个可执行步骤无一 `WATCH_UNAVAILABLE`**（日志里"看门狗不可用"行数为 0）。

| 读数点 | max_seq | 判定码 | 与基线比 |
| --- | --- | --- | --- |
| 基线（开跑前快照 `audit-watch-20261215-2036.json`，`baselineOk=true`，`baselineDetail=max(seq)=3703`） | 3703 | WATCH_OK | — |
| 1 `typecheck-root` 之后 | 3703 | WATCH_OK | 一致 |
| 2 `typecheck-web` 之后 | 3703 | WATCH_OK | 一致 |
| 3 `gate-1` 之后 | 3703 | WATCH_OK | 一致 |
| 4 `gate-2` 之后 | 3703 | WATCH_OK | 一致 |
| 5 `gate-3` 之后 | 3703 | WATCH_OK | 一致 |
| 6 `gate-4` 之后 | 3703 | WATCH_OK | 一致 |
| 7 `gate-5` 之后 | 3703 | WATCH_OK | 一致 |
| 8 `gate-6` 之后 | 3703 | WATCH_OK | 一致 |
| 9 `gate-7` 之后 | 3703 | WATCH_OK | 一致 |
| 10 `gate-8` 之后 | 3703 | WATCH_OK | 一致 |
| 11 `gate-9` 之后 | 3703 | WATCH_OK | 一致 |
| 12 `gate-10` 之后 | 3703 | WATCH_OK | 一致 |
| 13 `gate-11` 之后 | 3703 | WATCH_OK | 一致 |
| 14 `gate-12` 之后 | 3703 | WATCH_OK | 一致 |
| 15 `gate-13` 之后 | 3703 | WATCH_OK | 一致 |
| 16 `gate-14` 之后 | 3703 | WATCH_OK | 一致 |
| 17 `lint-baseline` 之后 | 3703 | WATCH_OK | 一致 |
| 18 `unit-full` 之后 | 3703 | WATCH_OK | 一致 |
| 19 `web-vitest-profile` 之后 | 3703 | WATCH_OK | 一致 |
| 20 `pytest` 之后 | 3703 | WATCH_OK | 一致 |
| 21 `mvn-compile` 之后 | 3703 | WATCH_OK | 一致 |
| 22 `monolith-compile` 之后 | 3703 | WATCH_OK | 一致 |
| 23 `monolith-test-compile` 之后 | 3703 | WATCH_OK | 一致 |
| 24 `contract-freeze` 之后 | 3703 | WATCH_OK | 一致 |
| 25 `bench-build` 之后 | 3703 | WATCH_OK | 一致 |
| 26 `bench-concurrency` 之后 | 3703 | WATCH_OK | 一致 |
| 27 `golden`（末步）之后 | 3703 | WATCH_OK | 一致 |
| 收尾（摘要 `auditWatch.finalSeq`） | 3703 | WATCH_OK | 一致 |

- `hits`：**空数组**（无任何一步出现 seq 增长）。
- `zeroWrite`：**true**（基线 3703 = 终值 3703，27 步逐条读数全部 3703）。
- 监控对象：`postgres://***@127.0.0.1:5433/jlmedaios`（`redactDsn` 抹凭据、保留主机/端口/库名）。
- **门禁跑完后的独立只读复核**（非看门狗、会话级 read-only）：`jlmedaios` → `max(seq)=3703`、`count=3703`；`pg_stat_user_tables` 里 `audit.events` / `audit.audit_logs` / `audit.chain_state` / `audit.operation_log` / `audit.events_backup_20261106b` 的 `n_tup_ins=0`、`n_tup_upd=0`（自统计重置起）。

## 8. 红线复核

- **809 行 A/B/C**：本轮未动、未执行、未清理；B 继续不批。主库 `audit.events` 读数本轮基线 3703 / 终值 3703，前后一致（§7 逐条）。
- 本轮库侧动作只有两类：**服务启动**（`pg_ctl start`，用户已做了同一动作，我因复核时实例不在运行而补做一次）与**只读查询**（`default_transaction_read_only=on`）。没有写入、没有 DDL、没有迁移、没有在 `jl_s10_it` 补对象（预检本就通过）。
- 实验探针：为 C3 反证植入 `src/db/__audit_probe_tmp.ts` 一次，用例转红后立刻删除并复跑转绿，**未入库**。
- 只 loopback：所有连接均 `127.0.0.1:5433`。
- 三批 `java-monolith-it` / `monolith-mvn-test`（无 JDK21）/ `pg-integration`（SAC 拦 `plpgsql.dll`）继续如实 `blocked:env`——**PG 起来不等于 PG 集成能跑**，本轮没有把这三步写成通过，也没有任何取巧复跑。
- 编排器改动（§1 提到的逐步读数日志）只加打印、不改判定：`hits`/`zeroWrite`/fail-fast 语义与 r69 一致，`gateAll.test.ts` 38 例全绿。

## 8.1 基线声明

无基线变更：lint 1291 error / 511 文件持平；`authz-bypass-scan` 的 helper 调用点 80/80（44/44 文件）持平（gate-1 PASS）；`contract-freeze` 366 行 + 前 177 行指纹未改；`bench`（s31-v1 / s38-v1）与 `golden` 阈值未动；未删用例、未改断言、未放宽 `testTimeout`。


## 9. 待用户拍板（不代拍）

1. 809 行处置 A/B/C（建议 A）。
2. C2 决策包三选（数据源接入与 FHIR 网关 / PHI 收窄三选 / `Appointment.start` 是否计入 lookback）。
3. 审计库是否与院内主库分离（本轮 C2 决策包的 A/B 两口径，不选边）。
4. 测试运行窗口：按你的口径已放行，本轮已据此执行。

## 10. 轮次元信息

- 轮次：r70 / S51｜日期 2026-12-16｜执行环境 `client:1044603:1413332163127116`
- 本轮改动：`scripts/ci/gateAll.ts`（逐步读数日志）、`tests/unit/auditWriteCoverage.test.ts`（新，5 例）、`reports/design/decisions-r70-audit-store-separation.md`（新，C2）、`docs/ops/audit-store-separation-runbook.md`（新，C2 配套）、`reports/gate-runs/gate-all-20261215-2036.json` + `reports/gate-runs/audit-watch-20261215-2036.json`（本轮验收摘要与基线快照）、本简报
- 未入库工作区文件：`_s10_it_setup.sql`（保持未跟踪）


## 11. 三端 SHA

本轮三笔追加提交（无 `--amend`、无强推、ff 推送）：

| 序 | 提交 | 内容 |
| --- | --- | --- |
| 1 | `da04cda656f2927e9e639f3bb9951c30bf29fc52` | C3 覆盖机检用例 + 编排器逐步读数日志 |
| 2 | `43096bab6dd7e2e5098b5b0737e16812c01047d1` | C2 审计库分离决策包 + 配套操作卡 |
| 3 | `b5ccdccd222b0a3bcf6b15b8efd460dc5c9a58f1` | 简报 + 本轮验收摘要与看门狗基线快照 |

三端逐字核对（`git rev-parse HEAD` 与 `git ls-remote <remote> refs/heads/consult-agent-m86` 的 40 位 SHA 直接比对）：

- local = `b5ccdccd222b0a3bcf6b15b8efd460dc5c9a58f1`
- origin（`git@gitcode.com:weixin_46642356/JLMEDAIOS.git`）= `b5ccdccd222b0a3bcf6b15b8efd460dc5c9a58f1`
- mirror（`git@ssh.github.com:chenweidaben/JLAIharnessos.git`）= `b5ccdccd222b0a3bcf6b15b8efd460dc5c9a58f1`
- 三端一致：是（推送区间 `5cc8085c..b5ccdccd`，两远端均 fast-forward）。`heagentos` 未推。

> 本表之后仅追加一笔"本节 SHA 回填"文档提交（同一分支、同批推送，两远端保持同值）；任何时刻以 `git rev-parse HEAD` 与两条 `ls-remote` 的逐字比对为准，不以本表列举的提交号为当前 HEAD。


