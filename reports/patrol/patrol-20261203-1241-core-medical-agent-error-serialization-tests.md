# 巡检简报 2026-12-03 12:41 轮（门禁回归留证 · MedicalAgentError 错误归一与序列化纯逻辑补测）

## 概要
本轮长期待机唤醒（自 r19 收口 `325efeb7` 进入空闲待机后恢复），起点 HEAD `325efeb7`（r19 收口，Reranker 纯打分 / 可注入性边界专项）。先复核现场基线（HEAD、三远端 SHA、工作区改动面、工具链、PG 状态、门禁进程残留、磁盘），再在仓库内**实跑**本轮全部门禁（后端 tsc、web typecheck、core / BFF / orchestrator / knowledge-platform / data-platform / config / vteRisk / vteFactorExtract / medical-tools bun:test 回归、knowledge 子串批次、python pytest、Java 聚合、web 全量 vitest）取真实退出码与计数，未沿用旧基线数值充当本轮结果。

本轮甄别聚焦 `src/core/errors/MedicalAgentError.ts` 这一既有未被直测的纯类：构造归一、`toJSON()` 序列化、静态 `from` 三分支归一。新建 `tests/unit/core/MedicalAgentError.test.ts`，补 **7 例 / 26 expect**；单文件 **7 pass / 0 fail / 26 expect / 1 文件**，eslint **0 error / 0 warning**，退出码 0。

web 全量 vitest 本轮重跑取证：**182 Test Files / 1466 Tests 全部 passed**，Failures 0、Errors 0，Duration 1221.75s，退出码 0；磁盘清理后本轮一次跑通，未复现 tinypool worker `write EPIPE`。HybridRetriever 三路融合 / RRF / rerank 编排仍耦合图谱与术语库夹具，继续挂起；其余依赖上层夹具 / DB / 网络 / 门面装配的模块维持原状。

## 一、基线与现场
- 起点 HEAD：`325efeb75a11ae499d7aed144e5e8659b76ef3dd`；分支 `consult-agent-m86`；提交前本地 HEAD 与 origin / gitcode / mirror 三远端 `ls-remote refs/heads/consult-agent-m86` 逐字一致（三端 MATCH）。
- tracked 工作区：本轮开始前 tracked 修改 **0**；untracked 项均为约定不入库的探针 / 台账 / 历史简报 / 构建产物（`target/`、`_rep*`、`_probe_*`、`_seed_*`、`schema-backup-*.sql`、本轮 `_rep_web_r20.txt`、`_rep_java_r20.txt` 等）；本轮唯一入库改动为新增测试文件 `tests/unit/core/MedicalAgentError.test.ts`。
- 工具链：Node v22.23.2 / npm 10.9.8 / Bun 1.2.0（`C:\Users\lenovo\.bun\bin\bun.exe`，不在 PATH，须绝对路径）/ ESLint 9 + typescript-eslint 8.71.2 / Vitest 2.1.9 + jsdom 25.0.1 / JDK 17.0.19.10 hotspot / Maven 3.9.9 / python `.venv`（Python 3.13.18，pytest 9.2.0）。
- PG16：5433 在线、listen=1，psql 探活 `audit.events=2894`，与历史基线吻合，确认未拉错旧集群（`C:\Users\lenovo\pgsql16\data`、仓库内 `pgdata`、Temp `jlai\pgdata` 均非当前服务集群，未误拉、未删除 `jlai` 运行时）。
- 磁盘：本轮复核起点 C 盘 Used 212.46GB / Free **1.28GB**，偏紧；跑 python 后 Free 一度降至 0.24GB。排查 Temp 后删除可重建 / 残留项：PCMgr_Setup 安装包 384.7MB、旧 Tencent / Androws SDK 日志、12/2 之前陈旧 GUID `.tmp`（>5MB，占用中删不掉自动 SKIP，释放 719.6MB）、node-compile-cache；npm-cache / bun cache 已基本为空；未触碰 `jlai` 目录（另一 PG 实例运行时，含 pgsql symbols/dll/pg_wal）、node_modules、用户数据与源码。空间回到 1.47GB，收口时 Free **1.35GB**（Used 212.39GB）。
- 残留进程：本机 16 个 node 进程为桌面 / IDE 外部常驻，未擅杀；未见活跃 bun / java / mvn / 门禁 tsc 进程。

## 二、门禁与回归取证（真实退出码）
| 门禁 / 批次 | 结果 | 退出码 |
|---|---|---:|
| 后端根 `tsc --noEmit`（4096 堆，v22 node 直调） | 0 error | **0** |
| 前端 web `tsc --noEmit`（web 目录） | 0 error | **0** |
| core 目录 bun:test（并入新 MedicalAgentError.test.ts） | **104 pass / 0 fail / 253 expect / 15 文件** | **0** |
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
| Java 聚合 `mvn -B test`（services-java） | **BUILD SUCCESS**；14 个 HIS 子模块 `No tests`（无测试源码，非测试通过）；`[ERROR]` 计数 **0**，Total 17.449s | **0** |
| web 全量 vitest（`--maxWorkers=2 --minWorkers=1`） | **182 Test Files / 1466 Tests 全部 passed**，Failures **0**、Errors **0**，Duration 1221.75s | **0** |

