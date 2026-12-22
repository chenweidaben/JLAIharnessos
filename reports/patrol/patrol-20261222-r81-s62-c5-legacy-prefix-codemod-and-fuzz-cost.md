# r81 / S62 第 5 批巡检简报：历史前缀字面量一次性收敛 + fuzz 计费点改造

日期：2026-12-22（CST）
范围：`D:\jianlan-repos\JLAIharnessos`，分支 `consult-agent-m86`
本批起点：`7a60170d6ce88ecf97a4d84de2621bb548a012cc`（上一批收尾，三端一致）

## 0. 纠偏先行

上一版快照提出「优先修 `report-v2` 与 `patient-profile-v3` 的 `/api/v1` 双前缀」——该两页已在 `5fc7b5d9` 修完并有真浏览器证据。本批**未重做**，改为执行真正缺口：把 `report-v2` 系列及其余页面仍写的历史前缀字面量，一次性收敛到 `web/src/api/apiPath.ts` 单一实现。

## 1. P0：一次性 codemod 收敛历史前缀字面量

### 1.1 规模勘察（先量再改）

- `web/src` 中 `/api/v1` 出现总数：两千九百一十五处；其中 `fetch(` 位置的直连绝对路径一千六百九十五处——这些**本来就是对的，按设计不动**。
- 早期用朴素正则只捞到八处方法调用，原因是 `get<Resp>(...)` 的**泛型参数**挡住了匹配；改为按文件识别请求层具名导入后重新统计，才得到真实规模。

### 1.2 工具（新增，含干跑清单）

`scripts/ci/legacyApiPrefixCodemod.ts`：导出 `stripLegacyPrefix` / `collectRequestBindings` / `findLegacyRequestLiterals` / `rewriteLegacyRequestLiterals` 四个纯函数 + CLI（`--apply` / `--json=` / `--root=`，默认 check 模式，有候选即非零退出）。

判据保守到「宁可少改」：
- 只改「该文件确实 import 了请求层具名函数或默认实例」的调用第一实参；
- 只改 `/api/v1` 为**独立段**（其后是 `/`、`?`、`#` 或结束）的字面量；
- `fetch('/api/v1/...')`、`href`、`__tests__` 与 `*.test.*` 一律不动。

过程中修掉一个真 bug：具名导入正则原用惰性 `[\s\S]*?`，会从前一条 `import … from "react"` 一路吞到请求 layer，导致整仓只识别出十二个文件、候选仅五处；改为 `(?<![\w$])import\s+…\{([^{}]*)\}\s+from\s+['"](…)['"]` 后识别一千一百七十七个引请求层文件、候选一千一百六十二处，与 `c0903fe5` 提交信息登记的历史写法规模吻合。该回归已单测锁死（「不被前置的其它 import 语句串味」）。

### 1.3 干跑 → apply → 复扫（三段读数，均已落盘）

| 阶段 | 读数 | 证据文件 |
|---|---|---|
| 干跑 check | 扫四千五百八十二个源文件（其中一千一百七十七个引请求层）｜候选一千一百六十二处｜改写零 | `reports/ci/legacy-prefix-codemod-dryrun-20261222.json` |
| apply | 候选一千一百六十二处｜本轮改写一千一百六十二处｜残留零 | `reports/ci/legacy-prefix-codemod-20261222.json` |
| 复扫 check | 候选零｜残留零 | `reports/ci/legacy-prefix-codemod-postcheck-20261222.json` |

`git diff --shortstat`：一千一百二十七个文件改写、一千一百六十二行增、一千一百六十二行删（一一对应，无其它附带改动）。旁路计数：`fetch` 绝对路径一千七百八十三处（按设计不动）、其它绝对路径九处。

语义等价依据：`get('/api/v1/x')` 经 `normalizeApiPath` 剥成 `/x` 再拼 baseURL `/api/v1` 得 `/api/v1/x`；codemod 后 `get('/x')` 得到同一结果，行为不变；运行时的剥离层继续兜住任何遗漏写法。

### 1.4 编译与定向测试

- `web` 目录 `tsc --noEmit`：零错误。
- 根目录 `tsc --noEmit`：零错误。
- 定向前端测试（`client.normalizeApiPath` / `request.normalizeApiPath` / `legacyPrefixPages.requestPath`）：三文件、十九例全过。
- 生产构建级校验：`vite build` 退出码为零，产物落 `dist/`，构建耗时三分二十秒——这等于把改写过的一千多个模块全量交给 Rollup 过了一遍。

