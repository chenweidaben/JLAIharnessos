# 巡检简报 2026-11-30 23:30 轮（门禁回归留证 · BFF 探针定时循环 flaky 定性复核）

## 概要
本轮长期待机唤醒（约 81 分钟无新提交），起点 HEAD `020fc00a`（21:41:03 收口，web a11y clickableProps 工厂 1 文件 5 用例 + 门禁回归简报）。先复核现场基线（HEAD、三远端 SHA、工作区改动面、工具链、PG 状态、门禁进程残留），再在仓库内**实跑**本轮全部门禁（后端 tsc、web typecheck、BFF、orchestrator、python pytest、Java 聚合、web 全量 vitest）取真实退出码与计数，未沿用 `020fc00a` 旧基线数值充当本轮结果。

本轮 BFF 首次与 web 全量 vitest 并行运行时出现 **1 个定时循环时序抖动失败**；经源码复核、串行复跑 3 轮与 vitest 退出后全量干净重跑，定性为并行高负载下的定时器调度 flaky，**非源码回归、非真实断言缺陷**。本轮**未改动任何业务源码、未新增测试文件**，交付物仅本简报。

## 一、基线与现场
- 起点 HEAD：`020fc00ab441751fda7f9ecacfba0ab49fa22c78`；分支 `consult-agent-m86`；提交前本地 HEAD 与 origin / gitcode / mirror 三远端 `ls-remote refs/heads/consult-agent-m86` 逐字一致（三端 MATCH）。
- tracked 工作区：本轮开始前干净；本轮未新增测试 / 源码文件；其余 untracked 均为约定不入库的探针 / 台账 / 历史简报 / 构建产物（`target/`、`_rep*`、`_probe_*`、`_seed_*`、`schema-backup-*.sql`、本轮 `_rep_*_r5.txt/.ps1`、`web/vitest_*_r5.txt` 等）。
- 工具链：Node v22.23.2 / npm 10.9.8 / Bun 1.2.0（`C:\Users\lenovo\.bun\bin\bun.exe`）/ ESLint 9 + typescript-eslint 8.71.2 / Vitest 2.1.9 + jsdom 25.0.1 / JDK 17.0.19.10 hotspot / Maven 3.9.9 / python `.venv` pytest 9.2.0。
- PG16 5432 在监听（count=2）；无 bun / java / mvn / python / pytest 门禁进程残留。

## 二、门禁与回归取证（真实退出码）
| 门禁 / 批次 | 结果 | 退出码 |
|---|---|---:|
| 后端根 `tsc --noEmit`（4096 堆） | 0 error | **0** |
| 前端 web `bun run --cwd web typecheck` | 0 error | **0** |
| BFF 全目录单测（vitest 退出后干净重跑） | **545 pass / 0 fail / 1979 expect / 47 文件** | **0** |
| orchestrator 全目录单测 | **262 pass / 0 fail / 793 expect / 27 文件** | **0** |
| services-python pytest 全量（`services-python` 目录） | **28 passed / 1 warning** | **0** |
| Java 聚合 `mvn -f services-java/pom.xml test` | **BUILD SUCCESS**，Reactor 15 项全 SUCCESS；14 个 HIS 子模块 `No tests to run.`（无测试源码，非测试通过）；`[ERROR]` 计数 **0**；Failures **0** | **0** |
| web 全量 vitest（`--maxWorkers=2 --minWorkers=1`） | **181 Test Files / 1444 Tests 全部 passed**，Duration 1234.07s | **0** |

