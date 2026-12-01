# 巡检简报 2026-12-01 23:29 轮（门禁回归留证 · 数据质量 checkRule 装配专项 + 配置基线深合并纯函数专项）

## 概要
本轮长期待机唤醒（自 r15 收口 `c305630c` 约 99 分钟无新提交），起点 HEAD `c305630c`（21:28:06 收口，File/Api/Crawler/Terminology 四接入器 fake 注入专项 13 例 / 33 expect，2 文件 +324）。先复核现场基线（HEAD、三远端 SHA、工作区改动面、工具链、PG 状态、门禁进程残留），再在仓库内**实跑**本轮全部门禁（后端 tsc、web typecheck、BFF、orchestrator、python pytest、Java 聚合、web 全量 vitest、kp / data-platform / config bun:test 回归）取真实退出码与计数，未沿用旧基线数值充当本轮结果。

本轮甄别落到两个此前无直测覆盖的零 IO / 可注入纯逻辑面：
- `src/data-platform/dataQuality.ts` 的 `checkRule`：async 规则检测，SQL 标识符转义、六类检测语句装配与参数绑定、行数归一与通过行钳制、失败样本浅拷贝、未知类型拒绝；执行器由测试注入 fake，不连真实数据库。
- `config/index.ts` 的 `loadEnvironmentConfig` / `buildBaseConfig`：环境选择与默认配置深合并（嵌套对象递归合并、未覆盖字段保留默认、不回写默认对象）；只读静态配置文件，不读 `process.env` 覆盖项、不连库、不发请求。

本轮新增 2 个 bun:test 测试文件，合计 **17 用例 / 64 expect**。HybridRetriever 三路融合 / RRF / rerank 编排仍耦合图谱与术语库夹具，继续挂起；其余依赖上层夹具 / DB / 网络 / 门面装配的模块维持原状。

## 一、基线与现场
- 起点 HEAD：`c305630c0377a948b1860ceab61052d55054e10e`；分支 `consult-agent-m86`；提交前本地 HEAD 与 origin / gitcode / mirror 三远端 `ls-remote refs/heads/consult-agent-m86` 逐字一致（三端 MATCH）。
- tracked 工作区：本轮开始前干净（tracked 修改 **0**）；新增 2 个 bun:test 测试文件（见第三节）；其余 untracked 均为约定不入库的探针 / 台账 / 历史简报 / 构建产物（`target/`、`_rep*`、`_probe_*`、`_seed_*`、`schema-backup-*.sql`、本轮 `_rep_*_r16.txt`、`web/vitest_out_r16.txt` 等）。
- 工具链：Node v22.23.2 / npm 10.9.8 / Bun 1.2.0（`C:\Users\lenovo\.bun\bin\bun.exe`）/ ESLint 9 + typescript-eslint 8.71.2 / Vitest 2.1.9 + jsdom 25.0.1 / JDK 17.0.19.10 hotspot / Maven 3.9.9 / python `.venv` pytest 9.2.0。
- PG16 5432 在监听（listen count=2，当前无应用 Established 连接）；无 bun / java / mvn / python / pytest 门禁进程残留（在跑 node 进程为本轮 web vitest worker 与长驻编辑器 / IDE 进程）。

## 二、门禁与回归取证（真实退出码）
| 门禁 / 批次 | 结果 | 退出码 |
|---|---|---:|
| 后端根 `tsc --noEmit`（4096 堆） | 0 error | **0** |
| 前端 web `bun run --cwd web typecheck` | 0 error | **0** |
| BFF 全目录单测 | **545 pass / 0 fail / 1979 expect / 47 文件** | **0** |
| orchestrator 全目录单测 | **262 pass / 0 fail / 793 expect / 27 文件** | **0** |
| services-python pytest 全量（`services-python` 目录） | **28 passed / 1 warning** | **0** |
| Java 聚合 `mvn -f services-java/pom.xml test` | **BUILD SUCCESS**，Reactor 15 项；14 个 HIS 子模块 `No tests`（无测试源码，非测试通过）；`[ERROR]` 计数 **0** | **0** |
| web 全量 vitest（`--maxWorkers=2 --minWorkers=1`） | **182 Test Files / 1466 Tests 全部 passed**，Failures **0**、Errors **0**，Duration 1170.99s | **0** |
| kp 全目录 bun:test 回归 | **199 pass / 0 fail / 576 expect / 15 文件** | **0** |
| data-platform 全目录 bun:test 回归 | **17 pass / 0 fail / 39 expect / 2 文件** | **0** |

