# R70 决策包：审计存储与院内主库分离（口径 A / 口径 B）

| 项 | 内容 |
| --- | --- |
| 产品正式名称 | 健澜AI原生医院操作系统OS |
| 主体 | 杭州健澜科技有限公司 |
| 仓库 / 分支 | `D:\jianlan-repos\JLAIharnessos` / `consult-agent-m86` |
| 文档编号 | decisions-r70-audit-store-separation |
| 成文日期 | 2026-12-16 |
| 文档性质 | 决策包：两种部署口径做成可选、可执行、可回滚；本文不替拍板人选择 |
| 本轮动作边界 | 只写本文档与配套操作卡；不改代码、不跑测试/门禁、不连数据库、不做任何 git 写操作、不回显凭据 |

> 本文文件路径、函数名、环境变量、表名均来自仓库只读取证（Read/Grep/Glob）；实例与审计读数基线为已核实事实，直接引用，未自行改动。取证不到、无法从代码确认的内容统一写入第 5 节待核实清单。

## 0. 阅读约束与共用基线

### 0.1 本轮硬约束

1. 不执行任何数据库/部署命令；不连库查询；不跑 gate:all；不做 git add/commit/push；不回显凭据。
2. 守卫现状（r69）是本决策包的既定前提，不在本文放宽；口径 B 提出的开关须满足第 3 节全部要求，未拍板前默认拒绝。
3. 809 行测试写入事故（r67）红线已定；事故处置 A/B/C 待用户拍板，其中 B（清理 809 行）永不批准。本文不重开该处置。

### 0.2 名词对齐

- 院内主库：`jlmedaios`（当前实例 `127.0.0.1:5433`）。
- 审计写路径：四条已接守卫的写入路径（见 1.2）。
- 守卫：`src/db/auditWriteGuard.ts` 的 `guardAuditWrite()`，写前只读判定目标库身份，不合格 fail-closed。
- 闸 1：测试/集成语境拦截（`tests/integration/_guard.ts`、`scripts/ci/check-test-db.ts`），挡测试进程连主库写。
- 闸 2：审计写目标守卫（r69），挡审计写主库这一行为，不论进程语境。

## 1. 现状基线（拍板前事实，逐字可核对）

### 1.1 守卫机制（`src/db/auditWriteGuard.ts`）

| 事实 | 出处 |
| --- | --- |
| 院内主库集合 `HOSPITAL_DATABASES = ['jlmedaios']`，只用于拒绝，永不用于回退选库 | 26 行 |
| 判定码闭集四个：`AUDIT_TARGET_OK` / `AUDIT_TARGET_HOSPITAL_DATABASE` / `AUDIT_TARGET_UNRESOLVED` / `AUDIT_TARGET_EMPTY` | 35–40 行 |
| `resolveAuditTargetDatabase(exec)` 用 `SELECT current_database() AS db` 只读查询；按执行器 WeakMap 缓存；读失败不缓存（下次重试） | 98、108–126 行 |
| 纯判定函数 `decideAuditWriteTarget()`：非字符串→UNRESOLVED；空串/空白→EMPTY；命中主库集合→HOSPITAL_DATABASE；否则 OK；库名归一化为小写后全等比较 | 64–91 行 |
| `guardAuditWrite(exec)` 不合格即抛 `AuditWriteGuardError`；错误只带判定码，文案不含任何具体库名 | 51–62、138–143 行 |

边界（守卫刻意收窄）：不做任何库操作（不改/不删/不建/不迁移）；唯一库交互是一次只读 `current_database()`；它不负责修好环境，只负责发现目标是主库就停笔。

### 1.2 已接闸的四条写路径与表落点