- BFF 对账：干净重跑 **545 / 1979 / 47**，与上轮收口持平；本轮未并入 BFF 新用例。
- orchestrator 对账：**262 / 793 / 27** 持平；本轮未并入 orch 新用例。
- python 对账：**28 passed** 持平；残留 1 条为 starlette/httpx 测试客户端 `StarletteDeprecationWarning`，非业务告警。
- Java 取证：本机 JDK17；monolith 独立 parent（java.version=21）不在根聚合内，其 117 个 `@SpringBootTest` 仍待 JDK21 工具链 + PG 可达后复跑，本轮未跑、未伪造通过。
- web 对账：**181 文件 / 1444 测试**，与上轮合并口径持平（已含上一轮 a11y 5 用例）；本轮未新增 web 测试。

## 三、BFF 探针定时循环 flaky 定性（专项取证）
### 3.1 现象
BFF 全量与 web 全量 vitest 并行启动时，`tests/unit/bff/agents/modelHealthProbe.test.ts` 中 1 用例失败：
- 用例：`startProbeLoop - 定时循环 > 重复启动先停旧循环，旧探针不再被调用`。
- 断言：`probeFn2.mock.calls.length ≥ 2`，实测 **Received: 1**；首次全量退出码 **1**（544 pass / 1 fail / 1979 expect / 47 文件）。

### 3.2 源码复核（排除真实回归）
被测源码 `src/bff/agents/modelHealthProbe.ts` `startProbeLoop`：进入函数先调用 `stopLoop()` 清除既有 `_timer`（`clearInterval(_timer)` 并置空），再 `setInterval` 注册新循环；重复启动先停旧循环的逻辑正确，旧探针不会被新循环继续调用。`probeOnce` 熔断 / 半开分支与本轮失败用例无关。

### 3.3 时序复跑取证
- 该用例间隔 `intervalSec = 0.02`（20ms），新循环启动后 `sleep(60ms)` 内断言新探针被调用 ≥2 次；计数依赖真实 `setInterval` 调度，在并行高负载（web vitest 双 worker + 多页面渲染）下定时器回调可能被延后，60ms 窗口内仅触发 1 次。
- web vitest 退出后，串行单跑该文件 **3 轮**：每轮 **12 pass / 0 fail / 48 expect**，退出码均 **0**；其中失败用例 3 轮全部通过（单次 93~94ms 级）。
- 随后 BFF 全目录干净重跑：**545 pass / 0 fail / 1979 expect / 47 文件**，退出码 **0**。

### 3.4 定性结论
- 判定为**并行调度高负载下的定时器时序抖动（flaky）**：源码停止旧循环逻辑正确，串行环境稳定绿；非业务回归、非断言口径错误。
- 本轮**未放宽断言阈值、未改动测试等待时长、未改动业务源码**；该用例仍保持 `probeFn1 ≤ 2`、`probeFn2 ≥ 2` 的原始口径。
- 遗留观察项：该用例与同文件其余定时循环用例（20ms 间隔 + 短 sleep）在并行压力下存在抖动空间，待专项稳定性批次统一评估 fake timer 注入或等待余量加固，本轮不单独改测试时序。

## 四、测试覆盖甄别结论（本轮无新增补测）
扫描 web `src/utils`、`src/knowledge`、`src/services`、`src/hooks`、`src/pwa`、`src/router`、`src/types`，BFF 顶层 / agents / utils 与 orchestrator 未测导出，逐一读源码判定；HTTP 请求封装、store 装配、mock 数据、浏览器 API 耦合单例、运行时服务 / IO 绑定类、React Hook、时间依赖、`import.meta.env` 耦合、纯静态字典、闭包绑定工厂维持不补。

