# 巡检简报 2026-12-03 14:21 轮（门禁回归留证 · formatMedical 医疗数据格式化纯函数补测）

## 概要
本轮长期待机唤醒（自 r21 收口 `f0ea752a` 进入空闲待机后恢复），起点 HEAD `f0ea752a`（r21 收口，LogFormatter 序列化 / 控制台格式化 / 脱敏边界专项）。先复核现场基线（HEAD、三远端 SHA、工作区改动面、工具链、PG 状态、门禁进程残留、磁盘），再在仓库内**实跑**本轮可跑的轻量门禁（后端 tsc、web typecheck、core / ui / logging / BFF / orchestrator / knowledge-platform / data-platform / config / vteRisk / vteFactorExtract / medical-tools bun:test 回归、knowledge 子串批次、python pytest）取真实退出码与计数，未沿用旧基线数值充当本轮结果。

本轮甄别聚焦 `src/ui/utils/formatMedical.ts` 这一既有未被直测的纯函数集合：检验结果 / 生命体征 / 用药剂量途径频次 / 文本截断与脱敏 / 日期时间格式化（Date 注入分支）。新建 `tests/unit/ui/formatMedical.test.ts`，补 **22 例 / 53 expect**；单文件 **22 pass / 0 fail / 53 expect / 1 文件**，eslint **0 error / 0 warning**，退出码 0。

**磁盘约束与顺延**：本轮 C 盘持续偏紧，收口前 Free **0.34GB**。清理可重建缓存与陈旧散件后仍低于历史重门禁起跑阈值，按纪律 **Java 聚合 `mvn -B test` 与 web 全量 vitest 本轮顺延未跑**，未伪造通过、未冒险跑满磁盘；两项待磁盘空间释放后下一轮补跑取证。HybridRetriever 三路融合 / RRF / rerank 编排仍耦合图谱与术语库夹具，继续挂起；其余依赖上层夹具 / DB / 网络 / 门面装配的模块维持原状。

## 一、基线与现场
- 起点 HEAD：`f0ea752ac49d005471325584d788b979a628c8b2`；分支 `consult-agent-m86`；提交前本地 HEAD 与 origin / gitcode / mirror 三远端 `ls-remote refs/heads/consult-agent-m86` 逐字一致（三端 MATCH）。
- tracked 工作区：本轮开始前 tracked 修改 **0**；untracked 项均为约定不入库的探针 / 台账 / 历史简报 / 构建产物（`target/`、`_rep*`、`_probe_*`、`_seed_*`、`schema-backup-*.sql` 等）；本轮唯一入库改动为新增测试文件 `tests/unit/ui/formatMedical.test.ts`。
- 工具链：Node v22.23.2 / npm 10.9.8 / Bun 1.2.0（`C:\Users\lenovo\.bun\bin\bun.exe`，不在 PATH，须绝对路径）/ ESLint 9 + typescript-eslint 8.71.2 / Vitest 2.1.9 + jsdom 25.0.1 / JDK 17.0.19.10 hotspot / Maven 3.9.9 / python `.venv`（Python 3.13.18，pytest 9.2.0）。
- PG16：5433 在线、listen=1，psql 探活 `audit.events=2894`，与历史基线吻合，确认未拉错旧集群（`C:\Users\lenovo\pgsql16\data`、仓库内 `pgdata`、Temp `jlai\pgdata` 均非当前服务集群，未误拉、未删除 `jlai` 运行时）。
- 磁盘：本轮复核起点 C 盘 Used 212.86GB / Free **0.88GB**，偏紧；后端根 tsc 跑完 Free 一度降至 **0.25GB**。排查 Temp 后删除可重建 / 陈旧项：node-compile-cache、11/7 陈旧 `docs-before*` / `docs-check2` / `docs-v2` 临时目录、`BChC8R3q…` / `SoYVu3X…` GUID 临时目录、陈旧 `scoped_dir5736…`、4 个 12/2 遗留大 GUID `.tmp`（合计约 57MB）、r19/r20 旧 `_rep` 留痕文本；bun / npm cache 与 jiti 已为空，web `.vite` 预构建缓存此前已清（本轮 0MB）。**保留**：`jlai`（771.7MB，另一 PG 实例运行时，含 pgsql symbols/dll/pg_wal）、workbuddy-editor-sdk-sandbox（113.4MB）、`Tencent`（30.2MB，进程锁定 SKIP）、今日 12/3 在用 GUID `.tmp`、各 tar.gz 归档、`eslint_full.json`、`UNID46E.tmp`、node_modules、用户数据与源码。收口 Free **0.34GB**（Used 213.40GB）。
- 残留进程：本机 16 个 node 进程为桌面 / IDE 外部常驻，未擅杀；未见活跃 bun / java / mvn / 门禁 tsc 进程。

