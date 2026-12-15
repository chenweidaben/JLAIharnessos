# 巡检简报 r66 / S47 —— 13 条门禁从「手工拼命令」变成一条可重放流水线

- **轮次**：r66（阶段 S47），2026-12-15 19:35 起（UTC+8）
- **基线**：r65 收口后 HEAD `54832cca`，三端一致（local / origin / mirror）
- **本轮主题**：`gate:all` 编排器 —— 把每轮人手拼的 13 条门禁 + tsc/lint/单测/前端/pytest/Java/性能/golden 收成**一条命令**，并让简报里的门禁数字**只能**来自机器生成的摘要

> 本节的表格与结论由 `gate:all` 自动写入（`<!-- gate-summary:begin/end -->` 区块）。除该区块外，本简报不出现任何门禁 exit 码或耗时数字 —— 这是 r66 新增的机器约束（`gateSummaryReportCheck`，区块外手抄数字即红）。

## 1. 本轮做了什么（C1/C2/C3）

### 1.1 C1 `gate:all` 编排器：以注册表为唯一真相

- 计划**只**从 `scripts/ci/ciWorkflowPolicy.ts` 新增的 `GATE_PIPELINE_STEPS`（25 步）生成；其中 13 条门禁由 `GATE_STEPS.map((rule, index) => ...)` **派生**，不重抄命令 —— 改门禁命令仍只改 `GATE_STEPS` 一处，杜绝「第二份步骤清单」。
- 依赖排序由 `dependsOn` 表达：`typecheck-root` → `typecheck-web`/13 条门禁；`contract-freeze` 依赖第 2 条（契约文档同源）；`report-sync` 强制末位（它要读本次刚落盘的摘要）。
- **第 9 条（契约产物同批机检）的区间自动注入**：`argTemplate: '--range={range}'` 是注册表里唯一带运行期参数的步骤，编排器用 `git merge-base origin/<branch> HEAD`（兜底 `HEAD~1`/`HEAD~2`）拼出区间，`--dry-run` 即可看到真实值；取不到区间时该步标 `blocked:context` 并**使整体结论非 PASS**，绝不用假区间糊过去。
- 逐条打印 `id / RUN|PASS|FAIL|BLOCKED / 命令（cwd）/ exit / 耗时`；任一条红即整体非 0 且**立即停**（后续标 `fail-fast`），`--keep-going` 与 `--only=/--skip=` 明确标注为**仅调试**。
- 摘要落 `reports/gate-runs/gate-all-<YYYYMMDD-HHmm>.json`（`gate-all/v1`）：每步 `id / run / exitCode / durationMs / status / blocked(+原因)`，加 `HEAD / branch / dirty / range / partial / totals / ok / failed / blocked`。**写盘前先 `validateGateSummary` 自校验**，不通过即 exit=2 不落盘。
- 阻塞项显式化：`java-monolith-it`、`monolith-mvn-test`（无 JDK21）、`pg-integration`（SAC 拦 `plpgsql.dll`）在计划里就是 `blocked:env` + 原因字符串，摘要记 `status=blocked`、`exitCode=null` —— 不静默跳过、也不伪装成通过。

### 1.2 C2 反证与自测（36 例，四类反证）

`tests/unit/gateAll.test.ts` 不测「功能正常」，只测**出错时一定会红**：

| 反证类别 | 代表用例 | 期望 |
| --- | --- | --- |
| 计划·单一真相 | 注册表 13 条门禁逐字等于 `GATE_STEPS` 的 run/name | 相等（不存在第二份命令） |
| 计划·顺序 | 把第 9 条提到最前 | `PLAN_ORDER_VIOLATION` + `PLAN_DEP_UNRESOLVED`，编排器拒绝执行 |
| 计划·完整性 | 悄悄删掉第 12 条 / 重复登记 / 自造 gate-99 | `PLAN_MISSING_STEP` / `PLAN_DUPLICATE_STEP` / `PLAN_UNKNOWN_STEP` |
| 计划·阻塞语义 | 门禁伪装 `blocked:env` / 阻塞不给原因 / report-sync 不在末位 | `PLAN_BLOCKED_GATE` / `PLAN_BLOCKED_WITHOUT_REASON` / `PLAN_REPORT_NOT_LAST` |
| 计划·区间 | 区间取不到时第 9 条 `blocked:context`；硬当可执行则 `PLAN_RANGE_MISSING` | 前者整体非 PASS，后者计划被拒 |
| 摘要·伪造 | pass 却填 exit=3；ok=true 而明细有红；手改 totals；blocked 填 exit=0 | `SUMMARY_STATUS_EXIT_MISMATCH` / `SUMMARY_RED_AS_GREEN` / `SUMMARY_TOTALS_MISMATCH` / `SUMMARY_EXIT_INVALID` |
| 执行·红步骤 | 第 5 步故意 exit=1 | 整体 `ok=false`、`failed=['gate-3']`、其后门禁全 `skipped(fail-fast)`、执行器调用在红点即停 |
| 简报·自欺 | 区块外手抄 `gate-N … exit=0`；摘要红却写「整体通过」；区块被改一字；引用旧摘要；无区块；无摘要 | `REPORT_HAND_COPIED_NUMBERS` / `REPORT_CLAIM_CONTRADICTS_RED` / `REPORT_BLOCK_STALE` / `REPORT_SUMMARY_NOT_LATEST` / `REPORT_BLOCK_MISSING` / `NO_SUMMARY` |

