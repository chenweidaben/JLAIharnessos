# 巡检简报 2026-12-01 21:26 轮（门禁回归留证 · 知识中台 File/Api/Crawler/Terminology 接入器 fake 注入专项）

## 概要
本轮长期待机唤醒（自 r14 收口 `a4cfe05e` 约 95 分钟无新提交），起点 HEAD `a4cfe05e`（19:29:58 收口，租户空间 / 术语服务类 / 接入器注册表与 DB 只读守卫 28 例 / 58 expect，4 文件 +355/-5）。先复核现场基线（HEAD、三远端 SHA、工作区改动面、工具链、PG 状态、门禁进程残留），再在仓库内**实跑**本轮全部门禁（后端 tsc、web typecheck、BFF、orchestrator、python pytest、Java 聚合、web 全量 vitest、kp 全目录 bun:test）取真实退出码与计数，未沿用旧基线数值充当本轮结果。

本轮沿 knowledge-platform 未直测的接入器抓取链路继续甄别：`sources/connectors.ts` 中除注册表 / DB 守卫外的 `FileConnector`、`ApiConnector`、`CrawlerConnector`、`TerminologyConnector` 四类实现，文件读取与 HTTP 依赖全部由测试注入 fake，不读本地文件、不发真实请求、不连数据库。本轮新增 1 个 bun:test 测试文件，合计 **13 用例 / 33 expect**。HybridRetriever 三路融合编排仍耦合图谱与术语库夹具，继续挂起；`parseDocument` 多格式分派、`RuleBasedExtractor`、`buildChunks` 等依赖上层夹具的模块维持原状。

## 一、基线与现场
- 起点 HEAD：`a4cfe05e48d742b876271c320d09503c72a1b341`；分支 `consult-agent-m86`；提交前本地 HEAD 与 origin / gitcode / mirror 三远端 `ls-remote refs/heads/consult-agent-m86` 逐字一致（三端 MATCH）。
- tracked 工作区：本轮开始前干净；新增 1 个 bun:test 测试文件（sources/connectorFetchers，见第三节）；其余 untracked 均为约定不入库的探针 / 台账 / 历史简报 / 构建产物（`target/`、`_rep*`、`_probe_*`、`_seed_*`、`schema-backup-*.sql`、本轮 `_rep_*_r15*.txt`、`_probe_vts_r15.ts`、`web/vitest_out_r15.txt` 等）。
- 工具链：Node v22.23.2 / npm 10.9.8 / Bun 1.2.0（`C:\Users\lenovo\.bun\bin\bun.exe`）/ ESLint 9 + typescript-eslint 8.71.2 / Vitest 2.1.9 + jsdom 25.0.1 / JDK 17.0.19.10 hotspot / Maven 3.9.9 / python `.venv` pytest 9.2.0。
- PG16 5432 在监听（count=2）；无 bun / java / mvn / python / pytest 门禁进程残留。

## 二、门禁与回归取证（真实退出码）
| 门禁 / 批次 | 结果 | 退出码 |
|---|---|---:|
| 后端根 `tsc --noEmit`（4096 堆） | 0 error | **0** |
| 前端 web `bun run --cwd web typecheck` | 0 error | **0** |
| BFF 全目录单测 | **545 pass / 0 fail / 1979 expect / 47 文件** | **0** |
| orchestrator 全目录单测 | **262 pass / 0 fail / 793 expect / 27 文件** | **0** |
| services-python pytest 全量（`services-python` 目录） | **28 passed / 1 warning** | **0** |
| Java 聚合 `mvn -f services-java/pom.xml test` | **BUILD SUCCESS**，Reactor 15 项全 SUCCESS；14 个 HIS 子模块 `No tests to run.`（无测试源码，非测试通过）；Failures **0**、`[ERROR]` 计数 **0** | **0** |
| web 全量 vitest（`--maxWorkers=2 --minWorkers=1`） | **182 Test Files / 1466 Tests 全部 passed**，Duration 1184.10s | **0** |
| kp 全目录 bun:test 回归 | **199 pass / 0 fail / 576 expect / 15 文件** | **0** |