### 1.5 真浏览器回归（不是只跑单测）

dev server 路径本批被判定不可用并**如实登记**：5173 下 `#root` 始终为空、`window.$RefreshReg$` 未定义、`tab.dev.logs()` 恒空；已排除 Service Worker（注册列表为空）、CacheStorage（为空）、模块可达性（`/@react-refresh` 200 且一百一十七千字节级、`/src/main.tsx` 200）、以及 preamble 未注入（内联脚本已在 HTML 里）。遂改走**生产构建 + `vite preview`** 取证。

取证环境：真 BFF（`DEMO_MODE=1`、`AUDIT_STORE=memory`、`DATABASE_URL` 与上游 HIS/EMR/LIS/PACS/LLM/REDIS 全空）监听 8080；preview 继承 `server.proxy` 把 `/api` 透传到 8080；登录走登录页「演示角色 → 管理员」的真实 `POST /api/v1/auth/demo-login`（200）。

| 抽样页 | 页面实际渲染（后端字段值） | BFF 侧命中（状态码 + 耗时） |
|---|---|---|
| `/academic-exchange` | 学术交流 ／ 主办学术会议次数 5 ／ 发表论文数 30 ／ 学术任职人数 20 | `GET /api/v1/academic-exchange 200 3ms`、再一次 200 2ms |
| `/exec-dashboard` | 院长驾驶舱 ／ KPI 总数 8 ／ 达标数 4 ／ 平均达成率 100.4% ／ 科室排名 #1 心内科 绩效 92 | `GET /api/v1/exec-dashboard`、`/kpis`、`/rank` 三条皆 200（6/2/2ms 第二轮同） |
| `/medical-case-graph` | 医案智图 ／ 患者·症状·诊断·检查·药物实体与关系（张\*\*、2型糖尿病、二甲双胍……） | `GET /api/v1/medical-case-graph/nodes`、`/edges` 皆 200（1/2ms 第二轮同） |

三条页面的错误提示元素计数为零。另有**负对照**：登录前同路径被判 `401`（exec-dashboard 三端点各 401），说明页面上的数是鉴权后真取数，不是前端本地兜底。全量读数落 `reports/ci/browser-legacy-codemod-20261222/browser-regression.json`（同目录另有 BFF / preview 日志，`*.log` 按仓规不入库，读数已全部写进本简报与本 JSON）。

未覆盖：未做全站逐页浏览，本轮为三页抽样。

## 2. P1：R1 非阻塞峰值内存采集 + R2 等真实退出

改动仅在 `scripts/ci/profileBundleFuzz.ts`：`readPeakRss` 由 `spawnSync` 改 `spawn` + Promise + 五秒看门狗；`killBff` 由「固定八百毫秒空等 + 后置六十毫秒空等」改为「SIGTERM → 等真实退出（宽限一千五百毫秒）→ 超时才 SIGKILL 并再等一次退出」。判据阈值、四条恒定断言、`nc1Red`/`nc2Red` 反证口径**一律未动**。

改后小样本实跑：`total=12/12 passed=12 failed=0 crashes=0 nc1Red=true nc2Red=true complete=true`——两个反证仍能判红，「每例独立进程 + 真 BFF」不变量没被牺牲。

### 2.1 为什么主证据用探针

本机今日 BFF 冷启动实测落在五点二至六点七秒（上一批是一点六至一点七秒级），整轮墙钟被冷启动噪声主导。此时拿整轮墙钟比改前改后，量到的是环境抖动而非代码收益，故新增 `scripts/ci/profileFuzzCostProbe.ts`：固定一个真 BFF 子进程，同一次探针里「改前实现 / 改后实现」交替各测三遍，只读峰值 RSS 与退出耗时，不写库不出网。连跑三轮（`reports/ci/fuzz-cost-probe-20261222-run{1,2,3}.json`）。

### 2.2 读数（逐值见探针 JSON，本节给区间与对比结论）

