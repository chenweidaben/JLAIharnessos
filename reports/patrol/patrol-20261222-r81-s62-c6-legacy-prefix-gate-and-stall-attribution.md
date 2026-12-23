# r81 / S62 第 6 批巡检简报：零直连前缀字面量入常驻门禁 + fuzz 剩余停顿归因

日期：2026-12-22（CST）
范围：`D:\jianlan-repos\JLAIharnessos`，分支 `consult-agent-m86`
本批起点：`b07c622b041c2b6c4ac6628ad78edb119c98fedd`（上一批收尾，三端逐字一致，工作区零改动）

## 0. 本批做哪两件、为什么是这两件

上一批如实登记了两处未闭环：一是「零直连历史 `/api/v1` 字面量」只做到 codemod 自带复扫，没接成 `gate:all` 的常驻步骤；二是 R1/R2 落地后六路并发的最长单次事件循环停顿仍达数秒级，只登记未归因。本批只收这两口，不扩范围。

## 1. P0：把「零直连前缀字面量」接成常驻门禁

### 1.1 门禁语义（先定判据，再接流水线）

`scripts/ci/legacyApiPrefixCodemod.ts` 新增 `--gate` 模式（与 `--apply` 互斥，同时给即退出码二，门禁里不许改写源码），判据是三段串联，任一段红即整步红：

1. **自检先行**：`codemodSelfTest()` 用五组内存夹具锁死扫描器本身——走请求层的历史前缀必须命中；改写后复扫必须归零；同文件的 `fetch('/api/v1/…')` 与已规范路径必须零命中；同名但非请求层的导入（`import { get } from 'react'`）必须零命中；默认实例 `request.get('/api/v1/…')` 必须命中。这一段防的是「扫描器坏了但报零违规」。
2. **扫面下限**：`SCAN_FILE_FLOOR = 4000`，扫到的源文件数低于下限直接判红。这一段防的是「没扫到东西」被当成零违规——我实测过用 `--root=web/src/components` 只扫到一百五十六个文件，此时若放行就是把「扫空」当干净。
3. **候选即失败**：候选字面量大于零即退出码一，并列出文件与命中清单。

干净树上实跑：自检通过，扫到四千五百八十二个源文件（其中一千一百七十七个引请求层），候选零、残留零，旁路计数 `fetch` 绝对路径一千七百八十三处、其它绝对路径九处（按设计不动），门禁通过、退出码零。

### 1.2 口径单一来源：全部派生，不在多处硬编码

`scripts/ci/ciWorkflowPolicy.ts` 的 `GATE_STEPS` 追加第**十七**条（`job: unit-test`，`mustPrecede: ['bun run test:unit']`，无 `blockedExitCodes`），注册表注释里写明「十六条 → 十七条、计划三十四 → 三十五」。**没有改任何一处硬编码数字**：`GATE_PIPELINE_STEPS` 由 `GATE_STEPS.map` 派生出 `gate-1..gate-N`，`pipelineStepCounts()` 的 `planned/inReport/gates/blocked/selfReferential` 也是算出来的，`gateSummaryReportCheck` 与简报里的步数同样从这两处取。`GATE_ARG_TEMPLATES` 与 `GATE_STEP_ENVS` 没有被新条目占用（`gate-3` 的测试库 DSN、`gate-16` 的审计链运行态注入口保持原样）。

`.github/workflows/ci.yml` 在审计链门禁 step 之后、`bun run test:unit` 之前插入对应 step，名称与 `run` 行与注册表逐字一致，**不带** `continue-on-error`、不带 `if`、不带 `|| true`——这三点由既有的 `checkCiGateText()` 机检守着。

### 1.3 单测

新增 `tests/unit/legacyApiPrefixGateStep.test.ts`，八例：注册表登记；gate 条数与 planned 同源；流水线第**十七**条 id 派生；`ci.yml` 里该 run 行恰好出现一次且 `checkCiGateText()` 无问题且位于 `test:unit` 之前；自检为绿；判据会红且不越界；`--gate` 在干净树判绿；扫面下限判红；`--gate` 与 `--apply` 互斥退出码二。

`tests/unit/auditChainGateWiring.test.ts` 里原先那条「最后一条就是审计链门禁」的断言因新增第十七条而失效，改为**按 `run` 行定位**该步再断言其 job 与 `mustPrecede`——断言强度不降（仍然断言该步在表内、仍在 `test:unit` 之前），只是不再依赖「它是末尾」这个位置假设。

