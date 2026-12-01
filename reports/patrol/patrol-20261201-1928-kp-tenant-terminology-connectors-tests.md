# 巡检简报 2026-12-01 19:28 轮（门禁回归留证 · 知识中台租户空间 / 术语服务类 / 接入器注册表与只读守卫补测）

## 概要
本轮长期待机唤醒（自 r13 收口 `9f4ced65` 约 93 分钟无新提交），起点 HEAD `9f4ced65`（17:30:03 收口，版本评分 / 术语 Dice / 内存 KV 15 例 + graph 夹具类型补全，5 文件 +301/-16）。先复核现场基线（HEAD、三远端 SHA、工作区改动面、工具链、PG 状态、门禁进程残留），再在仓库内**实跑**本轮全部门禁（后端 tsc、web typecheck、BFF、orchestrator、python pytest、Java 聚合、web 全量 vitest）取真实退出码与计数，未沿用旧基线数值充当本轮结果。

本轮沿 knowledge-platform 未直测的纯内存 / 可注入 fake 单元继续甄别：`tenant/TenantManager.ts`（四级空间内存 Map）、`terminology/TerminologyService.ts` 类主体（内存条目装载与标准化 / 映射）、`sources/connectors.ts` 的 `ConnectorRegistry`（内存注册表）与 `DatabaseConnector`（SQL 只读 SELECT 守卫，执行器注入 fake）。本轮新增 2 个 bun:test 文件、在 1 个既有测试文件追加类用例，合计 **28 用例 / 58 expect**。HybridRetriever 三路融合编排仍耦合图谱与术语库夹具，继续挂起；File / Api / Crawler 接入器的分页、队列与 HTML 解析留待注入 fake 后的专项批次。

## 一、基线与现场
- 起点 HEAD：`9f4ced65c65b0d62c73366b738b03a65f036533d`；分支 `consult-agent-m86`；提交前本地 HEAD 与 origin / gitcode / mirror 三远端 `ls-remote refs/heads/consult-agent-m86` 逐字一致（三端 MATCH）。
- tracked 工作区：本轮开始前干净；1 个既有测试文件本轮追加类用例（terminology，见第三节），新增 2 个 bun:test 测试文件（tenant、sources）；其余 untracked 均为约定不入库的探针 / 台账 / 历史简报 / 构建产物（`target/`、`_rep*`、`_probe_*`、`_seed_*`、`schema-backup-*.sql`、本轮 `_rep_*_r14.txt`、`_probe_vts_r14.ts`、`web/vitest_out_r14.txt` 等）。
- 工具链：Node v22.23.2 / npm 10.9.8 / Bun 1.2.0（`C:\Users\lenovo\.bun\bin\bun.exe`）/ ESLint 9 + typescript-eslint 8.71.2 / Vitest 2.1.9 + jsdom 25.0.1 / JDK 17.0.19.10 hotspot / Maven 3.9.9 / python `.venv` pytest 9.2.0。
- PG16 5432 在监听（count=2）；无 bun / java / mvn / python / pytest 门禁进程残留；在跑 node 进程为客户端沙箱运行时、剪映 MCP 与另一独立仓库的 tsc，无本仓库测试命令行特征。

## 二、门禁与回归取证（真实退出码）
| 门禁 / 批次 | 结果 | 退出码 |
|---|---|---:|
| 后端根 `tsc --noEmit`（4096 堆） | 0 error | **0** |
| 前端 web `bun run --cwd web typecheck` | 0 error | **0** |
| BFF 全目录单测 | **545 pass / 0 fail / 1979 expect / 47 文件** | **0** |
| orchestrator 全目录单测 | **262 pass / 0 fail / 793 expect / 27 文件** | **0** |
| services-python pytest 全量（`services-python` 目录） | **28 passed / 1 warning** | **0** |
| Java 聚合 `mvn -f services-java/pom.xml test` | **BUILD SUCCESS**，Reactor 15 项全 SUCCESS；14 个 HIS 子模块 `No tests to run.`（无测试源码，非测试通过）；Failures **0**、`[ERROR]` 计数 **0** | **0** |
| web 全量 vitest（`--maxWorkers=2 --minWorkers=1`） | **182 Test Files / 1466 Tests 全部 passed**，Duration 1334.33s | **0** |
| kp 全目录 bun:test 回归 | **186 pass / 0 fail / 543 expect / 14 文件** | **0** |