## 二、门禁与回归取证（真实退出码）
| 门禁 / 批次 | 结果 | 退出码 |
|---|---|---:|
| 后端根 `tsc --noEmit`（4096 堆，v22 node 直调） | 0 error | **0** |
| 前端 web `tsc --noEmit`（web 目录） | 0 error | **0** |
| core 目录 bun:test | **104 pass / 0 fail / 253 expect / 15 文件** | **0** |
| ui 目录子串 bun:test（并入新 formatMedical.test.ts） | **109 pass / 0 fail / 814 expect / 7 文件** | **0** |
| logging 目录 bun:test | **21 pass / 0 fail / 45 expect / 2 文件** | **0** |
| BFF 子串批次 `bun test bff` | **554 pass / 0 fail / 2020 expect / 48 文件** | **0** |
| orchestrator 目录 bun:test | **262 pass / 0 fail / 793 expect / 27 文件** | **0** |
| knowledge-platform 全目录 bun:test | **199 pass / 0 fail / 576 expect / 15 文件** | **0** |
| data-platform 全目录 bun:test | **17 pass / 0 fail / 39 expect / 2 文件** | **0** |
| config 目录 bun:test | **12 pass / 0 fail / 44 expect / 2 文件** | **0** |
| vteRisk 单文件 `tests/unit/vteRisk.test.ts` | **28 pass / 0 fail / 127 expect / 1 文件** | **0** |
| vteFactorExtract 单文件 `tests/unit/vteFactorExtract.test.ts` | **6 pass / 0 fail / 17 expect / 1 文件** | **0** |
| medical-tools 目录 bun:test | **107 pass / 0 fail / 281 expect / 16 文件** | **0** |
| knowledge 子串批次 `bun test tests/unit/knowledge` | **359 pass / 3 fail / 1190 expect / 362 tests / 34 文件** | **1**（3 fail 为既有 templateCatalog 污染，见第四节） |
| services-python pytest 全量（`services-python` 目录） | **28 passed / 1 warning** | **0** |
| Java 聚合 `mvn -B test`（services-java） | **本轮顺延未跑**：磁盘 Free 0.34GB，低于重门禁起跑阈值；非通过、非失败，待空间释放后补跑 | **—** |
| web 全量 vitest | **本轮顺延未跑**：磁盘 Free 0.34GB，低于历史起跑阈值（r21 起跑 0.84GB）；非通过、非失败，待空间释放后补跑，**未沿用 r20/r21 的 182 / 1466 数字** | **—** |

- ui 批次对账：子串口径 `bun test tests/unit/ui` 命中 `tests/unit/ui/` 下 6 个文件 + 路径含子串 `ui` 的 `tests/unit/uiConsistency.test.ts`，合计 **7 文件**；新文件 `formatMedical.test.ts` **22 / 53 / 1**，既有 6 文件 87 例 / 761 expect，合计 109 / 814 / 7 自洽。与 BFF 目录口径陷阱同类：目录子串为纯包含匹配，会额外命中同名前缀的邻近测试文件。
- BFF 对账：**554 / 2020 / 48**，与上轮收口持平；本轮未并入 BFF 新用例，0 fail、退出码 0。口径沿用子串 `bun test bff`（目录口径 `tests/unit/bff` 会漏收 1 文件 9 例）。
- orchestrator **262 / 793 / 27**、knowledge-platform **199 / 576 / 15**、data-platform **17 / 39 / 2**、config **12 / 44 / 2**、medical-tools **107 / 281 / 16**、core **104 / 253 / 15**、logging **21 / 45 / 2** 均与上轮收口持平。
- vteRisk 口径校正：子串 `bun test vteRisk` 会误带 vteFactorExtract，本轮沿用明确路径取单文件口径：vteRisk **28 / 127 / 1**、factorExtract **6 / 17 / 1**，分别计数。
- python 对账：**28 passed** 持平；残留 1 条为 starlette / httpx 测试客户端 deprecation warning，非业务告警。
- knowledge 批次对账：**359 pass / 3 fail / 1190 expect / 362 tests / 34 文件**，3 例失败仍为既有 templateCatalog 污染观察项，与本轮新增无关。
- Java / web vitest 顺延说明：本机 JDK17，monolith 独立 parent（java.version=21）不在根聚合内，其 117 个 `@SpringBootTest` 本就待 JDK21 工具链 + PG 可达后复跑；本轮根聚合 HIS 子模块 Java 测试与 web 全量 vitest 一并因磁盘空间不足顺延，未在空间不足时冒险启动，避免 EPIPE / OOM。