踩坑记录：自检用例最初用 `import { list }` 构造「会红」的夹具，但扫描器只认登记的请求动词（`get/post/put/patch/del/delete/head/request`），`list` 不算，于是那例恒绿。改为 `get` 并在用例注释里写明该边界——这正是自检要抓的那类假绿。

### 1.4 负向举证（防恒真判据）

只在干净树上跑绿是不够的，必须证明判据会红。临时植入 `web/src/__gate_probe__/negProbe.ts`（`import { get } from '@/services/request'` + `get('/api/v1/neg-probe')`）后跑门禁：退出码一，扫面四千五百八十三个文件、一千一百七十八个引请求层、候选一，命中清单指出该文件一处 `/api/v1/neg-probe`。删除该文件与目录后复跑：退出码零、扫面四千五百八十二、候选零、门禁通过，`git status` 中无 `__gate_probe__` 残留。

三段读数落 `reports/ci/legacy-prefix-gate-negative-20261222.json`（planted / afterRollback / guards 三段，guards 段另含「下限四千」「子目录只扫到一百五十六个文件判红」「互斥退出码二」三例）。

## 2. P1：R1 之后剩余停顿的归因（不是「有数据」，是「可判定」）

### 2.1 方法

新增 `scripts/ci/profileFuzzStallProbe.ts`（自包含，二十毫秒定时器采样事件循环滞后，每轮预热一轮不计入），在**同一进程内**阶梯跑四模式，把「进程创建成本 / 采集逻辑 / 冷启动」三者的贡献拆开：

- `ps-create-1`：一路 `powershell.exe -NoProfile -NonInteractive -Command "exit 0"`；
- `ps-create`：同样的命令六路并发，**没有采集动作**；
- `ps-rss`：六路 `powershell.exe -File …-rss.ps1 <本进程 pid>` 读 `PeakWorkingSet64`，与生产 `readPeakRss` 同形；
- `bff-boot`：两路真 BFF 冷启动，环境与 fuzz 的 `buildChildEnv` 同口径（`DEMO_MODE=1`、`AUDIT_STORE=memory`、`DATABASE_URL` 空、清 PG 回退键与外部端点键、随机空闲端口、FHIR 指向无人监听 loopback），`/health` 就绪后 SIGTERM→等真实退出（宽限一千五百毫秒）→超时才 SIGKILL，用完删临时目录。

BFF 扇出取两路而不敢取六路：本机此刻空闲内存仅约两千五百兆，六个 BFF 必然启动超时，那是资源诱导的假红，读数不能当证据。故 `bff-boot` 的停顿读数是下界——但对「冷启动是否占住主线程」这个定性判断已足够（见 2.3）。

### 2.2 读数（三轮，逐值见 JSON）

| 模式 | 第一轮 停顿/墙钟 | 第二轮 | 第三轮 | 停顿中位 | 墙钟中位 |
| --- | --- | --- | --- | --- | --- |
| 单路进程创建 | 三百三十／二千三百五十七毫秒 | 二百六十九／一千八百二十八毫秒 | 二百七十九／一千六百三十三毫秒 | 二百七十九毫秒 | 一千八百二十八毫秒 |
| 六路进程创建（无采集） | 三千六百七十七／六千七百八十一毫秒 | 二千五百七十七／五千二百八十四毫秒 | 四千三百八十四／六千一百九十五毫秒 | 三千六百七十七毫秒 | 六千一百九十五毫秒 |
| 六路进程创建 + 峰值 RSS 读取 | 三千一百三十／六千九百三十二毫秒 | 五千八百三十九／九千六百六十毫秒 | 四千四百七十二／六千六百九十六毫秒 | 四千四百七十二毫秒 | 六千九百三十二毫秒 |
| 两路真 BFF 冷启动 | 五百零七／一万零九百五十九毫秒 | 四百七十／一万零八百八十三毫秒 | 四百八十四／九千七百一十九毫秒 | 四百八十四毫秒 | 一万零八百八十三毫秒 |

（单元格为「最长单次事件循环停顿／总墙钟」，原始数值见 `reports/ci/fuzz-stall-attribution-20261222.json`。）

### 2.3 归因结论与「R2′ 还要不要做」