| # | 文件 / 函数 | 写入目标 | 守卫位置与口径 |
| --- | --- | --- | --- |
| 1 | `src/bff/aggregators/auditEventStore.ts` `PgAuditStore.append()` | `<schema>."events"`（默认 schema `audit`） | 守卫在 `try` 之外：拒绝不被"pg 故障→文件 fallback"吞掉；守卫抛错即这一笔不允许落库 |
| 2 | `src/db/repositories/auditRepo.ts` `writeAuditLog()` | `audit.audit_log`（单数） | 守卫在 INSERT 之前；传 `sql` 用传入句柄，否则 `getDb()` |
| 3 | `src/db/repositories/auditChainRepo.ts` `recordChainAudit()` | `audit.audit_logs`（哈希链） | 守卫在写前；传入 `tx` 用调用方事务句柄判定（同一连接同一库），未传用 `getDb()`；两条路径都不允许命中主库后继续写 |
| 4 | `src/bff/middleware/audit.ts` `ensureOperationLogTable()` / `recordOperationLog()` | `audit.operation_log` | 双处接闸：DDL 建表是 audit.* 写路径；表已建好时 `ensure` 早退，不能靠它兜底，故每次写入再单独过守卫 |

审计表落点盘点（仓库只读取证）：

| 表 | 定义位置 | 备注 |
| --- | --- | --- |
| `audit.events` | `deploy/postgres/init/120-audit-events.sql` | seq 主键 + event_id 唯一 + 三索引；seq 由应用侧 advisory lock 分配 |
| `audit.audit_logs` | `deploy/postgres/init/50-audit.sql`；链状态 `52-audit-chain-state.sql`；并发约束 `68-audit-chain-concurrency.sql`；字段增强 `229-audit-log-enhance.sql`（hospital_id） | 触发器 `trg_audit_chain` 自动维护 seq/prev_hash/hash；`verify_chain()` 函数在 50 号迁移 |
| `audit.chain_state` | `deploy/postgres/init/52-audit-chain-state.sql` | 单行链头状态表（id 恒 1） |
| `audit.operation_log` | 无 init SQL；由中间件 `ensureOperationLogTable()` 运行时 `CREATE TABLE IF NOT EXISTS` 自愈 | 分库方案须把该 DDL 固化进迁移，避免依赖运行时自愈 |
| `audit.audit_log`（单数） | init SQL 中无定义 | 链路注释说明该历史路径未被业务调用；但仍在守卫覆盖内，处置口径需先确认去留 |

### 1.3 环境变量与连接现状

| 事实 | 出处 |
| --- | --- |
| 四条写路径共用主池 `getDb()`，连接串来自 `DATABASE_URL`；当前不存在独立的审计库连接串环境变量 | `src/db/pool.ts` 90、144–149 行；`auditChainRepo.ts` 109 行 |
| `PgAuditStore` 构造：`schema = schema ?? process.env.AUDIT_DB_SCHEMA ?? 'audit'`；标识符校验 `^[a-z_][a-z0-9_]*$`；拼 `"\"<schema>\".\"events\""`；lock key `audit_events_seq_<schema>` | `auditEventStore.ts` 178–189 行 |
| 其余三条路径的 schema/表名硬编码在 SQL 字符串里，不读 `AUDIT_DB_SCHEMA` | `auditRepo.ts` 32、55 行；`auditChainRepo.ts` 53 行；`audit.ts` 40、78 行 |
| `AUDIT_STORE=memory|pg`：`memory` 或 `NODE_ENV=test` 走进程内存；`pg`/生产/有 `DATABASE_URL` 走 Pg；内存态重启丢失，不用于生产 | `auditEventStore.ts` 309–326 行 |
| 部署侧（k8s/helm）只注入 `DATABASE_URL`（由 `POSTGRES_USER/PASSWORD/HOST/PORT/NAME` 拼出），无审计库对象 | `deploy/k8s/20-bff.yaml` 92 行；`deploy/helm/jlmedaios/templates/bff.yaml` 91–92 行 |
| 既有审计相关变量：`AUDIT_RETENTION_DAYS=180`（等保三级留存）；`TEST_DATABASE_URL` 只放进程环境或 CI Secret，不写进被提交的 `.env*` | `.env.example` 32–46、128 行 |

