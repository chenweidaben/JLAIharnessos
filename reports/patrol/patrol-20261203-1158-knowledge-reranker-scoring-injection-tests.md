# 巡检简报 2026-12-03 11:58 轮（门禁回归留证 · Reranker 纯打分 / 可注入性边界补测）

## 概要
本轮长期待机唤醒（自 r18 收口 `6058a330` 约 24 小时无新提交），起点 HEAD `6058a330`（r18 收口，检索 QueryUnderstanding / ContextBuilder / Reranker 纯打分专项 28 例 / 65 expect）。先复核现场基线（HEAD、三远端 SHA、工作区改动面、工具链、PG 状态、门禁进程残留、磁盘），再在仓库内**实跑**本轮全部门禁（后端 tsc、web typecheck、BFF、orchestrator、python pytest、Java 聚合、web 全量 vitest、kp / data-platform / config / vteRisk / medical-tools bun:test 回归、knowledge 子串批次）取真实退出码与计数，未沿用旧基线数值充当本轮结果。

本轮甄别聚焦 `src/knowledge/retrieval/Reranker.ts` 既有 8 例未覆盖的纯内存确定性分支，向既有 `tests/unit/knowledge/Reranker.test.ts` 追加 **4 例 / 4 expect**：自定义权重注入覆盖默认值、非法发布日期兜底、空候选返回空数组、经验知识即使过期也标注经验文案（经验优先于过期，不降级为过期文案）。补后单文件 **12 pass / 0 fail / 18 expect / 1 文件**，eslint **0 error / 0 warning**。

web 全量 vitest 本轮重跑取证：**182 Test Files / 1466 Tests 全部 passed**，Failures 0、Errors 0，Duration 1362.65s，退出码 0；r18 曾因磁盘满在 tinypool worker `write EPIPE` 中断，本轮磁盘清理后未再复现。HybridRetriever 三路融合 / RRF / rerank 编排仍耦合图谱与术语库夹具，继续挂起；其余依赖上层夹具 / DB / 网络 / 门面装配的模块维持原状。

## 一、基线与现场
- 起点 HEAD：`6058a3302795a6e74992018bc6ff20eac5bf6273`；分支 `consult-agent-m86`；提交前本地 HEAD 与 origin / gitcode / mirror 三远端 `ls-remote refs/heads/consult-agent-m86` 逐字一致（三端 MATCH）。
- tracked 工作区：本轮开始前 tracked 修改 **1**（即本轮改动的 `tests/unit/knowledge/Reranker.test.ts`）；其余 untracked **80** 项均为约定不入库的探针 / 台账 / 历史简报 / 构建产物（`target/`、`_rep*`、`_probe_*`、`_seed_*`、`schema-backup-*.sql`、本轮 `_rep_web_r19.txt` 等）。
- 工具链：Node v22.23.2 / npm 10.9.8 / Bun 1.2.0（`C:\Users\lenovo\.bun\bin\bun.exe`）/ ESLint 9 + typescript-eslint 8.71.2 / Vitest 2.1.9 + jsdom 25.0.1 / JDK 17.0.19.10 hotspot / Maven 3.9.9 / python `.venv` pytest 9.2.0。
- PG16：本轮唤醒时 5433 无监听、无 postgres 进程。据历史简报定位真实集群：二进制 `C:\postgres\pgsql\bin\postgres.exe`，数据目录 `C:\postgres\data2`，端口 5433，库 `jlmedaios`；删除已死 `postmaster.pid` 残留后 `pg_ctl -D C:\postgres\data2 -o '-p 5433 -c listen_addresses=127.0.0.1' start` 拉起；6 进程、5433 监听，recovery 完成，psql 探活 `audit.events=2894`，与历史基线吻合，确认未拉错旧集群（`C:\Users\lenovo\pgsql16\data` 与仓库内 `pgdata` 均非当前服务集群，未误拉）。
- 磁盘：本轮复核时 C 盘再度趋满（Used 213.52GB / Free **0.22GB**），存在复现 tsc OOM、web vitest worker EPIPE 的风险。清理可重建 / 残留项后空间恢复至 Free **2.47GB**：Temp 下 workbuddy-update 解压残留两个目录、vscode-stable-user-x64 安装包、旧 Diagnostics 日志、全部旧 `pip-*` 安装临时目录与搜狗更新包残留；未触碰用户数据目录与不可重建产物。
- 无 bun / java / mvn / python / pytest 门禁残留进程（本机 15 个 node 进程为桌面 / IDE 后台，未擅杀）。

