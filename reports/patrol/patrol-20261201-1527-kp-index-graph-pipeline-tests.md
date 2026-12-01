# 巡检简报 2026-12-01 15:27 轮（门禁回归留证 · 知识中台检索索引 / 图谱 / 流水线纯内存补测）

## 概要
本轮长期待机唤醒（自 r11 收口约 93 分钟无新提交），起点 HEAD `f2b3784f`（13:28:25 收口，kp/util 纯函数 16 例单测，2 文件 +197）。先复核现场基线（HEAD、三远端 SHA、工作区改动面、工具链、PG 状态、门禁进程残留），再在仓库内**实跑**本轮全部门禁（后端 tsc、web typecheck、BFF、orchestrator、python pytest、Java 聚合、web 全量 vitest）取真实退出码与计数，未沿用旧基线数值充当本轮结果。

本轮沿上一轮挂起的 `knowledge-platform/retrieval/hybrid.ts` 方向推进：先补 KeywordIndex / VectorIndex 两个纯内存索引；甄别中进一步发现 `graph/KnowledgeGraph.ts`（内存属性图）与 `processing/pipeline.ts`（纯文本解析 / 清洗 / 切分 / 归一）此前均无单测覆盖，且零 IO、确定性可断言，一并补齐。本轮共新增 3 个 bun:test 文件、28 用例 / 70 expect。HybridRetriever 三路融合编排耦合图谱与术语库夹具、RRF/rerank 分数断言脆弱，继续列入下一轮专项；version / terminology / MemoryStore 纯函数同样留待后续。

## 一、基线与现场
- 起点 HEAD：`f2b3784fb4e6cb31d6d9797a71dcf1b84caf49fe`；分支 `consult-agent-m86`；提交前本地 HEAD 与 origin / gitcode / mirror 三远端 `ls-remote refs/heads/consult-agent-m86` 逐字一致（三端 MATCH）。
- tracked 工作区：本轮开始前干净；新增 3 个 bun:test 测试文件（见第三节）；其余 untracked 均为约定不入库的探针 / 台账 / 历史简报 / 构建产物（`target/`、`_rep*`、`_probe_*`、`_seed_*`、`schema-backup-*.sql`、本轮 `_rep_*_r12.txt/.ps1`、`web/vitest_out_r12.txt` 等）。
- 工具链：Node v22.23.2 / npm 10.9.8 / Bun 1.2.0（`C:\Users\lenovo\.bun\bin\bun.exe`）/ ESLint 9 + typescript-eslint 8.71.2 / Vitest 2.1.9 + jsdom 25.0.1 / JDK 17.0.19.10 hotspot / Maven 3.9.9 / python `.venv` pytest 9.2.0。
- PG16 5432 在监听（count=2）；无 bun / java / mvn / python / pytest 门禁进程残留；在跑 node 进程均为客户端沙箱运行时，无测试命令行特征。

## 二、门禁与回归取证（真实退出码）
| 门禁 / 批次 | 结果 | 退出码 |
|---|---|---:|
| 后端根 `tsc --noEmit`（4096 堆） | 0 error | **0** |
| 前端 web `bun run --cwd web typecheck` | 0 error | **0** |
| BFF 全目录单测 | **545 pass / 0 fail / 1979 expect / 47 文件** | **0** |
| orchestrator 全目录单测 | **262 pass / 0 fail / 793 expect / 27 文件** | **0** |
| services-python pytest 全量（`services-python` 目录） | **28 passed / 1 warning** | **0** |
| Java 聚合 `mvn -f services-java/pom.xml test` | **BUILD SUCCESS**，Reactor 15 项全 SUCCESS；14 个 HIS 子模块 `No tests to run.`（无测试源码，非测试通过）；`[ERROR]` 计数 **0**；Failures **0** | **0** |
| web 全量 vitest（`--maxWorkers=2 --minWorkers=1`） | **182 Test Files / 1466 Tests 全部 passed**，Duration 1387.60s | **0** |

