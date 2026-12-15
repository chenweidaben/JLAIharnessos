# r67 / S48 简报 — C0：真库写入取证（红线项，只读取证 + 上报）

- 简报时间：2026-12-15 23:16 CST（取证 T1=23:08:54 / T2=23:10:58 / T3=23:13:37）
- 仓库：`D:\jianlan-repos\JLAIharnessos`｜分支 `consult-agent-m86`｜开轮 HEAD `6efb055aa5ef58c9221f7704b4dd3db9e72b61bc`（三端一致）
- 本轮定位：按 r67 用户指令执行 **C0（最高优先）**。**取证结论为「确有写入」** → 依用户明令「若发现真有写入，立即停下 C1–C3，只做取证与上报」，**C1 / C2 / C3 本轮一行未改**，只落本简报 + 追加提交 + ff 推送 + 三端核对 + 上报。

---

## 0. 结论（先看这一段）

1. **红线被违反，且违反的是「写」，不是「读」。** 今天（2026-12-15）经 3 次 `gate:all` 的 `unit-full` 与 1 次本地复刻实验，向院内库 `jlmedaios` 的 `audit."events"` **插入 809 行**（seq 2895–3703 连续区间实测；`pg_stat_user_tables` 旁证 `n_tup_ins=810 / n_tup_upd=0 / n_tup_del=0`）。
2. **写入面极窄，业务数据未被触碰。** 全库仅 `audit.events` 一表有插入；四张业务表三时点计数**完全不变**（`clinical.patients=80`、`clinical.appointments=0`、`clinical.orders=20`、`iam.users=22`）；`audit.audit_logs` 10 行、`min=2026-10-15`、`max=2026-10-17`，**今日零增长**；无 UPDATE、无 DELETE，因此**不存在“造数覆盖/删改院内数据”**，风险级别是「污染审计流水line」而非「破坏业务账」。
3. **写入已被定位到具体代码路径与具体时间窗**（见 §5、§7）：`recordEvent → getAuditStore() → PgAuditStore.append()` 的 `INSERT INTO "audit"."events"`。同一次运行里的 `queryEvents({}).total=3603` 是**纯 SELECT 读**（红线之内），但与之同进程的 `recordEvent/auditEventHook` 是**写**（红线之外）。
4. **写入在 21:41:44 之后停止。** 该时刻 `tests/support/testEnv.ts` 的 preload 隔离落盘；此后 21:49–22:13 的 `gate:all`（末次实跑，见 §2 区块）与 21:49 的全量复刻实验，**新增写入 0 行**（`max_seq` 停在 3703，T1/T2/T3 三点相同）。即：**泄漏路径对 `bun test` 已被堵住，但缺“门禁自证”，下次改一行仍可复发** —— 这正是 C1 要解决的问题。
5. **r66 的定性需要修正**：r66 runbook 把主因写成「`.env` 泄漏导致单测连真库」，只覆盖了“连上”，没覆盖“真的写了 809 行”。本简报即校正依据。

---

## 1. 取证方法（可复现、全程只读）

| 要素 | 口径 |
| --- | --- |
| 客户端 | `C:\postgres\pgsql\bin\psql.exe` |
| 连接串 | `postgres://postgres@127.0.0.1:5433/jlmedaios`（即 `.env` 中 `DATABASE_URL` 的原始指向；本地 loopback 实例） |
| 服务端强制只读 | 会话级 `PGOPTIONS='-c default_transaction_read_only=on'`（任何误写会被服务端直接拒绝，不依赖人工自律） |
| 语句范围 | 仅 `select`（无 `insert/update/delete/ddl`） |
| 参数陷阱 | 必须写成 `psql -d <dsn> -A -t -c "<sql>"`；把 DSN 当第一个位置参数会让后续 `-A -t -c` 被忽略（实测 `warning: extra command-line argument "-t" ignored`） |
| 身份核验 | `select current_database(), current_user, inet_server_addr(), inet_server_port(), version()` → `jlmedaios / postgres / 127.0.0.1 / 5433 / PostgreSQL 16.15` |

---

## 2. 门禁摘要（末次实跑摘要的机器渲染，非手抄）

说明：本轮按指示**未新增** `gate:all` 实跑（新步数以 C1 的 `env-isolation-guard` 为前提，C1 已停），下方区块由脚本从 `reports/gate-runs/` 最新摘要渲染写入，`report-sync` 逐字比对通过。