读路径现状（供分库改造面评估）：`auditLogRepo.ts`、`auditLogQuery.ts`、`strategyRolloutRepo.ts` 等从同一主库读 `audit.audit_logs`；审计管理页的查询与链校验都落在主库。

### 1.4 实例与读数基线（只读，已核实，直接引用）

- 实例：`127.0.0.1:5433`；库：主库 `jlmedaios`、测试库 `jl_s10_it`、影子库 `jl_s10_it_shadow`、`jl_test`。
- 主库审计读数（只读）：`audit.events` max(seq)=3703、count=3703；自 2026-12-15 23:21 起零新增。
- 链修复运维脚本：`scripts/audit/relink-audit-chain.sql`（开发/测试库专用；生产须书面批准 + 执行前完整备份，脚本前置校验无断裂即拒绝执行）。

### 1.5 事故红线背景

r67 事故：`bun test` 自动载入 `.env`，单测进程未显式注入 `DATABASE_URL`，被仓库 `.env` 的主库连接串静默接管，在院内主库写入 809 行 `audit."events"`。当时挡住它的不是代码语义，而是"实例在 5433、回退默认 5432"的巧合；靠运气的隔离不算隔离（`src/db/pool.ts` 35–37、109–116 行）。

- 已定红线：测试/集成进程不允许连主库写；事故处置 A/B/C 待用户拍板；B（清理 809 行）永不批准。
- r69 守卫把红线从环境层钉成代码不变式：写的那一刻以实际连上的库为准，不信 env 自称。

## 2. 口径 A：审计库与院内主库分离

### 2.1 两种落点及取舍

**落点 A-1：独立库（建议库名 `jlmedaios_audit`，与主库分库）**

- 权限最小化：应用角色对主库不保留审计写权限；审计库角色仅授 audit schema 的 INSERT/SELECT；可使用独立凭据与独立网络策略，主库连接串不再能写审计表。
- 备份粒度：审计链可独立归档、独立 PITR、独立执行 180 天留存口径，不随主库备份窗口走；代价是主库与审计库的恢复点需在预案里对齐说明，避免恢复后主库业务与审计链时点错位。
- 监控对象：审计库连接数、写入延迟、链断裂、锁等待独立看板，不混入主库慢查询与锁视图；审计写入异常不会挤占主库连接池。
- 跨库事务代价（本口径最大成本）：`recordChainAudit(tx)` 当前与业务同事务提交/同回滚；分库后业务事务与审计记录无法共享一个事务。可选改法：
  1. 业务事务内写 outbox/本地消息表，异步投递审计库（最终一致，需对账与重试）；
  2. 接受"业务已提交、审计落库失败"的窗口，以 fallback 文件 + 事后对账兜底；
  3. 短停机切换：停业务写后迁移链数据，再切连接，窗口内无并发分叉。
- 连接与改造面：需新增审计库连接池与连接串（拟议 `AUDIT_DATABASE_URL`）；四条写路径改走审计执行器；读路径（审计管理页、链校验）同步切库；写表名/schema 从硬编码改为可配置，或在审计库内沿用 `audit` schema、应用只换连接。

**落点 A-2：同实例独立 schema（主库实例内新建专用 schema，不复用 `audit`/`audit_e2e`）**

- 权限只能收到 schema 级；备份/恢复与主库绑定；监控与主库混在一起；跨 schema 事务仍在同一数据库内，不产生跨库事务代价。
- **关键差别（必须显式，不得含糊）：守卫判定的是 `current_database()` 库身份，不是 schema。只要连接仍落到 `jlmedaios` 主库，无论写入哪个 schema（`audit`、`audit_e2e`、新建专用 schema），守卫一律按 `AUDIT_TARGET_HOSPITAL_DATABASE` 拒绝。同实例独立 schema 不改变库身份，因此在当前守卫下仍然被拒，不能作为绕过守卫的落点。**
- 要在主库实例内用独立 schema 且被放行，唯一路径是口径 B（显式开闸）；当前代码不存在"schema 白名单"判定。A-2 仅作为对照登记，不构成本轮可执行落点。

