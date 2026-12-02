# 巡检简报 2026-12-02 11:55 轮（门禁回归留证 · 检索 QueryUnderstanding / ContextBuilder / Reranker 纯打分专项）

## 概要
本轮长期待机唤醒（自 r17 收口 `246b64ad` 约 402 分钟无新提交），起点 HEAD `246b64ad`（03:26:52 收口，VTE 因素抽取白名单/防御解析 + 代办授权范围规范化纯函数专项 15 例 / 40 expect）。先复核现场基线（HEAD、三远端 SHA、工作区改动面、工具链、PG 状态、门禁进程残留），再在仓库内**实跑**本轮全部门禁（后端 tsc、web typecheck、BFF、orchestrator、python pytest、Java 聚合、web 全量 vitest、kp / data-platform / config / vteRisk / medical-tools bun:test 回归）取真实退出码与计数，未沿用旧基线数值充当本轮结果。

本轮甄别落到 `src/knowledge/retrieval` 下三个此前仅有端到端宽松覆盖、缺纯 fixture 直测内部确定性分支的模块：
- `QueryUnderstanding.ts`：同义词标准化追加规范术语、意图分类（关键词命中计分、平票保留先遍历项）、关键词抽取（Set 去重：规范术语/别名/中文 bigram/英文词小写）、分类提示仅在外部过滤器无分类时写入。
- `ContextBuilder.ts`：按 token 预算贪心选取、正文与参考文献拼装、证据等级/可信度标注、截断标记；纯内存、预算可注入。
- `Reranker.ts`：默认权重（相似度 0.6 / 权威 0.2 / 时效 0.2）三分量合成、降序排列、权威 5 分制归一、时效年限分档、经验/过期可信度提示、Cross-encoder 注入替换相似度；`now` 可注入避免时钟依赖；另测导出纯函数 `levelAuthorityWeight`。

本轮新增 3 个 bun:test 测试文件，合计 **28 用例 / 65 expect**。HybridRetriever 三路融合 / RRF / rerank 编排仍耦合图谱与术语库夹具，继续挂起；其余依赖上层夹具 / DB / 网络 / 门面装配的模块维持原状。

## 一、基线与现场
- 起点 HEAD：`246b64ad48b7fb2547b417f073d75c3623e4b0dd`；分支 `consult-agent-m86`；提交前本地 HEAD 与 origin / gitcode / mirror 三远端 `ls-remote refs/heads/consult-agent-m86` 逐字一致（三端 MATCH）。
- tracked 工作区：本轮开始前干净（tracked 修改 **0**）；新增 3 个 bun:test 测试文件（见第三节）；其余 untracked 均为约定不入库的探针 / 台账 / 历史简报 / 构建产物（`target/`、`_rep*`、`_probe_*`、`_seed_*`、`schema-backup-*.sql`、本轮 `_rep_java_r18.txt`、`web/vitest_out_r18.txt` 等）。
- 工具链：Node v22.23.2 / npm 10.9.8 / Bun 1.2.0（`C:\Users\lenovo\.bun\bin\bun.exe`）/ ESLint 9 + typescript-eslint 8.71.2 / Vitest 2.1.9 + jsdom 25.0.1 / JDK 17.0.19.10 hotspot / Maven 3.9.9 / python `.venv` pytest 9.2.0。
- PG16：本轮唤醒时 5432 / 5433 双端口均无监听、无 postgres 进程、无 Windows 服务、无 docker。据历史简报定位真实集群：二进制 `C:\postgres\pgsql\bin\postgres.exe`（PG 16.15），数据目录 `C:\postgres\data2`，端口 5433，库 `jlmedaios`。删除已死 `postmaster.pid`（pid 4288）残留后 `pg_ctl -D C:\postgres\data2 -o '-p 5433 -c listen_addresses=127.0.0.1' start` 拉起；psql 探活 `audit.events=2894`，与历史基线吻合，确认未拉错旧集群（`C:\Users\lenovo\pgsql16\data` 与仓库内 `pgdata` 均非当前服务集群，未误拉）。中途 PG 曾因 autovacuum 崩溃（0x40010004）再次退出，复拉成功并 recovery 完成。
- 磁盘：本轮执行中 C 盘一度爆满（Used 213.63GB / Free 0.00GB），导致 tsc 堆 OOM、web vitest worker EPIPE 中断。清理可重建项后空间恢复：仓库根历史留痕 626 文件 167.3MB、Temp 旧 `TCD*.tmp` 925 个 38.5MB、npm-cache 3075.9MB（目录现 0）、bun install cache 624MB；未触碰用户数据目录与不可重建产物。
- 无 bun / java / mvn / python / pytest 门禁残留进程。