- BFF 对账：**554 / 2020 / 48**，与上轮收口持平；本轮未并入 BFF 新用例，0 fail、退出码 0。
- orchestrator 对账：**262 / 793 / 27** 持平；本轮未并入 orch 新用例。
- knowledge-platform **199 / 576 / 15**、data-platform **17 / 39 / 2**、config **12 / 44 / 2**、medical-tools **107 / 281 / 16** 均与上轮收口持平。
- vteRisk 口径校正：子串 `bun test vteRisk` 会误带 vteFactorExtract（bun 子串分词 OR 匹配），本轮改用明确路径取单文件口径：vteRisk **28 / 127 / 1**、factorExtract **6 / 17 / 1**，分别计数。
- python 对账：**28 passed** 持平；残留 1 条为 starlette / httpx 测试客户端 deprecation warning，非业务告警。
- Java 取证：本机 JDK17；monolith 独立 parent（java.version=21）不在根聚合内，其 117 个 `@SpringBootTest` 仍待 JDK21 工具链 + PG 可达后复跑，本轮未跑、未伪造通过。
- web 对账：**182 文件 / 1466 测试**全部通过，与上轮收口文件 / 用例数持平；本轮新增 bun:test 位于 `tests/unit/core`，不在 web vitest 扫描范围，web 侧未新增测试。磁盘清理后本轮 web vitest 一次跑通，未再出现 r18 的 tinypool worker `write EPIPE`（errno -4047）管道断裂。
- core 批次对账：并入本轮新文件后 **104 / 253 / 15**；新文件单文件口径 **7 / 26 / 1**，与批次计数自洽。
- knowledge 批次对账：**359 pass / 3 fail / 1190 expect / 362 tests / 34 文件**，3 例失败仍为既有 templateCatalog 污染观察项，与本轮新增无关。

## 三、本轮补测

### 3.1 MedicalAgentError 错误归一与序列化纯逻辑专项（MedicalAgentError.ts）
被测签名：`constructor(code, message, details?)`；`toJSON(): Record<string, unknown>`；`static from(error: unknown, code='INTERNAL_ERROR', details?)`。纯类、无 I/O；时间戳仅断言为数字且 >0，不写死具体值。经 `@/core/errors/index.js` 导出 `MedicalAgentError`、`ErrorCodes`。

新建 `tests/unit/core/MedicalAgentError.test.ts`，补 **7 例 / 26 expect**：

- **构造保留上下文并标记原型链**：`new MedicalAgentError('VALIDATION_ERROR', '参数缺失', { field: 'age' })`，断言 code / message / details 透传、`name='MedicalAgentError'`、timestamp 为数字且 >0、`instanceof Error` 与 `instanceof MedicalAgentError` 均成立。
- **details 缺省为 undefined**：不传 details 时 `err.details` 为 undefined，code 取自 `ErrorCodes.TOOL_NOT_FOUND`。
- **toJSON 序列化为纯对象**：返回含 name / code / message / details / timestamp / stack 的普通对象，断言各字段与 details 相等。
- **from 已是 MedicalAgentError 原样返回**：同一引用 `toBe(original)`，不二次包装，code 保留。
- **from 普通 Error 归一**：取 `error.message`，默认 code `INTERNAL_ERROR`，details.originalError 记录原始 message。
- **from 非 Error 原始值 String 归一**：传入数字 42 与自定义 code `EXTERNAL_SYSTEM_ERROR`，message 与 originalError 均归一为字符串 `'42'`。
- **details 与 originalError 合并且不被覆盖**：`{...details, originalError}` 中 originalError 在后，附加 `userId` 与 `originalError='x'` 同时保留，originalError 不被 details 覆盖。

> 说明：`ErrorCodes` 各常量为静态字典，按口径不强测；`toJSON` 的 `stack` 字段在不同运行时可能为 undefined / 字符串，断言仅覆盖稳定字段，不写死 stack 文本。

## 四、测试覆盖甄别结论与既有污染观察项
按既有口径扫描 `src/core`、`src/knowledge/retrieval`、`src/data-platform`、`src/data`、`src/resilience`、`src/knowledge/qc`、`src/knowledge/cds`、consult-agent 各纯模块，逐一读源码判定。