- BFF 对账：**545 / 1979 / 47**，与上轮收口持平；本轮未并入 BFF 新用例。
- orchestrator 对账：**262 / 793 / 27** 持平；本轮未并入 orch 新用例。
- python 对账：**28 passed** 持平；残留 1 条为 starlette/httpx 测试客户端 `StarletteDeprecationWarning`，非业务告警。
- Java 取证：本机 JDK17；monolith 独立 parent（java.version=21）不在根聚合内，其 117 个 `@SpringBootTest` 仍待 JDK21 工具链 + PG 可达后复跑，本轮未跑、未伪造通过。
- web 对账：**182 文件 / 1466 测试**通过；本轮新增 bun:test 位于 `tests/unit/knowledge-platform`，不在 web vitest 扫描范围，web 计数与上轮持平；web 侧未新增测试。
- 本轮新增 / 追加 bun:test 串行取证（`bun test <file>`）：
  - `tests/unit/knowledge-platform/tenant/tenantManager.test.ts`：**6 pass / 0 fail / 13 expect / 1 文件**，退出码 **0**；
  - `tests/unit/knowledge-platform/terminology/terminologyService.test.ts`：**15 pass / 0 fail / 27 expect / 1 文件**（dice 5 例保持 + 术语服务类 10 例），退出码 **0**；
  - `tests/unit/knowledge-platform/sources/connectorRegistry.test.ts`：**12 pass / 0 fail / 25 expect / 1 文件**，退出码 **0**。

## 三、本轮补测

### 3.1 多租户空间纯内存模型（tenant/TenantManager.ts）
- 被测源码：四级空间（public / hospital / department / personal）在内存 Map 上登记，`create` 校验父级存在、`ancestorChain` 回溯自身到根链（带回环守卫）、`visibleScopes` 在祖先链前前置公共空间；无 DB、网络、时钟读取（租户 id 由 `shortId` 生成，断言不依赖具体 id）。
- 新增测试 `tests/unit/knowledge-platform/tenant/tenantManager.test.ts`（6 例 / 13 expect）：
  - 构造即内置 public 空间，列表与查询命中；
  - `create` 登记医院空间，按 id 读回、列表递增；
  - 挂载不存在的上级租户抛错；
  - 科室到医院祖先链按自身到父级顺序返回；
  - 可见范围前置 public，public 自身不重复前置；
  - 未知租户祖先链返回空数组。

### 3.2 术语标准化服务类（terminology/TerminologyService.ts）
- 被测源码：`load` 装载内存条目并建名称 / 同义词索引；`standardize` 精确 → 同义词 → 包含 / 相似度三级匹配，支持来源过滤与阈值；`mapCode` 经 `fields.crossMap` 优先、同名跨库回退；`children` 按来源 + 父级编码过滤；`lookup` 按编码（可选来源）命中。全在内存数组 / Map 上操作，不连库、不读文件。
- 在既有 `terminologyService.test.ts` 追加 `TerminologyService` 类用例（10 例 / 20 expect；既有 diceSimilarity 5 例 / 7 expect 保持）：
  - `size` 等于装载条目数；规范名精确命中 confidence 1；同义词命中规范条目；来源过滤后其他来源不参与；无候选 matched false / 置信度 0 / 候选空；
  - `mapCode` crossMap 优先定位目标体系；无 crossMap 按同名回退；无匹配返回 undefined；
  - `children` 按来源与父级过滤；`lookup` 按编码命中并支持来源过滤。