## 二、门禁与回归取证（真实退出码）
| 门禁 / 批次 | 结果 | 退出码 |
|---|---|---:|
| 后端根 `tsc --noEmit`（4096 堆，v22 node 直调） | 0 error | **0** |
| 前端 web `tsc --noEmit`（web 目录） | 0 error | **0** |
| BFF 子串批次 `bun test bff` | **554 pass / 0 fail / 2020 expect / 48 文件** | **0** |
| orchestrator 目录 bun:test | **262 pass / 0 fail / 793 expect / 27 文件** | **0** |
| services-python pytest 全量（`services-python` 目录） | **28 passed / 1 warning** | **0** |
| Java 聚合 `mvn -B test`（services-java） | **BUILD SUCCESS**，Reactor 15 项；14 个 HIS 子模块 `No tests`（无测试源码，非测试通过）；`[ERROR]` 计数 **0**、BUILD FAILURE **0**，Total 16.825s | **0** |
| web 全量 vitest（`--maxWorkers=2 --minWorkers=1`） | **182 Test Files / 1466 Tests 全部 passed**，Failures **0**、Errors **0**，Duration 1452.90s | **0** |
| kp 全目录 bun:test 回归（knowledge-platform） | **199 pass / 0 fail / 576 expect / 15 文件** | **0** |
| data-platform 全目录 bun:test 回归 | **17 pass / 0 fail / 39 expect / 2 文件** | **0** |
| config 目录 bun:test 回归 | **12 pass / 0 fail / 44 expect / 2 文件** | **0** |
| vteRisk 既有单测回归 | **28 pass / 0 fail / 127 expect / 1 文件** | **0** |
| medical-tools 目录 bun:test 回归 | **107 pass / 0 fail / 281 expect / 16 文件** | **0** |
| knowledge 子串批次 `bun test tests/unit/knowledge` | **355 pass / 3 fail / 1186 expect / 34 文件** | **1**（3 fail 为既有 templateCatalog 污染，见第四节） |

- BFF 对账：本轮 **554 / 2020 / 48**，较上轮收口 545 / 1979 / 47 多 9 例 / 41 expect / 1 文件；本轮未并入 BFF 新用例，差异来自 Bun 1.2.0 子串 filter 匹配面，0 fail、退出码 0。
- orchestrator 对账：**262 / 793 / 27** 持平；本轮未并入 orch 新用例。
- python 对账：**28 passed** 持平；残留 1 条为 starlette/httpx 测试客户端 `StarletteDeprecationWarning`，非业务告警。
- Java 取证：本机 JDK17；monolith 独立 parent（java.version=21）不在根聚合内，其 117 个 `@SpringBootTest` 仍待 JDK21 工具链 + PG 可达后复跑，本轮未跑、未伪造通过。
- web 对账：**182 文件 / 1466 测试**全部通过；本轮新增 bun:test 位于 `tests/unit/knowledge`，不在 web vitest 扫描范围，web 计数与上轮持平；web 侧未新增测试。首轮 web vitest 因磁盘满在 `format.test.ts` 处 tinypool worker `write EPIPE`（errno -4047）中断，属资源不足导致的进程管道断裂、非断言失败；空间恢复后重跑取到完整 182 / 1466 计数。
- kp 对账：**199 pass / 576 expect / 15 文件**，与上轮收口持平；本轮未改 kp 源码与既有测试。
- data-platform 对账：**17 pass / 39 expect / 2 文件** 持平；config 目录级批次 **12 / 44 / 2 文件** 持平（Bun 1.2.0 filter 子串匹配混入根级 config 相关既有用例，口径同前轮）；vteRisk **28 / 127 / 1**、medical-tools **107 / 281 / 16** 持平。
- 本轮新增 bun:test 串行取证（`bun test <file>`）：
  - `tests/unit/knowledge/QueryUnderstanding.test.ts`：**13 pass / 0 fail / 26 expect / 1 文件**，退出码 **0**。
  - `tests/unit/knowledge/ContextBuilder.test.ts`：**7 pass / 0 fail / 25 expect / 1 文件**，退出码 **0**。
  - `tests/unit/knowledge/Reranker.test.ts`：**8 pass / 0 fail / 14 expect / 1 文件**，退出码 **0**。