- **停顿主因是 powershell 进程创建的突发串行化**，不是采集逻辑。判据是唯一那组「工作量相同、只改并发数」的对照：一条 `exit 0` 阻塞二百七十九毫秒，六条同样的 `exit 0` 阻塞三千六百七十七毫秒，放大约十三倍——线性叠加解释不了这个倍数，串行化才能。
- **采集逻辑只占小头**：`ps-rss` 相对 `ps-create` 的中位差约七百九十五毫秒，且三轮的差额从负五百余毫秒波动到正三千余毫秒，属同一资源竞争下的噪声级变化，不是稳定可削的固定成本。
- **冷启动只解释墙钟、不解释停顿**：墙钟近十秒但主线程只被占四百八十四毫秒，其余是子进程自己的 I/O 与就绪等待。
- 由此判定：**若「R2′」仍指继续改采集实现，不需要做**——收益上限约零点八秒且不改变量级（仍在数秒级停顿区间），而大头根本不在采集代码里。要真削那三点四秒级别，只能落在「不再每例起一个 powershell 进程」这一层（BFF 自报峰值 / Job Object 批量读 / 错峰降并发 / 接受现状），那是取证口径与运维成本的权衡，已登记为待拍板事项，本批不动代码、不动阈值。

完整方法与诚实边界见 `docs/ops/fuzz-r1-r2-stall-attribution-20261222.md`（含「本机只有一台、Linux 上 spawn 结构不同、结论只对本机口径有效」的外推限制）。

### 2.4 本批未重跑 fuzz（如实登记）

本批未改 fuzz 逻辑（`profileBundleFuzz.ts` 的 R1/R2 改造在上一批 `a0734028` 已提交），重跑只会重复同一读数；且本机空闲内存约两千五百兆，六 worker 必因 BFF 启动超时假红。按既定纪律，这类红不算证据，因此**不跑、不写「通过」**。上一批的三 worker 稳跑证据继续有效。

## 3. 过程如实：一次自己造成的红

接完门禁后根 `tsc --noEmit` 一度报四错：两处 `Cannot find name 'FileResult'`（我在编辑 `legacyApiPrefixCodemod.ts` 时把 `interface FileResult` 段替换掉却没补回），两处 `TS5097`（新测试的导入路径带了 `.ts` 后缀）。补回接口、去掉后缀后复跑：根 `tsc` 退出码零；`legacyApiPrefixGateStep` / `legacyApiPrefixCodemod` / `auditChainGateWiring` 三文件二十例全过。记在这里是因为「一度红过」本身就是事实，不该被最终绿掩盖。

## 3bis. 首轮全量门禁判红：唯一红例的定性、修复与复核

### 3bis.1 首轮读数（摘要已入库，红证据也入库）

`reports/gate-runs/gate-all-20261222-1415.json`：整体判 FAIL，耗时一千二百点三秒，唯一失败步骤为 `unit-full`、三个阻塞为环境项、其余为红后 fail-fast 跳过（逐值见该摘要 JSON，本正文不手抄步数）。新接的门禁本身是成的——`gate-1..gate-17` 全绿（含 `gate-17` 历史前缀字面量门禁）、`profile-fuzz-evidence` 与 `lint-baseline` 皆 PASS；被跳过的那批是 `unit-full` 判红后的下游 fail-fast，不是独立故障。

唯一红例：`startProbeLoop - 定时循环 > 重复启动先停旧循环，旧探针不再被调用`（`unit-full` 的第二分片，该分片仅此一例失败；全量逐值见该摘要 JSON）。

### 3bis.2 定性：先取证，不动断言

- 单文件顺序跑十轮：**十轮全绿**（当时空闲内存六百零八兆）。
- 门禁同并发（第二分片整批一百个文件同进程）复跑两轮：**两轮全绿**（一千零二十五通过、零失败）。
- 六进程并发跑同一文件：**六轮里一轮红**，红的正是同一条用例。

失败点与原先设想不同：旧循环冻结那条（`<=2`）没红，红的是「新循环在 `sleep(60)` 里至少 tick 两次」（`>=2`，实测收到一）。即产品语义（重复启动先停旧循环）没坏，坏的是**用例用墙钟推测 tick 次数**——首轮判红时空闲内存只剩两百五十兆，二十毫秒定时器在六十毫秒窗口里被调度拖到只跑一次。结论：flaky 源自测试假设，不源自产品。

「复现不了」也如实写：单文件十轮与同分片两轮都复现不出，只有加并发压测才复现。

### 3bis.3 修复：确定化，不是放宽

