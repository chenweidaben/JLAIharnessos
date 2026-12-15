
<!-- gate-summary:begin -->
摘要：`reports/gate-runs/gate-all-20261215-2156.json`｜HEAD `4168e61a`｜branch `consult-agent-m86`｜dirty=true｜partial=false｜steps=30｜pass=27｜fail=0｜blocked=3｜skipped=0｜总耗时=541.7s｜区间=4168e61a6746570fade629d63db94742c232f501..4168e61a6746570fade629d63db94742c232f501｜开始于 2026-12-15T21:56:40.631Z

| id | 步骤 | 结果 | exit | 耗时(ms) |
| --- | --- | --- | --- | --- |
| typecheck-root | 根 tsc --noEmit | PASS | 0 | 36159 |
| typecheck-web | web tsc --noEmit | PASS | 0 | 63439 |
| gate-1 | 权限旁路扫描（authz 单一出口棘轮） | PASS | 0 | 12711 |
| gate-2 | 画像契约文档同源门禁（生成器 --check，漂移即失败） | PASS | 0 | 464 |
| gate-3 | 测试库预检（对象存在性 + 迁移文件一致性，只读） | PASS | 0 | 757 |
| gate-4 | 权限旁路扫描（Python 侧，与 TS 同源策略） | PASS | 0 | 10495 |
| gate-5 | 数据源切换演练（loopback mock，6 项 PASS 表，任一项 FAIL 即失败） | PASS | 0 | 446 |
| gate-6 | 画像事件条数比对固定夹具（进程内，不连库） | PASS | 0 | 423 |
| gate-7 | 画像契约向后兼容门禁（基线只许加不许破，违者列出路径与新旧值） | PASS | 0 | 411 |
| gate-8 | 画像关键不变量轻量 smoke（14 项断言表，含窗口边界与合成源全链路，任一项 FAIL 即失败） | PASS | 0 | 751 |
| gate-9 | 画像契约产物随生成器同批（提交图机检，缺生成器即失败） | PASS | 0 | 1242 |
| gate-10 | 画像敏感字面扫描（六类禁止字面 + 分类白名单棘轮，违规即失败） | PASS | 0 | 706 |
| gate-11 | 画像切换闸决策层（6 项计划 + 11 场景表，缺证据即失败） | PASS | 0 | 400 |
| gate-12 | 画像切换闸执行器（15 场景表 + fail-closed 零装配不变式） | PASS | 0 | 388 |
| gate-13 | PHI 权限面单一来源审计（端点门禁唯一 + 表↔源码对齐 + 角色映射零 PHI 码） | PASS | 0 | 8456 |
| gate-14 | 环境隔离前置断言（生效 DATABASE_URL 不得指向院内主库，命中即整条流水线失败） | PASS | 0 | 445 |
| lint-baseline | lint 基线（1291 error / 511 文件，只许持平或下降） | PASS | 0 | 126693 |
| unit-full | 根全量单测（run-unit-tests.mjs） | PASS | 0 | 166068 |
| web-vitest-profile | 前端画像域定向测试（页面级 + 组件级） | PASS | 0 | 25678 |
| pytest | Python 单测（services-python） | PASS | 0 | 5077 |
| mvn-compile | Java 编译（services-java，15 模块，JDK17） | PASS | 0 | 16192 |
| monolith-compile | monolith clean compile（JDK17） | PASS | 0 | 40841 |
| monolith-test-compile | monolith test-compile（JDK17） | PASS | 0 | 19766 |
| contract-freeze | 契约冻结（366 行 + 前 177 行指纹 + 基线文件未改） | PASS | 0 | 835 |
| bench-build | 构建性能断言（3× 基线） | PASS | 0 | 470 |
| bench-concurrency | 并发性能断言（8 配置，3× 基线） | PASS | 0 | 1772 |
| golden | golden 评测门禁（P0 阻断） | PASS | 0 | 568 |
| java-monolith-it | java-monolith-it（集成批次） | blocked:env（本机无 JDK21（monolith 集成批次要求 JDK21 运行时），本轮不跑，不得写成通过） | — | 0 |
| monolith-mvn-test | monolith mvn -B test | blocked:env（同上：无 JDK21） | — | 0 |
| pg-integration | PG 集成三批（anchor-a/b/profile） | blocked:env（Smart App Control 拦 C:/postgres/pgsql/lib/plpgsql.dll，本机不可解；最多一次取证复跑，不盲跑） | — | 0 |