- web `src/types/satisfaction.ts` `SATISFACTION_DIMENSIONS`：纯静态维度字典（6 项 key/label），无函数分支 / 兜底 / 校验，边际价值低，未补。
- orchestrator `factory.ts`：`createOrchestrator` / `createMockOrchestrator` 为多类实例装配 + 闭包绑定工厂，装配行为已由 `e2e.test.ts` / `engine.test.ts` 侧集成覆盖，未纳入纯单测。
- orchestrator `engine/state.ts` `WorkflowStateMachine`：纯内存状态机，已由 `tests/unit/orchestrator/stateMachine.test.ts` 全覆盖（迁移表逐边、非法跃迁抛错及 from/to、终态 / 可执行 / 可恢复判定、合法链、终态修复重跑），不重复补。
- orchestrator 其余未测项（`recorder` / `humanTaskHandler` / `snapshotService` / `directoryLoader` / 各 `executors`）为运行时服务、持久化、目录 IO 或节点执行器集成路径，待 DB/网络环境可达后补真实缺口。
- BFF `routes/*` / `aggregators/*`（海量请求封装与聚合装配）、`services/api/*`、`store/*`、`mock/*` 为 IO / 装配 / 数据耦合，不纳入纯单测。

## 五、eslint 取证
本轮无新增 / 修改测试文件，单文件 eslint 不适用；本机全量 `eslint .` 与大目录在小堆内存下退出码 134（堆/原生内存 OOM），本轮未重跑全量；残留位置沿用历史快照明细只读复核，不凭旧快照新增全量计数结论。

- 全量快照基线对照：**1291 errors / 3289 warnings** 持平；`no-explicit-any` 残留 **0**。

## 六、源码改动说明
- 本轮**未改动任何业务源码 / 默认值 / 契约 / 返回形态**，也未改动既有测试断言与等待时长；仅做门禁实跑、flaky 定性复核与纯模块甄别。
- 未放宽断言、未跳过用例、未伪造通过；BFF 首次并行失败已如实留痕并在串行 / 干净重跑后取到全绿退出码。

## 七、红线复核
- 未升级 Bun/Node/依赖版本，未切 TS6 试点；未改四套漂移 DDL（256/349/350/369）与 339 选型、role_permissions 事实来源、medical-qc 契约、369 快照回写、350 旧表、限流选项 B。
- `patientBilling.formatMoney` 与 `bill.formatMoney` 重复实现是否抽取共享，属生产重构决策，未获拍板前不擅合并。
- monolith 117 个 `@SpringBootTest` 待 JDK21 工具链 + PG 可达；审计链 seq 1647 待测试库授权与备份——具备条件前不动，未伪造测试通过。
- CI Actions 并行/超时/缓存基线本地取不到，未改并发数/超时/缓存策略结论。
- 未 ALTER/DROP 表、未回填、未改上线契约、未放松生产限流；推送与日志未回显 token / 口令 / 密钥。

## 八、遗留阻塞与下一步
- **BFF 定时循环 flaky**：`modelHealthProbe` 20ms 间隔 + 短 sleep 用例在并行高负载下存在抖动空间；待专项稳定性批次评估 fake timer 注入 / 等待余量，或在 CI 串行 worker 下运行该批次。
- **测试覆盖**：BFF/orchestrator 剩余未直测项经甄别为装配 / DB / WebSocket / 真实供应商 / 台账 / 端到端驱动；web 剩余未测项为请求封装、store 装配、mock 数据、浏览器耦合 SDK、纯静态字典与纯透传映射；大体量入口聚合器集成路径待 DB/网络环境可达后补真实缺口。
- **web Switch 文字联动**：a11y 改造后点说明文字不联动开关，是否恢复交互联动待产品/设计拍板，未获决策前不回退源码改造。
- **eslint 残留**：动态 `import()` 类型注解、type-only 混合块、no-duplicates、newline、import/first 等维持分级；随 simple-import-sort 独立分支或专项安全批次统一处理。
- **全量 eslint OOM**：本机单进程跑全量 SIGABRT，后续可评估分目录聚合或拆进程。
- **外部阻塞维持原状、不伪造通过**：monolith 117 个 `@SpringBootTest`、审计链 seq 1647；待拍板项维持 Bun 升级版本与隔离模型、web TS6 试点 D1–D6、四套 DDL + 339 选型、role_permissions 镜像、medical-qc 契约与权限口径、限流选项 B。
