# r68 / S49 巡检简报 —— 环境隔离前置闸、池侧 fail-closed、审计写入看门狗

- 轮次：**r68 / S49**
- 时间：2026-12-16 00:36（Asia/Shanghai）
- 仓库：`D:\jianlan-repos\JLAIharnessos`，分支 `consult-agent-m86`
- 开轮 HEAD：`8faf7d2cee2a1777d958b93ce06d8387481e60da`（三端一致，见末节）
- 本简报的**门禁数字全部来自同轮机器摘要**，正文不手抄任何 `exit=` 组合（这是 r66 定下的硬规矩）

## 0. 本轮一句话结论

r67 的取证被用户接受（809 行写库是事实），本轮**不再讨论"有没有写"，只做结构性堵漏**：
把"单测能连上院内主库"这件事从"靠 `.env` 恰好只有 `DATABASE_URL` + 实例恰好不在 5432 的巧合"，
升级成三道可机器断言的闸 —— ① 编排器对**每个子进程**清洗 env；② `src/db/pool.ts` 在隔离语境下
**fail-closed**（缺 URL 直接抛错、不再回退任何具体库名）；③ 跑任何单测之前先过第 14 条门禁，
并且编排器在**每一步前后**只读比对 `audit.events` 的 `max_seq`，有增量即刻中止整条流水线。

本轮**零写库**，并且这次的"零"有运行态证据（见 §7 的前后读数），不再只是"代码里写着隔离"。

## 1. 分母与口径（沿用 r67，不重算）

- 事故窗口写入量：`audit."events"` 当日 `seq 2895–3703` 共 **809 行**（469 行今日时间戳 + 340 行回填 11-01…11-09 夹具）。
- `pg_stat_user_tables` 旁证：`n_tup_ins=810 / n_tup_upd=0 / n_tup_del=0`（810 与 809 的 1 行差为统计口径首行，r67 §4 已说明）。
- 业务表与 `audit.audit_logs` 三时点零变化；`audit.chain_state` 恒 `1|0|GENESIS`。
- 该 809 行的处置（A 保留标注 / B 清理 / C 迁移）**仍未定**：用户明确"B 由我不批"，本轮**未做任何 DDL/DML**。

## 2. C1 改动清单（代码）

| 文件 | 作用 | 关键点 |
| --- | --- | --- |
| `scripts/ci/envIsolation.ts` | 隔离判定与清洗的**纯函数**模块 | 黑名单 `jlmedaios`、白名单 `jl_s10_it/jl_s10_it_shadow/jl_test`、8 个判定码、`sanitizeChildEnv()` |
| `scripts/ci/envIsolationGuard.ts` | 第 14 条门禁 CLI（五项检查 G1–G5） | 生效串判定 + 清洗标记一致性 + 注册表全量覆盖 + 两处源码锚点 |
| `scripts/ci/auditWatchdog.ts` | 审计写入看门狗（只读 `max(seq)`） | 会话级 `default_transaction_read_only=on`；读不到如实报"不可用"，不拿 0 冒充 |
| `scripts/ci/gateAll.ts` | 编排器接线 | 每步子进程先 `sanitizeChildEnv()`；开跑前落基线快照；每步后比对，命中追加 `audit-watchdog` 红记录并立即停止 |
| `scripts/ci/ciWorkflowPolicy.ts` | 注册表 | 新增第 14 条（`mustPrecede: ['bun run test:unit']`）；`report-sync` 的 `dependsOn` 置空 |
| `.github/workflows/ci.yml` | CI step | 第 14 条排在 `bun run test:unit` **之前**，无 `continue-on-error`、无 `if`、无 `|| true` |
| `src/db/pool.ts` | 池侧 fail-closed | 隔离语境（`GATE_ENV_SANITIZED=1`/`NODE_ENV=test`/`BUN_TEST=1`/`AUDIT_STORE=memory`/`DEMO_MODE=1`/`CI`）缺 URL **直接抛错**；非隔离语境也要显式开 `DATABASE_URL_ALLOW_FALLBACK=1` **且**给全 `PGHOST/PGDATABASE/PGUSER`，**没有任何默认库名** |
| `scripts/ci/run-unit-tests.mjs` | 单测执行器自清洗 | 不依赖进程继承：置空 `DATABASE_URL`、摘 `PG*`、钉 `AUDIT_STORE=memory`+`DEMO_MODE=1`、打 `GATE_ENV_SANITIZED=1` |
| `tests/unit/envIsolation.test.ts` | 纯判定用例（30 例） | 串解析/归类/判定/清洗/guard 五项/池侧（含拒绝型客户端）/看门狗判定表/落盘脱敏 |
| `tests/unit/authzBypassCiStep.test.ts` | 结构棘轮 13→14 同步 + 反证 25/26 | 删除该 step、`continue-on-error`、挪到 `test:unit` 之后都必须红 |
| `tests/unit/gateAll.test.ts` | 计划棘轮 13→14 + 位置不变式 | 第 14 条必须早于 `unit-full`/`web-vitest-profile`/`pytest`/`mvn-compile`/`golden` |