- BFF 对账：**545 / 1979 / 47**，与上轮收口持平；本轮未并入 BFF 新用例。
- orchestrator 对账：**262 / 793 / 27** 持平；本轮未并入 orch 新用例。
- python 对账：**28 passed** 持平；残留 1 条为 starlette/httpx 测试客户端 `StarletteDeprecationWarning`，非业务告警。
- Java 取证：本机 JDK17；monolith 独立 parent（java.version=21）不在根聚合内，其 117 个 `@SpringBootTest` 仍待 JDK21 工具链 + PG 可达后复跑，本轮未跑、未伪造通过。
- web 对账：**182 文件 / 1466 测试**通过；本轮新增 bun:test 位于 `tests/unit/knowledge-platform`，不在 web vitest 扫描范围，web 计数与上轮持平；web 侧未新增测试。
- 本轮新增 bun:test 三文件串行取证（`bun test <file>`）：
  - `tests/unit/knowledge-platform/retrieval/hybrid.test.ts`：**9 pass / 0 fail / 22 expect / 1 文件**，退出码 **0**；
  - `tests/unit/knowledge-platform/graph/knowledgeGraph.test.ts`：**9 pass / 0 fail / 28 expect / 1 文件**，退出码 **0**；
  - `tests/unit/knowledge-platform/processing/pipeline.test.ts`：**10 pass / 0 fail / 20 expect / 1 文件**，退出码 **0**；
  - 三文件文件级 eslint 复核均 **0 error / 0 warning**（hybrid 首次 1 条 import-sort 可修 warning，`--fix` 排序后归零）。

## 三、本轮补测

### 3.1 混合检索纯内存索引（retrieval/hybrid.ts）
- 被测源码：`KeywordIndex`（BM25-lite 关键词索引）与 `VectorIndex`（注入式 Encoder 内存余弦索引）。两索引均在内存 Map / 数组上操作，无 DB、网络、时钟或随机数依赖。
- 新增测试 `tests/unit/knowledge-platform/retrieval/hybrid.test.ts`（9 例）：
  - **KeywordIndex**：空库 size 0、检索空数组；add 后 size 递增；相关查询按 BM25 得分降序；含查询词文档排在无关文档前；topK 截断；查询词未出现时返回空。
  - **VectorIndex**：空库 size 0、检索空数组；add 后 size 递增；相似文本余弦高于无关文本并降序；仅返回正相关命中；topK 截断；重复检索排序稳定。
- 断言只锁定相对排序、空库 / 无命中守卫、截断长度与正相关守卫，不写死 BM25 / 余弦绝对分值；首条命中在多文档同含查询词时由词频决定，topK 用例仅断言归属集合。

### 3.2 医学知识图谱内存属性图（graph/KnowledgeGraph.ts）
- 被测源码：`KnowledgeGraph` 内存邻接表类，实体 upsert 去重合并、关系去重建边、邻居过滤、BFS 多跳扩展、BFS 最短路径、批量导入与类型聚合统计，全程内存操作。
- 新增测试 `tests/unit/knowledge-platform/graph/knowledgeGraph.test.ts`（9 例）：
  - 空图统计实体 / 关系为 0、类型聚合为空；
  - upsertEntity 新增实体，规范名与别名均可 `resolve` 解析，类型计入 `byType`；
  - 同名二次 upsert 合并别名 / 编码 / 属性，不重复建实体；
  - 两端实体存在时建边，缺失端点返回 `undefined`；同源同类型同端点关系去重、权重取较大值；
  - `neighbors` 按关系类型过滤；`expand` 多跳返回邻居、深度与路径，未知名返回空；`shortestPath` 可达返回含两端实体路径，不可达返回空；
  - `importPayload` 批量导入返回实体 / 关系计数并计入统计。