反证过程中改掉两处**真实口径缺陷**（这是本轮最有价值的产出，不是补测试凑数）：

1. 原先 `PLAN_BLOCKED_GATE` 对所有 blocked 门禁都报错，与「第 9 条缺区间要显式 `blocked:context`」自相矛盾 → 收窄为**只有 `blocked:env` 的门禁**违规；缺区间属 `context` 阻塞，允许标注。
2. 由此暴露第二条：`blocked` 原本不参与整体结论，等于「第 9 条没跑也能 PASS」。现在 `computeOverall` 增加**「门禁被 blocked ⇒ 整体非 PASS」**（`blockedGates`），非门禁的环境阻塞项（JDK21 / SAC）仍不算红但必须留痕。

### 1.3 C3 简报与门禁数字解耦

- 简报里的门禁表格/数字**只**由 `renderGateSummaryBlock(summary, summaryRelPath)` 生成，写入本文第 2 节的单一区块（`gate-summary` 标记内，标记本身只在第 2 节出现一次），`syncReportBlock` 只替换两标记内侧，**标记外人类文字一字不动**（io 注入式，单测可替换读写）。
- 渲染刻意**不含 `reportSync` 状态**，否则「写摘要 → 注入区块 → 再校验摘要」会自指成环。
- 新增门禁 `gateSummaryReportCheck`（`gate:report-check`）：区块必须逐字等于摘要渲染；引用的摘要必须是 `reports/gate-runs/` 里最新一份；区块外不得出现手抄门禁数字；摘要为红时不得在标记外宣称整体通过（`REPORT_CLAIM_CONTRADICTS_RED`）；摘要自身必须过 `validateGateSummary`。**这一条就是防「简报写通过、门禁其实没跑」的那类自欺。**
- 另固化一件每轮手拼的 PowerShell 事：`healthProfileContractFreezeCheck`（366 行 + 前 177 行指纹 + 基线文件未被改动），少一次手抄就少一次抄错的机会。

### 1.4 编排器头三次红盘的真因（本轮最贵的一课）

`gate:all` 头三次实跑都在 `unit-full` 变红（第 1 次 50 例、第 2 次 50 例、第 3 次 51 例），而把同一批文件抽出来单独跑却全绿。查到最后是两个**与本轮代码无关、但一直被掩盖的测试隔离缺陷**：

1. **主因：`bun` 自动载入 `.env`，单测连到了真库。** 编排器由 `bun` 启动，`.env` 里的 `DATABASE_URL` 进入编排器进程并被每个步骤继承；`getAuditStore()`（`auditEventStore.ts:310`）见 `DATABASE_URL` 就选 `PgAuditStore`，于是单测读到的是真实库里的历史审计行（实测 `queryEvents({}).total = 3603`），`GET 请求不记录 → total=0`、`verify-chain 全绿`、`tick 历史 total=5` 这类断言必然红。用 `node scripts/ci/run-unit-tests.mjs` 直跑（不经 bun、不载 `.env`）则全绿 —— 这就是「同代码、同文件、只在编排器下红」的唯一解释。定位手段是复刻编排器的启动方式（bun 父进程 + `shell:true` + PATH 前置 + `stdio:inherit`）单独跑一批 100 个文件，一次就复现了 18 例红。
2. **并发项：同一个逻辑存储目录有两套解析。** `wormAuto.ts` 的 `_auto.json`/`_history.json`/`_index.json` 在非 `FileWormStore` 后端下兜底成字面量 `logs/worm-store`，绕过了 `WORM_STORE_DIR`；读侧（`getWormBackendInfo`/`wormStoreFactory`）却走 `WORM_STORE_DIR` → 写 A 目录、读/清理 B 目录，`_history.json` 与数百个 `_key-ops-*.jsonl` 越积越多。

修法（**不放宽 `testTimeout`、不删用例、不改任何断言、不动生产缺省**，只补测试隔离与单一真相）：