关键语义裁定（本轮唯一"允许"的形态）：**原始 `.env` 命中院内主库、但编排器已清洗 → 放行**（本机就是这种形态，隔离在起作用的证据）；**未清洗且原始命中 → 判红**（裸跑该步、或 CI 里 secrets 直挂主库，都会撞上这条）。

## 3. 验证守序（严格按序，前一步不过不进下一步）

1. **纯判定单测**（不连 PG、不开连接）：`envIsolation.test.ts` 30 例全部通过；连带 `authzBypassCiStep`/`gateAll`/`ciIntegrationGate` 三个文件亦逐例通过。
2. **单步实跑**（该步本身不触发任何测试）：`gateAll --only=typecheck-root,gate-14,report-sync`。
   注册表的硬规则是"每条门禁都依赖 `typecheck-root`"， 因此 单步验收必须带上它（只跑 tsc，不跑测试）。
   跑完只读核对 `max_seq` **未动**。
3. **全量 `gate:all`**（带看门狗 + 开跑前快照），结果见下方机器渲染区块。

## 4. 反证记录（不是"应该会红"，是实测会红）

| 反证 | 做法 | 实测结果 |
| --- | --- | --- |
| 手工把 `DATABASE_URL` 指回主库裸跑第 14 条 | `DATABASE_URL=.../jlmedaios bun run scripts/ci/envIsolationGuard.ts` | `FAIL G1｜ENV_URL_HOSPITAL_DATABASE`，进程 **exit=1**，并打印"整条门禁流水线必须在此中止" |
| 清洗标记与 URL 自相矛盾 | 单测喂 `GATE_ENV_SANITIZED=1` + 非空主库 URL | `G5｜GUARD_MARKER_CONTRADICTION` 判红 |
| 生效 env 残留 PG 回退键 | 单测喂 `PGDATABASE=jlmedaios` | `G1｜ENV_PG_FALLBACK_KEYS_PRESENT` 判红 |
| 池侧回退 | 隔离语境下缺 `DATABASE_URL` 调 `getDb()` 后执行任意查询 | 抛 `[env-isolation] fail-closed`，**未回退 `jlmedaios`**（拒绝文案里也不出现任何具体库名） |
| 看门狗阈值/读法被改坏 | 单测断言判定码白名单 + 回退/读不到 → `WATCH_UNAVAILABLE`；编排器命中 → 追加红记录并停 | 全部捕获（命中即停，`--keep-going` 也停） |
| 看门狗命中后是否真停 | 完整计划 + 第一步命中 | 后续可执行步骤全部 `skipped(fail-fast)`，`watch` 只被调用 1 次 |

## 5. 第 14 条三处同步（`ci.yml` / `ciWorkflowPolicy.ts` / `authzBypassCiStep.test.ts`）