## 三、本轮补测

### 3.1 QueryUnderstanding 术语标准化 / 意图 / 关键词 / 过滤器专项（QueryUnderstanding.ts）
被测签名：`understand(query, baseFilter?)`，返回 `{ intent, keywords, filter }`。纯类、无 I/O；意图 diagnosis / treatment / medication / examination / procedure / management / general。

新增 13 例 / 26 expect：

- **术语标准化**：空白查询兜底空结果、意图 general；别名命中追加规范术语，别名与规范术语均进关键词；规范术语已在原文时不重复追加；原始查询首尾空白裁剪。
- **意图识别**：诊断/鉴别/症状类判 diagnosis；用药/剂量/说明书类判 medication；查房/职责/制度类判 management；无关键词命中归 general。
- **过滤器与关键词**：外部过滤器已有分类时不被意图提示覆盖、其余字段原样透传；外部无分类时分别写入诊断/用药意图的类别提示，外部字段保留；英文词小写去重进关键词；关键词对重复项去重。

### 3.2 ContextBuilder 预算选取与拼装专项（ContextBuilder.ts）
被测签名：`build(results, options?: { tokenBudget? })`，返回 `{ contextText, usedTokens, selected, truncated }`；默认预算 `DEFAULT_CONTEXT_TOKEN_BUDGET=1800`，贪心按 overheadTokens=120、每片 estimateTokens+40 选取。纯内存、预算可注入。

新增 7 例 / 25 expect：

- **空结果兜底**：无检索结果时入选为空、不截断，仍输出参考文献标题。
- **正文与参考文献拼装**：单条结果带引用编号、标题章节正文，参考文献含来源/日期/版本/星级；证据等级与可信度提示进入正文标注；多条结果按输入顺序保留连续引用编号，参考文献逐条对应。
- **token 预算与截断**：预算为 0 时全部不入选并标记截断；`options.tokenBudget` 覆盖构造器默认预算；充足预算下不截断、全部入选。

### 3.3 Reranker 三分量打分 / 排序 / 时效分档 / 可信度提示专项（Reranker.ts）
被测签名：`async rerank(query, candidates, now=new Date())`，返回按 finalScore 降序的 `RerankedCandidate[]`；默认权重 similarity 0.6 / authority 0.2 / timeliness 0.2；`now` 注入避免时钟依赖；另测导出纯函数 `levelAuthorityWeight(level)`。

新增 8 例 / 14 expect：

- **默认权重合成**：相似度 0.8、权威 5/5=1.0、时效 1.0 → finalScore 0.88（0.8×0.6 + 1.0×0.2 + 1.0×0.2），分量落位精确断言。
- **降序排列**：权威/时效相同下高相似度候选居首，chunkId 区分 fresh / stale 两条夹具。
- **权威归一化**：authorityScore 3 → 3/5=0.6，5 → 1.0。
- **时效分档**：近一年 1.0、两年内 0.85、三年内 0.7、超三年 0.4 且 stale。
- **可信度提示**：L5 或 sourceType=experience 标注经验知识；非经验且超三年标注过期，新近知识无提示。
- **Cross-encoder 注入**：注入后以其打分替换相似度，并回传查询与文档；finalScore 按替换后相似度重算。
- **levelAuthorityWeight**：L1/L2=5、L3=4、L4=3、L5=2。

## 四、测试覆盖甄别结论与既有污染观察项
按既有口径扫描 web `src/utils`、`src/knowledge`、`src/services`、`src/pages/builder`、`src/monitoring`、`src/hooks`，BFF 顶层 / agents / utils / view，orchestrator engine / nodes / pack / trigger，python `app/core` 与 `app/api`，`src/core`、`src/resilience`、`src/cache`、`src/medical-tools`、`src/security`、`src/saga`、`src/db`、`src/data-platform`、`src/knowledge-platform`、`src/knowledge`，逐一读源码判定。