- 断言锁定命中条目编码 / 名称 / 候选结构与过滤边界，不写死模糊相似度绝对分值。

### 3.3 接入器注册表与数据库只读守卫（sources/connectors.ts）
- 被测源码：`ConnectorRegistry` 内存 Map 注册 / 查找，未注册类型抛错；`DatabaseConnector` 注入执行器（`sqlRunner`），在触达执行器前做单条只读 SELECT 白名单守卫，拦截写语句与多语句。执行器由测试注入 fake，不连真实数据库。
- 新增测试 `tests/unit/knowledge-platform/sources/connectorRegistry.test.ts`（12 例 / 25 expect）：
  - **Registry**：未注册类型查找抛错；`register` 后按 kind 查回同一实例；`withDefaults` 预置 file / api / database / crawler / terminology 五类；
  - **DB 守卫**：合法单条 SELECT 放行并经注入执行器取回记录；未注入执行器直接抛错；insert / update / delete / drop / alter / truncate / 分号多语句七类非法语句全部拦截，且执行器零调用。
- File / Api / Crawler 接入器的文件读取、HTTP 分页、域名白名单、限深队列与 HTML 正文抽取留待注入 fake 后的专项批次；本轮不测其真实 IO 路径。

## 四、测试覆盖甄别结论
按既有口径扫描 web `src/utils`、`src/knowledge`、`src/services`、`src/pages/builder`、`src/monitoring`、`src/hooks`，BFF 顶层 / agents / utils / view，orchestrator engine / nodes / pack / trigger，python `app/core` 与 `app/api`，`src/core`、`src/resilience`、`src/cache`、`src/medical-tools`、`src/security`、`src/saga`、`src/db`、`src/data-platform`、`src/internet-hospital`、`src/knowledge-platform`，逐一读源码判定。

- **knowledge-platform 本轮闭合**：r11 `util.ts`；r12 两内存索引 / 图谱 / 流水线纯文本工具；r13 版本评分 / 增量去重、diceSimilarity、MemoryStore；本轮 TenantManager、TerminologyService 类主体、ConnectorRegistry、DatabaseConnector 只读守卫已覆盖；citation 三件、isolation、lifecycle/knowledgeRegistry 既有测试沿用前轮结论。
- **继续挂起（耦合 IO / 夹具 / 装配）**：`HybridRetriever` 三路召回 + RRF 融合 + rerank 编排，耦合 `KnowledgeGraph` 与术语库注入，分数断言脆弱；`FileConnector` / `ApiConnector` / `CrawlerConnector` 的文件读取、分页、队列与 HTML 解析；`parseDocument` 多格式分派与降级占位、`RuleBasedExtractor`、`buildChunks` 依赖上层夹具；`KnowledgeService` 门面装配、`connectors` 私有 helper（extOf / dig / titleOf / stripHtml）、`FileStore.JsonFileStore` 文件 IO。
- **其余域**：saga 五分支、db 行值工具、data-platform `qi`、internet-hospital Provider、web 一级目录与 utils、medical-tools / security / orchestrator / python / BFF / core / resilience / cache 覆盖结论沿用前轮——剩余为 DB / WebSocket / 真实供应商 / 台账 / 端到端驱动 / 请求封装 / store 装配 / mock 数据 / 浏览器耦合 SDK / 静态字典与纯透传映射。

## 五、eslint 取证
- 本轮两个新增测试文件与一个追加测试文件单文件 eslint 复核：最终均 **0 error / 0 warning**（`npx eslint <file> --format json`，退出码 0）。
- connectors 测试首轮检出 2 条 `@typescript-eslint/await-thenable` error（`await expect(...).rejects` 链在本仓库类型定义下不被识别为 Thenable）；按既有 kp 测试口径改为 try/catch 捕获 + `instanceof Error` 三元收窄后归零，未用非空断言、未用 `any`。
- 本机全量 `eslint .` 与大目录在小堆内存下退出码 134（堆/原生内存 OOM），本轮未重跑全量；残留位置沿用历史快照明细只读复核，不凭旧快照新增全量计数结论。
- 全量快照基线对照：**1291 errors / 3289 warnings** 持平；`no-explicit-any` 残留 **0**。