## 二、门禁与回归取证（真实退出码）
| 门禁 / 批次 | 结果 | 退出码 |
|---|---|---:|
| 后端根 `tsc --noEmit`（4096 堆，v22 node 直调） | 0 error | **0** |
| 前端 web `tsc --noEmit`（web 目录） | 0 error | **0** |
| BFF 子串批次 `bun test bff` | **554 pass / 0 fail / 2020 expect / 48 文件** | **0** |
| orchestrator 目录 bun:test | **262 pass / 0 fail / 793 expect / 27 文件** | **0** |
| services-python pytest 全量（`services-python` 目录） | **28 passed / 1 warning** | **0** |
| Java 聚合 `mvn -B test`（services-java） | **BUILD SUCCESS**；14 个 HIS 子模块 `No tests`（无测试源码，非测试通过）；`[ERROR]` 计数 **0**、BUILD FAILURE **0**，Total 20.366s | **0** |
| web 全量 vitest（`--maxWorkers=2 --minWorkers=1`） | **182 Test Files / 1466 Tests 全部 passed**，Failures **0**、Errors **0**，Duration 1362.65s | **0** |
| kp 全目录 bun:test 回归（knowledge-platform） | **199 pass / 0 fail / 576 expect / 15 文件** | **0** |
| data-platform 全目录 bun:test 回归 | **17 pass / 0 fail / 39 expect / 2 文件** | **0** |
| config 目录 bun:test 回归 | **12 pass / 0 fail / 44 expect / 2 文件** | **0** |
| vteRisk 既有单测回归 | **28 pass / 0 fail / 127 expect / 1 文件** | **0** |
| medical-tools 目录 bun:test 回归 | **107 pass / 0 fail / 281 expect / 16 文件** | **0** |
| knowledge 子串批次 `bun test tests/unit/knowledge` | **359 pass / 3 fail / 1190 expect / 362 tests / 34 文件** | **1**（3 fail 为既有 templateCatalog 污染，见第四节） |
| Reranker 单文件串行取证 `bun test tests/unit/knowledge/Reranker.test.ts` | **12 pass / 0 fail / 18 expect / 1 文件** | **0** |

- BFF 对账：**554 / 2020 / 48**，与上轮收口持平；本轮未并入 BFF 新用例，0 fail、退出码 0。
- orchestrator 对账：**262 / 793 / 27** 持平；本轮未并入 orch 新用例。
- python 对账：**28 passed** 持平；残留 1 条为 starlette/httpx 测试客户端 `StarletteDeprecationWarning`，非业务告警。
- Java 取证：本机 JDK17；monolith 独立 parent（java.version=21）不在根聚合内，其 117 个 `@SpringBootTest` 仍待 JDK21 工具链 + PG 可达后复跑，本轮未跑、未伪造通过。
- web 对账：**182 文件 / 1466 测试**全部通过，与上轮收口持平；本轮新增 bun:test 位于 `tests/unit/knowledge`，不在 web vitest 扫描范围，web 侧未新增测试。磁盘清理后本轮 web vitest 一次跑通，未再出现 r18 的 tinypool worker `write EPIPE`（errno -4047）管道断裂。
- kp 对账：**199 pass / 576 expect / 15 文件**持平；data-platform **17 / 39 / 2** 持平；config **12 / 44 / 2** 持平；vteRisk **28 / 127 / 1**、medical-tools **107 / 281 / 16** 持平。
- knowledge 批次对账：上轮收口 **355 pass / 3 fail / 1186 expect / 34 文件**，本轮 **359 pass / 3 fail / 1190 expect / 34 文件**，多 **4 例 / 4 expect**，恰为 Reranker 单文件本轮追加的 4 例；3 例失败仍为既有 templateCatalog 污染观察项，与本轮新增无关。

## 三、本轮补测

### 3.1 Reranker 权重注入 / 日期兜底 / 空候选 / 经验优先边界专项（Reranker.ts）
被测签名：`async rerank(query, candidates, now=new Date())`，返回按 finalScore 降序的 `RerankedCandidate[]`；构造器 `new Reranker(options?: { weights?: Partial<RerankWeights>, crossEncoder? })`；默认权重 similarity 0.6 / authority 0.2 / timeliness 0.2；`now` 注入避免时钟依赖。纯类、无 I/O。