<!-- gate-summary:begin -->
摘要：`reports/gate-runs/gate-all-20261215-1349.json`｜HEAD `536d1eb4`｜branch `consult-agent-m86`｜dirty=true｜partial=false｜steps=29｜pass=26｜fail=0｜blocked=3｜skipped=0｜总耗时=1409.2s｜区间=54832cca2d348e46ffeda6f6871fc4b5e176bf5f..536d1eb4acc423161c687140d3fdf1a88436d447｜开始于 2026-12-15T13:49:51.757Z

| id | 步骤 | 结果 | exit | 耗时(ms) |
| --- | --- | --- | --- | --- |
| typecheck-root | 根 tsc --noEmit | PASS | 0 | 142592 |
| typecheck-web | web tsc --noEmit | PASS | 0 | 192040 |
| gate-1 | 权限旁路扫描（authz 单一出口棘轮） | PASS | 0 | 41806 |
| gate-2 | 画像契约文档同源门禁（生成器 --check，漂移即失败） | PASS | 0 | 696 |
| gate-3 | 测试库预检（对象存在性 + 迁移文件一致性，只读） | PASS | 0 | 1041 |
| gate-4 | 权限旁路扫描（Python 侧，与 TS 同源策略） | PASS | 0 | 28283 |
| gate-5 | 数据源切换演练（loopback mock，6 项 PASS 表，任一项 FAIL 即失败） | PASS | 0 | 612 |
| gate-6 | 画像事件条数比对固定夹具（进程内，不连库） | PASS | 0 | 534 |
| gate-7 | 画像契约向后兼容门禁（基线只许加不许破，违者列出路径与新旧值） | PASS | 0 | 617 |
| gate-8 | 画像关键不变量轻量 smoke（14 项断言表，含窗口边界与合成源全链路，任一项 FAIL 即失败） | PASS | 0 | 801 |
| gate-9 | 画像契约产物随生成器同批（提交图机检，缺生成器即失败） | PASS | 0 | 2321 |
| gate-10 | 画像敏感字面扫描（六类禁止字面 + 分类白名单棘轮，违规即失败） | PASS | 0 | 1365 |
| gate-11 | 画像切换闸决策层（6 项计划 + 11 场景表，缺证据即失败） | PASS | 0 | 578 |
| gate-12 | 画像切换闸执行器（15 场景表 + fail-closed 零装配不变式） | PASS | 0 | 582 |
| gate-13 | PHI 权限面单一来源审计（端点门禁唯一 + 表↔源码对齐 + 角色映射零 PHI 码） | PASS | 0 | 24275 |
| lint-baseline | lint 基线（1291 error / 511 文件，只许持平或下降） | PASS | 0 | 296551 |
| unit-full | 根全量单测（run-unit-tests.mjs） | PASS | 0 | 238696 |
| web-vitest-profile | 前端画像域定向测试（页面级 + 组件级） | PASS | 0 | 129702 |
| pytest | Python 单测（services-python） | PASS | 0 | 12925 |
| mvn-compile | Java 编译（services-java，15 模块，JDK17） | PASS | 0 | 48138 |
| monolith-compile | monolith clean compile（JDK17） | PASS | 0 | 148168 |
| monolith-test-compile | monolith test-compile（JDK17） | PASS | 0 | 88134 |
| contract-freeze | 契约冻结（366 行 + 前 177 行指纹 + 基线文件未改） | PASS | 0 | 3669 |
| bench-build | 构建性能断言（3× 基线） | PASS | 0 | 807 |
| bench-concurrency | 并发性能断言（8 配置，3× 基线） | PASS | 0 | 2379 |
| golden | golden 评测门禁（P0 阻断） | PASS | 0 | 1927 |
| java-monolith-it | java-monolith-it（集成批次） | blocked:env（本机无 JDK21（monolith 集成批次要求 JDK21 运行时），本轮不跑，不得写成通过） | — | 0 |
| monolith-mvn-test | monolith mvn -B test | blocked:env（同上：无 JDK21） | — | 0 |
| pg-integration | PG 集成三批（anchor-a/b/profile） | blocked:env（Smart App Control 拦 C:/postgres/pgsql/lib/plpgsql.dll，本机不可解；最多一次取证复跑，不盲跑） | — | 0 |

整体：PASS｜阻塞（未跑）：java-monolith-it、monolith-mvn-test、pg-integration
<!-- gate-summary:end -->

---

## 3. 三时点计数实测（只读）

