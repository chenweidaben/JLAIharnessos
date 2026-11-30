# 巡检简报 2026-12-01 01:40 轮（门禁回归留证 · DAG 校验分支专项补测）

## 概要
本轮长期待机唤醒（约 100 分钟无新提交），起点 HEAD `6962a353`（23:31:45 收口，纯回归 + BFF 探针 flaky 定性简报，无新测试）。先复核现场基线（HEAD、三远端 SHA、工作区改动面、工具链、PG 状态、门禁进程残留），再在仓库内**实跑**本轮全部门禁（后端 tsc、web typecheck、BFF、orchestrator、python pytest、Java 聚合、web 全量 vitest）取真实退出码与计数，未沿用旧基线数值充当本轮结果。

本轮甄别 `src/pages/builder/dag.ts` 纯图论/校验模块时，发现既有 `builder.test.ts` 仅覆盖主路径与少量 issue code，多条校验分支未直接断言；据此新增纯内存确定性测试 `web/tests/pages/builder/dag.test.ts`（22 用例），覆盖入口/终点/重复 ID/悬挂边、各节点类型配置合法性、条件分支端口完整性、循环体入口、人工/子智能体/延时配置、智能体元信息校验，以及 `detectCycle` / `reachableNodes` 边界与 `defaultAgentMeta` 默认快照。除该测试文件与本简报外，**未改动任何业务源码、既有测试断言或等待时长**。

## 一、基线与现场
- 起点 HEAD：`6962a3530189de843aead949b2ac32a547b531bf`；分支 `consult-agent-m86`；提交前本地 HEAD 与 origin / gitcode / mirror 三远端 `ls-remote refs/heads/consult-agent-m86` 逐字一致（三端 MATCH）。
- tracked 工作区：本轮开始前干净；本轮仅新增 1 个测试文件 + 本简报；其余 untracked 均为约定不入库的探针 / 台账 / 历史简报 / 构建产物（`target/`、`_rep*`、`_probe_*`、`_seed_*`、`schema-backup-*.sql`、本轮 `_rep_*_r6.txt/.ps1`、`web/vitest_*_r6.txt` 等）。
- 工具链：Node v22.23.2 / npm 10.9.8 / Bun 1.2.0（`C:\Users\lenovo\.bun\bin\bun.exe`）/ ESLint 9 + typescript-eslint 8.71.2 / Vitest 2.1.9 + jsdom 25.0.1 / JDK 17.0.19.10 hotspot / Maven 3.9.9 / python `.venv` pytest 9.2.0。
- PG16 5432 在监听（count=2）；无 bun / java / mvn / python / pytest 门禁进程残留；现存 node 进程启动时间为 11/28 常驻，非本轮门禁残留。

## 二、门禁与回归取证（真实退出码）
| 门禁 / 批次 | 结果 | 退出码 |
|---|---|---:|
| 后端根 `tsc --noEmit`（4096 堆） | 0 error | **0** |
| 前端 web `bun run --cwd web typecheck`（并入新测试后复跑） | 0 error | **0** |
| BFF 全目录单测 | **545 pass / 0 fail / 1979 expect / 47 文件** | **0** |
| orchestrator 全目录单测 | **262 pass / 0 fail / 793 expect / 27 文件** | **0** |
| services-python pytest 全量（`services-python` 目录） | **28 passed / 1 warning** | **0** |
| Java 聚合 `mvn -f services-java/pom.xml test` | **BUILD SUCCESS**，Reactor 15 项全 SUCCESS；14 个 HIS 子模块 `No tests to run.`（无测试源码，非测试通过）；`[ERROR]` 计数 **0**；Failures **0** | **0** |
| web 全量 vitest（`--maxWorkers=2 --minWorkers=1`） | **181 Test Files / 1444 Tests 全部 passed**，Duration 1217.83s | **0** |
| web 新增 `dag.test.ts` 串行单跑（`--maxWorkers=1 --minWorkers=1`） | **1 文件 / 22 Tests passed**，Duration 7.18s | **0** |

