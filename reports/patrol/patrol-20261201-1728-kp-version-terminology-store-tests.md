# 巡检简报 2026-12-01 17:28 轮（门禁回归留证 · 知识中台版本评分 / 术语相似度 / 内存 KV 纯函数补测）

## 概要
本轮长期待机唤醒（自 r12 收口 `6fe1c098` 约 92 分钟无新提交），起点 HEAD `6fe1c098`（15:29:03 收口，kp 索引 / 图谱 / 流水线 28 例单测，4 文件 +482）。先复核现场基线（HEAD、三远端 SHA、工作区改动面、工具链、PG 状态、门禁进程残留），再在仓库内**实跑**本轮全部门禁（后端 tsc、web typecheck、BFF、orchestrator、python pytest、Java 聚合、web 全量 vitest）取真实退出码与计数，未沿用旧基线数值充当本轮结果。

本轮首个后端 tsc 实跑即暴露 r12 遗留的 graph 测试夹具类型缺陷：14 处 `upsertEntity` 入参缺 `aliases` / `codes` / `properties` 必填字段（TS2345）。根因是 `KnowledgeGraph.upsertEntity` 类型签名要求这三个字段必填，而源码运行时内部已用 `?? []` / `?? {}` 兜底、运行时安全，仅类型层夹具不完整。本轮在测试内补 `entityInput` helper 收敛夹具后，tsc 转绿，graph 测试 9 例 / 28 expect 保持全绿。

补测沿 r12 简报遗留三候选推进：`version/VersionManager.ts` 的 `scoreTerms` / `diffIncremental`、`terminology/TerminologyService.ts` 的 `diceSimilarity`、`store/FileStore.ts` 的 `MemoryStore`，均读源码确认零 IO / 纯内存。本轮共新增 3 个 bun:test 文件、15 用例 / 38 expect；外加 1 个既有测试文件的夹具类型修复。HybridRetriever 融合编排耦合夹具继续挂起；服务类主体、文件 IO、DB / 供应商路径本轮不纳入。

## 一、基线与现场
- 起点 HEAD：`6fe1c098918996d12c99fbb58a500f06f8d5ed5e`；分支 `consult-agent-m86`；提交前本地 HEAD 与 origin / gitcode / mirror 三远端 `ls-remote refs/heads/consult-agent-m86` 逐字一致（三端 MATCH）。
- tracked 工作区：本轮开始前干净；1 个既有测试文件本轮修复（graph 夹具类型，见第六节），新增 3 个 bun:test 测试文件（见第三节）；其余 untracked 均为约定不入库的探针 / 台账 / 历史简报 / 构建产物（`target/`、`_rep*`、`_probe_*`、`_seed_*`、`schema-backup-*.sql`、本轮 `_rep_*_r13.txt`、`_probe_vts_r13.ts`、`web/vitest_out_r13.txt` 等）。
- 工具链：Node v22.23.2 / npm 10.9.8 / Bun 1.2.0（`C:\Users\lenovo\.bun\bin\bun.exe`）/ ESLint 9 + typescript-eslint 8.71.2 / Vitest 2.1.9 + jsdom 25.0.1 / JDK 17.0.19.10 hotspot / Maven 3.9.9 / python `.venv` pytest 9.2.0。
- PG16 5432 在监听（count=2）；无 bun / java / mvn / python / pytest 门禁进程残留；在跑 node 进程均为客户端沙箱运行时，无测试命令行特征。

## 二、门禁与回归取证（真实退出码）
| 门禁 / 批次 | 结果 | 退出码 |
|---|---|---:|
| 后端根 `tsc --noEmit`（4096 堆） | 0 error（修复 graph 夹具类型后） | **0** |
| 前端 web `bun run --cwd web typecheck` | 0 error | **0** |
| BFF 全目录单测 | **545 pass / 0 fail / 1979 expect / 47 文件** | **0** |
| orchestrator 全目录单测 | **262 pass / 0 fail / 793 expect / 27 文件** | **0** |
| services-python pytest 全量（`services-python` 目录） | **28 passed / 1 warning** | **0** |
| Java 聚合 `mvn -f services-java/pom.xml test` | **BUILD SUCCESS**，Reactor 15 项全 SUCCESS；14 个 HIS 子模块 `No tests to run.`（无测试源码，非测试通过）；Failures **0**、`[ERROR]` 计数 **0** | **0** |
| web 全量 vitest（`--maxWorkers=2 --minWorkers=1`） | **182 Test Files / 1466 Tests 全部 passed**，Duration 1477.60s | **0** |