- **本轮补面**：`MedicalAgentError` 既有未被任何测试直测，本轮补齐构造、toJSON、`from` 三分支（同类引用 / 普通 Error / 非 Error 原始值）与 details 合并顺序，纯类无 IO。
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
- 本轮改动测试文件 `MedicalAgentError.test.ts` 单文件 eslint 复核：**0 error / 0 warning**（v22 node 直调 `eslint <file> --format json`，退出码 0，`messages` / `suppressedMessages` 均为空）。
- 测试风格遵循仓库既有硬约束：未用非空断言 `!`；未对可空类型 `as X`；未用 `any`；未用 `await expect(promise).resolves/.rejects`（本仓库类型定义下会触发 `@typescript-eslint/await-thenable` error）；可空 / 联合经 instanceof 或可选链收窄；数组标注 `T[]`；未对 `string|URL|Request` 做默认 `String(input)`。
- 本机全量 `eslint .` 与大目录在小堆内存下退出码 134（堆 / 原生内存 OOM），本轮未重跑全量；残留位置沿用历史快照明细只读复核，不凭旧快照新增全量计数结论。
- 全量快照基线对照：**1291 errors / 3289 warnings** 持平；`no-explicit-any` 残留 **0**。

## 六、源码改动说明
- 本轮**未改动任何业务源码 / 默认值 / 契约 / 返回形态**；未改动既有测试的断言与等待时长。
- 唯一改动测试侧：新增 `tests/unit/core/MedicalAgentError.test.ts` 一个纯逻辑用例文件；未改动既有测试文件。
- 未放宽断言、未跳过用例、未伪造通过；全部门禁均在本机实跑并取到真实退出码。

## 七、红线复核
- 未升级 Bun/Node/依赖版本，未切 TS6 试点；未改四套漂移 DDL（256/349/350/369）与 339 选型、role_permissions 事实来源、medical-qc 契约、369 快照回写、350 旧表、限流选项 B。
- `patientBilling.formatMoney` 与 `bill.formatMoney` 重复实现是否抽取共享，属生产重构决策，未获拍板前不擅合并；Switch 文字联动 UX 未获决策前不回退。
- monolith 117 个 `@SpringBootTest` 待 JDK21 工具链 + PG 可达；审计链 seq 1647 待测试库授权与备份——具备条件前不动，未伪造测试通过。
- CI Actions 并行 / 超时 / 缓存基线本地取不到，未改并发数 / 超时 / 缓存策略结论。
- 未 ALTER/DROP 表、未回填、未改上线契约、未放松生产限流；推送与日志未回显 token / 口令 / 密钥。
- BFF `modelHealthProbe` 定时器 flaky 仅作观察项：本轮未放宽断言、未改等待时长、未改业务源码。

## 八、遗留阻塞与下一步
- **既有 templateCatalog 漂移专项**：源码模板目录 id 已换代（OUTPATIENT_LITE / CARDIOLOGY_INPATIENT / GENERAL_SURGERY_INPATIENT / ICU_INPATIENT / AI_GENERATED），既有测试断言仍为旧 id；`fields` 模块级共享引用未深拷贝。待专项对齐模板契约与深拷贝口径后再改测试或源码，本轮不擅动。
- **HybridRetriever 编排专项**：待 KnowledgeGraph / 术语库夹具充分后，评估空 graph + 空 termsProvider 注入下的 registerKb / addChunk / removeDocumentChunks / debugStats / 基础检索路径断言，RRF/rerank 分数不写死绝对值。注意：本轮补测的是独立 `MedicalAgentError` 纯类，与挂起的 HybridRetriever 编排不是同一对象。
- **接入器未覆盖路径**：Api/Crawler 真实限流 sleep、robots 约定、cookie 会话；Crawler 多轮队列的跨页相对链接归一与异常页降级；待 fake 夹具可稳定复现后再补。
- **BFF 定时循环 flaky**：`modelHealthProbe` 20ms 间隔 + 短 sleep 用例在并行高负载下存在抖动空间；待专项稳定性批次评估 fake timer 注入 / 等待余量，或在 CI 串行 worker 下运行该批次。
- **磁盘与环境**：本轮 C 盘再度趋满（Free 0.24GB）经清理恢复至 1.35GB；后续低峰前优先确认可用空间，避免缓存 / 构建产物再次占满导致 EPIPE / OOM。
- **测试覆盖**：BFF/orchestrator/core 剩余未直测项经甄别为装配 / DB / WebSocket / 真实供应商 / 台账 / 端到端驱动；web 剩余未测项为请求封装、store 装配、mock 数据、浏览器耦合 SDK、纯静态字典与纯透传映射；大体量入口聚合器集成路径待 DB/网络环境可达后补真实缺口。
- **web Switch 文字联动**：a11y 改造后点说明文字不联动开关，是否恢复交互联动待产品/设计拍板，未获决策前不回退源码改造。
- **eslint 残留**：动态 `import()` 类型注解、type-only 混合块、no-duplicates、newline、import/first 等维持分级；随 simple-import-sort 独立分支或专项安全批次统一处理。
- **全量 eslint OOM**：本机单进程跑全量 SIGABRT，后续可评估分目录聚合或拆进程。
- **外部阻塞维持原状、不伪造通过**：monolith 117 个 `@SpringBootTest`、审计链 seq 1647；待拍板项维持 Bun 升级版本与隔离模型、web TS6 试点 D1–D6、四套 DDL + 339 选型、role_permissions 镜像、medical-qc 契约与权限口径、限流选项 B。