- BFF 对账：**545 / 1979 / 47**，与上轮收口持平；本轮未并入 BFF 新用例。
- orchestrator 对账：**262 / 793 / 27** 持平；本轮未并入 orch 新用例。
- python 对账：**28 passed** 持平；残留 1 条为 starlette/httpx 测试客户端 `StarletteDeprecationWarning`，非业务告警。
- Java 取证：本机 JDK17；monolith 独立 parent（java.version=21）不在根聚合内，其 117 个 `@SpringBootTest` 仍待 JDK21 工具链 + PG 可达后复跑，本轮未跑、未伪造通过。
- web 对账：全量 **181 文件 / 1444 测试**通过；该全量批次在新测试文件写入前启动，故 181 文件口径**不含** `dag.test.ts`；新文件随后串行单跑 **22 passed** 取证，并入后 web 测试合计口径为 **182 文件 / 1466 测试**（供下轮对账参照，本轮全量计数仍以 181/1444 实跑为准）。

## 三、本轮新增测试：DAG 校验分支专项
被测源码 `src/pages/builder/dag.ts`：纯图论校验模块，无 IO / 浏览器 API / 时钟依赖；导出 `detectCycle`（Kahn 拓扑环检测）、`reachableNodes`（BFS 可达，纳入 loop.bodyEntry / parallelBranches.entryNode / fallbackNode / compensationNode 结构化入口）、`validateWorkflow`（多分支校验）、`defaultAgentMeta`。

既有 `tests/pages/builder/builder.test.ts` 已覆盖：空工作流、合法线性通过、主图回环 `CYCLE_DETECTED`、不可达 `UNREACHABLE_NODE`、loop 结构化入口可达、`TOOL_EMPTY`、`KB_EMPTY`、`PARALLEL_NO_BRANCH`、`AGENT_ID_INVALID`，以及 graph.ts 往返转换与 store 撤销/重做等。新增 `dag.test.ts` 补齐此前未直接断言的分支：

- **图论边界**：无环工作流 `detectCycle` 返回 `[]`；缺开始节点时 `reachableNodes` 返回空集。
- **入口 / 终点 / 结构**：`NO_ENTRY`、`MULTIPLE_ENTRY`、`NO_TERMINAL`、`DUPLICATE_NODE_ID`、`DANGLING_EDGE`；`START_HAS_INPUT`（warning）、`END_HAS_OUTPUT`（error）。
- **节点类型配置**：`LLM_NO_TEMPLATE`、`TOOL_NOT_FOUND`（warning，非内置工具）、`KNOWLEDGE_NOT_FOUND`（warning，未知知识库）、`RAG_NO_QUERY`、`MISSING_PORT`（条件分支端口缺出线）、`LOOP_NO_BODY`（缺 bodyEntry / 入口节点不存在两种情形）、`HUMAN_NO_ROLE`、`SUBAGENT_EMPTY`、`DELAY_INVALID`。
- **元信息校验**：`AGENT_NAME_EMPTY`、`DISCLAIMER_EMPTY`（warning）。
- **默认快照**：`defaultAgentMeta` 默认 id/model/temperature/空工具与知识库/免责声明文案完整性。

夹具与既有 builder 测试保持同一构造口径（`BuilderNode` / `BuilderEdge`）；断言均为纯内存确定性结果，不挂载 React Flow 画布、不触发网络与持久化。

## 四、测试覆盖甄别结论（其余项维持不补）
扫描 web `src/utils`、`src/knowledge`、`src/services`、`src/hooks`、`src/pwa`、`src/router`、`src/types`、`src/pages/builder`，BFF 顶层 / agents / utils 与 orchestrator 未测导出，逐一读源码判定；HTTP 请求封装、store 装配、mock 数据、浏览器 API 耦合单例、运行时服务 / IO 绑定类、React Hook、时间依赖、`import.meta.env` 耦合、纯静态字典、闭包绑定工厂维持不补。