在既有 8 例基础上追加 **4 例 / 4 expect**：

- **自定义权重注入覆盖默认值**：注入 `weights: { similarity: 1, authority: 0, timeliness: 0 }`，权威 / 时效权重归零，finalScore 即相似度 0.8，验证权重可注入并按新权重合成。
- **非法发布日期兜底**：`publishDate: 'not-a-date'` 解析为 NaN 时，时效分量兜底 0.5、不置 stale、不产生过期提示文案。
- **空候选兜底**：空候选列表返回空数组，不抛错。
- **经验优先于过期**：L5 且发布日期超三年的候选，caution 标注经验知识文案，不降级为过期文案（经验提示优先于过期判定）。

> 说明：`authorityScore` 类型必填（`AuthorityStar` 1–5），源码 `?? 1` 缺省兜底属类型不可达的防御分支，按口径不强测。

## 四、测试覆盖甄别结论与既有污染观察项
按既有口径扫描 web `src/utils`、`src/knowledge`、`src/services`、`src/pages/builder`、`src/monitoring`、`src/hooks`，BFF 顶层 / agents / utils / view，orchestrator engine / nodes / pack / trigger，python `app/core` 与 `app/api`，`src/core`、`src/resilience`、`src/cache`、`src/medical-tools`、`src/security`、`src/saga`、`src/db`、`src/data-platform`、`src/knowledge-platform`、`src/knowledge`，逐一读源码判定。

- **knowledge/retrieval 本轮补面**：Reranker 既有 8 例覆盖默认权重合成、降序、权威归一、时效分档、经验 / 过期提示、crossEncoder 注入、`levelAuthorityWeight`；本轮 4 例补齐权重注入、非法日期兜底、空候选、经验优先过期等确定性边界分支，互补不冲突。
- **knowledge/qc 既有覆盖复核**：`intrinsicQc`、`intrinsicReasoning`、`configurableQcRules`、`nlpExtraction` 四个纯规则 / 纯文本模块均已有根级既有测试直测，本轮不重复补。
- **knowledge/cds 既有覆盖复核**：`RuleEvaluator` 纯无状态规则求值器已有 `tests/unit/cds/RuleEvaluator.test.ts` 覆盖数值 / 字符串 / 区间 / 枚举 / 列表 contains / lab.* / AND-OR-NOT；`conditionHelpers` 为纯构造工厂（闭包绑定工厂口径，不纳入纯单测）；`diagnosisRules` / `drugRules` / `labRules` 为静态规则字典。
- **knowledge-platform 沿用前轮结论**：r11–r17 已闭合 util / 内存索引 / 图谱 / 流水线 / 版本评分 / 增量去重 / MemoryStore / TenantManager / TerminologyService / ConnectorRegistry / DB 只读守卫 / 四接入器 / checkRule / config 深合并；citation 三件、isolation、lifecycle/knowledgeRegistry 既有测试沿用。
- **既有污染观察项（本轮未改源码与断言）**：`web/tests/unit/knowledge/templateCatalog.test.ts` 在 Bun 1.2.0 `knowledge` 子串批次内 3 例稳定失败：
  1. 模板 `templateId` 期望旧 `GENERAL_OUTPATIENT` / `SPECIALTY_CARDIOLOGY_INPATIENT` / `SPECIALTY_GENERAL_SURGERY_INPATIENT` / `AI_GENERAL_OUTPATIENT` / `AI_SPECIALTY_INPATIENT`，源码实际为 `OUTPATIENT_LITE` / `CARDIOLOGY_INPATIENT` / `GENERAL_SURGERY_INPATIENT` / `ICU_INPATIENT` / `AI_GENERATED`；
  2. 两次调用返回非独立拷贝（`fields` 为模块级共享常量数组引用）；
  3. 外部篡改返回结果后二次读取仍被污染。
  该文件在 web vitest 全量口径下 5 tests 通过；排除法证明与本轮新增无关。属源码模板目录与既有测试断言漂移、且 `fields` 共享引用未深拷贝的待专项问题，本轮按红线未改其源码与断言，登记待专项处理。