`src/bff/agents/modelHealthProbe.ts` 把调度器做成注入面：新增 `ProbeLoopScheduler`（`setInterval` / `clearInterval`）与 `ProbeIntervalHandle`，`startProbeLoop` 多一个**可选**第五参数，缺省仍走全局定时器（生产行为不变），`stopLoop()` 用与创建句柄同源的清除函数，`_resetProbeLoop()` 复位到默认调度器。

`tests/unit/bff/agents/modelHealthProbe.test.ts` 四条循环用例改为手动推进 tick（`makeFakeScheduler()`），断言由区间改为**精确次数**，`sleep` 全部删除：五 tick 后恰为五次、stop 后再 tick 三次仍五次；抛错例两 tick 后恰为两次并断言 `lastError` 含「探针执行异常」与「probe boom」，再一 tick 变三次；过滤例两 tick后 `probedIds` 恰为 `['probe-001','probe-001']` 且不含草稿卡；重启例旧探针冻结在两次、新探针恰为三次，切换后活跃定时器数为 1。

**没有**把 `<=2` 改成 `<=3`、**没有**加 `sleep` 硬等、**没有**加 retry 或 skip、**没有**动阈值与 `gateBaseline`。

### 3bis.4 复核读数

- 单文件顺序十二轮：**十二轮全绿**。
- 六进程并发 × 两批（即修复前六轮一红的那一窗口）：**六加六全绿**。
- 第二分片整批同并发两轮：**两轮皆一千零二十五通过、零失败**。
- 根 `tsc --noEmit`：退出码零。
- 第二轮全量门禁：读数见下方门禁区块（以摘要 JSON 为准，本正文不手抄）。

判据与完整方法另存 `docs/ops/flaky-model-health-probe-loop-20261222.md`。


## 4. 待拍板：只增不擅自决

`docs/ops/pending-decisions-20261222.md` 追加第**十四**项：fuzz 峰值内存采集要不要继续削（R1 之后的 R2′ 方向），给出四备选——维持现状 / BFF 自报峰值 / Job Object 批量读 / 错峰降并发，并写明各自需动的契约面与代价。既有十三项（含第 **十**、**十一**、**十二** 项）全部保持原样、本轮未代为表态。系统状态类一律未动：未装 JDK、未改 SAC、未动系统启动项、未注册 PG 服务。

## 5. 未做 / 未决

- 未重跑 fuzz（理由见 2.4）。
- 未对六路 BFF 冷启动测停顿（资源不成立，见 2.1）。
- 十三项既有待拍板 + 本批第十四项：等用户表态，不代答。
- `blocked:env` 三项（`java-monolith-it`、`monolith-mvn-test`、`pg-integration`）继续如实标注，不计通过。
- 首轮全量门禁判红（`gate-all-20261222-1415.json`）属**真红**，不属资源诱导洗绿——修的是用例的墙钟假设，不是断言强度；第二轮同口径重跑结果见门禁区块。

## 6. 快照纪律

本简报只写已落盘、已跑完的读数：门禁在干净树与植入树各自的退出码与扫面数、单测文件的实际通过例数、探针三轮原始数值、两处 `tsc` 退出码、首轮全量门禁的判红摘要路径与唯一红例的定性复核读数。凡未跑（fuzz 重跑、六路冷启动停顿）、被环境拦（JDK21 / SAC / 内存）、尚未推（提交与推送在门禁之后进行）的，均在上文逐条标明，不写成已完成；三端一致性以推送后独立实测为准，本简报不预先声称已对齐。

<!-- gate-summary:begin -->
摘要：`reports/gate-runs/gate-all-20261223-0530.json`｜HEAD `b07c622b`｜branch `consult-agent-m86`｜dirty=true｜partial=false｜steps=34｜pass=31｜fail=0｜blocked=3｜skipped=0｜总耗时=706.3s｜区间=b07c622b041c2b6c4ac6628ad78edb119c98fedd..b07c622b041c2b6c4ac6628ad78edb119c98fedd｜开始于 2026-12-23T05:30:32.084Z
步数口径：计划=35（含自指 1）｜入表=34｜门禁=17条｜计划内阻塞=3｜恒等式：计划−自指=入表（35−1=34）