- web 未测 utils（`cdi` / `cga` / `dischargePlan` / `followupAppt` / `mdt` / `mdtTreatmentPlan` / `nutritionConsult` / `picc` / `rehabTreatment` / `satisfactionSurvey` / `sbar` / `stopbang` / `transfusionReaction` 等）：导出物为纯静态 `LABEL` / `COLOR` 字典，无函数分支 / 兜底 / 校验，边际价值低，未补。
- web `src/utils/performance.ts`：`useDebounce` / `useThrottle` / `useVirtualList` 为 React Hook，`reportWebVitals` 耦合浏览器性能 API，不纳入纯单测。
- web `src/utils/patientBilling.ts` `formatMoney`：与 `bill.ts` `formatMoney` 重复实现是否抽取共享属生产重构决策，待拍板前不擅合并、不单独补测。
- web `src/utils/responsive.ts`：`getDeviceType` / `getLayoutClass` / `getNavMode` / `getGridColumns` / `resolveFontSize` / `shouldUseCardTable` 已由 `tests/unit/responsiveBreakpoints.test.ts` 覆盖边界值、NaN/负数/Infinity 兜底与四舍五入，不重复补。
- web `src/services/authMapper.ts` `toAuthUser`：纯字段透传、无分支映射，低价值，未补。
- BFF 纯工具模块（`mask` / `desensitizeAdapter` / `queryCache` / `idempotencyHash` / `csrf` / `permissions` / `securityHeaders` / `prompt/*` / `contextSummary` / `multimodality` / `kbSearchTool` / `userView` / `toolRegistry` 纯聚合与排序函数等）均已有对应单测；`medmuseRepo` / `roundReportService` / `toolRegistry` 执行器 / `agentEngine` / `agentContext` 为 DB / 运行时 / 引擎装配路径，待 DB 环境可达后补集成缺口。
- BFF `routes/*` / `aggregators/*`、web `services/api/*`、`store/*`、`mock/*` 为 IO / 装配 / 数据耦合，不纳入纯单测。

## 五、eslint 取证
- 新增测试文件 `web/tests/pages/builder/dag.test.ts` 单文件 `eslint --format json`：**0 error / 0 warning**，`fatalErrorCount=0`，退出码 **0**。
- 本机全量 `eslint .` 与大目录在小堆内存下退出码 134（堆/原生内存 OOM），本轮未重跑全量；残留位置沿用历史快照明细只读复核，不凭旧快照新增全量计数结论。
- 全量快照基线对照：**1291 errors / 3289 warnings** 持平；`no-explicit-any` 残留 **0**。

## 六、源码改动说明
- 本轮**未改动任何业务源码 / 默认值 / 契约 / 返回形态**，也未改动既有测试断言与等待时长；仅新增 1 个纯内存测试文件与本简报。
- 未放宽断言、未跳过用例、未伪造通过；全部门禁均在本机实跑并取到真实退出码。

## 七、红线复核
- 未升级 Bun/Node/依赖版本，未切 TS6 试点；未改四套漂移 DDL（256/349/350/369）与 339 选型、role_permissions 事实来源、medical-qc 契约、369 快照回写、350 旧表、限流选项 B。
- `patientBilling.formatMoney` 与 `bill.formatMoney` 重复实现是否抽取共享，属生产重构决策，未获拍板前不擅合并；Switch 文字联动 UX 未获决策前不回退。
- monolith 117 个 `@SpringBootTest` 待 JDK21 工具链 + PG 可达；审计链 seq 1647 待测试库授权与备份——具备条件前不动，未伪造测试通过。
- CI Actions 并行/超时/缓存基线本地取不到，未改并发数/超时/缓存策略结论。
- 未 ALTER/DROP 表、未回填、未改上线契约、未放松生产限流；推送与日志未回显 token / 口令 / 密钥。
- BFF `modelHealthProbe` 定时器 flaky 仅作观察项：本轮未放宽断言、未改等待时长、未改业务源码。

## 八、遗留阻塞与下一步
- **BFF 定时循环 flaky**：`modelHealthProbe` 20ms 间隔 + 短 sleep 用例在并行高负载下存在抖动空间；待专项稳定性批次评估 fake timer 注入 / 等待余量，或在 CI 串行 worker 下运行该批次。
- **测试覆盖**：BFF/orchestrator 剩余未直测项经甄别为装配 / DB / WebSocket / 真实供应商 / 台账 / 端到端驱动；web 剩余未测项为请求封装、store 装配、mock 数据、浏览器耦合 SDK、纯静态字典与纯透传映射；大体量入口聚合器集成路径待 DB/网络环境可达后补真实缺口。
- **web Switch 文字联动**：a11y 改造后点说明文字不联动开关，是否恢复交互联动待产品/设计拍板，未获决策前不回退源码改造。
- **eslint 残留**：动态 `import()` 类型注解、type-only 混合块、no-duplicates、newline、import/first 等维持分级；随 simple-import-sort 独立分支或专项安全批次统一处理。
- **全量 eslint OOM**：本机单进程跑全量 SIGABRT，后续可评估分目录聚合或拆进程。
- **外部阻塞维持原状、不伪造通过**：monolith 117 个 `@SpringBootTest`、审计链 seq 1647；待拍板项维持 Bun 升级版本与隔离模型、web TS6 试点 D1–D6、四套 DDL + 339 选型、role_permissions 镜像、medical-qc 契约与权限口径、限流选项 B。