## 三、本轮补测

### 3.1 formatMedical 医疗数据格式化纯函数专项（formatMedical.ts）
被测签名均为纯函数、无 I/O；日期时间函数接受 `string | Date`，本轮 fixture 以 `Date` 对象注入固定时间戳（`new Date(2026, 0, 5, 9, 7, 3)`），不依赖时钟；非法日期字符串回退原串。经 `src/ui/utils/index.ts` 导出。

新建 `tests/unit/ui/formatMedical.test.ts`，补 **22 例 / 53 expect**：

- **检验结果格式化**
  - `formatLabResult`：normal 标记值 + 单位、无异常符号且 trim 尾空格；high→`↑`、critical-high→`↑↑`。
  - `isAbnormal`：normal 为否，high/low/critical-high/critical-low 为是。
  - `isCriticalValue`：仅 critical-high / critical-low 为是，normal/high/low 为否。
  - `formatReferenceRange`：有范围返回范围，空串回退 `-`。
- **生命体征格式化**
  - `formatVitalSign`：值 + 单位 + 趋势箭头（up→`↑`、stable→`→`），trim 尾空格。
  - `isVitalAbnormal`：normal 为否，borderline/abnormal/critical 为是。
  - `isVitalCritical`：仅 critical 为是。
  - `formatBloodPressure`：收缩压/舒张压拼接 `mmHg`。
  - `getVitalsSummary`：T/P/R/BP/SpO2 五段按固定顺序拼接。
- **日期时间格式化（Date 注入）**
  - `formatDateTime`→`YYYY-MM-DD HH:mm`；`formatDate`→`YYYY-MM-DD`；`formatTime`→`HH:mm:ss`；非法日期字符串三函数均原样回退。
- **用药剂量 / 途径 / 频次**
  - `formatMedicationDosage`：有频次追加频次，无频次仅剂量单位。
  - `formatAdministrationRoute`：已知 code 映射中文，大小写不敏感，未知原样。
  - `formatFrequency`：已知 code 映射中文，大小写不敏感，未知原样。
- **文本截断与脱敏**
  - `truncateText`：未超上限原样，超长截断并补 `...`。
  - `maskPatientName`：单字原样，两字保留首字，多字首尾保留中间掩码。
  - `maskIdCard`：短于 8 位原样，长号保留首 4 尾 4、中间 `length-8` 个星。
  - `maskPhone`：短于 7 位原样，长号首 3 + `****` + 尾 4。
  - `formatNumber`：按指定小数位固定精度（默认 1 位）。

> 说明：`formatRelativeTime` 依赖 `new Date()` 当前时钟，按既有甄别口径（时间依赖）不纳入；`getAbnormalFlagSymbol` / `getTrendArrow` / 途径表 / 频次表为静态字典，经组合函数间接覆盖，不强测字典本身。

## 四、测试覆盖甄别结论与既有污染观察项
按既有口径扫描 `src/core`、`src/ui/utils`、`src/knowledge/retrieval`、`src/data-platform`、`src/data`、`src/resilience`、`src/knowledge/qc`、`src/knowledge/cds`、consult-agent 各纯模块，逐一读源码判定。