| id | 步骤 | 结果 | exit | 耗时(ms) |
| --- | --- | --- | --- | --- |
| typecheck-root | 根 tsc --noEmit | PASS | 0 | 34012 |
| typecheck-web | web tsc --noEmit | PASS | 0 | 63973 |
| gate-1 | 权限旁路扫描（authz 单一出口棘轮） | PASS | 0 | 11489 |
| gate-2 | 画像契约文档同源门禁（生成器 --check，漂移即失败） | PASS | 0 | 932 |
| gate-3 | 测试库预检（对象存在性 + 迁移文件一致性，只读） | PASS | 0 | 795 |
| gate-4 | 权限旁路扫描（Python 侧，与 TS 同源策略） | PASS | 0 | 11103 |
| gate-5 | 数据源切换演练（loopback mock，6 项 PASS 表，任一项 FAIL 即失败） | PASS | 0 | 373 |
| gate-6 | 画像事件条数比对固定夹具（进程内，不连库） | PASS | 0 | 395 |
| gate-7 | 画像契约向后兼容门禁（基线只许加不许破，违者列出路径与新旧值） | PASS | 0 | 352 |
| gate-8 | 画像关键不变量轻量 smoke（14 项断言表，含窗口边界与合成源全链路，任一项 FAIL 即失败） | PASS | 0 | 524 |
| gate-9 | 画像契约产物随生成器同批（提交图机检，缺生成器即失败） | PASS | 0 | 1350 |
| gate-10 | 画像敏感字面扫描（六类禁止字面 + 分类白名单棘轮，违规即失败） | PASS | 0 | 489 |
| gate-11 | 画像切换闸决策层（6 项计划 + 11 场景表，缺证据即失败） | PASS | 0 | 378 |
| gate-12 | 画像切换闸执行器（15 场景表 + fail-closed 零装配不变式） | PASS | 0 | 355 |
| gate-13 | PHI 权限面单一来源审计（端点门禁唯一 + 表↔源码对齐 + 角色映射零 PHI 码） | PASS | 0 | 7437 |
| gate-14 | 环境隔离前置断言（生效 DATABASE_URL 不得指向院内主库，命中即整条流水线失败） | PASS | 0 | 410 |
| gate-15 | PG 客户端身份前置断言（命令缺 -U 或连接串无 userinfo 即失败） | PASS | 0 | 2668 |
| gate-16 | 审计链完整性门禁（基线守卫 + 哈希口径棘轮 + 跨进程连续性判据，库不可用记 blocked:env） | PASS | 0 | 2433 |
| gate-17 | 历史 API 前缀字面量门禁（web/src 零直连 /api/v1，自检 + 扫面下限 + 候选即失败） | PASS | 0 | 5222 |
| profile-fuzz-evidence | 画像 Fuzz 证据门禁（r81 证据自洽 + 零出网零库连 + HEAD 归属，篡改即判红） | PASS | 0 | 3206 |
| lint-baseline | lint 基线（1291 error / 511 文件，只许持平或下降） | PASS | 0 | 188228 |
| unit-full | 根全量单测（run-unit-tests.mjs） | PASS | 0 | 191320 |
| web-vitest-profile | 前端画像域定向测试（页面级 + 组件级） | PASS | 0 | 82393 |
| pytest | Python 单测（services-python；解释器不可用记 blocked:env，不算测试失败） | PASS | 0 | 6137 |
| mvn-compile | Java 编译（services-java，15 模块，JDK17） | PASS | 0 | 18491 |
| monolith-compile | monolith clean compile（JDK17） | PASS | 0 | 42993 |
| monolith-test-compile | monolith test-compile（JDK17） | PASS | 0 | 24253 |
| contract-freeze | 契约冻结（366 行 + 前 177 行指纹 + 基线文件未改） | PASS | 0 | 1562 |
| bench-build | 构建性能断言（3× 基线） | PASS | 0 | 518 |
| bench-concurrency | 并发性能断言（8 配置，3× 基线） | PASS | 0 | 1777 |
| golden | golden 评测门禁（P0 阻断） | PASS | 0 | 722 |
| java-monolith-it | java-monolith-it（集成批次） | blocked:env（本机无 JDK21（monolith 集成批次要求 JDK21 运行时），本轮不跑，不得写成通过） | — | 0 |
| monolith-mvn-test | monolith mvn -B test | blocked:env（同上：无 JDK21） | — | 0 |
| pg-integration | PG 集成三批（anchor-a/b/profile） | blocked:env（Smart App Control 拦 C:/postgres/pgsql/lib/plpgsql.dll，本机不可解；最多一次取证复跑，不盲跑） | — | 0 |

整体：PASS｜阻塞（未跑）：java-monolith-it、monolith-mvn-test、pg-integration
<!-- gate-summary:end -->