- BFF 对账：**545 / 1979 / 47**，与上轮收口持平；本轮未并入 BFF 新用例。
- orchestrator 对账：**262 / 793 / 27** 持平；本轮未并入 orch 新用例。
- python 对账：**28 passed** 持平；残留 1 条为 starlette/httpx 测试客户端 `StarletteDeprecationWarning`，非业务告警。
- Java 取证：本机 JDK17；monolith 独立 parent（java.version=21）不在根聚合内，其 117 个 `@SpringBootTest` 仍待 JDK21 工具链 + PG 可达后复跑，本轮未跑、未伪造通过。
- web 对账：**182 文件 / 1466 测试**通过；本轮新增 bun:test 位于 `tests/unit/knowledge-platform`，不在 web vitest 扫描范围，web 计数与上轮持平；web 侧未新增测试。
- 本轮新增 bun:test 三文件串行取证（`bun test <file>`）：
  - `tests/unit/knowledge-platform/version/versionManager.test.ts`：**6 pass / 0 fail / 23 expect / 1 文件**，退出码 **0**；
  - `tests/unit/knowledge-platform/terminology/terminologyService.test.ts`：**5 pass / 0 fail / 7 expect / 1 文件**，退出码 **0**；
  - `tests/unit/knowledge-platform/store/memoryStore.test.ts`：**4 pass / 0 fail / 8 expect / 1 文件**，退出码 **0**；
  - 三文件文件级 eslint 复核均 **0 error / 0 warning**（version 首次 1 条 import-sort 可修 warning，`--fix` 排序后归零）。

## 三、本轮补测

### 3.1 术语版本管理纯函数（version/VersionManager.ts）
- 被测源码：`scoreTerms`（必填字段完整性 + 重复编码检测 + 唯一性 / 完整率加权评分）与 `diffIncremental`（基于内容指纹的增量去重，返回新增条目与跳过计数）。两函数均在内存数组 / Map 样本上操作，不连库、不读文件；`VersionManager` 类的版本历史登记为内存 Map，本轮未纳入。
- 新增测试 `tests/unit/knowledge-platform/version/versionManager.test.ts`（6 例 / 23 expect）：
  - **scoreTerms**：字段完整且编码不重复时满分 100、问题明细为空；重复编码计入 `duplicate_code` 问题并拉低唯一性评分；必填字段缺失计入 `missing_required_field` 并拉低完整率；空条目集完整率与唯一性视为满分、总条数为 0。
  - **diffIncremental**：已存在指纹的条目跳过、新条目进入新增列表；全部为新条目时跳过为 0、新增等于入站条数。
- 实测评分 / 去重基准由探针在本机实采后写入断言；重复编码与缺字段用例只锁定问题类型、计数与评分低于满分，不写死加权中间值。

### 3.2 术语相似度纯函数（terminology/TerminologyService.ts）
- 被测源码：`diceSimilarity`，基于二元字组的 Dice 系数，归一空白与大小写。`TerminologyService` 类的同义词归一 / 交叉映射依赖术语库夹具，本轮不纳入。
- 新增测试 `tests/unit/knowledge-platform/terminology/terminologyService.test.ts`（5 例 / 7 expect）：
  - 相同字符串相似度为 1；任一侧为空字符串返回 0；无共同二元字组的无关字符串相似度为 0；部分重叠字符串相似度落在 0 到 1 之间；忽略大小写与空白差异。
- 部分重叠用例只断言区间守卫（>0 且 <1），不写死 Dice 绝对系数。

### 3.3 纯内存 KV 存储（store/FileStore.ts）
- 被测源码：`MemoryStore`，在内存 Map 上实现 `get` / `set` / `keys` / `delete`。`JsonFileStore` 涉及本地文件 IO，本轮不纳入。
- 新增测试 `tests/unit/knowledge-platform/store/memoryStore.test.ts`（4 例 / 8 expect）：
  - 空存储 `keys` 返回空数组、未命中读取返回 `undefined`；`set` 后可按键读回、`keys` 包含该键；`delete` 后读取返回 `undefined`、`keys` 不再包含该键；重复 `set` 同一键覆盖旧值。

## 四、测试覆盖甄别结论
按既有口径扫描 web `src/utils`、`src/knowledge`、`src/services`、`src/pages/builder`、`src/monitoring`、`src/hooks`，BFF 顶层 / agents / utils / view，orchestrator engine / nodes / pack / trigger，python `app/core` 与 `app/api`，`src/core`、`src/resilience`、`src/cache`、`src/medical-tools`、`src/security`、`src/saga`、`src/db`、`src/data-platform`、`src/internet-hospital`、`src/knowledge-platform`，逐一读源码判定。