- `ci.yml`：新 step 位于 `unit-test` 作业内、紧邻 `bun run test:unit` **之前**。
- `ciWorkflowPolicy.ts`：`GATE_STEPS` 由 13 条变 14 条；`GATE_PIPELINE_STEPS` 由 30 步变 **31 步**。
- `authzBypassCiStep.test.ts`：`GATE_STEPS.length` 13→14、job 序列补一项；新增反证 25（删掉该 step 必须报缺失）与反证 26（加 `continue-on-error` / 挪到测试之后必须红）。

## 6. `pool.ts` 为什么必须 fail-closed（这轮的教训）

事故当时的真实原因不是"有人手滑写了主库地址"，而是**回退分支的默认值**：
`PGDATABASE ?? 'jlmedaios'`。只要 `DATABASE_URL` 缺席，池就会"猜"一个库名；
当时挡住它的仅仅是"实例在 5433、默认端口 5432"这个**巧合**。巧合不是隔离。
本轮把回退分支彻底改成 fail-closed：隔离语境一律拒绝；非隔离语境也必须显式开闸且把 PG* 给全，
缺任何一项都抛错 —— **没有任何默认库名可猜**。

**第一次全量实跑撞到的真实教训（已修）**：最初的实现是"隔离语境下一建池就 throw"。结果 6 个单测文件
在**加载阶段**就炸——全仓有十余个 repository 在模块顶层写 `const db = getDb()`（只建句柄、不连库），
`closeDbForTest()` 也会去 `end()` 这个句柄。把"代码组织方式"当成事故处理，是判红判错了对象。
修法是把它换成**拒绝型客户端**：建句柄保持无副作用，**任何一次查询/事务/`unsafe`/`end` 调用**一律抛
`[env-isolation] fail-closed`，且 `closeDb`/`closeDbForTest` 对拒绝型句柄直接跳过关闭动作。
语义没有变软——依然不许回退、不许猜库名、不许连库，**只是把"拒绝"从 import 期挪到真正要用库的时刻**。
同一处还把落盘/打印用的连接串统一走 `redactDsn()`（用户信息整段抹 `***`，主机/端口/库名保留），遵守"不回显凭据"。

## 7. 运行态零写证据（看门狗前后 `max_seq`）

本轮全量 `gate:all` 的开跑前快照与最终读数（取自同轮摘要 `auditWatch` 字段与快照文件，不手抄）：

| 时点 | `max(seq)` | 判定码 |
| --- | --- | --- |
| 开跑前（基线快照 `audit-watch-20261215-1746.json`，`baselineOk=true`） | **3703** | `WATCH_OK` |
| 全量跑完（摘要 `auditWatch.finalSeq`） | **3703** | `WATCH_OK` |

- 命中次数：`auditWatch.hits` 为**空数组**；`zeroWrite=true`（基线/终值都读到了数、且零命中才置真）。
- 旁证：`pg_stat_user_tables` 的 `events` 仍为 `810|0|0`，与本轮开跑前一致。
- 第 ② 步（单步实跑）另有一次独立前后核对：**3703 → 3703**。
- 全量期间两次中间态核对（lint 红轮、诊断重跑整仓单测 314.9s 之后）亦为 **3703 → 3703**、`events|810|0|0` 未变。

## 8. C2 决策包（只写文档，不跑套件）

`reports/design/decisions-r68-20261216-data-source-phi-lookback.md`：三条待拍板项按"每条方案点名文件/
灰度回滚/测试成本/不替用户拍板"四条验收口径成文 —— 数据源接入与 FHIR 网关选型、PHI 收窄三选、
`Appointment.start` 是否计入 lookback。文档末尾给出"拍板后最小改动清单"，未作任何代码改动。

## 9. C3 PHI 收窄三分支（默认 off，现状一字不变）

- 新模块 `src/bff/agents/profilePhiNarrowing.ts`：`off`（默认）/`explicit-code`/`admin-phi-role`/`step-up-confirm`，
  开关 `MEDMUSE_PROFILE_PHI_NARROWING`，未知值一律回落 `off`。
- 接线：`GET /api/v1/patient-profile/:patientRef` 在 `requirePermissionCode` 通过**之后**追加一道闸；
  `off` 时恒 `null`，行为与 r67 完全一致。