### 2.2 迁移路径（独立库，先建后切）

**步骤 0：登记基线（只读）**

- 记录主库 `audit.events` max(seq)=3703、count=3703、链头 tip（`audit.chain_state` head_seq/head_hash）与时间戳（2026-12-15 23:21 起零新增）。基线只做只读查询，不写主库。

**步骤 1：创建审计库**

- 在 PG 实例创建 `jlmedaios_audit`；属主、应用角色、授权按部署规范（本文档不执行）。
- 守卫按库名小写全等匹配：`jlmedaios_audit` 不命中拒绝集合，会判 `AUDIT_TARGET_OK`；不要把审计库名加进 `HOSPITAL_DATABASES`（那会反过来拒绝合法审计写），也不要使用与主库仅一字之差、易混淆的命名。

**步骤 2：在审计库按编号建表**

- 复用既有 `deploy/postgres/init` 迁移，在审计库依次执行：
  1. `01-extensions.sql`（pgcrypto 等，链哈希依赖 digest）
  2. `02-schemas.sql`（audit schema 与通用函数）
  3. `50-audit.sql`（audit_logs 序列/表/索引/触发器/verify_chain）
  4. `52-audit-chain-state.sql`（chain_state + 触发器函数）
  5. `68-audit-chain-concurrency.sql`（uq_audit_chain_prev 约束 + 触发器函数）
  6. `120-audit-events.sql`（events 表与索引）
  7. `229-audit-log-enhance.sql`（hospital_id + 索引）
- 把 `audit.operation_log` 的建表 DDL 从中间件自愈固化为迁移脚本（当前无 init SQL）。
- `51-audit-chain-lock.sql` 为早期并发加固版本，已被 52/68 取代；审计库是否重复执行按现状迁移口径核实（见 5.1）。
- 既有数据承接（若审计库须保留历史链）：将主库 `audit.events` / `audit.audit_logs` / `chain_state` 导出导入审计库，链头 hash 接续；链断裂修复只能用 `scripts/audit/relink-audit-chain.sql`，生产执行须书面批准 + 执行前完整备份。

**步骤 3：应用指向**

- 新增审计库连接串（拟议 `AUDIT_DATABASE_URL`）与审计执行器工厂；四条写路径由主池切到审计执行器。
- `recordChainAudit` 的 `tx` 路径按 2.1 选定的跨库事务改法重设计；不再允许把主库事务句柄直接传给审计写路径。
- 读路径（审计管理页、链校验、策略回滚/知识推广等读取 `audit.audit_logs` 的模块）切审计库连接。
- 校验点：审计库内对象齐备；`verify_chain()` 返回 0 断裂；`uq_audit_chain_prev` 约束存在；`PgAuditStore` 的 schema 配置与审计库内 schema 一致。

**步骤 4：切换顺序与双写窗口评估**

- 先建后切：审计库建表与只读校验通过后，再动应用连接。
- 双写窗口需要评估：当前代码无主库/审计库双写装配，双写属于改造项；若采用双写过渡，必须先定死两侧 seq 连续性、哈希链以哪侧为准、冲突重试口径。
- 灰度顺序建议：先非关键事件路径（`events` / `operation_log`），再 ADT 哈希链路径（`audit_logs`）；每段灰度后对账再进下一段。
- 对账：审计库事件与主库残留、fallback JSONL 逐条核对；链校验 0 断裂；缺失记录补录或挂账说明。
- 归档：主库旧审计表切换后只读归档，不删、不清理。

### 2.3 回滚与数据一致性风险

**回滚步骤（连接级回滚优先于代码回滚）**