- **R1 单次采集**：改前、改后各九个样本逐值见 `reports/ci/fuzz-cost-probe-20261222-run{1,2,3}.json`；两者都落在约一点八至二点九秒区间且互相重叠。单次耗时基本不变（都是 powershell 冷启动成本），符合预期——R1 不是让 powershell 变快。
- **R1 六路并发（关键）**：改前因 `spawnSync` 天然串行，三轮约十二点二 / 十二点九 / 十二点五秒；改后六路并行在飞，三轮约六点八 / 七点一 / 六点二秒。同口径下降约四成半到五成。
- **同时如实登记**：改后六路并发的**最长单次事件循环停顿**仍达三点三至四点四秒，说明 Windows 下进程创建本身有显著阻塞；R1 消除的是「逐例串行叠加」，不是消灭进程创建成本。若要再削需「不再每例起 powershell」，属新的决策点，已并入 P3 文档第 10 项。
- **R2 真实退出**：三轮实测约八十八 / 五十 / 四十九毫秒；改前每例固定空等八百六十毫秒。即每例省下约零点七七至零点八一秒纯空等，且「等进程真的收尸再删临时目录」的从严语义没放松。

### 2.3 抽样整轮（同口径小样本，如实登记）

| 配置 | 结果 | 墙钟 |
|---|---|---|
| 改前 · 三 worker | 12/12 passed，nc1Red/nc2Red=true | 一百一十一点五秒 |
| 改后 · 三 worker | 12/12 passed（另一跑 10 passed / 2 failed） | 一百一十一点六秒 |
| 改后 · 六 worker | 2 passed / 10 failed（`startupFailures` 记九起），nc1Red/nc2Red 仍 true | 一百一十二点二秒 |

（原始样本见 `reports/ci/bench-legacy-20261222/`：`before-w3-l12.json`、`probe-new-w3-l12.json`、`after-w6-l12.json`、`probe-new-w1.json`；未跑完的样本已删除，不留 `complete=false` 的文件冒充证据。）

诚实结论：三 worker 的墙钟**没有可辨识差异**，因为十二例样本里冷启动占绝大部分，秒级收益被噪声盖住——**不把「没测出差异」写成「有提升」**。六 worker 在本机资源上不可行（六个 BFF 约三点四吉字节常驻，而空闲内存常在三千兆上下），九例在启动窗口内未就绪属资源诱导，口径与上一批六 worker 那两例一致：不调阈值、不放宽判据、不洗绿。故 R1/R2 的收口证据用上面的探针读数，不用整轮墙钟。完整方法与读数见 `docs/ops/fuzz-r1-r2-cost-20261222.md`。

## 3. P2：CI 历史深度 + 从严语义单测

- 核查结论：`ci.yml` 里 `actions/checkout@v4` 全部为默认浅克隆（`fetch-depth` 未设，即深度一），仅 `release.yml` 显式设了全历史。而 `unit-test` 作业内的前置门禁要读**提交图**：GATE_STEPS 第九条按 `BASE_SHA..HEAD` 判「契约产物是否随生成器同批」，evidence 门禁的 `classifyHeadGap` 要按 `git log --name-only` 列差值文件。浅克隆下两者都会因历史缺失而失真（前者 fail-closed 直接红，后者退 `unknown` 从严）。
- 处置：给 `unit-test` 作业的检出显式加上 `fetch-depth: 0`，并在 workflow 内写明原因（判据要在 CI 里判代码事实，而不是判克隆深度）。
- 新单测（`tests/unit/profileFuzzEvidenceGate.test.ts` 追加两组）：① `classifyHeadGap(null / undefined / [])` 一律 `unknown` 且 `codePaths` 为空——不许把「没有文件清单」当成「没有代码改动」而静默降级；② 用临时仓真造一次 `--depth 1` 浅克隆，证明 `resolveGapFiles` 拿不到历史时 `files` 为 `null`、`note` 含「不可得」，并据此判 `unknown`；同一夹具在完整仓里必须取到 `['b.txt']`（正向对照，防「一律 unknown」的假绿）。该文件实测二十五例全过。
- 一个操作性坑也记下来：Windows 上 `--depth` 只对 `file://` 传输生效，本地路径直拷会被 git 忽略深度，故单测用 `pathToFileURL` 生成 URL；另因本机进程启动成本高，该例超时放宽到六十秒（断言强度不变）。

## 4. P3：待拍板文档补齐（只写文档，不做变更）

`docs/ops/pending-decisions-20261222.md` 新增三条，每条都写清现状事实、所需输入、影响面、备选路径与「需要您拍板」：