- BFF 对账：**545 / 1979 / 47**，与上轮收口持平；本轮未并入 BFF 新用例。
- orchestrator 对账：**262 / 793 / 27** 持平；本轮未并入 orch 新用例。
- python 对账：**28 passed** 持平；残留 1 条为 starlette/httpx 测试客户端 `StarletteDeprecationWarning`，非业务告警。
- Java 取证：本机 JDK17；monolith 独立 parent（java.version=21）不在根聚合内，其 117 个 `@SpringBootTest` 仍待 JDK21 工具链 + PG 可达后复跑，本轮未跑、未伪造通过。
- web 对账：**182 文件 / 1466 测试**通过；本轮新增 bun:test 位于 `tests/unit/knowledge-platform`，不在 web vitest 扫描范围，web 计数与上轮持平；web 侧未新增测试。
- kp 对账：**199 pass / 576 expect / 15 文件**，较上轮 186 pass / 543 expect / 14 文件新增 **13 例 / 33 expect / 1 文件**，即本轮接入器专项。
- 本轮新增 bun:test 串行取证（`bun test <file>`）：
  - `tests/unit/knowledge-platform/sources/connectorFetchers.test.ts`：**13 pass / 0 fail / 33 expect / 1 文件**，退出码 **0**。

## 三、本轮补测：接入器抓取链路 fake 注入专项（sources/connectors.ts）
被测源码：五个接入器构造函数均接收注入依赖（`readFile` / `listFiles` / `fetchImpl` / `sqlRunner`），测试以 fake 覆盖，不触达真实文件系统 / 网络 / 数据库。r14 已测 `ConnectorRegistry` 与 `DatabaseConnector` 只读守卫，本轮不重复。

### 3.1 FileConnector（fake readFile / listFiles）
- 单文件 target 不含 `*` 时不调用 `listFiles`；标题取路径 basename，格式由 `extOf` 扩展名映射（`.txt`→txt、`.md`→md、`.pdf`→pdf），`sourceUrl` 回传原路径，内容透传；glob 目标（含 `*`）走 `listFiles` 列举后逐文件读取。
- 读取异常被包装为 `文件接入失败 <path>: <原始错误信息>`，经 try/catch 捕获后断言 message 片段。
- 新增用例 3 例：单文件不触发列举并正确取标题 / 格式 / 来源；glob 列举多文件按扩展名定格式；读取失败错误包装。

### 3.2 ApiConnector（fake fetchImpl）
- 标题按 `titleOf` 优先级取 `title` → `name` → `drugName` → `diagnosisName`，全无命中回退 `API记录-N`；内容为行对象 `JSON.stringify`，格式固定 `json`；`metadata.dataPath` 经 `dig` 点路径取嵌套数组。
- 分页：`pageSize` 可配，末页返回空数组（或非数组、行数小于 pageSize）即 break；查询参数拼入请求 URL（中文经 `URLSearchParams` 编码，断言先 `decodeURIComponent` 再比对）。
- 非 2xx 响应抛错并携带 HTTP 状态码。
- 新增用例 6 例：name / drugName 标题回退与行 JSON；dataPath 嵌套取值；无标题字段序号回退；分页末页空数组终止且不重复；查询参数拼装；非 2xx 抛错。
- **夹具陷阱（已规避）**：分页退出条件之一为 `rows.length < pageSize`；若 fake 每页恒返回满 pageSize 且不随页变化，会循环到 1000 次上限造成死循环。夹具第二页返回空数组以触发 break，探针阶段已实测该边界。

### 3.3 CrawlerConnector（fake fetchImpl）
- `<title>` 抽取（trim 后取标题）；`stripHtml` 去除 script / style 块、标签、`&nbsp;` 并压缩空白；文档格式 `html`，`provenance.url` 为当前页 URL。
- `allowedDomains` 后缀匹配，白名单外域名在触达 fetch 前跳过、零产出；`visited` 集合去重；`depth < maxDepth` 时抽取同域 href 并入队限深抓取。
- 新增用例 3 例：标题 / 正文清洗落库；白名单外域名跳过且零调用；限深内抽取子页并入队抓取。