- BFF 对账：**545 / 1979 / 47**，与上轮收口持平；本轮未并入 BFF 新用例。
- orchestrator 对账：**262 / 793 / 27** 持平；本轮未并入 orch 新用例。
- python 对账：**28 passed** 持平；残留 1 条为 starlette/httpx 测试客户端 `StarletteDeprecationWarning`，非业务告警。
- Java 取证：本机 JDK17；monolith 独立 parent（java.version=21）不在根聚合内，其 117 个 `@SpringBootTest` 仍待 JDK21 工具链 + PG 可达后复跑，本轮未跑、未伪造通过。
- web 对账：**182 文件 / 1466 测试**通过；本轮新增 bun:test 位于 `tests/unit/data-platform` 与 `tests/unit/config`，不在 web vitest 扫描范围，web 计数与上轮持平；web 侧未新增测试。
- kp 对账：**199 pass / 576 expect / 15 文件**，与 r15 收口持平；本轮未改 kp 源码与既有测试。
- data-platform 对账：**17 pass / 39 expect / 2 文件**；既有 `dataQuality.test.ts`（仅 `qi` 标识符转义）7 例 / 10 expect，本轮新增 `dataQualityCheck.test.ts`（`checkRule`）10 例 / 29 expect。
- 本轮新增 bun:test 串行取证（`bun test <file>`）：
  - `tests/unit/data-platform/dataQualityCheck.test.ts`：**10 pass / 0 fail / 29 expect / 1 文件**，退出码 **0**。
  - `tests/unit/config/configBuild.test.ts`：**7 pass / 0 fail / 35 expect / 1 文件**，退出码 **0**。
- 注：Bun 1.2.0 位置参数 filter 为纯子串包含匹配（无前缀锚定），以 `tests/unit/config` 目录过滤时会一并命中路径含 `config` 子串的根级既有测试；该目录级批次实跑 **12 pass / 0 fail / 44 expect / 2 文件**，退出码 **0**，其中既有根级 config 相关用例沿用前轮结论，本轮新增仅为 `configBuild.test.ts`。

## 三、本轮补测

### 3.1 数据质量检测引擎 `checkRule` 装配与归一专项（src/data-platform/dataQuality.ts）
被测签名：`checkRule(sql: DbExecutor, rule: DqRule): Promise<CheckOutcome>`。测试注入 fake 执行器（`unsafe` 仅捕获 SQL 与参数、按调用次序返回固定 stat 行 / sample 行），不连接真实数据库、不发网络请求；`DbExecutor` 类型来自 `src/db/pool.js`。源码先调 `statSql`、再调 `sampleSql`（两次 `sql.unsafe`），返回 `{ totalRows, passedRows, failedRows, failedSample }`，`passedRows = Math.max(0, totalRows - failedRows)`，`failedSample` 逐行 `{ ...r }` 浅拷贝。

新增 10 例 / 29 expect，覆盖六类检测与归一 / 隔离 / 拒绝分支：

- **not_null**：表 / 列经 `qi` 双引号包裹（`"clinical"."visits"`、`"status" IS NULL`），统计与抽样两条语句定位同一列；无绑定参数；`totalRows=10 / failedRows=3 / passedRows=7`，失败样本回传。
- **unique**：抽样按列分组并 `GROUP BY "status" HAVING count(*) > 1` 去重。
- **valid_values**：允许值集合经 `$1` 参数绑定（`"status" = ANY($1)`，参数 `[allowed]`），不拼进 SQL 文本；统计与抽样两条语句复用同一绑定。
- **valid_regex**：正则经 `$1` 绑定，语句走 `"status"::text !~ $1` 不匹配判定。
- **fk_exists**：引用表 / 引用列同样经 `qi` 限定（`"clinical"."patients" r`、`r."id" = t."status"`），主表以别名 `t` 关联。
- **conditional_not_null**：内置 `condition` 片段进入 WHERE 文本，不绑定参数。
- **行数归一**：`null` / `undefined` / NaN 统计值经 `toNumber` 归一为 0，通过行不为负；失败数超过总数时通过行钳制为 0。
- **样本隔离**：失败样本逐行浅拷贝，返回对象与执行器原始行互不引用（`not.toBe` 且 `toEqual`）。
- **未知类型拒绝**：未识别 `checkType` 在触达执行器前抛 `不支持的检测类型: <type>`，执行器零调用；async 抛错经 try/catch 捕获 + `instanceof Error` 三元收窄 message 断言。

