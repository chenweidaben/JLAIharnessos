# r81 / S62 巡检续跑：C1 五态真浏览器回归重跑 + fuzz 位置决策与证据门禁接线

- 采集时间：2026-12-22（当日 CST，逐段时间线见证据目录 RUNLOG.md）
- 仓库：`D:\jianlan-repos\JLAIharnessos`，分支 `consult-agent-m86`
- 基线 HEAD：`e8e96bbe`（本轮改动在其上追加）

## 1. C1 唯一未闭环项：五态真浏览器回归（P0）

旧证据 `reports/ci/browser-r81/` 的 mtime 为 12-16，早于 `c0903fe5`（12-18 的 fetch 层版本前缀幂等剥离），不能作当前 HEAD 验收。本轮在干净树 `e8e96bbe` 上按同一判据重跑，证据落 `reports/ci/browser-r81-rerun-20261222/`，旧目录补 `BASELINE-PRE-FIX.md` 标注「修复前基线」。

| 状态 | 判据 | 本轮读数（摘要） |
| --- | --- | --- |
| 1 正常 | 四端点 200 / 六维全「完整」/ 诊断·用药·检验·随访·风险逐值可见 / 无 missing 时证据段不渲染 | `state-1-normal.json`，与旧基线逐项一致：`requests=4`、`hops=0`、`timeouts=0`、`responseBytes=5392`、`window=3/50`、`successes=3` |
| 2 PHI 403 | 四端点 403 / `data-reason=PERMISSION_DENIED` / Alert 可读含「重 试」/ 无堆栈非白屏 / `[step-up-confirm]`·40300·loopback 不上屏 | `state-2-phi-403.json`，`bodyInnerTextLen=1433`（与旧基线同值） |
| 3 超时熔断 | 3a 慢读 503 / 3b 重试换 traceId / 3c 连续失败后熔断开门 / 3d 冷却后半开恢复 | `state-3-timeout-breaker.json`：3a `status=503`、`durMs=1225`；3b 请求 2→3 且 traceId 变更；3c 文案「画像读取熔断已打开…冷却窗内不向数据源发起任何请求」；3d 四端点 200、六维完整、`breakerHalfOpenSuccess=1` |
| 4 无时区 partial | 诊断维「部分缺失」/ 缺项行含 `INVALID_FIELD` + `datetime-without-timezone:onsetDate` / 字段来源卡出现「证据桶 诊断」/ 无静默空白维 | `state-4-tz-partial.json`，并额外核实该「证据桶」行来自 `snapshot.missing` 的前端派生视图（`/transport` 的 `evidenceBuckets=null` 属正确，INVALID_FIELD 非传输失败码） |
| 5 桶码一致 | DOM ↔ `/transport` ↔ `/metrics` 严格相等 / 无折叠控件 / 逐条 `data-testid`+`data-code` | `state-5-evidence.json` + `state5-cross-check.json`：`requests=25`、`timeouts=7`、`responseBytes=24264`、`reads=25`、`successes=18`、`failures=7`、`successRate=0.72`、`evidenceBuckets.timeout=7`，三面逐字段相等 |

本轮新发现并修复的瑕疵：`web/src/components/healthProfile/ProfileSourceTransportCard.tsx` 的「行数上限 500$」多一个孤立 `$`（JSX 模板字面量残留）。修后复采见 `state-1b-normal-post-fix.json`：`行数上限 500`，行内数值仍与服务端 `/source` 的 `timeoutMs`/`maxRows` 逐值相等。

运行过程（四段 BFF 进程、端口、环境开关、日志聚合、严格模式双挂载与计数器「一次滞后」的机理）全部写在 `reports/ci/browser-r81-rerun-20261222/RUNLOG.md`。

## 2. fuzz 全量跑的位置决策（P1）

结论：`total=1070` 的全量 fuzz **不进**每次提交门禁，改为「秒级证据门禁进流水线 + 全量跑由显式命令触发」。理由与被否决方案见 `docs/ops/adr-0003-profile-fuzz-pipeline-placement.md`。

同批落地的两条代码约束：

1. **事前拒绝**（`assessOutputTarget`）：限量跑未显式给 `--out` 直接 `exit 2`，禁止隐式覆盖默认全量证据位；限量跑覆盖 `complete=true` 证据需显式 `--allow-overwrite-partial`；全量覆盖旧限量证据放行但给 warning。实测 `bun run scripts/ci/profileBundleFuzz.ts --only=baseline` 返回 `exit=2`，两条阻断原因均完整输出，证据文件哈希未变。
2. **证据门禁进流水线**（`scripts/ci/profileFuzzEvidenceGate.ts`）：校验已入库证据的 schema、计数自洽、`run.complete`、十维逐维与合计、零出网零库连，并留痕「证据 HEAD / 当前 HEAD / mtime / 差值提交数」。实测对仓内真证据 `exit=0` 并给出 `EVIDENCE_HEAD_STALE` 警告（证据 HEAD `f5503522` 是当前 HEAD 祖先，落后 6 个提交，属设计预期）；对临时目录篡改副本 `exit=2`（`COUNTERS_MISMATCH` 与 `RUN_INCOMPLETE`）。

步数口径由 `pipelineStepCounts()` 单一来源派生，多处硬编码断言改为派生取值，口径变化见下方门禁摘要区块。

## 3. 待您拍板（P2）

新增议题与既有七项汇总在 `docs/ops/pending-decisions-20261222.md`，其中新增项为「本机 PostgreSQL 非 Windows 服务、重启不自恢复」：给了「注册服务 / 启动前自检+自动拉起脚本 / 维持现状」三选，建议先落脚本方案。**未注册服务、未改任何系统启动项**。

## 4. 未做与阻塞（如实登记）