| 观测点 | 时刻 | `audit.events` | `audit.audit_logs` | `clinical.patients` | `clinical.appointments` | `clinical.orders` | `iam.users` | `audit.chain_state` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| T1 | 23:08:54 | 3703（`max_seq=3703`、`max_at=2026-12-15 21:39:51.695+08`、`min_at=2026-11-01 16:00:00+08`） | 10（`min=2026-10-15 16:56:32`、`max=2026-10-17 17:26:27`） | 80 | 0 | 20 | 22 | `1 \| 0 \| GENESIS` |
| T2 | 23:10:58 | 3703（`max_seq=3703`） | 未重测（T3 复测同值） | 80 | 未重测（T3 同值） | 未重测（T3 同值） | 未重测（T3 同值） | 未重测（T3 时未变） |
| T3 | 23:13:37 | 3703 | 10 | 80 | 0 | 20 | 22 | `head_seq=0, head_hash=GENESIS` |
| T4（本轮收口前） | 23:21:37 | 3703（`max_seq=3703`） | 10 | 80 | 未重测 | 20 | 22 | 未重测 |

**读法**：T1→T4 之间约 12 分 43 秒（含本轮全部取证、简报撰写、三轮提交与推送）六表与 `max_seq` **一个数都没动** → 库上没有后台写入者、没有定时任务、没有服务在跑；**全部增长只能来自我们主动执行的命令**（这条是后面“归因到本轮”的前提），同时**本轮的取证与交付本身就是零写**。

---

## 4. 写量实测：`pg_stat_user_tables`（累计计数器，作旁证）

| 表 | `n_tup_ins` | `n_tup_upd` | `n_tup_del` |
| --- | --- | --- | --- |
| `audit.events` | 810 | **0** | **0** |
| `clinical.*`（取样 8 张业务表） | 0 | 0 | 0 |
| `iam.*`（同批取样范围内） | 0 | 0 | 0 |

结论两条：
- **只有 INSERT，没有 UPDATE / DELETE** → 不是篡改，是追加；
- **业务表零写入** → 临床/医嘱/患者数据面未被污染（这与 r66“零读写”的说法只对了“读”、后一半被证伪）。

`n_tup_ins=810` 与 seq 区间实测 809 行差 1 行（计数器口径与行数不完全一一对应），**以 seq 实测 809 行为准**，`pg_stat` 只作交叉旁证。

---

## 5. 写量归因：按 seq 单调性切窗口（seq 是插入顺序，比 `occurred_at` 可靠）

`audit."events"` 用 `MAX(seq)+1` 追加，`seq` 因此是**插入顺序**而非事件时间；今日写入起点 = `seq 2895`（今日日期行的最小 seq）。据此把 809 行切成 5 段：

| 批次 | seq 区间 | 今日日期行 | 回填旧日期行 | 合计 | 对应动作 | 产物落地时刻（文件 mtime） | 当时的隔离状态 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| W0 | 2895–2901 | 7 | 0 | **7** | 前序滞留事件落库（`occurred_at` 落在 14:56/14:57/15:24/18:34/18:39，早于本轮时段，但 seq 在今日区间起点 → 属“先进内存 pending 池、后被一次性 flush”的滞留事件） | — | 修复前 |
| W1 | 2902–3135 | 149（20:16=15 / 20:17=28 / 20:21=106） | 85 | **234** | `gate:all` 第 1 次（run1）的 `unit-full` | `_gate_all_s47*.txt` / 摘要 `gate-all-20261215-1203.json` | 修复前：`bun` 载入 `.env` → 真库 |
| W2 | 3136–3369 | 149（20:49=15 / 20:50=28 / 20:54=106） | 85 | **234** | `gate:all` 第 2 次（run2）的 `unit-full` | 摘要 `…-1235.json` | 修复前 |
| W3 | 3370–3603 | 149（21:22=15 / 21:24=28 / 21:29=106） | 85 | **234** | `gate:all` 第 3 次（run3）的 `unit-full` | `_gate_all_s47c.txt` mtime 21:29:15 | 修复前 |
| W4 | 3604–3700 | 15（21:39=15） | 82 | **97** | 本地复刻实验 batch2（`_exp_launch_out.txt` mtime 21:40:57） | 21:40:57 | 修复前（隔离修复落盘时刻 = 21:41:44） |
| 修复后 | — | 0 | 0 | **0** | `gate:all` 末次实跑（21:49–22:13，PASS）+ 全量复刻实验（`_exp_full.txt` mtime 21:49:34） | — | 修复后 |
| **合计** | 2895–3703 | **469** | **340** | **809** | | | |