### 3.2 配置基线深合并与环境选择纯函数专项（config/index.ts）
被测导出：`loadEnvironmentConfig(env)`（按 NodeEnv 选择静态环境覆盖）、`buildBaseConfig(env)`（默认配置与环境覆盖深合并）。两者只读 `config/` 下静态配置文件，不读 `process.env` 覆盖项；`development` 覆盖中读取 `LLM_BASE_URL` 的字段不在断言范围内。

新增 7 例 / 35 expect：

- **环境选择**：`development`→日志级别 debug；`test`→HIS 走 `mock://his`；`production`→日志保留 180 天。
- **test 环境深合并**：覆盖项（`logging.level/dir`、`llm.baseUrl/apiKey`、`integration` 四 mock URL）生效；嵌套对象递归合并，未覆盖字段保留默认（`logging.maxSizeBytes/maxFiles/auditRetentionDays`、`llm.model/maxTokens/temperature`、`integration.hisTimeoutMs`），不被整体替换。
- **production 环境**：硬约束覆盖（`logging.maxFiles/auditRetentionDays`、`llm.temperature/timeoutMs`、安全开关）生效，未覆盖基线（`logging.dir`、`llm.model`、`httpPort`）保留默认。
- **development 环境**：调试放宽项（`logging.level=debug`、`llm.temperature=0.3`、`enableDesensitization=false`）生效，未覆盖安全开关 `enablePromptGuard` 保留默认。
- **不可变回写**：合并结果不修改 `defaultConfig` 原对象。

## 四、测试覆盖甄别结论
按既有口径扫描 web `src/utils`、`src/knowledge`、`src/services`、`src/pages/builder`、`src/monitoring`、`src/hooks`，BFF 顶层 / agents / utils / view，orchestrator engine / nodes / pack / trigger，python `app/core` 与 `app/api`，`src/core`、`src/resilience`、`src/cache`、`src/medical-tools`、`src/security`、`src/saga`、`src/db`、`src/data-platform`、`src/internet-hospital`、`src/knowledge-platform`、`config`，逐一读源码判定。

- **data-platform 本轮闭合**：`qi` 标识符转义（既有 `dataQuality.test.ts`）；本轮 `checkRule` 六类语句装配 / 参数绑定 / 行数归一 / 样本隔离 / 未知类型拒绝。`lakehouseEtl.ts` 全程 `withTx` / DB 事务，不纳入纯单测。
- **config 本轮闭合**：环境选择与深合并纯路径；`ConfigManager` 单例耦合 `process.env`、zod 运行期校验与审计通道注入，属门面装配，`diffKeys` / `applyEnvOverrides` 为私有 / 环境耦合，本轮不强造注入夹具。
- **knowledge-platform 沿用前轮结论**：r11 `util.ts`；r12 内存索引 / 图谱 / 流水线纯文本工具；r13 版本评分 / 增量去重、diceSimilarity、MemoryStore；r14 TenantManager、TerminologyService 类主体、ConnectorRegistry、DatabaseConnector 只读守卫；r15 File / Api / Crawler / Terminology 四接入器；citation 三件、isolation、lifecycle/knowledgeRegistry 既有测试沿用。
- **继续挂起（耦合 IO / 夹具 / 装配）**：`HybridRetriever` 三路召回 + RRF 融合 + rerank 编排，耦合 `KnowledgeGraph` 与术语库注入，分数断言脆弱；`parseDocument` 多格式分派与降级占位、`RuleBasedExtractor`、`buildChunks` 依赖上层夹具；`KnowledgeService` 门面装配、`JsonFileStore` 文件 IO；Api/Crawler 真实限流 sleep、robots 约定与 cookie 会话路径未在 fake 覆盖。
- **其余域**：saga 五分支、db 行值工具、internet-hospital Provider、web 一级目录与 utils、medical-tools / security / orchestrator / python / BFF / core / resilience / cache 覆盖结论沿用前轮——剩余为 DB / WebSocket / 真实供应商 / 台账 / 端到端驱动 / 请求封装 / store 装配 / mock 数据 / 浏览器耦合 SDK / 静态字典与纯透传映射。