- 实体 id 由 `shortId` 生成（含时钟 / 随机数），断言不依赖具体 id 值，仅依赖解析、数量与结构，确定性可复跑。

### 3.3 加工流水线纯文本工具（processing/pipeline.ts）
- 被测源码：`detectHeadings` / `cleanText` / `chunkText` / `normalizeTerm` 四个纯文本函数，无 IO。
- 新增测试 `tests/unit/knowledge-platform/processing/pipeline.test.ts`（10 例）：
  - **normalizeTerm**：全角括号 / 逗号 / 罗马数字（Ⅱ→II、Ⅲ→III）归一，去首尾与内部空白；普通拉丁中文原样保留；
  - **cleanText**：制表符归一空格、3 行以上空行压缩为 2 行、修剪行尾与首尾空白；空串清洗为空；
  - **detectHeadings**：markdown 标题识别文字 / 层级 / 起始偏移；中文章节与编号标题归到对应层级；
  - **chunkText**：fixed 滑窗首块长度等于块大小；sentence 按句末标点切多块；section 按章节分段携带章节路径；空文本返回单个兜底块。
- 实测数值由探针在本机实采后写入断言，非臆造。

## 四、测试覆盖甄别结论
按既有口径扫描 web `src/utils`、`src/knowledge`、`src/services`、`src/pages/builder`、`src/monitoring`、`src/hooks`，BFF 顶层 / agents / utils / view，orchestrator engine / nodes / pack / trigger，python `app/core` 与 `app/api`，`src/core`、`src/resilience`、`src/cache`、`src/medical-tools`、`src/security`、`src/saga`、`src/db`、`src/data-platform`、`src/internet-hospital`、`src/knowledge-platform`，逐一读源码判定。

- **knowledge-platform 本轮闭合**：`util.ts`（r11）、`retrieval/hybrid.ts` 两索引、`graph/KnowledgeGraph.ts`、`processing/pipeline.ts` 纯文本工具已覆盖；citation / isolation / lifecycle 既有测试沿用前轮结论。
- **下一轮候选（已读源码确认为纯函数 / 内存单元）**：
  - `version/VersionManager.ts`：`scoreTerms`（必填字段完整性 + 重复编码 + 评分）、`diffIncremental`（内容指纹增量去重）为纯函数；
  - `terminology/TerminologyService.ts`：`diceSimilarity`（二元字组 Dice 系数）为纯函数；`TerminologyService` 类的同义词归一 / 交叉映射待评估夹具；
  - `store/FileStore.ts`：`MemoryStore` 为纯内存 KV，可与 `JsonFileStore`（文件 IO）分离测。
- **继续挂起**：`HybridRetriever` 三路召回 + RRF 融合 + rerank 编排，耦合 `KnowledgeGraph` 与术语库注入，分数断言脆弱；`parseDocument` 多格式分派与降级占位、`RuleBasedExtractor`、`buildChunks` 依赖上层夹具与注入依赖；`KnowledgeService` / `connectors` / `FileStore.JsonFileStore` / `TenantManager` / `TerminologyService` / `VersionManager` 类主体为服务装配、文件 / DB / 外部供应商路径。
- **其余域**：saga 五分支、db 行值工具、data-platform `qi`、internet-hospital Provider、web 一级目录与 utils、medical-tools / security / orchestrator / python / BFF / core / resilience / cache 覆盖结论沿用前轮——剩余为 DB / WebSocket / 真实供应商 / 台账 / 端到端驱动 / 请求封装 / store 装配 / mock 数据 / 浏览器耦合 SDK / 静态字典与纯透传映射。