1. 停止写审计库（摘掉审计库装配或停止对应写路径）。
2. 把应用连接指回主库（摘除/回置拟议 `AUDIT_DATABASE_URL`，恢复主池写路径），重启 BFF。
3. 核对主库链头接续：`audit.audit_logs` 最新 seq/prev_hash 与回滚前基线一致；`audit.events` seq 不跳号。
4. 审计库数据保留归档，不删除、不清空。

**数据一致性风险**

- 双写窗口两侧 seq/prev_hash 可能分叉；切回主库后新事件接主库链头，审计库内记录与主库链断裂，需人工对账认定。
- 回滚前若未停写审计库，会产生孤儿链（审计库内续链、主库无对应记录），事后只能按归档查询，不能并入主库链。
- 跨库最终一致窗口内审计可能缺失；fallback 文件补录口径须在预案中写明。
- 读路径切换遗漏会导致审计管理页查空；回滚后须复核各审计查询端点落点正确。

## 3. 口径 B：保留"同库可写"（生产允许审计写进院内主库）

### 3.1 显式开关要求（默认必须是拒绝）

拟议开关名（拍板后登记进运维手册矩阵，不在代码里静默生效）：

- `AUDIT_ALLOW_HOSPITAL_DATABASE_WRITE`：取值 `on` / 其它；默认拒绝。
- `AUDIT_WRITE_OVERRIDE_REASON`：开启原因，必填。

硬性要求：

1. 默认值必须是拒绝：未设置、空串、空白、任何非核准取值，一律走守卫现状拒绝；非法值不视为开启，不静默回落。
2. 必须带原因才可开启：仅当 `AUDIT_ALLOW_HOSPITAL_DATABASE_WRITE=on` 且 `AUDIT_WRITE_OVERRIDE_REASON` 非空（书面审批编号/事故单号）时才放行；缺原因即拒绝。原因不得是"临时""调试"一类无编号占位。
3. 启动日志留痕：启动时打印开关判定结果（拒绝/放行 + 原因记录编号 + 开启主体）；放行状态必须可观测（metrics 计数分桶 + 启动行），不能在日志里看不到开关状态。
4. 不可静默：守卫不得被包进"写失败就降级"的 catch 分支（现状已把守卫放在 try 之外，该口径必须保持）；开关判定在构造期/启动期 fail-closed，不等运行时才发现。
5. 范围收窄：开关只作用于闸 2（审计写主库），不得连带放宽闸 1（测试/集成连主库）；两条闸的配置、判定、日志分开。

### 3.2 审计留痕口径

- 谁来开：运维角色按书面审批开启；审批人、开启时间、适用环境（生产/批次）、原因编号须登记。
- 开了记哪条：留痕不能依赖被放宽的那条审计写路径自证（否则"放行审计写主库"这件事本身没有独立证据）。建议落点：一条结构化启动日志（开关状态、原因编号、主体、进程语境）+ 独立计数指标；若需持久化，另设不与被放宽路径同源的留痕表。
- 如何证明开关生效：
  1. 启动行可读到判定结果与原因编号；
  2. metrics 有放行/拒绝分桶计数；
  3. 可复跑断言：无原因不开、非法值不开、带原因放行；测试/CI 语境下开关无法被放行。
- 开关关闭（回滚）同样留痕：关闭时间、操作人、当时主库审计读数。

### 3.3 与 809 行红线的关系（两个闸必须分清）

| 闸 | 拦截对象 | 现状机制 | 口径 B 是否放宽 |
| --- | --- | --- | --- |
| 闸 1：测试/集成语境 | 测试进程连主库造数/写入 | `tests/integration/_guard.ts`（主库 fail-closed、命名校验 `_it/_test/test`、防 `.env` 静默接管）；`scripts/ci/check-test-db.ts` 预检 | **不放宽**。测试/CI 进程仍不允许连主库写 |
| 闸 2：审计写目标守卫 | 审计写主库这一行为，不论进程语境 | `src/db/auditWriteGuard.ts` r69 | 仅在书面审批 + 原因 + 留痕闭环下，对生产语境显式放行 |