- **knowledge-platform 本轮闭合**：r11 `util.ts`、r12 两内存索引 / 图谱 / 流水线纯文本工具，本轮 `version/VersionManager.ts` 两纯函数、`terminology/TerminologyService.ts` 的 `diceSimilarity`、`store/FileStore.ts` 的 `MemoryStore` 已覆盖；citation / isolation / lifecycle 既有测试沿用前轮结论。
- **继续挂起（耦合 IO / 夹具 / 装配）**：`HybridRetriever` 三路召回 + RRF 融合 + rerank 编排，耦合 `KnowledgeGraph` 与术语库注入，分数断言脆弱；`parseDocument` 多格式分派与降级占位、`RuleBasedExtractor`、`buildChunks` 依赖上层夹具与注入依赖；`KnowledgeService` / `connectors` / `FileStore.JsonFileStore` / `TenantManager` / `TerminologyService` 类主体 / `VersionManager` 类主体为服务装配、文件 / DB / 外部供应商路径。
- **其余域**：saga 五分支、db 行值工具、data-platform `qi`、internet-hospital Provider、web 一级目录与 utils、medical-tools / security / orchestrator / python / BFF / core / resilience / cache 覆盖结论沿用前轮——剩余为 DB / WebSocket / 真实供应商 / 台账 / 端到端驱动 / 请求封装 / store 装配 / mock 数据 / 浏览器耦合 SDK / 静态字典与纯透传映射。

## 五、eslint 取证
- 本轮三个新增测试文件单文件 eslint 复核：均 **0 error / 0 warning**（`npx eslint <file> --format json`，退出码 0）；version 首次检出 1 条 `simple-import-sort/imports` 可自动修复 warning，单文件 `--fix` 排序后归零。
- 本机全量 `eslint .` 与大目录在小堆内存下退出码 134（堆/原生内存 OOM），本轮未重跑全量；残留位置沿用历史快照明细只读复核，不凭旧快照新增全量计数结论。
- 全量快照基线对照：**1291 errors / 3289 warnings** 持平；`no-explicit-any` 残留 **0**。

## 六、源码改动说明
- 本轮**未改动任何业务源码 / 默认值 / 契约 / 返回形态**；未改动既有测试的断言与等待时长。
- 唯一对既有测试文件的改动：`tests/unit/knowledge-platform/graph/knowledgeGraph.test.ts` 补 `entityInput` 夹具 helper 与 `GraphEntity` 类型导入，14 处 `upsertEntity` 调用改走 helper 补全 `aliases` / `codes` / `properties` 必填字段（22 insertions / 16 deletions）。该改动仅修复测试夹具类型完整性，对应源码运行时已有 `?? []` / `?? {}` 兜底、行为不变；修复后 graph 测试 9 pass / 0 fail / 28 expect 保持。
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
- **BFF 定时循环 flaky**：`modelHealthProbe` 20ms 间隔 + 短 sleep 用例在并行高负载下存在抖动空间；待专项稳定性批次评估 fake timer 注入 / 等待余量，或在 CI 串行 worker 下运行该批次。
- **测试覆盖**：BFF/orchestrator/core 剩余未直测项经甄别为装配 / DB / WebSocket / 真实供应商 / 台账 / 端到端驱动；web 剩余未测项为请求封装、store 装配、mock 数据、浏览器耦合 SDK、纯静态字典与纯透传映射；大体量入口聚合器集成路径待 DB/网络环境可达后补真实缺口。
- **web Switch 文字联动**：a11y 改造后点说明文字不联动开关，是否恢复交互联动待产品/设计拍板，未获决策前不回退源码改造。
- **eslint 残留**：动态 `import()` 类型注解、type-only 混合块、no-duplicates、newline、import/first 等维持分级；随 simple-import-sort 独立分支或专项安全批次统一处理。
- **全量 eslint OOM**：本机单进程跑全量 SIGABRT，后续可评估分目录聚合或拆进程。
- **外部阻塞维持原状、不伪造通过**：monolith 117 个 `@SpringBootTest`、审计链 seq 1647；待拍板项维持 Bun 升级版本与隔离模型、web TS6 试点 D1–D6、四套 DDL + 339 选型、role_permissions 镜像、medical-qc 契约与权限口径、限流选项 B。