- 全量 fuzz 本轮未重跑（证据仍是 12-22 上一轮那份；门禁按设计只警告证据落后）。
- `profileFailureFromError` 把任意 404 归 `NO_ENTRIES` 的口径仍待拍板。
- `report-v2` / `patient-profile-v3` 两处同带 `/api/v1` 前缀的同类缺陷仍登记未修（属其他页面范围）。
- JDK21 缺失与 Smart App Control 拦 `plpgsql.dll` 两项环境阻塞不变，相关批次仍是 `blocked:env`。

<!-- gate-summary:begin -->
摘要：`reports/gate-runs/gate-all-20261222-0734.json`｜HEAD `e8e96bbf`｜branch `consult-agent-m86`｜dirty=true｜partial=false｜steps=33｜pass=30｜fail=0｜blocked=3｜skipped=0｜总耗时=547.5s｜区间=e8e96bbfe319f18955befd006f877725053b4b31..e8e96bbfe319f18955befd006f877725053b4b31｜开始于 2026-12-22T07:34:04.755Z
步数口径：计划=34（含自指 1）｜入表=33｜门禁=16条｜计划内阻塞=3｜恒等式：计划−自指=入表（34−1=33）

| id | 步骤 | 结果 | exit | 耗时(ms) |
| --- | --- | --- | --- | --- |
| typecheck-root | 根 tsc --noEmit | PASS | 0 | 39655 |
| typecheck-web | web tsc --noEmit | PASS | 0 | 66295 |
| gate-1 | 权限旁路扫描（authz 单一出口棘轮） | PASS | 0 | 13970 |
| gate-2 | 画像契约文档同源门禁（生成器 --check，漂移即失败） | PASS | 0 | 437 |
| gate-3 | 测试库预检（对象存在性 + 迁移文件一致性，只读） | PASS | 0 | 678 |
| gate-4 | 权限旁路扫描（Python 侧，与 TS 同源策略） | PASS | 0 | 9355 |
| gate-5 | 数据源切换演练（loopback mock，6 项 PASS 表，任一项 FAIL 即失败） | PASS | 0 | 416 |
| gate-6 | 画像事件条数比对固定夹具（进程内，不连库） | PASS | 0 | 344 |
| gate-7 | 画像契约向后兼容门禁（基线只许加不许破，违者列出路径与新旧值） | PASS | 0 | 383 |
| gate-8 | 画像关键不变量轻量 smoke（14 项断言表，含窗口边界与合成源全链路，任一项 FAIL 即失败） | PASS | 0 | 553 |
| gate-9 | 画像契约产物随生成器同批（提交图机检，缺生成器即失败） | PASS | 0 | 1126 |
| gate-10 | 画像敏感字面扫描（六类禁止字面 + 分类白名单棘轮，违规即失败） | PASS | 0 | 620 |
| gate-11 | 画像切换闸决策层（6 项计划 + 11 场景表，缺证据即失败） | PASS | 0 | 405 |
| gate-12 | 画像切换闸执行器（15 场景表 + fail-closed 零装配不变式） | PASS | 0 | 397 |
| gate-13 | PHI 权限面单一来源审计（端点门禁唯一 + 表↔源码对齐 + 角色映射零 PHI 码） | PASS | 0 | 7233 |
| gate-14 | 环境隔离前置断言（生效 DATABASE_URL 不得指向院内主库，命中即整条流水线失败） | PASS | 0 | 420 |
| gate-15 | PG 客户端身份前置断言（命令缺 -U 或连接串无 userinfo 即失败） | PASS | 0 | 3445 |
| gate-16 | 审计链完整性门禁（基线守卫 + 哈希口径棘轮 + 跨进程连续性判据，库不可用记 blocked:env） | PASS | 0 | 2493 |
| profile-fuzz-evidence | 画像 Fuzz 证据门禁（r81 证据自洽 + 零出网零库连 + HEAD 归属，篡改即判红） | PASS | 0 | 1430 |
| lint-baseline | lint 基线（1291 error / 511 文件，只许持平或下降） | PASS | 0 | 121343 |
| unit-full | 根全量单测（run-unit-tests.mjs） | PASS | 0 | 175484 |
| web-vitest-profile | 前端画像域定向测试（页面级 + 组件级） | PASS | 0 | 23208 |
| pytest | Python 单测（services-python；解释器不可用记 blocked:env，不算测试失败） | PASS | 0 | 5300 |
| mvn-compile | Java 编译（services-java，15 模块，JDK17） | PASS | 0 | 14032 |
| monolith-compile | monolith clean compile（JDK17） | PASS | 0 | 36727 |
| monolith-test-compile | monolith test-compile（JDK17） | PASS | 0 | 17523 |
| contract-freeze | 契约冻结（366 行 + 前 177 行指纹 + 基线文件未改） | PASS | 0 | 706 |
| bench-build | 构建性能断言（3× 基线） | PASS | 0 | 428 |
| bench-concurrency | 并发性能断言（8 配置，3× 基线） | PASS | 0 | 2613 |
| golden | golden 评测门禁（P0 阻断） | PASS | 0 | 486 |
| java-monolith-it | java-monolith-it（集成批次） | blocked:env（本机无 JDK21（monolith 集成批次要求 JDK21 运行时），本轮不跑，不得写成通过） | — | 0 |
| monolith-mvn-test | monolith mvn -B test | blocked:env（同上：无 JDK21） | — | 0 |
| pg-integration | PG 集成三批（anchor-a/b/profile） | blocked:env（Smart App Control 拦 C:/postgres/pgsql/lib/plpgsql.dll，本机不可解；最多一次取证复跑，不盲跑） | — | 0 |

整体：PASS｜阻塞（未跑）：java-monolith-it、monolith-mvn-test、pg-integration
<!-- gate-summary:end -->