- **继续挂起（耦合 IO / 夹具 / 装配）**：`HybridRetriever` 三路召回 + RRF 融合 + rerank 编排，耦合 `KnowledgeGraph` 与术语库注入，分数断言脆弱；`parseDocument` 多格式分派与降级占位、`RuleBasedExtractor`、`buildChunks` 依赖上层夹具；`KnowledgeService` 门面装配、`JsonFileStore` 文件 IO；Api/Crawler 真实限流 sleep、robots 约定与 cookie 会话路径未在 fake 覆盖。
- **其余域**：saga 五分支、db 行值工具、data-platform `qi` / `checkRule`、internet-hospital Provider、web 一级目录与 utils、medical-tools 其余评分 / 聚合、security / orchestrator / python / BFF / core / resilience / cache 覆盖结论沿用前轮——剩余为 DB / WebSocket / 真实供应商 / 台账 / 端到端驱动 / 请求封装 / store 装配 / mock 数据 / 浏览器耦合 SDK / 静态字典与纯透传映射。

## 五、eslint 取证
- 本轮改动测试文件 `Reranker.test.ts` 单文件 eslint 复核：**0 error / 0 warning**（v22 node 直调 `eslint <file> --format json`，退出码 0）；经单文件 `eslint --fix` 后归零，fix 后复跑单文件仍 12 pass / 0 fail。
- 测试 async 抛错统一用 try/catch 捕获 + `instanceof Error` 三元收窄 message；未用非空断言、未用 `any`、未用 `await expect(promise).resolves/.rejects`（本仓库类型定义下会触发 `@typescript-eslint/await-thenable` error）；可空类型经 `as unknown as` 或 instanceof 收窄；数组标注 `T[]`；可空联合不做 `String(input)` 默认字符串化。
- 本机全量 `eslint .` 与大目录在小堆内存下退出码 134（堆 / 原生内存 OOM），本轮未重跑全量；残留位置沿用历史快照明细只读复核，不凭旧快照新增全量计数结论。
- 全量快照基线对照：**1291 errors / 3289 warnings** 持平；`no-explicit-any` 残留 **0**。

## 六、源码改动说明
- 本轮**未改动任何业务源码 / 默认值 / 契约 / 返回形态**；未改动既有测试的断言与等待时长。
- 唯一改动测试侧：既有 `tests/unit/knowledge/Reranker.test.ts` 追加 4 例纯逻辑边界用例；未新增测试文件。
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
- **HybridRetriever 编排专项**：待 KnowledgeGraph / 术语库夹具充分后，评估空 graph + 空 termsProvider 注入下的 registerKb / addChunk / removeDocumentChunks / debugStats / 基础检索路径断言，RRF/rerank 分数不写死绝对值。注意：本轮补测的是独立 `Reranker` 类纯打分（可注入 now/crossEncoder/weights），与挂起的 HybridRetriever 编排不是同一对象。
- **接入器未覆盖路径**：Api/Crawler 真实限流 sleep、robots 约定、cookie 会话；Crawler 多轮队列的跨页相对链接归一与异常页降级；待 fake 夹具可稳定复现后再补。
- **BFF 定时循环 flaky**：`modelHealthProbe` 20ms 间隔 + 短 sleep 用例在并行高负载下存在抖动空间；待专项稳定性批次评估 fake timer 注入 / 等待余量，或在 CI 串行 worker 下运行该批次。
- **磁盘与环境**：本轮 C 盘再度趋满（Free 0.22GB）经清理恢复至 2.47GB；后续低峰前优先确认可用空间，避免缓存 / 构建产物再次占满导致 EPIPE / OOM。
- **测试覆盖**：BFF/orchestrator/core 剩余未直测项经甄别为装配 / DB / WebSocket / 真实供应商 / 台账 / 端到端驱动；web 剩余未测项为请求封装、store 装配、mock 数据、浏览器耦合 SDK、纯静态字典与纯透传映射；大体量入口聚合器集成路径待 DB/网络环境可达后补真实缺口。
- **web Switch 文字联动**：a11y 改造后点说明文字不联动开关，是否恢复交互联动待产品/设计拍板，未获决策前不回退源码改造。
- **eslint 残留**：动态 `import()` 类型注解、type-only 混合块、no-duplicates、newline、import/first 等维持分级；随 simple-import-sort 独立分支或专项安全批次统一处理。
- **全量 eslint OOM**：本机单进程跑全量 SIGABRT，后续可评估分目录聚合或拆进程。
- **外部阻塞维持原状、不伪造通过**：monolith 117 个 `@SpringBootTest`、审计链 seq 1647；待拍板项维持 Bun 升级版本与隔离模型、web TS6 试点 D1–D6、四套 DDL + 339 选型、role_permissions 镜像、medical-qc 契约与权限口径、限流选项 B。