**为什么“今日日期行”的分钟尖峰是 15 / 28 / 106 三次重复**：三次 `gate:all` 的 `unit-full` 是同一批用例、同一执行顺序，抓到的审计用例相同，故尖峰形状逐次复刻；第 4 次复刻实验只跑单 batch（batch2），所以只剩 15。这个“形状可复刻”本身就是归因证据。

**诚实边界**：库内无“插入时间”列，W1/W2/W3 的 85 行回填无法再逐行细分到哪一次运行，只能按 seq 区间整段归属；三段的 149 行（今日日期）与尖峰一一对应，可以精确到分钟。

---

## 6. 回填行指纹：全部是测试夹具，无一条“真人事件”

`seq >= 2895 且 occurred_at < 今日`（340 行）按签名聚合：

| actor_id | action | module | ip | user_agent | 行数 |
| --- | --- | --- | --- | --- | --- |
| `D10` | create | cpoe | `0.0.0.0` | `unknown` | 164 |
| `D11` | create | cpoe | `0.0.0.0` | `unknown` | 148 |
| `D20` | create | cpoe | `0.0.0.0` | `unknown` | 12 |
| `D21` | create | cpoe | `0.0.0.0` | `unknown` | 8 |
| `D21` | create | emr | `0.0.0.0` | `unknown` | 4 |
| `D20` | create | emr | `0.0.0.0` | `unknown` | 4 |

日期分布（全部落在 11-01…11-09，且时间固定为 `16:00:00.000`）：72 / 64 / 48 / 32 / 28 / 24 / 24 / 24 / 24 = 340。

**判读**：`D10/D11/D20/D21` + 固定 `16:00:00.000` + `ip=0.0.0.0` + `ua=unknown` 是 cpoe/emr 演示夹具的“一次性铺 9 天历史”的写法。这类行把**假历史日期**写进真表，比“今日日期行”更难事后清理（会混进真实历史流水），必须在处置方案里单独计入。

今日日期行（469 行）的签名也全是测试指纹：`1.1.1.1/ua=360`、`127.0.0.1/test-agent=61`、`1.1.1.2/ua=21`、`0.0.0.0/unknown=20`、`::ffff:127.0.0.1/PowerShell 7.6.4=5`、`::ffff:127.0.0.1/Chrome=2`（另 1 行 `u_1001|admin|create|imaging|ai`）——**零条真人医护事件**。

---

## 7. 读 vs 写：把 r66 那条“3603”判清楚

| 语句/调用 | SQL 语义 | 落点 | 红线判定 |
| --- | --- | --- | --- |
| `queryEvents({}).total = 3603` | `SELECT count(*)/分页查询`（`auditEventStore.query()`） | 只读 | **红线之内**（读） |
| `recordEvent()` / `auditEventHook()` → `getAuditStore().append()` | 事务内 `pg_advisory_xact_lock(hashtext('audit_events_seq_<schema>'))` + `MAX(seq)+1` + `INSERT INTO "audit"."events"(...)` | 写入 | **红线之外**（写，构成违规） |

`3603` 这个数字还有一层旁证价值：run3 结束时的 `max_seq` 恰好也是 3603 —— 说明该用例读到的就是**真表全量**（不是内存空表），读路径确实打到了院内库；而同一进程随后写入的 234 行也打到了同一张表。

**判定顺序（`src/bff/aggregators/auditEventStore.ts` 的 `getAuditStore()`）实际是**：命中 `AUDIT_STORE=memory` 或 `NODE_ENV=test` → Memory；否则命中 `AUDIT_STORE=pg` 或 `NODE_ENV=production` 或 **`process.env.DATABASE_URL` 存在** → `PgAuditStore`。`tests/support/testEnv.ts` 只在 preload 里设 `AUDIT_STORE=memory` 并 `delete DATABASE_URL`；而 `bun run scripts/ci/gateAll.ts` 拉起子进程时，**`bun` 会自动载入 `.env`**，`DATABASE_URL` 重新出现 → 工厂一路走到 Pg 分支。

---

## 8. 写入为何在 21:41:44 之后归零（修复有效性实测）

不是“后来没跑测试”，而是“跑了也不写”：