整体：PASS｜阻塞（未跑）：java-monolith-it、monolith-mvn-test、pg-integration
<!-- gate-summary:end -->


> 简报生成时间：2026-12-16 06:06 CST（r71 / S52）｜机器摘要区块见文首 `<!-- gate-summary:begin -->` 段，本文正文中的数字一律以区块与 `reports/gate-runs/gate-all-20261215-2156.json` 为准，不在此处手抄。

## 1. 本轮范围（r71 / S52）

用户核过 r70 收口后下达四块，本轮全部落地：

| 编号 | 事项 | 状态 |
| --- | --- | --- |
| C1 | `startup-r*.log` 里 `致命错误: 角色 "lenovo" 不存在` 的"谁连的"取证 + 缺 user 即 fail-closed | 完成（取证 + 代码 + 用例 + 文档） |
| C2 | `healthProfileFhirTransport` 真 socket 端到端（进程内 loopback stub） | 完成（22 场景） |
| C3 | `auditWriteCoverage` 扩到 `bailing-cli` / `jlmedaios-work` / 部署迁移目录 | 完成（共享扫描器 + 9 例） |
| C4 | 门禁实跑、三端核对、简报、提交推送 | 完成（见 §6 / §11） |

## 2. C1 —— 那条 FATAL 到底是谁连的

**结论**：不是写库路径，是 **libpq 客户端没给身份（`-U` / 连接串无 userinfo）时回落本机 OS 用户名 `lenovo`** 的签名。属"探针/一次性客户端"这一类，与 `pool.ts` 早年 `PGDATABASE ?? 'jlmedaios'` 猜库名同病：**靠默认值补全缺失配置**。

机制取证（同一 startup 日志逐条 diff，全部可复现）：

| 探针写法 | 日志新增 | 退出码 / 回显 |
| --- | --- | --- |
| 就绪探针带 `-U postgres -d jlmedaios` | 0 行 | 0 / `accepting connections` |
| 同一就绪探针省略 `-U`（其余参数照给） | 1 行同文 FATAL（`05:23:30.063 [55028]`，命令发出 05:23:29.404，偏移 0.6s） | **0 / 仍回 `accepting connections`** |
| `psql` 连通性探针省略 `-U` | 各 1 行同文 FATAL（`05:13:48.335`、`05:13:50.689`） | 非 0 |
| 连接串写成 `postgres://postgres@127.0.0.1:5433/jlmedaios` 复跑两次 | 0 行 | 0 |

由此定下两条纪律（已写进两份 runbook）：**① 就绪/连通性探针必须带 `-U <账号>` 与 `-d <库>`；② `accepting connections` 只证明 TCP 通，不证明身份可用。**

跨会话一致性：7 个 startup 日志（r57 12-14 12:00:31、r58 14:02:01、r59 15:47:06、r60 16:38:04、r61b 12-15 四条、r70 12-16 04:17:20.491、r70b 04:21:43.470 与 05:11:27.542）都出现同一行；每次起服务后约 2–3 分钟出现一条（04:17:20 距 04:14:13 启动约 187s；04:21:43 距 04:18:35 起 postmaster 约 152s）。

排除项（都有依据，不是"可能"）：`hba` 为 `127.0.0.1/32 trust`（故报"角色不存在"而非口令错）；`postgresql.conf` 无 `log_connections`、无 `shared_preload_libraries`、`listen_addresses='localhost'`、`autoconf` 空；进程级/用户级/机器级均无 `PG*` 环境变量、无 `.pgpass` / `pg_service.conf`（故裸 `psql` 会打 5432，说明该客户端显式指定了 5433）；除 `pg_ctl status` / 就绪探针外无任何长驻进程持 5433 连接（`Get-NetTCPConnection` 只见 PID 37308 的 LISTEN）；仓库内 `scripts/` 无一条 psql 调用缺账号；同机另一条工作线的 psql/就绪探针全部带账号。

**归属未确认的一条（如实登记，不编造）**：`05:11:27.542` 在可读记录里找不到对应命令（本轮直到 05:13 才跑首个省略 `-U` 的探针），登记为"一次性 libpq 默认身份探测，归属未确认"。