要点：

- 同库可写不等于允许测试连真库写；两者是不同闸，不得用一个开关同时放宽。
- 口径 B 不解除 r67 事故红线：809 行处置 A/B/C 仍待拍板，B（清理 809 行）永不批准。
- 若决策目标是"消除审计写主库"，口径 B 不达成该目标；只有口径 A 把审计与主库在库/权限/备份层面分开。

### 3.4 风险：r67 复现路径与爆炸半径

r67 复现路径（现状守卫已拦截）：测试/排障进程未显式注入 `DATABASE_URL` → env 被仓库 `.env` 静默接管指向主库 → 守卫在写前发现目标为主库 → 拒绝写入。

口径 B 开闸后，同型路径变为：测试/排障进程误连主库 → 守卫被开关放行 → 审计事件直接写主库，与 r67 同型污染；闸 1 若同时失守，事故重演无第二道拦截。

爆炸半径：

- 开关在生产配置中遗留：所有审计写路径（events / audit_logs / operation_log）持续落主库，审计链与业务数据混库，权限、备份、留存口径失效。
- 误连主库的测试进程不再被闸 2 拦截，809 行事故可能重演；污染行数取决于进程跑多久、写多少事件。
- 留痕若依赖被放宽路径，事后无法独立判定何时被开、谁开的、写了多少。
- 开关状态不可观测时，值班难以区分"审计库不可用"与"审计被放行写主库"。

## 4. 两种口径测试成本与回滚对比表

| 列 | 口径 A：审计库与主库分离 | 口径 B：同库可写 + 显式开关 |
| --- | --- | --- |
| 改动面 | 新增审计库连接池/连接串（拟议 `AUDIT_DATABASE_URL`）；四条写路径执行器切换；`recordChainAudit` 跨库事务重设计（outbox/异步投递或最终一致兜底）；写表名/schema 配置化；读路径切库；`operation_log` DDL 固化进迁移；部署清单（k8s/helm/备份）增加审计库对象 | 守卫前增加开关判定层（默认拒绝）；原因必填校验；启动留痕 + metrics 分桶；正反例单测；不涉及库表、连接串、部署清单改造 |
| 单测成本 | 高：审计执行器注入、双写/对账、跨库失败回退、链校验、读路径落点用例；守卫纯函数判定不受影响；用例注入假执行器，不触真实库 | 低：纯函数判定——无原因拒、非法值拒、带原因放行、默认拒绝；注入 env 即可覆盖 |
| 集成批次影响 | 集成测试库仍按 `_it/_test` 口径；集成环境需配套审计库实例与夹具；outbox 投递链路纳入集成批次 | 无结构变更；集成测试仍走测试库；开关在测试/CI 语境强制关闭，闸 1 不受影响 |
| CI 影响 | 预检脚本需识别审计库对象；CI Secret 增加审计库连接串；门禁新增审计库连通/链校验步骤（待拍板）；现有 CI 前置门禁改动须按策略登记 | 仅新增开关判定单测；门禁策略不变；须断言 CI/测试语境下开关无法被放行 |
| 上线窗口 | 较长：建库/建表/灰度/对账/归档多阶段；需维护窗口与回滚预案；历史链承接需导出导入 | 短：配置/发版即可；无数据迁移；无需维护窗口（仍按变更流程审批） |
| 回滚动作 | 停写审计库 → 连接指回主库（摘除审计库装配）→ 重启 BFF → 核对主库链头接续；审计库数据保留归档不删 | 关闭开关（删除 env 或置拒绝值）→ 重启 BFF；守卫回到现状 fail-closed；主库内已写入的审计行按事故处置口径另案处理，不在开关回滚内自动清理 |
| 残留风险 | 跨库最终一致窗口内审计缺失；双写分叉链需人工对账；业务事务原子性不再保证；读路径切换遗漏导致审计页查空；主库与审计库恢复点时点错位 | 开关遗留/误开导致审计持续写主库；误连主库的测试进程不再被闸 2 拦截；留痕若依赖被放宽路径则自证失效；等保/备份/权限口径与现状混淆；事故重演缺少第二道拦截 |