## 六、源码改动说明
- 本轮**未改动任何业务源码 / 默认值 / 契约 / 返回形态**；未改动既有测试的断言与等待时长。
- 唯一对既有测试文件的改动：`tests/unit/knowledge-platform/terminology/terminologyService.test.ts` 追加术语服务类用例并补充夹具 helper；diceSimilarity 原 5 例断言保持不变。
- 未放宽断言、未跳过用例、未伪造通过；全部门禁均在本机实跑并取到真实退出码。

## 七、红线复核
- 未升级 Bun/Node/依赖版本，未切 TS6 试点；未改四套漂移 DDL（256/349/350/369）与 339 选型、role_permissions 事实来源、medical-qc 契约、369 快照回写、350 旧表、限流选项 B。
- `patientBilling.formatMoney` 与 `bill.formatMoney` 重复实现是否抽取共享，属生产重构决策，未获拍板前不擅合并；Switch 文字联动 UX 未获决策前不回退。
- monolith 117 个 `@SpringBootTest` 待 JDK21 工具链 + PG 可达；审计链 seq 1647 待测试库授权与备份——具备条件前不动，未伪造测试通过。
- CI Actions 并行/超时/缓存基线本地取不到，未改并发数/超时/缓存策略结论。
- 未 ALTER/DROP 表、未回填、未改上线契约、未放松生产限流；推送与日志未回显 token / 口令 / 密钥。
- BFF `modelHealthProbe` 定时器 flaky 仅作观察项：本轮未放宽断言、未改等待时长、未改业务源码。

## 八、遗留阻塞与下一步
- **接入器注入 fake 专项**：为 FileConnector（fake readFile/listFiles）、ApiConnector（fake fetch，分页 / dataPath / 标题回退）、CrawlerConnector（fake fetch，域名白名单 / 限深 / stripHtml）补纯内存用例；覆盖 extOf / dig / titleOf / stripHtml 私有 helper 的间接行为。
- **HybridRetriever 编排专项**：待 KnowledgeGraph / 术语库夹具充分后，评估空 graph + 空 termsProvider 注入下的 registerKb / addChunk / removeDocumentChunks / debugStats / 基础检索路径断言，RRF/rerank 分数不写死绝对值。
- **BFF 定时循环 flaky**：`modelHealthProbe` 20ms 间隔 + 短 sleep 用例在并行高负载下存在抖动空间；待专项稳定性批次评估 fake timer 注入 / 等待余量，或在 CI 串行 worker 下运行该批次。
- **测试覆盖**：BFF/orchestrator/core 剩余未直测项经甄别为装配 / DB / WebSocket / 真实供应商 / 台账 / 端到端驱动；web 剩余未测项为请求封装、store 装配、mock 数据、浏览器耦合 SDK、纯静态字典与纯透传映射；大体量入口聚合器集成路径待 DB/网络环境可达后补真实缺口。
- **web Switch 文字联动**：a11y 改造后点说明文字不联动开关，是否恢复交互联动待产品/设计拍板，未获决策前不回退源码改造。
- **eslint 残留**：动态 `import()` 类型注解、type-only 混合块、no-duplicates、newline、import/first 等维持分级；随 simple-import-sort 独立分支或专项安全批次统一处理。
- **全量 eslint OOM**：本机单进程跑全量 SIGABRT，后续可评估分目录聚合或拆进程。
- **外部阻塞维持原状、不伪造通过**：monolith 117 个 `@SpringBootTest`、审计链 seq 1647；待拍板项维持 Bun 升级版本与隔离模型、web TS6 试点 D1–D6、四套 DDL + 339 选型、role_permissions 镜像、medical-qc 契约与权限口径、限流选项 B。