**崩溃恢复窗口影响（只读判断）**：两次 redo 都在对应 FATAL 之前结束（r70 redo 04:14:55 < 04:17:20；r70b redo 04:19:11 < 04:21:43），恢复只读 WAL、不依赖客户端；失败认证在后端进程建立后、执行任何查询之前即退出，进不到业务 SQL；旁证 `jlmedaios.audit.events` 全程 `3703/3703`、12-16 当日新增 0 行。**结论：恢复窗口未被该 FATAL 影响，它是身份回落的信号，不是数据风险。** 全文见 `docs/ops/env-unblock-runbook.md` §6。

**代码处置（缺 user 即 fail-closed，不回显整串凭据）**：

| 位置 | 行为 |
| --- | --- |
| `scripts/ci/pgClientTarget.ts`（新） | 解析 URI / keyword 两种形态且不保留口令；身份取 显式 `--user` → 连接串 userinfo → 非空 `PGUSER`，皆无则抛 `PgClientTargetError`（判定码闭集 3、`missing=['user']`、文案点名字段） |
| `scripts/ci/auditWatchdog.ts` | `readMaxSeq` 前置守卫：DSN 缺 user 直接判 `WATCH_UNAVAILABLE` 并写明"配置缺失"，不再把 `psql` 的 exit≠0 读成"环境故障" |
| `scripts/ci/ddl-drift-probe.ts` | `parseArgs` 不再回落 `'postgres'`；缺 user 即 exit 2，参数阶段退出、不建立连接 |
| 文档 | `docs/ops/health-profile-runbook.md`、`docs/ops/env-unblock-runbook.md`、`docs/operations/07-容灾演练手册.md` 的"省略账号"示例全部补齐身份 |

用例与反证：`tests/unit/pgClientTarget.test.ts` 21 例（解析 / 口令不进返回值 / 三分支 / 命令行守卫 / 文档扫面 / 仓库扫描零违规 + **临时目录植入一条省略 `-U` 的命令必须判红**）；`tests/unit/pgClientTargetWiring.test.ts` 5 例（看门狗缺 user 判 `WATCH_UNAVAILABLE`、ddl CLI exit 2 且 stderr 无"取数失败"字样，各配一条"给了账号就照旧工作"的正向对照）。当日扫面：`docs`+`scripts`+`deploy`+`tests` 共 3294 文件，违规 0，反例夹具豁免 3（本用例自身故意保留的反例字符串，逐条登记理由）。

## 3. C2 —— FHIR 传输层真 socket 端到端

新增 `tests/unit/healthProfileFhirTransportSocketE2E.test.ts`（22 个运行时用例）：进程内 `node:http` stub `listen(0, '127.0.0.1')`，真 socket 字节流，**零真实出网**。每个场景同时断言"实际发出几个请求 + 命中哪个判定码 + stub 收到的路径/查询串序列"，不只断言最终状态码。

| 分组 | 场景 | 实测请求数 / 判定码 |
| --- | --- | --- |
| 分页 | 单页 fhir+json（Accept/Bearer 只在请求头） | 1 / OK |
| 分页 | 相对 URL `next` 逐跳 | 2 / OK |
| 分页 | 绝对 URL `next` 逐跳（同 origin） | 2 / OK |
| 分页 | 跳数上限截断（上限 1 跳） | 2 / `PROFILE_READ_LIMIT_EXCEEDED` |
| 分页 | 循环 A→B→A | 2 / `PROFILE_READ_QUERY`（请求有上界，不无限翻页） |
| 错误码 | 401 / 403 | 各 1 / `SOURCE_NOT_CONFIGURED` |
| 错误码 | 429（Retry-After）/ 500 | 各 1 / `PROFILE_READ_CONNECTION` |
| 熔断 | 连续 2 次可用性失败 → open；冷却期零新请求；半开探测恰好 1 次；探测失败重开后再拒 | stub 累计 3 / `PROFILE_READ_BREAKER_OPEN` |
| 熔断 | QUERY 类失败不计连续失败 | stub 累计 3 / 仍 closed |
| 超时 | stub 挂起不响应，到阈值判超时 | 1 / `PROFILE_READ_TIMEOUT`（实测等待 127ms） |
| 体积 | 声明长度先行判 / 流式累计判 / 默认 8MiB 阈值（129×64KiB 真实回包） | 各 1 / `PROFILE_READ_LIMIT_EXCEEDED` |
| 形状 | 缺 `resourceType` / 多个 `next` / `text/html` / 非法 JSON | 各 1 / `PROFILE_READ_QUERY` |
| 形状 | `entry` 非数组（收敛为空条目单页）/ 脏 `next` 不可解析（单页结束） | 各 1 / OK |
| 分页 | bundle 无 link 时回退 HTTP `Link` 头 | 2 / OK |