1. **峰值内存判据能否抽样采集**：现状是每例都判 `768MiB`，改后仍全覆盖；实测每例峰值落在 569–598MiB，距阈值约一百七十至二百兆余量。若要再削成本就得抽样，而抽样等于把「每例内存上限」从守恒断言降级为抽样估计，属宽松方向，必须由您表态。
2. **`evidence-only` 降级 INFO 是否接受**：现状是差值区间只动 `reports/**`、`docs/**` 时降级 INFO 放行，动代码仍告警、清单不可得仍从严；上一批实跑已得到「差一个提交、五个文件全在 reports/docs、warnings 为空、exit 0」。若您视之为放宽判据，我撤回改回一律告警。
3. **`profileFailureFromError` 里任意 404 归 `NO_ENTRIES` 是否收窄**：现状 `web/src/api/healthProfile.ts:428` 把任何 404 都展示成「该患者暂无条目」，本轮 P0 的历史症状正是被它带偏过；收窄需要 BFF 侧补一个显式的「无条目」业务码，属契约变更，须您点头。

同时新增第 13 条声明：JDK21（第 8 项）与 SAC 拦 `plpgsql.dll`（第 9 项）本批**未动**——未装 JDK、未改 SAC、未改系统启动项，`blocked:env` 三项继续如实标注不计通过。

## 4bis. 门禁首轮判红：根因、处置与如实登记

首轮 `gate:all` 在 `unit-full` 判红（其余已跑步骤全过），唯一失败例是 `S42-C1 契约产物随生成器同批提交 > G) 非 git 目录 → exit 1（不得静默绿）`，实测收到的是「无法解析范围左端 HEAD~1（浅克隆请先 git fetch --deepen / --unshallow）」而不是「不是 git 仓库」。

- 根因：`%TEMP%` 根目录下残留了一个**空的** `.git`（零对象、零提交、`main` 无任何提交）。这是本批早前调试浅克隆时在临时目录根就地 `git init` 的遗留物；git 会向上发现祖先仓，于是 `mkdtemp` 出来的「非 git 目录」夹具其实位于一个仓内，检查器走了范围解析分支。也就是说：**不是判据错，是宿主环境被我自己的调试残留污染**。
- 处置一：删除该空 `.git`（`count-objects` 为全零，未删除任何 Temp 内文件）。
- 处置二：给该例加 `GIT_CEILING_DIRECTORIES=dirname(root)` 封顶，并加一条「夹具自证不在任何仓内」的前置断言（`rev-parse --is-inside-work-tree` 不得为 `true`）。**断言口径不变**：仍要求 fail-closed `exit 1` 且原因含「不是 git 仓库」；只是不让宿主残留改变夹具性质。
- 复跑该文件：九例全过。
- 未改 `healthProfileContractBaselineSync.ts` 的判定语义、未放宽任何断言、未跳过该例。

## 5. 本批未做 / 未决 / 需您拍板

- 未把「零直连历史字面量」接成常驻门禁步骤：本批只做到 codemod 自带复扫（候选零、残留零）。接门禁要动 `GATE_STEPS` 与流水线步数口径，属跨文件的计数变更，留待下一批单独做，避免与 codemod 大改混在同一提交里。
- 峰值内存是否允许抽样、`evidence-only` 是否接受、404 归因是否收窄：见上文第 4 节，等您拍板，不代答。
- JDK21 与 SAC 两项环境级阻塞：本批不动，口径同上一批。
- 本简报不含提交哈希：本批提交与推送在门禁跑完之后进行，具体 HEAD 以 `git log` 为准；三端一致性由下一轮巡检独立实测核对，本简报不预先声称已对齐。

## 6. 快照纪律

本简报只写已落盘、已跑完的读数：codemod 三段清单、`vite build` 退出码、两处 `tsc` 退出码、定向测试与门禁单测的通过数、三页浏览器回归的 BFF 状态码、探针三轮原始数值、抽样整轮的成与败。凡未跑（例如全量 fuzz 重跑）、未推（提交与推送）、被环境拦（JDK21 / SAC / 六 worker 资源不足）的，均在上文逐条标明，不写成已完成。

<!-- gate-summary:begin -->
摘要：`reports/gate-runs/gate-all-20261222-1315.json`｜HEAD `7a60170d`｜branch `consult-agent-m86`｜dirty=true｜partial=false｜steps=33｜pass=30｜fail=0｜blocked=3｜skipped=0｜总耗时=1424.4s｜区间=7a60170d6ce88ecf97a4d84de2621bb548a012cc..7a60170d6ce88ecf97a4d84de2621bb548a012cc｜开始于 2026-12-22T13:15:19.934Z
步数口径：计划=34（含自指 1）｜入表=33｜门禁=16条｜计划内阻塞=3｜恒等式：计划−自指=入表（34−1=33）