## 五、eslint 取证
- 本轮三个新增测试文件单文件 eslint 复核：均 **0 error / 0 warning**（`npx eslint <file> --format json`，退出码 0）；hybrid 首次检出 1 条 `simple-import-sort/imports` 可自动修复 warning，单文件 `--fix` 排序后归零。
- 本机全量 `eslint .` 与大目录在小堆内存下退出码 134（堆/原生内存 OOM），本轮未重跑全量；残留位置沿用历史快照明细只读复核，不凭旧快照新增全量计数结论。
- 全量快照基线对照：**1291 errors / 3289 warnings** 持平；`no-explicit-any` 残留 **0**。

## 六、源码改动说明
- 本轮**未改动任何业务源码 / 默认值 / 契约 / 返回形态**，也未改动既有测试断言与等待时长；仅新增 3 个纯内存 / 纯文本单测文件并完成门禁实跑与甄别。
- 未放宽断言、未跳过用例、未伪造通过；全部门禁均在本机实跑并取到真实退出码。

## 七、红线复核
- 未升级 Bun/Node/依赖版本，未切 TS6 试点；未改四套漂移 DDL（256/349/350/369）与 339 选型、role_permissions 事实来源、medical-qc 契约、369 快照回写、350 旧表、限流选项 B。
- `patientBilling.formatMoney` 与 `bill.formatMoney` 重复实现是否抽取共享，属生产重构决策，未获拍板前不擅合并；Switch 文字联动 UX 未获决策前不回退。
- monolith 117 个 `@SpringBootTest` 待 JDK21 工具链 + PG 可达；审计链 seq 1647 待测试库授权与备份——具备条件前不动，未伪造测试通过。
- CI Actions 并行/超时/缓存基线本地取不到，未改并发数/超时/缓存策略结论。
- 未 ALTER/DROP 表、未回填、未改上线契约、未放松生产限流；推送与日志未回显 token / 口令 / 密钥。
- BFF `modelHealthProbe` 定时器 flaky 仅作观察项：本轮未放宽断言、未改等待时长、未改业务源码。

## 八、遗留阻塞与下一步
- **下一轮纯函数候选**：`version/VersionManager.ts` 的 `scoreTerms` / `diffIncremental`，`terminology/TerminologyService.ts` 的 `diceSimilarity`，`store/FileStore.ts` 的 `MemoryStore`；补测前先核对 TermEntry 夹具字段与 KVStore 接口形态。
- **HybridRetriever 编排专项**：待 KnowledgeGraph / 术语库夹具充分后，评估空 graph + 空 termsProvider 注入下的 registerKb / addChunk / removeDocumentChunks / debugStats / 基础检索路径断言，RRF/rerank 分数不写死绝对值。
- **BFF 定时循环 flaky**：`modelHealthProbe` 20ms 间隔 + 短 sleep 用例在并行高负载下存在抖动空间；待专项稳定性批次评估 fake timer 注入 / 等待余量，或在 CI 串行 worker 下运行该批次。
- **测试覆盖**：BFF/orchestrator/core 剩余未直测项经甄别为装配 / DB / WebSocket / 真实供应商 / 台账 / 端到端驱动；web 剩余未测项为请求封装、store 装配、mock 数据、浏览器耦合 SDK、纯静态字典与纯透传映射；大体量入口聚合器集成路径待 DB/网络环境可达后补真实缺口。
- **web Switch 文字联动**：a11y 改造后点说明文字不联动开关，是否恢复交互联动待产品/设计拍板，未获决策前不回退源码改造。
- **eslint 残留**：动态 `import()` 类型注解、type-only 混合块、no-duplicates、newline、import/first 等维持分级；随 simple-import-sort 独立分支或专项安全批次统一处理。
- **全量 eslint OOM**：本机单进程跑全量 SIGABRT，后续可评估分目录聚合或拆进程。
- **外部阻塞维持原状、不伪造通过**：monolith 117 个 `@SpringBootTest`、审计链 seq 1647；待拍板项维持 Bun 升级版本与隔离模型、web TS6 试点 D1–D6、四套 DDL + 339 选型、role_permissions 镜像、medical-qc 契约与权限口径、限流选项 B。