**零出网证据**：`afterAll` 汇总行实测 `outbound=31 externalRequests=0 stubReceived=31` —— 出站一律走进程内 stub，host 全在 {127.0.0.1, localhost, ::1} 内，探针记录数与 stub 实收条数一一相等。文件内无任何 DB / DSN 引用（已核）。

三条"测试口径 vs 源码口径"的实证结论（未改 src，均有代码位置佐证）：循环判重按完整 URL 字符串（`healthProfileSourcePort.ts` 的 visited 集合），等价但字符串不同的回链由跳数上限兜底；bun fetch 会按真实 body 重算 `content-length`，故"声明长度先行判"必须用长度一致的真实回包触发；`entry` 非数组是既有"剥脏形状"口径。

## 4. C3 —— 审计写覆盖机检扩到外部仓

新增共享扫描器 `scripts/ci/auditWriteScan.ts`（规则与主仓一致，不放松）：命中须落在「已接闸清单」或「带理由的豁免前缀」；**未接闸但已知的写路径进「可见台账」显式列出**；另加三条防伪绿机制——扫到的文件数低于下限即红、根不存在未写理由即红、台账登记却扫不到即红（"别把扫不到当成没有"）。

实测三根读数（`bun run scripts/ci/auditWriteScan.ts`，overall=PASS）：

| 根 | 文件数 | 接闸 | 豁免 | 可见台账 | 漏网 | 问题 |
| --- | --- | --- | --- | --- | --- | --- |
| `JLAIharnessos` | 15616 | 5 | 20 | 0 | 0 | 0 |
| `bailing-cli` | 1374 | 0 | 0 | 0 | 0 | 0 |
| `jlmedaios-work` | 688 | 0 | 1 | 1 | 0 | 0 |

`jlmedaios-work` 的两条命中如此处置：`deploy/postgres/init` 下的建表迁移落豁免（理由：迁移工具执行，不在运行期写路径）；`src/db/repositories/auditRepo.ts:29` 的 `INSERT INTO audit.audit_log` **不豁免**，登记为可见台账 —— 该仓没有主仓这套守卫模块，需由该仓自己的门禁补闸，**跨仓不能靠豁免放过**。

用例 `tests/unit/auditWriteCoverageExternal.test.ts`（9 例）除三根正向外，含四条反证：植入未登记写即红、扫面不足即红、根缺失无理由即红、台账过期即红；r70 的 5 例主仓用例仍全过（规则未动）。

## 5. 首跑红灯与处置（如实记录）

第一次全量门禁在 `unit-full` 上红了，红的是 `bloodDeep.test.ts` 的"确定性：同参两次结果一致"，全量侧 1 fail（单独复跑 4 次均 16/16 通过 —— 典型"撞毫秒"的假绿）。

根因不是测试飘：`buildDeepBloodMgmt()` 在返回值里 `generatedAt: new Date().toISOString()`，两次调用跨毫秒即不等 —— 一个自称纯函数的聚合器读了时钟。处置按本仓既有先例（`milestoneAggregator`：纯函数不取时、由路由层注入）：聚合器改为可选注入 `generatedAt`（缺省 `'unknown'`），`src/bff/routes/bloodDeep.ts` 单点采样一次并同时注入 system 与信封，**线上响应字段不变**。测试与断言一行未改，也不放宽任何阈值；改完该文件 16/16 稳定通过，全量复跑转绿。

## 6. 门禁实跑