| id | 步骤 | 结果 | exit | 耗时(ms) |
| --- | --- | --- | --- | --- |
| typecheck-root | 根 tsc --noEmit | PASS | 0 | 85668 |
| typecheck-web | web tsc --noEmit | PASS | 0 | 146909 |
| gate-1 | 权限旁路扫描（authz 单一出口棘轮） | PASS | 0 | 28617 |
| gate-2 | 画像契约文档同源门禁（生成器 --check，漂移即失败） | PASS | 0 | 608 |
| gate-3 | 测试库预检（对象存在性 + 迁移文件一致性，只读） | PASS | 0 | 946 |
| gate-4 | 权限旁路扫描（Python 侧，与 TS 同源策略） | PASS | 0 | 31493 |
| gate-5 | 数据源切换演练（loopback mock，6 项 PASS 表，任一项 FAIL 即失败） | PASS | 0 | 579 |
| gate-6 | 画像事件条数比对固定夹具（进程内，不连库） | PASS | 0 | 1105 |
| gate-7 | 画像契约向后兼容门禁（基线只许加不许破，违者列出路径与新旧值） | PASS | 0 | 586 |
| gate-8 | 画像关键不变量轻量 smoke（14 项断言表，含窗口边界与合成源全链路，任一项 FAIL 即失败） | PASS | 0 | 784 |
| gate-9 | 画像契约产物随生成器同批（提交图机检，缺生成器即失败） | PASS | 0 | 2473 |
| gate-10 | 画像敏感字面扫描（六类禁止字面 + 分类白名单棘轮，违规即失败） | PASS | 0 | 657 |
| gate-11 | 画像切换闸决策层（6 项计划 + 11 场景表，缺证据即失败） | PASS | 0 | 562 |
| gate-12 | 画像切换闸执行器（15 场景表 + fail-closed 零装配不变式） | PASS | 0 | 560 |
| gate-13 | PHI 权限面单一来源审计（端点门禁唯一 + 表↔源码对齐 + 角色映射零 PHI 码） | PASS | 0 | 22167 |
| gate-14 | 环境隔离前置断言（生效 DATABASE_URL 不得指向院内主库，命中即整条流水线失败） | PASS | 0 | 658 |
| gate-15 | PG 客户端身份前置断言（命令缺 -U 或连接串无 userinfo 即失败） | PASS | 0 | 8033 |
| gate-16 | 审计链完整性门禁（基线守卫 + 哈希口径棘轮 + 跨进程连续性判据，库不可用记 blocked:env） | PASS | 0 | 4264 |
| profile-fuzz-evidence | 画像 Fuzz 证据门禁（r81 证据自洽 + 零出网零库连 + HEAD 归属，篡改即判红） | PASS | 0 | 1936 |
| lint-baseline | lint 基线（1291 error / 511 文件，只许持平或下降） | PASS | 0 | 314017 |
| unit-full | 根全量单测（run-unit-tests.mjs） | PASS | 0 | 486885 |
| web-vitest-profile | 前端画像域定向测试（页面级 + 组件级） | PASS | 0 | 61030 |
| pytest | Python 单测（services-python；解释器不可用记 blocked:env，不算测试失败） | PASS | 0 | 8201 |
| mvn-compile | Java 编译（services-java，15 模块，JDK17） | PASS | 0 | 43091 |
| monolith-compile | monolith clean compile（JDK17） | PASS | 0 | 105139 |
| monolith-test-compile | monolith test-compile（JDK17） | PASS | 0 | 60008 |
| contract-freeze | 契约冻结（366 行 + 前 177 行指纹 + 基线文件未改） | PASS | 0 | 1189 |
| bench-build | 构建性能断言（3× 基线） | PASS | 0 | 750 |
| bench-concurrency | 并发性能断言（8 配置，3× 基线） | PASS | 0 | 2923 |
| golden | golden 评测门禁（P0 阻断） | PASS | 0 | 2517 |
| java-monolith-it | java-monolith-it（集成批次） | blocked:env（本机无 JDK21（monolith 集成批次要求 JDK21 运行时），本轮不跑，不得写成通过） | — | 0 |
| monolith-mvn-test | monolith mvn -B test | blocked:env（同上：无 JDK21） | — | 0 |
| pg-integration | PG 集成三批（anchor-a/b/profile） | blocked:env（Smart App Control 拦 C:/postgres/pgsql/lib/plpgsql.dll，本机不可解；最多一次取证复跑，不盲跑） | — | 0 |

整体：PASS｜阻塞（未跑）：java-monolith-it、monolith-mvn-test、pg-integration
<!-- gate-summary:end -->