- 明示现状：`permissions:['*']` 的 admin 仍可读全量画像（`decidePermission` 里 `*` 算显式全授）；
  第 13 条 PHI 权限面审计的 `[WARN]` 口径**未改**（实测仍打印同一段 `[WARN]`）。
- 收窄判定复用 `authz.ts` 的 `hasPermissionCode` / `hasRole`，**不做任何内联角色判定**
  （内联写法会被旁路扫描直接判红，本轮已实测撞到并按根因修掉）。

## 10. 基线变动声明（唯一一处，显式）

`scripts/ci/authzBypassPolicy.ts` 的 helper 调用面基线 **79→80 处 / 43→44 文件**：
新增的 C3 模块调 `hasRole` 判 `admin_phi` 专责角色（走 authz.ts 单一出口，非内联）。
按 S19-C2 纪律**显式改基线并在此说明**，不是隐式漂移；该计数上升意味着"更多文件走单一出口"，方向上更安全。

## 11. 纪律自检

- 只追加提交 + ff；无 `--amend`、无强推。
- 不改测试超时、不删用例、不改断言、不放宽任何阈值；lint 基线不动（劣化走根因）。
- 只 loopback、零真实出网；`jlmedaios` **零读写**（本轮连只读 `select` 都只在看门狗里做）。
- 实验探针脚本不入库；`_s10_it_setup.sql` 不入库。
- `java-monolith-it` / `monolith-mvn-test` / `pg-integration` 继续如实 `blocked:env`，跑不了永不写成通过。

## 12. 残余风险与未决

- R1 看门狗依赖本机 `psql` 可执行文件；缺失时如实降级为"不可用"，本轮就没有运行态零写证据（会打印警告，不静默）。
- R2 第 14 条只覆盖"生效 URL 不得指向主库"，不覆盖"代码里把数据源写死"。后者靠第 13 条与旁路扫描。
- R3 C3 只接了主读端点；其余端点（source/transport/authz-metrics/contract/metrics）待模式拍板后同步接线。
- 未决：809 行处置方向（A/B/C）仍待用户拍板；C2 三条选型待拍板；JDK21 与 `pg-integration` 环境阻塞未解。

## 13. 三端 SHA

本轮产出分两笔提交（代码与简报分开，遵纪律）：

| 提交 | SHA | 内容 |
| --- | --- | --- |
| 代码 | `a72c0e4f1030567b6b124b22f61831b10ca22273` | 15 文件（`+1760 / -24`）：第 14 条门禁、隔离纯函数、看门狗、pool fail-closed、C3 模块与用例 |
| 文档 | `52aa753266be9e4d1e97faed8ab2c9566c6855cc` | 4 文件（简报、C2 决策包、门禁摘要、看门狗基线快照） |

推送后三端 `ls-remote` 实测（`git rev-parse HEAD` + 对 `origin`/`mirror` 各取 `refs/heads/consult-agent-m86`）：

- 本地 `52aa753266be9e4d1e97faed8ab2c9566c6855cc`
- `origin`（gitcode `weixin_46642356/JLMEDAIOS`）`52aa753266be9e4d1e97faed8ab2c9566c6855cc`
- `mirror`（GitHub `chenweidaben/JLAIharnessos`）`52aa753266be9e4d1e97faed8ab2c9566c6855cc`
- 结论：**三端一致**（`8faf7d2c..52aa7532` ff 推送，无 `--amend`、无强推）。本节的 SHA 回填提交紧随其后，三端仍以最后一次 `ls-remote` 为准。

<!-- gate-summary:begin -->
摘要：`reports/gate-runs/gate-all-20261215-1746.json`｜HEAD `8faf7d2c`｜branch `consult-agent-m86`｜dirty=true｜partial=false｜steps=30｜pass=27｜fail=0｜blocked=3｜skipped=0｜总耗时=1374.6s｜区间=8faf7d2cee2a1777d958b93ce06d8387481e60da..8faf7d2cee2a1777d958b93ce06d8387481e60da｜开始于 2026-12-15T17:46:28.146Z