- 命令：`bun run gate:all -- --report=reports\patrol\patrol-20261216-0610-r71-s52-identity-guard-cross-repo-coverage.md`
- 结果口径以文首区块与 `reports/gate-runs/gate-all-20261215-2156.json` 为准（steps / pass / fail / blocked / skipped / 耗时均在区块内，本文不另抄）。
- 全量单测：`files=2288/2288 tests=18320 pass=18320 fail=0 skip=0`，耗时 165.5s（分批汇总读数）。
- 首跑红灯留痕：`reports/patrol/patrol-20261216-0545-r71-s52-identity-guard-cross-repo-coverage.md`（同一轮的 FAIL 区块，未被覆盖），处置见 §5。
- 三批仍如实 `blocked:env`：`java-monolith-it`、`monolith-mvn-test`（本机无 JDK21）、`pg-integration`（SAC 拦 `plpgsql.dll`）。本轮未用 `--skip`，未改阈值、未动 `gateBaseline`。

## 7. 看门狗读数入册

- 基线：`max_seq=3703`（`WATCH_OK`），快照 `reports/gate-runs/audit-watch-20261215-2156.json`（target 已脱敏为 `postgres://***@127.0.0.1:5433/jlmedaios`）。
- 27 个执行步骤逐步读数全部 `3703`（WATCH_OK），无一例外；摘要侧 `baselineSeq=3703`、`finalSeq=3703`、`hits=[]`、`zeroWrite=true`。
- 旁路复核（独立于门禁）：`jlmedaios.audit.events` 仍为 `max_seq=3703 / count=3703`，12-16 当日新增 0 行 —— 与 12-15 23:21 之后的零增长一致。

## 8. 边界与禁令遵守

- 809 行 A/B/C 未动，B 方案未触碰；`jlmedaios` 零 DDL / 零 DML；`jl_s10_it` 未写入（`gate-3` 只读预检）；PG 未停止（仍是门禁绿线前提，postmaster PID 37308 在跑）。
- 追加提交、快进推送，无 `--amend`、无强推；文件一律 UTF-8 无 BOM；未删用例、未改断言、未放宽超时、未动阈值与基线。
- 实验探针未入库；C2 全部走 loopback，`externalRequests=0` 有计数证据。

## 9. 仍待用户拍板（继续不代拍）

① 809 行处置 A/B/C（建议 A）；② 审计库是否与院内主库分离（r70 决策包 A/B 一键序列已备）；③ 数据源与 FHIR 选型；④ PHI 收窄；⑤ `Appointment.start` 是否计入 lookback；⑥ 是否装 JDK21；⑦ SAC 处置。`jlmedaios-work` 那条未接闸审计写路径归哪个仓、哪一轮补闸，也需拍板（主仓守卫不跨仓）。

## 10. 复跑指引（人工取证用）

```powershell
# 身份守卫扫面（docs / scripts / deploy / tests）
& bun run scripts/ci/pgClientTarget.ts --root=docs:docs --root=scripts:scripts --root=deploy:deploy --root=tests:tests
# 跨仓审计写覆盖
& bun run scripts/ci/auditWriteScan.ts --json=<临时路径>
# 门禁（含摘要区块机写与 report-sync 校验）
& bun run gate:all -- --report=<简报路径>
```

## 11. 三端 SHA（实测，非推断）

| 端 | 读法 | SHA |
| --- | --- | --- |
| 本地 `HEAD` | `git rev-parse HEAD` | `c298cd34eecf50d9814901127fdae4cef20b5d54` |
| origin `refs/heads/consult-agent-m86` | `git ls-remote origin` | `c298cd34eecf50d9814901127fdae4cef20b5d54` |
| mirror `refs/heads/consult-agent-m86` | `git ls-remote mirror` | `c298cd34eecf50d9814901127fdae4cef20b5d54` |

三方逐字一致。推送为快进 `4168e61a..c298cd34`（origin=`gitcode.com:weixin_46642356/JLMEDAIOS.git`，mirror=`ssh.github.com:chenweidaben/JLAIharnessos.git`，`heagentos` 未推）。

- r71 主线提交即 `c298cd34`：C1 身份守卫与走线用例、C2 真 socket 端到端、C3 跨仓审计写扫描、`bloodDeep` 确定性修复、两份简报（首跑 FAIL 留痕 + 本轮 PASS）、四份 `reports/gate-runs` 快照。
- 本条 §11 回填为独立追加提交（r70 同口径），因此最终 `HEAD` 是本回填提交；三端实测读数以巡检回复为准。
- 上一轮基线：r70 为 `4168e61a6746570fade629d63db94742c232f501`，本次快进无分叉，未 `--amend`、未强推。