- **knowledge/retrieval 本轮补面**：`RetrievalEngine.test.ts` 既有 KB 端到端宽松断言已覆盖 QueryUnderstanding 2 例、Reranker 1 例、ContextBuilder 1 例；本轮三文件为纯 fixture 直测内部确定性分支（意图计分平票、关键词去重、预算贪心截断、三分量合成、时效分档、crossEncoder 注入），互补不冲突。
- **knowledge-platform 沿用前轮结论**：r11–r17 已闭合 util / 内存索引 / 图谱 / 流水线 / 版本评分 / 增量去重 / MemoryStore / TenantManager / TerminologyService / ConnectorRegistry / DB 只读守卫 / 四接入器 / checkRule / config 深合并；citation 三件、isolation、lifecycle/knowledgeRegistry 既有测试沿用。
- **既有污染观察项（本轮未改源码与断言）**：`web/tests/unit/knowledge/templateCatalog.test.ts` 在 Bun 1.2.0 `knowledge` 子串批次内 3 例稳定失败：
  1. 模板 `templateId` 期望旧 `GENERAL_OUTPATIENT` / `SPECIALTY_CARDIOLOGY_INPATIENT` / `SPECIALTY_GENERAL_SURGERY_INPATIENT` / `AI_GENERAL_OUTPATIENT` / `AI_SPECIALTY_INPATIENT`，源码实际为 `OUTPATIENT_LITE` / `CARDIOLOGY_INPATIENT` / `GENERAL_SURGERY_INPATIENT` / `ICU_INPATIENT` / `AI_GENERATED`；
  2. 两次调用返回非独立拷贝（`fields` 为模块级共享常量数组引用）；
  3. 外部篡改返回结果后二次读取仍被污染。
  该文件在 web vitest 全量口径下 5 tests 通过；排除法（临时移走本轮两新文件后失败依旧）证明与本轮新增无关。属源码模板目录与既有测试断言漂移、且 `fields` 共享引用未深拷贝的待专项问题，本轮按红线未改其源码与断言，登记待专项处理。
- **继续挂起（耦合 IO / 夹具 / 装配）**：`HybridRetriever` 三路召回 + RRF 融合 + rerank 编排，耦合 `KnowledgeGraph` 与术语库注入，分数断言脆弱；`parseDocument` 多格式分派与降级占位、`RuleBasedExtractor`、`buildChunks` 依赖上层夹具；`KnowledgeService` 门面装配、`JsonFileStore` 文件 IO；Api/Crawler 真实限流 sleep、robots 约定与 cookie 会话路径未在 fake 覆盖。
- **其余域**：saga 五分支、db 行值工具、data-platform `qi` / `checkRule`、internet-hospital Provider、web 一级目录与 utils、medical-tools 其余评分 / 聚合、security / orchestrator / python / BFF / core / resilience / cache 覆盖结论沿用前轮——剩余为 DB / WebSocket / 真实供应商 / 台账 / 端到端驱动 / 请求封装 / store 装配 / mock 数据 / 浏览器耦合 SDK / 静态字典与纯透传映射。

## 五、eslint 取证
- 本轮三个新增测试文件单文件 eslint 复核：均 **0 error / 0 warning**（v22 node 直调 `eslint <file> --format json`，退出码 0）。
- `Reranker.test.ts` 初始 2 条 `@typescript-eslint/array-type` error（`Array<T>` 改 `T[]`）+ 1 条 `simple-import-sort/imports` warning，经单文件 `eslint --fix` 后归零；`QueryUnderstanding.test.ts`、`ContextBuilder.test.ts` 初始即 0/0。
- 测试 async 抛错统一用 try/catch 捕获 + `instanceof Error` 三元收窄 message；未用非空断言、未用 `any`、未用 `await expect(promise).resolves/.rejects`（本仓库类型定义下会触发 `@typescript-eslint/await-thenable` error）；可空类型经 `as unknown as` 或 instanceof 收窄；数组标注 `T[]`；可空联合不做 `String(input)` 默认字符串化。
- 类型修正说明：`QueryUnderstanding.test.ts` 一处外部过滤器占位源类型写为 `'manual'`，不属 `SourceType` 联合，根 tsc 报 TS2322 / TS2769；改为合法 `'hospital_policy'`（制度手册类，语义贴近原占位），断言同步更新——属类型合法性修正，非放宽断言。
- 本机全量 `eslint .` 与大目录在小堆内存下退出码 134（堆/原生内存 OOM），本轮未重跑全量；残留位置沿用历史快照明细只读复核，不凭旧快照新增全量计数结论。
- 全量快照基线对照：**1291 errors / 3289 warnings** 持平；`no-explicit-any` 残留 **0**。