- `tests/support/testEnv.ts`（`bunfig` 的 `[test].preload`）在非 `TEST_REAL=1` 时：显式 `AUDIT_STORE=memory`（`auditEventStore.ts:308` 认定的显式降级唯一入口）、摘掉 `DATABASE_URL`；把 `WORM_STORE_DIR` / `AUDIT_FALLBACK_DIR` 指到本进程私有临时目录（`jl-test-worm-*` / `jl-test-audit-*`），进程结束 best-effort 清理。
- `wormStore.ts` 导出唯一入口 `resolveDefaultWormStoreDir()`（`WORM_STORE_DIR` 优先，未设才落 `logs/worm-store`），`wormAuto.ts` 三处兜底与 `getWormBackendInfo` 全部改走它。
- 反证常驻：新增 `tests/unit/wormStoreDirSingleSource.test.ts` 3 例（env 生效 / 自动调度配置落盘跟随 env / 未设 env 回落仓库缺省）。
- runbook 增「单测状态隔离：两个『同代码同文件、只在编排器下红』的真因」小节，并写明**复现口径**：只有用 `bun` 启动才是 gate:all 的真实条件，用 `node` 直跑会掩盖 `.env` 泄漏。

修后复测顺序（全部实跑）：复刻启动跑 batch 2 → 0 红；复刻启动跑全量 23 批 → 18171 例全绿；最后 `gate:all` 一条命令 → 全绿（本节图表即该次摘要）。

## 2. 门禁实跑证据（机器生成，数字禁止手抄）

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

## 3. 未跑项（照实披露，不写「通过」）

- `java-monolith-it`（`mvn -B verify`）与 `monolith mvn -B test`：**本机无 JDK21 运行时，未跑**。计划里标 `blocked:env`，摘要 `status=blocked`、`exitCode=null`。
- `pg-integration`（`--batch=anchor-b`）：**未跑**。Smart App Control 拦 `C:/postgres/pgsql/lib/plpgsql.dll`（原文 `An Application Control policy has blocked this file.`），本机不可解；本轮额度最多一次取证复跑，不盲跑。第 3 条 `check-test-db` 不调 plpgsql 函数，故它与集成批次红不矛盾。

## 4. 口径与约束核对

- 开关默认一律未改：`HEALTH_PROFILE_SOURCE=memory`、`MEDMUSE_FHIR_MAPPING=off`、`MEDMUSE_PROFILE_ACCESS_LOG=off`、`PROFILE_READ_BREAKER=off`、并发默认 2、FHIR `configured=false`。
- lint 基线持平 **1291 error / 511 文件**（未上调）；契约 **366 行 + 前 177 行指纹**不变；12 键快照 / 9 键信封未动。
- 未放宽容错：`testTimeout` 未改、无用例被删、`gateBaseline` 与 CI 阈值未改、无任何基线数值上调。
- 零真实出网：本轮只跑 loopback / 本地 fixture，`networkUsed` 恒 false 的断言仍在 smoke 第 14 项里。
- 院内 `jlmedaios` 零读写、未建表。

## 5. 提交与三端同步

- 追加提交（`--amend`/强推禁用），提交信息 UTF-8 无 BOM：①代码与文档（编排器口径修正 + 单测隔离 + runbook）②本简报 ③三端 SHA 回填。
- 三端 SHA（local / origin / mirror）逐字实测结果见第 7 节。

## 6. 待拍板事项（未拍板前保持现状，不自行改口径）

1. PHI 收窄三选（设计文档 §7.6.4）：①维持现状（admin 必须显式持码）②仅允许受审计的 `admin_phi` 类角色 ③admin 需二次确认。
2. `permissions:['*']` 仍可读 PHI（演示登录对 admin 签发 `*`），第 13 条门禁维持 `[WARN] 待拍板`。
3. `Appointment.start` 是否计入 lookback 事件时间候选（现口径「不计」，未来随访落 `retainedUndated` 而非 `droppedFuture`）。

## 7. 三端 SHA 逐字核对

实测命令：`git rev-parse HEAD` ＋ 对 `origin` / `mirror` 各做一次 `git ls-remote <remote> refs/heads/consult-agent-m86` 后取 40 位 SHA。逐字结果：

- local（`git rev-parse HEAD`）：`8701b7d52b85007680552ca8212a325d2ff95bc9`
- origin（gitcode.com:weixin_46642356/JLMEDAIOS）：`8701b7d52b85007680552ca8212a325d2ff95bc9`
- mirror（ssh.github.com:chenweidaben/JLAIharnessos）：`8701b7d52b85007680552ca8212a325d2ff95bc9`

三端一致。本次追加提交链（均 ff，无 `--amend`、无强推）：

- `536d1eb4` S47-C1/C2/C3：`gate:all` 编排器 + 反证 36 例 + 简报与摘要解耦（首笔，含简报骨架）
- `5475a9c3` S47-C2/C3 收口：单测真库隔离 + 存储目录单一解析 + 编排器口径修正
- `8701b7d5` r66 简报（本节回填前的 tip，即上面三端实测值）

说明：第 2 节摘要里记录的 `HEAD=536d1eb4`、`dirty=true` 是**实跑那一刻**的仓库状态（首笔已提交、收口改动尚未提交），如实保留；该次运行之后代码没有再改，仅把这批改动提交入库。