| 项 | 实测 |
| --- | --- |
| 隔离修复落盘时刻 | `tests\support\testEnv.ts` mtime = **21:41:44** |
| 之后仍跑过的重活 | `gate:all` 末次实跑（21:49–22:13，PASS，含 `unit-full` 全量）+ 全量复刻实验（`_exp_full.txt` 21:49:34） |
| 之后新增写入 | **0 行**：`max_seq` 停在 3703，T1/T2/T3 三点 `audit.events=3703` |
| 等于说 | 同样的全量用例，修复前一次写 234 行、修复后写 0 行 → 差异只能来自 preload 隔离 |

**独立探针复核（bun 载入 `.env` 的真实路径下）**：临时探针（跑完即删、未入库）在 `bun test` 里打印

```
[probe] AUDIT_STORE=memory | DATABASE_URL=unset | kind=memory
```

即在“`bun` 已载入 `.env`”的条件下，preload 仍把后端钉在 Memory。**注意：这只证明 `bun test` 这条路径被堵住**，`bun run scripts/ci/*.ts`（13 条门禁脚本，不走 `[test].preload`）仍会载入 `.env`，属**结构性残余风险**（C1 未实施前不会消失）。

---

## 9. 残余风险清单（写给下一次的自己，不写“已修复”）

| # | 残余风险 | 现状证据 | 影响 |
| --- | --- | --- | --- |
| R1 | 门禁脚本（`bun run scripts/ci/*.ts`）仍自动载入 `.env` | `gateAll.ts` 用 `spawnSync` 继承 `process.env`，未清洗 | 谁在脚本里调一次 `recordEvent`/HTTP smoke 就会再写 |
| R2 | `delete DATABASE_URL` 不等于断连 | `src/db/pool.ts`：无 url 时回退 `PGHOST/PGPORT/PGDATABASE/PGUSER`，`database` 默认 **`jlmedaios`** | 当前只靠“`.env` 只有 `DATABASE_URL` 一个 PG 键 + 实例在 5433 而回退默认 5432”这个**巧合**挡住；一旦 `.env` 或 shell 出现 `PGPORT=5433`，回退立刻落到真库 |
| R3 | 部分用例绕过工厂直连 | `auditEventHook.test.ts` / `globalRateLimit.test.ts` 在 `beforeEach` 里 `__resetAuditStore(null)` → 每次重新走 `getAuditStore()` 判定 | 只要环境里 `DATABASE_URL` 出现，就整批转向 Pg（本轮正是这条路） |
| R4 | 回填假日期行难清理 | §6：340 行落在 11-01…11-09 | 清理时必须按 `seq` 区间 + 签名双条件，不能按日期（会误伤真历史） |
| R5 | `audit.chain_state` 未随 Pg 写入推进 | T1–T3 恒为 `head_seq=0, head_hash=GENESIS`，而 events 已有 3703 行 hash 链 | 链锚与表不同步 → `verify-chain` 类校验在 Pg 模式下读到的是“表自证”，不是“锚自证”（独立问题，非本轮写入造成） |

---

## 10. 处置方案（三选，**不代拍板**，等授权）

前提：**未经授权，本轮不对真库执行任何写/删**。以下三选按“可回滚性 / 影响面 / 取证价值”排序，选择权在用户。

| 方案 | 动作 | 影响面 | 回滚路径 | 取证/合规代价 | 测试成本 |
| --- | --- | --- | --- | --- | --- |
| **A. 保留并标注（推荐给“审计流水不可删”的合规口径）** | 不动数据；在 `audit.events` 之上建**只读视图** `audit.events_prod`（`where not (ip in ('1.1.1.1','1.1.1.2','0.0.0.0') and user_agent in ('ua','test-agent','unknown'))`），值班/报表改读视图；并在 runbook 登记“2026-12-15 有 809 行测试污染，seq 2895–3703” | 追加一个视图（DDL，非删改）；现有查询不受影响 | `drop view audit.events_prod` 即完全回滚 | 保留完整证据链，符合“审计流水不可变”原则 | 低（一个视图 + 1 条只读校验用例；需授权建视图） |
| **B. 清理（按 seq 区间 + 签名双条件删除）** | `delete from audit.events where seq between 2895 and 3703 and (ip in (...) or user_agent in (...))` → 预计删 809 行；删除前 `copy` 到 `audit.events_quarantine_20261215` 留档 | 真库删除 + 新表；`seq` 出现空洞（`MAX(seq)+1` 仍可用，不会重号） | 从 quarantine 表 `insert ... select` 复原（seq 显式回填） | 会动真库写/删，需二次授权；删后 hash 链在 2894→3704 处必然断链，需重算或标注断点 | 中（删除 + 复原 + 链校验三套用例，全部要走真库 → 与“零读写”纪律冲突，必须单独开窗） |
| **C. 迁移到 `audit_e2e` schema** | 新建 `audit_e2e.events`（同结构），把 809 行 `insert ... select` 迁移过去，再从 `audit.events` 删除 | 新增 schema；需给测试/演练一个固定落点 | 反向迁移即回滚 | 让“测试写入”从此有合法落点（但需同时把 `PgAuditStore` 的 schema 参数在测试态钉到 `audit_e2e`） | 中高（schema 参数化 + 用例改造 + 双 schema 校验） |