## 六、源码改动说明
- 本轮**未改动任何业务源码 / 默认值 / 契约 / 返回形态**；未改动既有测试的断言与等待时长。
- 唯一改动测试侧：`QueryUnderstanding.test.ts` 一处非法 SourceType 字面量修正（`'manual'` → `'hospital_policy'`）；新增 `QueryUnderstanding.test.ts`、`ContextBuilder.test.ts`、`Reranker.test.ts` 三个纯逻辑专项用例文件。
- 未放宽断言、未跳过用例、未伪造通过；全部门禁均在本机实跑并取到真实退出码。

## 七、红线复核
- 未升级 Bun/Node/依赖版本，未切 TS6 试点；未改四套漂移 DDL（256/349/350/369）与 339 选型、role_permissions 事实来源、medical-qc 契约、369 快照回写、350 旧表、限流选项 B。
- `patientBilling.formatMoney` 与 `bill.formatMoney` 重复实现是否抽取共享，属生产重构决策，未获拍板前不擅合并；Switch 文字联动 UX 未获决策前不回退。
- monolith 117 个 `@SpringBootTest` 待 JDK21 工具链 + PG 可达；审计链 seq 1647 待测试库授权与备份——具备条件前不动，未伪造测试通过。
- CI Actions 并行/超时/缓存基线本地取不到，未改并发数/超时/缓存策略结论。
- 未 ALTER/DROP 表、未回填、未改上线契约、未放松生产限流；推送与日志未回显 token / 口令 / 密钥。
- BFF `modelHealthProbe` 定时器 flaky 仅作观察项：本轮未放宽断言、未改等待时长、未改业务源码。

## 八、遗留阻塞与下一步
- **既有 templateCatalog 漂移专项**：源码模板目录 id 已换代（OUTPATIENT_LITE / CARDIOLOGY_INPATIENT / GENERAL_SURGERY_INPATIENT / ICU_INPATIENT / AI_GENERATED），既有测试断言仍为旧 id；`fields` 模块级共享引用未深拷贝。待专项对齐模板契约与深拷贝口径后再改测试或源码，本轮不擅动。
- **HybridRetriever 编排专项**：待 KnowledgeGraph / 术语库夹具充分后，评估空 graph + 空 termsProvider 注入下的 registerKb / addChunk / removeDocumentChunks / debugStats / 基础检索路径断言，RRF/rerank 分数不写死绝对值。
- **接入器未覆盖路径**：Api/Crawler 真实限流 sleep、robots 约定、cookie 会话；Crawler 多轮队列的跨页相对链接归一与异常页降级；待 fake 夹具可稳定复现后再补。
- **BFF 定时循环 flaky**：`modelHealthProbe` 20ms 间隔 + 短 sleep 用例在并行高负载下存在抖动空间；待专项稳定性批次评估 fake timer 注入 / 等待余量，或在 CI 串行 worker 下运行该批次。
- **磁盘与环境**：本轮 C 盘爆满曾导致门禁中断；后续低峰前优先确认可用空间，避免缓存 / 构建产物再次占满。
- **测试覆盖**：BFF/orchestrator/core 剩余未直测项经甄别为装配 / DB / WebSocket / 真实供应商 / 台账 / 端到端驱动；web 剩余未测项为请求封装、store 装配、mock 数据、浏览器耦合 SDK、纯静态字典与纯透传映射；大体量入口聚合器集成路径待 DB/网络环境可达后补真实缺口。
- **web Switch 文字联动**：a11y 改造后点说明文字不联动开关，是否恢复交互联动待产品/设计拍板，未获决策前不回退源码改造。
- **eslint 残留**：动态 `import()` 类型注解、type-only 混合块、no-duplicates、newline、import/first 等维持分级；随 simple-import-sort 独立分支或专项安全批次统一处理。
- **全量 eslint OOM**：本机单进程跑全量 SIGABRT，后续可评估分目录聚合或拆进程。
- **外部阻塞维持原状、不伪造通过**：monolith 117 个 `@SpringBootTest`、审计链 seq 1647；待拍板项维持 Bun 升级版本与隔离模型、web TS6 试点 D1–D6、四套 DDL + 339 选型、role_permissions 镜像、medical-qc 契约与权限口径、限流选项 B。