**如何选择（不读代码也能判断）**

- 选 A：合规要求审计与业务数据在库/权限/备份层面分开；能接受跨库最终一致改造与对账成本；有维护窗口做迁移。A 是唯一消除"审计写主库"的口径。
- 选 B：过渡期内必须保留审计写主库；能以显式开关 + 书面审批 + 独立留痕闭环控制风险；明确不放开测试闸。B 不解决 r67 测试连真库问题。
- 两者不互斥的顺序：可先按 B 留受控过渡口，按 A 排期完成分库；B 开关在 A 上线并对账通过后关闭。

## 5. 待核实清单

| 编号 | 待核实项 | 如何核实 |
| --- | --- | --- |
| 5.1 | 审计库建表时 `51-audit-chain-lock.sql` 是否仍需执行；52/68 对触发器函数的覆盖关系在全新库上是否幂等 | 对照 50/51/52/68 号迁移的函数体与触发器绑定；在非生产审计库空库复跑一遍，记录对象与约束就位情况 |
| 5.2 | `audit.audit_log`（单数）写路径是否保留：现状未被业务调用，分库方案是否一并下线该表与守卫入口 | Grep 调用方与路由；确认 `writeAuditLog` 无业务引用后，决定迁移脚本是否含该表 |
| 5.3 | 跨库事务改法选型：outbox/异步投递、最终一致兜底、短停机切换，哪一种符合现行业务事务边界与运维能力 | 梳理 `recordChainAudit(tx)` 的调用方事务范围；评估 outbox 表、重试、对账链路改造量 |
| 5.4 | 审计库连接池配置（上限/超时/SSL）与主库是否分档；部署清单（k8s/helm/backup.sh）需新增哪些对象 | 对照 `src/db/pool.ts` 连接参数与 `deploy/postgres/backup.sh` 备份口径 |
| 5.5 | 口径 B 开关的持久化留痕落点（独立留痕表 / 仅启动日志 + metrics）；留痕表自身权限与备份口径 | 设计评审时定；确保留痕不与被放宽审计写路径同源 |
| 5.6 | 现有读路径清单：除 `auditLogRepo.ts` / `auditLogQuery.ts` / `strategyRolloutRepo.ts` 外，是否还有模块直读 `audit.audit_logs` 或 `audit.events` | 全仓 Grep `audit.audit_logs` / `audit.events`，汇总读模块清单随 A 方案改造面一并评审 |

## 6. 一键执行附录（文档不执行）

> 前置声明：本节命令序列仅在用户拍板、书面审批落地后，由运维在维护窗口照做。本文档不执行任何命令；所有连接凭据走密钥管理，不写进文档、工单、日志；不在本文档回显凭据。

### 6.1 口径 A 最小操作序列

1. 登记基线（只读）：在主库只读查询 `audit.events` 的 max(seq)、count，`audit.chain_state` 的 head_seq/head_hash；记录时间戳。判据：读数与 1.4 基线一致（3703 / 3703）。
2. 创建审计库 `jlmedaios_audit`；按部署规范建属主与应用角色，授权范围限 audit schema 的 INSERT/SELECT。
3. 在审计库按编号执行迁移：`01-extensions.sql` → `02-schemas.sql` → `50-audit.sql` → `52-audit-chain-state.sql` → `68-audit-chain-concurrency.sql` → `120-audit-events.sql` → `229-audit-log-enhance.sql`；固化 `operation_log` 建表 DDL。
4. 只读校验：对象齐备（events / audit_logs / chain_state / operation_log）；`uq_audit_chain_prev` 约束存在；`SELECT * FROM audit.verify_chain();` 返回 0 断裂。
5. 配置应用：设置拟议 `AUDIT_DATABASE_URL` 指向审计库；切换审计执行器；按 2.2 灰度顺序先非关键事件路径，再 ADT 链路径。
6. 对账与归档：审计库事件与主库残留、fallback JSONL 逐条核对；链校验 0 断裂；主库旧表只读归档。