**另需授权的两件事（与 A/B/C 正交，缺一不可）**：
1. **是否允许再跑一次测试套件做反证**（把 `DATABASE_URL` 指向不存在主机、或在 `getDb()` 上加 fail-closed 抛错后再跑）。任何一次运行都是新的写窗口，必须显式授权；
2. **`env-isolation-guard`（C1）何时解冻**。它是唯一能“结构性”保证不再复发的门禁（命中院内主库即整体 fail），本轮按指令停在这里。

---

## 11. 本轮停跑声明（对齐用户明令）

| 项 | 状态 |
| --- | --- |
| C0 取证 | **完成**（本简报 §1–§9） |
| C1 `env-isolation-guard` + `run-unit-tests` 清洗 env + `GATE_STEPS` 三处同步 + 反证 | **未开始，一行未改**（依“发现真有写入即停下 C1–C3”） |
| C2 `reports/design/` 三条决策包 | **未开始**（同上） |
| C3 PHI 三选可切换实现 | **未开始**（同上；`permissions:['*']` 的 admin 读全量画像现状仍原样保留，第 13 条仍 `[WARN]`） |
| C4 新步数 `gate:all` 实跑 | **未跑**（新步数以 C1 为前提；末次实跑为 r66 那次，见 §2 区块） |
| 本轮交付 | 本简报 + 追加提交 + ff 推送（origin/mirror）+ 三端 SHA 逐字核对 + 上报 |

---

## 12. 纪律自检

| 纪律 | 本轮执行 |
| --- | --- |
| 只读取证、禁写 | 全程 `PGOPTIONS='-c default_transaction_read_only=on'` + 仅 `select`；未建表、未删行、未改数据 |
| 只 loopback、零真实出网 | 仅 `127.0.0.1:5433`；未向任何外部端点发请求 |
| 不加白名单、不改默认、不上调基线 | 未动 `gateBaseline`、未动 CI 阈值、未动任何开关默认 |
| 不删用例 / 不改断言 / 不放宽 `testTimeout` | 本轮未改任何测试文件（`testEnv.ts` 的隔离修复发生在 r66 内，本轮只取证） |
| 实验/探针脚本不入库 | 探针 `_probe_store_kind.test.ts` 跑完即删；`_exp_launch*.mjs` 已删且从未入库；`_s10_it_setup.sql` 继续不入库 |
| 提交方式 | 追加提交 + ff，禁 `--amend`/强推；提交信息 UTF-8 无 BOM |
| 阻塞如实 | `java-monolith-it` / monolith `mvn -B test`（无 JDK21）/ `pg-integration`（SAC 拦 `plpgsql.dll`）继续 `blocked:env`，未写成通过 |

---

## 13. 三端 SHA 核对（推送后回填）

实测命令：`git rev-parse HEAD` ＋ 对 `origin` / `mirror` 各做一次 `git ls-remote <remote> refs/heads/consult-agent-m86` 后取 40 位 SHA。

| 端 | 40 位 SHA（逐字） |
| --- | --- |
| local（`git rev-parse HEAD`） | `b041c81973a1f217d068b828d5df4026fb7601e8` |
| origin（gitcode.com:weixin_46642356/JLMEDAIOS） | `b041c81973a1f217d068b828d5df4026fb7601e8` |
| mirror（ssh.github.com:chenweidaben/JLAIharnessos） | `b041c81973a1f217d068b828d5df4026fb7601e8` |

三端一致。本次追加提交链（均 ff，无 `--amend`、无强推）：

- `b23a5422` r67-S48 C0：校正运维手册对 `.env` 泄漏的定性（确有 809 行写入 `audit.events`）
- `b041c819` r67-S48 C0：新增本简报（即上面三端实测值的 tip）

工作区仅剩未跟踪 `_s10_it_setup.sql`（依例不入库）；探针 `_probe_store_kind.test.ts` 已删除、未入库。