- **本轮补面**：`formatMedical` 既有未被任何测试直测（Grep 全 tests 目录仅见同名 `maskPatientName` 在若干 assistant 演示测试中来自其他模块，非本文件）；本轮补齐检验 / 体征 / 用药 / 文本脱敏 / 日期注入分支，纯函数无 IO。
- **data-platform 复核**：仅 `dataQuality` 已测；`lakehouseEtl` 全程 DB 事务，维持挂起。
- **retrieval 复核**：四文件均已有测试覆盖；`HybridRetriever` 编排耦合图谱与术语库夹具，继续挂起。
- **data 门面复核**：`clinicalData.ts` 门面耦合 process.env / Repository，内部映射未导出，不纳入；`outpatientCatalog.ts` 的 `searchIcd` 与 BFF aggregator 内已测同名函数重复实现且绑定静态字典，按口径不纳入。
- **resilience 复核**：`ConcurrencyLimiter` 已被 `bulkhead.test.ts` 覆盖。
- **qc / cds 复核**：qc 四模块、cds `RuleEvaluator` / `conditionHelpers` 既有覆盖沿用。
- **consult-agent 复核**：draftHash / intentClassifier / stateMachine / roleSupport / safetyGate / acuteVocabulary 均已有测试。
- **既有污染观察项（本轮未改源码与断言）**：`web/tests/unit/knowledge/templateCatalog.test.ts` 在 Bun 1.2.0 `knowledge` 子串批次内 3 例稳定失败：
  1. 模板 `templateId` 期望旧 `GENERAL_OUTPATIENT` / `SPECIALTY_CARDIOLOGY_INPATIENT` / `SPECIALTY_GENERAL_SURGERY_INPATIENT` / `AI_GENERAL_OUTPATIENT` / `AI_SPECIALTY_INPATIENT`，源码实际为 `OUTPATIENT_LITE` / `CARDIOLOGY_INPATIENT` / `GENERAL_SURGERY_INPATIENT` / `ICU_INPATIENT` / `AI_GENERATED`；
  2. 两次调用返回非独立拷贝（`fields` 为模块级共享常量数组引用）；
  3. 外部篡改返回结果后二次读取仍被污染。
  该文件在 web vitest 全量口径下 5 tests 通过；排除法证明与本轮新增无关。属源码模板目录与既有测试断言漂移、且 `fields` 共享引用未深拷贝的待专项问题，本轮按红线未改其源码与断言，登记待专项处理。
- **继续挂起（耦合 IO / 夹具 / 装配）**：`HybridRetriever` 三路召回 + RRF 融合 + rerank 编排，耦合 `KnowledgeGraph` 与术语库注入，分数断言脆弱；`parseDocument` 多格式分派与降级占位、`RuleBasedExtractor`、`buildChunks` 依赖上层夹具；`KnowledgeService` 门面装配、`JsonFileStore` 文件 IO；`lakehouseEtl` 全程 DB 事务；connectors 私有 helper 仅经接入器间接覆盖；python app/api 大量 AI 路由耦合 LLM/DB；`ConfigManager` 单例耦合 process.env / zod / 审计通道。
- **其余域**：saga 五分支、db 行值工具、security / orchestrator / BFF / core / resilience / cache 覆盖结论沿用前轮——剩余为 DB / WebSocket / 真实供应商 / 台账 / 端到端驱动 / 请求封装 / store 装配 / mock 数据 / 浏览器耦合 SDK / 静态字典与纯透传映射。

## 五、eslint 取证
- 本轮改动测试文件 `formatMedical.test.ts` 单文件 eslint 复核：**0 error / 0 warning**（v22 node 直调 `eslint <file> --format json`，退出码 0）。初版 1 条 import 排序 warning（import-sort），经单文件 `eslint --fix` 自动排序后复跑归零。
- 测试风格遵循仓库既有硬约束：未用非空断言 `!`；未对可空类型 `as X`；未用 `any`；未用 `await expect(promise).resolves/.rejects`（本仓库类型定义下会触发 `@typescript-eslint/await-thenable` error）；可空 / 联合经 instanceof 或可选链收窄；数组标注 `T[]`；未对 `string|URL|Request` 做默认 `String(input)`；type 导入单独 `import type`，未使用的 type 导入已移除。
- 本机全量 `eslint .` 与大目录在小堆内存下退出码 134（堆 / 原生内存 OOM），本轮未重跑全量；残留位置沿用历史快照明细只读复核，不凭旧快照新增全量计数结论。
- 全量快照基线对照：**1291 errors / 3289 warnings** 持平；`no-explicit-any` 残留 **0**。

## 六、源码改动说明
- 本轮**未改动任何业务源码 / 默认值 / 契约 / 返回形态**；未改动既有测试的断言与等待时长。
- 唯一改动测试侧：新增 `tests/unit/ui/formatMedical.test.ts` 一个纯逻辑用例文件；未改动既有测试文件。
- 未放宽断言、未跳过用例、未伪造通过；本轮已跑门禁均在本机实跑并取到真实退出码；顺延的 Java / web vitest 未计为通过。