**A 回滚序列**：停写审计库 → 摘除/回置 `AUDIT_DATABASE_URL`，连接指回主库 → 重启 BFF → 核对主库链头接续（seq 不跳号、prev_hash 接续）→ 审计库数据保留归档。

### 6.2 口径 B 最小操作序列

1. 确认审批：书面审批编号/事故单号、开启主体、适用环境登记齐全。
2. 配置开关：`AUDIT_ALLOW_HOSPITAL_DATABASE_WRITE=on` 且 `AUDIT_WRITE_OVERRIDE_REASON=<审批编号>`；缺任一即拒绝。
3. 重启 BFF；核对启动留痕行：开关状态、原因编号、开启主体；metrics 放行/拒绝分桶可见。
4. 验证判定：带原因放行路径可写；移除原因或置非法值即拒绝；测试/CI 语境下开关无法被放行（跑对应单测）。

**B 回滚序列**：删除开关或将其置为拒绝值 → 重启 BFF → 守卫回到现状 fail-closed → 记录关闭时间、操作人、当时主库审计读数；主库内已写入的审计行另案处置，不在本开关回滚内自动清理。

## 附录 A：文件与函数索引

| 模块 | 文件 | 关键函数 / 常量 |
| --- | --- | --- |
| 审计写目标守卫 | `src/db/auditWriteGuard.ts` | `HOSPITAL_DATABASES`、`AUDIT_WRITE_GUARD_CODES`、`decideAuditWriteTarget()`、`resolveAuditTargetDatabase()`、`guardAuditWrite()`、`AuditWriteGuardError`、`_resetAuditTargetCacheForTest()` |
| 事件存储端口 | `src/bff/aggregators/auditEventStore.ts` | `MemoryAuditStore`、`PgAuditStore`、`getAuditStore()`、`initAuditStore()` |
| 审计日志仓库 | `src/db/repositories/auditRepo.ts` | `writeAuditLog()`、`queryAuditLogs()` |
| 哈希链仓库 | `src/db/repositories/auditChainRepo.ts` | `recordChainAudit()`、`insertChained()`、`insertWithChainLock()` |
| 操作审计中间件 | `src/bff/middleware/audit.ts` | `ensureOperationLogTable()`、`recordOperationLog()`、`auditOperation()`、`shouldSkipAuditForDemo()` |
| 连接池 | `src/db/pool.ts` | `getDb()`、`createClient()`、`isFailClosedContext()`、`withTx()`、`closeDbForTest()` |
| 测试库守卫 | `tests/integration/_guard.ts` | `requireTestDatabase()`、`resolveTestDatabaseUrl()`、`MAIN_DATABASE_NAMES`、`isMainDatabaseUrl()` |
| 测试库预检 | `scripts/ci/check-test-db.ts` | `collectTestDbPreflight()`、`MIGRATION_INIT_DIR` |
| 链修复脚本 | `scripts/audit/relink-audit-chain.sql` | 前置断裂校验 / 重链 / 0 断裂复核 / 恢复唯一约束 |
| 迁移目录 | `deploy/postgres/init/` | `02-schemas.sql`、`50-audit.sql`、`51-audit-chain-lock.sql`、`52-audit-chain-state.sql`、`68-audit-chain-concurrency.sql`、`120-audit-events.sql`、`229-audit-log-enhance.sql` |
| 部署清单 | `deploy/k8s/20-bff.yaml`、`deploy/helm/jlmedaios/templates/bff.yaml` | `DATABASE_URL` 注入段 |
| 环境变量样例 | `.env.example` | `DATABASE_URL`、`TEST_DATABASE_URL`、`AUDIT_RETENTION_DAYS` |
