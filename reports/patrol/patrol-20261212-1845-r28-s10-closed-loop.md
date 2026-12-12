# r28 巡检简报：S10 人工复核队列与看板落库闭合

- 时间：2026-12-12 18:45（Asia/Shanghai）
- 主仓：`D:\jianlan-repos\JLAIharnessos`，分支 `consult-agent-m86`
- 起点 HEAD：`d2a38bc5a109aa909d243b19f58f63ec9508c04f`（r27 收口）
- 本轮提交：`3413455a`（S10-C2）、`89b13301`（S10-C3），加 r28 简报提交
- 结论：**S10（C1 `45ae3b2b` + C2 `3413455a` + C3 `89b13301`）完整闭合**，门禁全绿，三端已实际推送并逐字核对 SHA

## 一、本轮解决的两个真实缺陷（均为代码/DDL 缺陷，不是环境问题）

### 1. DDL 约束与台账清理路径自相矛盾（`23514` 已复现并消除）

- 现象：`closeAnchorItem(OPEN → CLOSED, 'SUPERSEDED')` 报 `23514 / constraint ck_anchor_queue_review`，行内 `status='CLOSED'` 但 `review_outcome IS NULL`。
- 根因：原约束 `status NOT IN ('REVIEWED','CLOSED') OR (review_outcome IS NOT NULL AND reviewed_at IS NOT NULL)` 与「`OPEN` 以 `DUPLICATE/SUPERSEDED` 直接台账清理关闭」的设计冲突——清理路径本就不产生复核结论。
- 修复：约束改为 `status <> 'REVIEWED' OR (review_outcome IS NOT NULL AND reviewed_at IS NOT NULL)`；`CLOSED` 的完整性继续由 `ck_anchor_queue_close`（必须有 `closed_at` + `close_reason`）单独把关。
- 同步：`jl_s10_it`、`jlmedaios` 已有表用 `ALTER TABLE … DROP/ADD CONSTRAINT` 对齐；全新库 `jl_s10_ddl2` 全量应用 exit 0、重跑幂等 exit 0。

### 2. 集成测试整套件 30s 超时的三个真实成因（逐一实证，未放宽任何断言/超时）

| 成因 | 证据 | 处置 |
|---|---|---|
| `expect(promise).rejects` 在 Bun 1.2.0 下与事务回滚交错，后续用例卡在连接上 | 同一段逻辑用 `try/catch`（脚本 `[done]`）秒级返回，用 `.rejects` 必 30s 超时 | 改为 `expectCode(fn, code)` 显式断言错误码，覆盖 5 处 |
| `afterAll` 用主池做清理 DELETE：`bun:test` on Windows 阶段主池读循环不 pump，服务端已执行完、客户端读不到结果（`pg_stat_activity` 显示 `wait_event=ClientRead`、`pg_blocking_pids` 为空） | 仓库既有 `pool.ts` 的 M48-A/M49-A 记录正是该根因 | 改用既有 `execTestCleanup`（独立短连接 + 10s 兜底）做清理，随后 `closeDbForTest()` |
| 全局 `claimNextAnchorItems` 把其它用例遗留的 P0 抢走，批量取件断言 `P1` 实收 `P0` | 失败信息 `Expected "P1" Received "P0"` | 给取件加**科室作用域**参数（复核人按科室分派，属真实业务需要），用例按科室取件 |

说明：以上三处均为「让测试与生产语义一致」，没有放宽 `testTimeout`、没有删用例、没有改被测断言。

## 二、本轮交付内容

### S10-C2（提交 `3413455a`）

- `src/db/repositories/anchorReviewRepo.ts`：幂等入队（`ON CONFLICT` 累加次数 / 优先级只升不降 / 原因码并集）、
  `FOR UPDATE SKIP LOCKED` 批量取件（新增科室作用域）、认领/释放/复核/关闭/重开五条**显式 SQL** 迁移、
  `version` 乐观并发（版本不符 → `CONFLICT`，版本最新但越级 → `POLICY_VIOLATION`）、
  每次迁移同事务写 `anchor_review_events` + 审计哈希链（`riskLevel` 随优先级）、有界重试 `40001/40P01/23505`。
- `tests/integration/anchor-review-queue.test.ts`：6 例全绿（幂等入队 / 并发认领恰一方 CONFLICT / 全生命周期事件+审计序列 / 策略拒绝 / SKIP LOCKED 批量取件 / 审计不可用回滚证明）。

### S10-C3（提交 `89b13301`）

- `src/bff/agents/anchorGapMetrics.ts`（纯口径）：P0/P1/P2/ALL 四桶聚合、`percentile_cont(0.5)` 中位数、滞留时长只计未关闭条目、
  SLA 阈值（P0 24h / P1 72h / P2 168h）、`buildDashboardCards`（backlog = open+claimed+reviewed）、日快照主键口径校验。
- `src/db/repositories/anchorGapMetricsRepo.ts`：`readAnchorGapMetricsLive`（实时视图）、
  `snapshotAnchorGapMetricsDaily`（单事务 + `ON CONFLICT` 整行覆盖，同日期重复快照不增行）、
  `readAnchorGapMetricsDaily`（区间/优先级过滤，P0→ALL 排序）、`recomputeAnchorGapMetricsFromQueue`（代码口径 vs 视图口径逐桶自检）、
  空实时视图**拒绝写空快照**（防看板「全零假平稳」）。
- 蓝图 §15 增补「C2 落地记录 / C3 看板口径」两张表与实跑验证结论。
- 测试：`tests/unit/anchorGapMetrics.test.ts` 20 例；`tests/integration/anchor-gap-metrics.test.ts` 5 例；与 C2 六例串跑 **11 pass / 0 fail**。

## 三、门禁实跑（本轮全绿，逐项留证）