## 七、红线复核
- 未升级 Bun/Node/依赖版本，未切 TS6 试点；未改四套漂移 DDL（256/349/350/369）与 339 选型、role_permissions 事实来源、medical-qc 契约、369 快照回写、350 旧表、限流选项 B。
- `patientBilling.formatMoney` 与 `bill.formatMoney` 重复实现是否抽取共享，属生产重构决策，未获拍板前不擅合并；Switch 文字联动 UX 未获决策前不回退。
- monolith 117 个 `@SpringBootTest` 待 JDK21 工具链 + PG 可达；审计链 seq 1647 待测试库授权与备份——具备条件前不动，未伪造测试通过。
- CI Actions 并行 / 超时 / 缓存基线本地取不到，未改并发数 / 超时 / 缓存策略结论。
- 未 ALTER/DROP 表、未回填、未改上线契约、未放松生产限流；推送与日志未回显 token / 口令 / 密钥。
- BFF `modelHealthProbe` 定时器 flaky 仅作观察项：本轮未放宽断言、未改等待时长、未改业务源码。

## 八、遗留阻塞与下一步
- **磁盘空间（本轮首要阻塞）**：收口 Free 仅 **0.34GB**，Java 聚合与 web 全量 vitest 顺延。下一轮开工前优先确认可用空间；可回收项已基本清空，剩余大头为不可删的 `jlai` PG 运行时（771.7MB）、workbuddy 沙箱（113.4MB）与系统/应用占用，需外部释放磁盘或清理非本仓库数据后再补跑两项重门禁。
- **顺延门禁待补跑**：Java `mvn -B test`（根聚合 HIS 子模块）、web 全量 vitest（182 文件 / 1466 测试口径待本轮实跑复核，禁止沿用历史数字）；空间达标后按既有命令补跑并取真实 Test Files / Tests / Failures / Errors / Duration / 退出码。
- **既有 templateCatalog 漂移专项**：源码模板目录 id 已换代（OUTPATIENT_LITE / CARDIOLOGY_INPATIENT / GENERAL_SURGERY_INPATIENT / ICU_INPATIENT / AI_GENERATED），既有测试断言仍为旧 id；`fields` 模块级共享引用未深拷贝。待专项对齐模板契约与深拷贝口径后再改测试或源码，本轮不擅动。
- **HybridRetriever 编排专项**：待 KnowledgeGraph / 术语库夹具充分后，评估空 graph + 空 termsProvider 注入下的 registerKb / addChunk / removeDocumentChunks / debugStats / 基础检索路径断言，RRF/rerank 分数不写死绝对值。注意：本轮补测的是独立 `formatMedical` 纯函数模块，与挂起的 HybridRetriever 编排不是同一对象。
- **接入器未覆盖路径**：Api/Crawler 真实限流 sleep、robots 约定、cookie 会话；Crawler 多轮队列的跨页相对链接归一与异常页降级；待 fake 夹具可稳定复现后再补。
- **BFF 定时循环 flaky**：`modelHealthProbe` 20ms 间隔 + 短 sleep 用例在并行高负载下存在抖动空间；待专项稳定性批次评估 fake timer 注入 / 等待余量，或在 CI 串行 worker 下运行该批次。
- **测试覆盖**：BFF/orchestrator/core 剩余未直测项经甄别为装配 / DB / WebSocket / 真实供应商 / 台账 / 端到端驱动；web 剩余未测项为请求封装、store 装配、mock 数据、浏览器耦合 SDK、纯静态字典与纯透传映射；大体量入口聚合器集成路径待 DB/网络环境可达后补真实缺口。
- **web Switch 文字联动**：a11y 改造后点说明文字不联动开关，是否恢复交互联动待产品/设计拍板，未获决策前不回退源码改造。
- **eslint 残留**：动态 `import()` 类型注解、type-only 混合块、no-duplicates、newline、import/first 等维持分级；随 simple-import-sort 独立分支或专项安全批次统一处理。
- **全量 eslint OOM**：本机单进程跑全量 SIGABRT，后续可评估分目录聚合或拆进程。
- **外部阻塞维持原状、不伪造通过**：monolith 117 个 `@SpringBootTest`、审计链 seq 1647；待拍板项维持 Bun 升级版本与隔离模型、web TS6 试点 D1–D6、四套 DDL + 339 选型、role_permissions 镜像、medical-qc 契约与权限口径、限流选项 B。