### 3.4 TerminologyConnector（fake readFile）
- 单文档落库，标题取配置 `name`，格式 `json`，标签挂载 `terminology` 与 `metadata.sourceId`（`filter(Boolean)` 过滤空值）。
- 新增用例 1 例：术语包单文档标题 / 格式 / 标签断言。

### 3.5 私有 helper 间接覆盖
`extOf`（扩展名→格式映射，未知→txt）、`dig`（点路径取值）、`titleOf`（多字段标题回退）、`stripHtml`（脚本 / 标签 / 实体 / 空白清洗）未单独导出，本轮经上述接入器用例间接覆盖其分支行为；`sleep` 为定时器包装，按既有口径不纳入纯单测。

## 四、测试覆盖甄别结论
按既有口径扫描 web `src/utils`、`src/knowledge`、`src/services`、`src/pages/builder`、`src/monitoring`、`src/hooks`，BFF 顶层 / agents / utils / view，orchestrator engine / nodes / pack / trigger，python `app/core` 与 `app/api`，`src/core`、`src/resilience`、`src/cache`、`src/medical-tools`、`src/security`、`src/saga`、`src/db`、`src/data-platform`、`src/internet-hospital`、`src/knowledge-platform`，逐一读源码判定。

- **knowledge-platform 本轮闭合**：r11 `util.ts`；r12 两内存索引 / 图谱 / 流水线纯文本工具；r13 版本评分 / 增量去重、diceSimilarity、MemoryStore；r14 TenantManager、TerminologyService 类主体、ConnectorRegistry、DatabaseConnector 只读守卫；本轮 File / Api / Crawler / Terminology 四接入器抓取链路 fake 专项；citation 三件、isolation、lifecycle/knowledgeRegistry 既有测试沿用前轮结论。
- **继续挂起（耦合 IO / 夹具 / 装配）**：`HybridRetriever` 三路召回 + RRF 融合 + rerank 编排，耦合 `KnowledgeGraph` 与术语库注入，分数断言脆弱；`parseDocument` 多格式分派与降级占位、`RuleBasedExtractor`、`buildChunks` 依赖上层夹具；`KnowledgeService` 门面装配、`FileStore.JsonFileStore` 文件 IO；Api/Crawler 的真实限流 sleep、robots 约定与 cookie 会话路径未在本轮 fake 覆盖。
- **其余域**：saga 五分支、db 行值工具、data-platform `qi`、internet-hospital Provider、web 一级目录与 utils、medical-tools / security / orchestrator / python / BFF / core / resilience / cache 覆盖结论沿用前轮——剩余为 DB / WebSocket / 真实供应商 / 台账 / 端到端驱动 / 请求封装 / store 装配 / mock 数据 / 浏览器耦合 SDK / 静态字典与纯透传映射。

## 五、eslint 取证
- 本轮新增测试文件单文件 eslint 复核：**0 error / 0 warning**（`npx eslint <file> --format json`，退出码 0）。
- 测试 async 抛错统一用 try/catch 捕获 + `instanceof Error` 三元收窄 message；未用非空断言、未用 `any`、未用 `await expect(promise).resolves/.rejects`（本仓库类型定义下会触发 `@typescript-eslint/await-thenable` error）。
- 本机全量 `eslint .` 与大目录在小堆内存下退出码 134（堆/原生内存 OOM），本轮未重跑全量；残留位置沿用历史快照明细只读复核，不凭旧快照新增全量计数结论。
- 全量快照基线对照：**1291 errors / 3289 warnings** 持平；`no-explicit-any` 残留 **0**。

## 六、源码改动说明
- 本轮**未改动任何业务源码 / 默认值 / 契约 / 返回形态**；未改动既有测试的断言与等待时长。
- 唯一新增：`tests/unit/knowledge-platform/sources/connectorFetchers.test.ts` 接入器 fake 专项用例。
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