| id | 步骤 | 结果 | exit | 耗时(ms) |
| --- | --- | --- | --- | --- |
| typecheck-root | 根 tsc --noEmit | PASS | 0 | 97163 |
| typecheck-web | web tsc --noEmit | PASS | 0 | 171845 |
| gate-1 | 权限旁路扫描（authz 单一出口棘轮） | PASS | 0 | 48003 |
| gate-2 | 画像契约文档同源门禁（生成器 --check，漂移即失败） | PASS | 0 | 853 |
| gate-3 | 测试库预检（对象存在性 + 迁移文件一致性，只读） | PASS | 0 | 1431 |
| gate-4 | 权限旁路扫描（Python 侧，与 TS 同源策略） | PASS | 0 | 38087 |
| gate-5 | 数据源切换演练（loopback mock，6 项 PASS 表，任一项 FAIL 即失败） | PASS | 0 | 917 |
| gate-6 | 画像事件条数比对固定夹具（进程内，不连库） | PASS | 0 | 1088 |
| gate-7 | 画像契约向后兼容门禁（基线只许加不许破，违者列出路径与新旧值） | PASS | 0 | 944 |
| gate-8 | 画像关键不变量轻量 smoke（14 项断言表，含窗口边界与合成源全链路，任一项 FAIL 即失败） | PASS | 0 | 2244 |
| gate-9 | 画像契约产物随生成器同批（提交图机检，缺生成器即失败） | PASS | 0 | 2311 |
| gate-10 | 画像敏感字面扫描（六类禁止字面 + 分类白名单棘轮，违规即失败） | PASS | 0 | 1820 |
| gate-11 | 画像切换闸决策层（6 项计划 + 11 场景表，缺证据即失败） | PASS | 0 | 634 |
| gate-12 | 画像切换闸执行器（15 场景表 + fail-closed 零装配不变式） | PASS | 0 | 706 |
| gate-13 | PHI 权限面单一来源审计（端点门禁唯一 + 表↔源码对齐 + 角色映射零 PHI 码） | PASS | 0 | 23178 |
| gate-14 | 环境隔离前置断言（生效 DATABASE_URL 不得指向院内主库，命中即整条流水线失败） | PASS | 0 | 1004 |
| lint-baseline | lint 基线（1291 error / 511 文件，只许持平或下降） | PASS | 0 | 315949 |
| unit-full | 根全量单测（run-unit-tests.mjs） | PASS | 0 | 250333 |
| web-vitest-profile | 前端画像域定向测试（页面级 + 组件级） | PASS | 0 | 144790 |
| pytest | Python 单测（services-python） | PASS | 0 | 9371 |
| mvn-compile | Java 编译（services-java，15 模块，JDK17） | PASS | 0 | 51827 |
| monolith-compile | monolith clean compile（JDK17） | PASS | 0 | 127607 |
| monolith-test-compile | monolith test-compile（JDK17） | PASS | 0 | 74966 |
| contract-freeze | 契约冻结（366 行 + 前 177 行指纹 + 基线文件未改） | PASS | 0 | 2045 |
| bench-build | 构建性能断言（3× 基线） | PASS | 0 | 1531 |
| bench-concurrency | 并发性能断言（8 配置，3× 基线） | PASS | 0 | 2769 |
| golden | golden 评测门禁（P0 阻断） | PASS | 0 | 1149 |
| java-monolith-it | java-monolith-it（集成批次） | blocked:env（本机无 JDK21（monolith 集成批次要求 JDK21 运行时），本轮不跑，不得写成通过） | — | 0 |
| monolith-mvn-test | monolith mvn -B test | blocked:env（同上：无 JDK21） | — | 0 |
| pg-integration | PG 集成三批（anchor-a/b/profile） | blocked:env（Smart App Control 拦 C:/postgres/pgsql/lib/plpgsql.dll，本机不可解；最多一次取证复跑，不盲跑） | — | 0 |

整体：PASS｜阻塞（未跑）：java-monolith-it、monolith-mvn-test、pg-integration
<!-- gate-summary:end -->