## 五、eslint 取证
- 本轮两个新增测试文件单文件 eslint 复核：均 **0 error / 0 warning**（`npx eslint <file> --format json`，退出码 0）。
- 测试 async 抛错统一用 try/catch 捕获 + `instanceof Error` 三元收窄 message；未用非空断言、未用 `any`、未用 `await expect(promise).resolves/.rejects`（本仓库类型定义下会触发 `@typescript-eslint/await-thenable` error）；可空执行器类型经 `as unknown as DbExecutor` 收窄。
- 本机全量 `eslint .` 与大目录在小堆内存下退出码 134（堆/原生内存 OOM），本轮未重跑全量；残留位置沿用历史快照明细只读复核，不凭旧快照新增全量计数结论。
- 全量快照基线对照：**1291 errors / 3289 warnings** 持平；`no-explicit-any` 残留 **0**。

## 六、源码改动说明
- 本轮**未改动任何业务源码 / 默认值 / 契约 / 返回形态**；未改动既有测试的断言与等待时长。
- 唯一新增：`tests/unit/data-platform/dataQualityCheck.test.ts` 与 `tests/unit/config/configBuild.test.ts` 两个纯逻辑专项用例文件。
- 未放宽断言、未跳过用例、未伪造通过；全部门禁均在本机实跑并取到真实退出码。

## 七、红线复核
- 未升级 Bun/Node/依赖版本，未切 TS6 试点；未改四套漂移 DDL（256/349/350/369）与 339 选型、role_permissions 事实来源、medical-qc 契约、369 快照回写、350 旧表、限流选项 B。
- `patientBilling.formatMoney` 与 `bill.formatMoney` 重复实现是否抽取共享，属生产重构决策，未获拍板前不擅合并；Switch 文字联动 UX 未获决策前不回退。
- monolith 117 个 `@SpringBootTest` 待 JDK21 工具链 + PG 可达；审计链 seq 1647 待测试库授权与备份——具备条件前不动，未伪造测试通过。
- CI Actions 并行/超时/缓存基线本地取不到，未改并发数/超时/缓存策略结论。
- 未 ALTER/DROP 表、未回填、未改上线契约、未放松生产限流；推送与日志未回显 token / 口令 / 密钥。
- BFF `modelHealthProbe` 定时器 flaky 仅作观察项：本轮未放宽断言、未改等待时长、未改业务源码。

## 八、遗留阻塞与下一步
- **HybridRetriever 编排专项**：待 KnowledgeGraph / 术语库夹具充分后，评估空 graph + 空 termsProvider 注入下的 registerKb / addChunk / removeDocumentChunks / debugStats / 基础检索路径断言，RRF/rerank 分数不写死绝对值。
- **接入器未覆盖路径**：Api/Crawler 真实限流 sleep、robots 约定、cookie 会话；Crawler 多轮队列的跨页相对链接归一与异常页降级；待 fake 夹具可稳定复现后再补。
- **BFF 定时循环 flaky**：`modelHealthProbe` 20ms 间隔 + 短 sleep 用例在并行高负载下存在抖动空间；待专项稳定性批次评估 fake timer 注入 / 等待余量，或在 CI 串行 worker 下运行该批次。
- **测试覆盖**：BFF/orchestrator/core 剩余未直测项经甄别为装配 / DB / WebSocket / 真实供应商 / 台账 / 端到端驱动；web 剩余未测项为请求封装、store 装配、mock 数据、浏览器耦合 SDK、纯静态字典与纯透传映射；大体量入口聚合器集成路径待 DB/网络环境可达后补真实缺口。
- **web Switch 文字联动**：a11y 改造后点说明文字不联动开关，是否恢复交互联动待产品/设计拍板，未获决策前不回退源码改造。
- **eslint 残留**：动态 `import()` 类型注解、type-only 混合块、no-duplicates、newline、import/first 等维持分级；随 simple-import-sort 独立分支或专项安全批次统一处理。
- **全量 eslint OOM**：本机单进程跑全量 SIGABRT，后续可评估分目录聚合或拆进程。
- **外部阻塞维持原状、不伪造通过**：monolith 117 个 `@SpringBootTest`、审计链 seq 1647；待拍板项维持 Bun 升级版本与隔离模型、web TS6 试点 D1–D6、四套 DDL + 339 选型、role_permissions 镜像、medical-qc 契约与权限口径、限流选项 B。