| 门禁 | 命令 | 结果 |
|---|---|---|
| 根 tsc | `node node_modules/typescript/bin/tsc --noEmit` | exit 0（`_rep_tsc_c3b.txt`） |
| lint 棘轮 | `node scripts/ci/eslint-gate.mjs` | 基线 1291 error / 511 文件，当前 **相同**，exit 0（无新增债） |
| 单测 | `node scripts/ci/run-unit-tests.mjs` | **files=2210/2210 tests=17287 pass=17287 fail=0**，耗时 131.0s，exit 0 |
| golden eval | `bun run eval:golden --dataset … --observations … --baseline …` | **PASS**，10 例（P0 4/4、P1 4/4、P2 2/2），成本 0.0950 元 |
| pytest | `services-python`: `.\.venv\Scripts\python.exe -m pytest tests/ -q` | **28 passed**，1 warning（starlette testclient），4.06s |
| Java 聚合 | `services-java`: `mvn -B compile -DskipTests`（JDK 17.0.19） | **BUILD SUCCESS**，41.229s |
| PG 5433 健康 | `psql -p 5433 jlmedaios` | `PG_OK/v16.15/audit.events=2894/audit.logs=10/queue=0/metrics_daily=0` |
| DDL 新库全量 | `psql -f 388…` on `jl_s10_ddl2`，重跑一次 | 两次均 exit 0，幂等成立；三条 `ck_anchor_queue_*` 定义与设计一致 |

### 如实登记（不冒充绿灯）

- `java-monolith-it` **仍未执行**：本机只有 JDK 17.0.19（全盘无 JDK21），该作业需 JDK21，且远端 Actions 首轮结果仍待推送后观察。
- `audit.audit_logs` 本机写入被 Application Control 拦截（`pgcrypto.dll` → SQLSTATE `58P01`），`audit.logs` 仅 10 行；
  CI 走 Linux PG 不受影响。集成测试因此运行在独立库 `jl_s10_it`（简化 audit 表、无触发器）并在文件内以 `requireChain()` 显式登记该阻塞。
- 局部 `bun test` 全目录直跑会捡到 `web` 的 vitest 用例（`navigator`/`localStorage` 环境缺失）而失败；仓库口径是 `scripts/ci/run-unit-tests.mjs`，本轮按该口径实跑 17287 全绿。

## 四、推送与 SHA 核对（实际执行，非声明）

- 远端：origin `git@gitcode.com:weixin_46642356/JLMEDAIOS.git`；gitcode 同址；mirror `git@ssh.github.com:chenweidaben/JLAIharnessos.git`（`heagentos` 不推）。
- 核对方法：`git ls-remote <remote> refs/heads/consult-agent-m86`，用正则只取目标行，避免 SSH post-quantum 横幅误判。
- 下表为**推送后核对时点**的实测值（本地 HEAD = origin = gitcode = mirror，逐字相等）。本简报随后以 docs 提交收口，其自身 SHA 会使 HEAD 前移一位，复测以 `git rev-parse HEAD` 与 `git ls-remote` 输出为准。

| 远端 | `refs/heads/consult-agent-m86` | 与本地 HEAD 比对 |
|---|---|---|
| 本地 HEAD | `3929cc552b8b5d8df21ea0a08785c4381a52616c` | 基准 |
| origin（GitCode） | `3929cc552b8b5d8df21ea0a08785c4381a52616c` | MATCH |
| gitcode | `3929cc552b8b5d8df21ea0a08785c4381a52616c` | MATCH |
| mirror（GitHub） | `3929cc552b8b5d8df21ea0a08785c4381a52616c` | MATCH |

## 五、需用户拍板（不代劳）

1. **GitCode token 轮换**：历史明文 token 曾长期在 `.git/config`，现已改 SSH，但后台吊销/重发需用户登录操作。
2. **pagefile**：`C:\pagefile.sys` 20,037MB 弹性膨胀曾致 C 盘跌至 1GB 级 ENOSPC，是否迁 D 盘或设固定大小。
3. **JDK21 是否本机安装**（`winget install --id Microsoft.OpenJDK.21 -e`），或仅依赖 CI 的 `java-monolith-it`。
4. **pgcrypto.dll 被 Application Control 拦截**：是否为 Postgres 目录加白名单 / 换签名 DLL（属环境策略变更）。
5. 既有待拍板：web TS6 试点 D1–D6、四套漂移 DDL（256/349/350/369）+339 选型、`role_permissions` 全量镜像、
   medical-qc 契约与权限口径、限流选项 B、`patientBilling.formatMoney` 与 `bill.formatMoney` 是否抽共享、
   Switch 文字联动 UX、审计链 seq1647 待授权备份、Bun 升级版本与隔离模型。
6. `MEDMUSE_ANCHOR_REFUSAL` 仍保持**默认关闭**，未经院内药事/质控/医务三方确认不得切换。

## 六、本地留痕与临时资源

- 证据文件（未入库，仓库根 `_` 前缀）：`_rep_unit_r28.txt`、`_rep_java_r28.txt`、`_rep_tsc_c2.txt`、`_rep_tsc_c3.txt`、`_rep_tsc_c3b.txt`、
  `_rep_s10_it.txt`、`_rep_s10_it_all.txt`、`_rep_s10_c3_it.txt`、`_rep_ddl388_a.txt`、`_rep_ddl388_b.txt`、`_s10_it_setup.sql`。
- 临时库：`jl_s10_ddltest`、`jl_s10_ddl2` 已 `DROP`；`jl_s10_it`（集成测试专用）保留，可用 `_s10_it_setup.sql` 重建。
- 冒烟脚本 `_s10_smoke*.ts` 已在定位完成后删除（同类逻辑已收敛进集成测试）。

