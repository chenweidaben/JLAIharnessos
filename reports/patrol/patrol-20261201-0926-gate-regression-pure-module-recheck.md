# 巡检简报 2026-12-01 09:26 轮（门禁回归留证 · 纯模块四次甄别无新增补测）

## 概要
本轮长期待机唤醒（约 152 分钟无新提交），起点 HEAD `aa28ad35`（06:29:03 收口，门禁回归 + 纯模块三次甄别，1 文件 +66）。先复核现场基线（HEAD、三远端 SHA、工作区改动面、工具链、PG 状态、门禁进程残留），再在仓库内**实跑**本轮全部门禁（后端 tsc、web typecheck、BFF、orchestrator、python pytest、Java 聚合、web 全量 vitest）取真实退出码与计数，未沿用旧基线数值充当本轮结果。

本轮在既有 web / BFF / orchestrator / python / core / resilience / cache / medical-tools / security 甄别基础上，补做 web 一级目录与 `tests/unit` 目录对照（`monitoring` / `hooks` / `knowledge`）；证据充分的零 IO 纯函数分支前几轮已补齐，本轮未发现新的可确定性断言缺口，**未新增测试文件、未改动任何业务源码、既有断言与等待时长保持不变**，交付物仅本简报。

## 一、基线与现场
- 起点 HEAD：`aa28ad35418d2fec5dc333f18bef43eabfa12797`；分支 `consult-agent-m86`；提交前本地 HEAD 与 origin / gitcode / mirror 三远端 `ls-remote refs/heads/consult-agent-m86` 逐字一致（三端 MATCH）。
- tracked 工作区：本轮开始前干净；本轮未新增测试 / 源码文件；其余 untracked 均为约定不入库的探针 / 台账 / 历史简报 / 构建产物（`target/`、`_rep*`、`_probe_*`、`_seed_*`、`schema-backup-*.sql`、本轮 `_rep_*_r9.txt/.ps1`、`web/vitest_out_r9.txt` 等）。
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
| Java 聚合 `mvn -f services-java/pom.xml test` | **BUILD SUCCESS**，Reactor 15 项全 SUCCESS；14 个 HIS 子模块 `No tests to run.`（无测试源码，非测试通过）；`[ERROR]` 计数 **0**；Failures **0** | **0** |
| web 全量 vitest（`--maxWorkers=2 --minWorkers=1`） | **182 Test Files / 1466 Tests 全部 passed**，Duration 1235.88s | **0** |

- BFF 对账：**545 / 1979 / 47**，与上轮收口持平；本轮未并入 BFF 新用例。
- orchestrator 对账：**262 / 793 / 27** 持平；本轮未并入 orch 新用例。
- python 对账：**28 passed** 持平；残留 1 条为 starlette/httpx 测试客户端 `StarletteDeprecationWarning`，非业务告警。
- Java 取证：本机 JDK17；monolith 独立 parent（java.version=21）不在根聚合内，其 117 个 `@SpringBootTest` 仍待 JDK21 工具链 + PG 可达后复跑，本轮未跑、未伪造通过。
- web 对账：**182 文件 / 1466 测试**通过；与上轮收口口径（182 / 1466）一致；本轮未新增 web 测试。

## 三、测试覆盖甄别结论（本轮无新增补测）
按既有口径扫描 web `src/utils`、`src/knowledge`、`src/services`、`src/pages/builder`，BFF 顶层 / agents / utils / view，orchestrator engine / nodes / pack / trigger，python `app/core` 与 `app/api`，`src/core`、`src/resilience`、`src/cache`、`src/medical-tools`、`src/security`，并补做 web 一级目录对照，逐一读源码判定；HTTP 请求封装、store 装配、mock 数据、浏览器 API 耦合单例、运行时服务 / IO 绑定类、React Hook、时间依赖、`import.meta.env` 耦合、纯静态字典、闭包绑定工厂维持不补。

- **web 一级目录对照**：`api` / `services` 为 HTTP 请求封装；`assets` / `styles` 为静态资源；`mock` 为 mock 数据；`router` 为路由装配；`types` 为纯类型定义；`components` / `pages` 为 React 组件 / DOM 事件耦合；以上均不纳入纯单测。
- **web monitoring**：`src/monitoring/index.ts` 为单例 `MonitoringSDK`，耦合 `window.onerror` / `addEventListener('unhandledrejection')` / `navigator.sendBeacon` / `PerformanceObserver` / `Date.now()` / `Math.random()` / `console`；内部 `pushBreadcrumb` 私有且含时钟戳，无可独立断言的零 IO 纯函数，排除纯单测。
- **web hooks**：`useAlert` / `useChatStream` / `useOnlineStatus` 三个 Hook 均已有对应 `tests/unit/hooks/*.test.ts`；`index.ts` 为 barrel 导出。
- **web knowledge**：`templates/templateCatalog.ts` 已由 `templateCatalog.test.ts` 覆盖。
- **web utils 未测项**：`cdi` / `cga` / `dischargePlan` / `followupAppt` / `mdt` / `mdtTreatmentPlan` / `nutritionConsult` / `picc` / `rehabTreatment` / `satisfactionSurvey` / `sbar` / `stopbang` / `transfusionReaction` 导出物为纯静态 `LABEL` / `COLOR` 字典与常量；`performance.ts` 为 React Hook + web-vitals 浏览器耦合；`patientBilling.ts` `formatMoney` 与 `bill.ts` 重复实现待拍板；`authMapper.ts` `toAuthUser` 为纯字段透传；`responsive.ts` 已由 `responsiveBreakpoints.test.ts` 全覆盖。
- **medical-tools 规则模块**：`research/cohortRuleEngine.ts`、`order/cdsRules.ts`、`nursing/barthelAdl.ts`、`nutritionScreening.ts`、`psychScreening.ts`、`vte/vteAnticoag.ts` 已由对应 unit / integration 用例覆盖；`vte/vteFactorExtract.ts` 主函数为 async + LLM/fetch IO 路径，内部 `factorCatalog` 私有未导出；其余 nursing / operations / quality 规则与聚合器为工具链装配 / mock 数据耦合。
- **security 安全域**：`encryption/HashUtils.ts` 基础哈希 / 带盐哈希 / 盐值生成 / HMAC / 时序安全比较 / PBKDF2 / bcrypt / 令牌生成已由 `encryption.test.ts` 全覆盖；`outputGuard` / `audit` / `classification` / `compliance` / `desensitization` / `encryption` / `input` / `mfa` / `permission` 均有对应单测；剩余未直测源码为审计存储 / 会话管理 / 密钥管理 / 报告生成等 IO 绑定或装配类。
- **orchestrator**：`runtime.ts` 为纯类型定义 + `defaultSleep`（`setTimeout` 时钟依赖）；`humanTaskHandler.ts` 为内存任务处理 + metrics 集成路径；`resolver.ts` `createReferenceResolver` 为运行时服务绑定的闭包工厂；其余 engine / nodes / pack / trigger 纯函数均已有对应单测。
- **python**：`app/core` 纯判定 / 脱敏 / 限流计数已由 `test_core_pure.py` 覆盖；`app/api/*` 路由模块无模块级纯函数（解析 / 评分逻辑在处理器内，耦合 FastAPI 依赖注入）。
- **BFF**：`agentAdmission.ts` 状态迁移 / 记录校验 / 视图映射 / 干预计数归一与聚合纯函数已由 `agentAdmission.test.ts` 全覆盖；`toolRegistry.ts` 参数规范化 / 超支聚合 / 随访排序纯函数已测；`medmuseRepo` / `roundReportService` / 执行器 / `agentEngine` / `agentContext` 为 DB / 运行时 / 引擎装配路径。
- **core / resilience / cache**：`draftHash.ts` 稳定字段哈希已由 `consult-agent/draftHash.test.ts` 覆盖；`LogFormatter.ts` 已由 `logging.test.ts` 覆盖；`ConcurrencyLimiter` 异步信号量已在 `resilience/bulkhead.test.ts` 覆盖；cache 各类由 `cache.test.ts` 覆盖。

## 四、eslint 取证
本轮无新增 / 修改测试文件，单文件 eslint 不适用；本机全量 `eslint .` 与大目录在小堆内存下退出码 134（堆/原生内存 OOM），本轮未重跑全量；残留位置沿用历史快照明细只读复核，不凭旧快照新增全量计数结论。

- 全量快照基线对照：**1291 errors / 3289 warnings** 持平；`no-explicit-any` 残留 **0**。

## 五、源码改动说明
- 本轮**未改动任何业务源码 / 默认值 / 契约 / 返回形态**，也未改动既有测试断言与等待时长；仅做门禁实跑与纯模块四次甄别。
- 未放宽断言、未跳过用例、未伪造通过；全部门禁均在本机实跑并取到真实退出码。

## 六、红线复核
- 未升级 Bun/Node/依赖版本，未切 TS6 试点；未改四套漂移 DDL（256/349/350/369）与 339 选型、role_permissions 事实来源、medical-qc 契约、369 快照回写、350 旧表、限流选项 B。
- `patientBilling.formatMoney` 与 `bill.formatMoney` 重复实现是否抽取共享，属生产重构决策，未获拍板前不擅合并；Switch 文字联动 UX 未获决策前不回退。
- monolith 117 个 `@SpringBootTest` 待 JDK21 工具链 + PG 可达；审计链 seq 1647 待测试库授权与备份——具备条件前不动，未伪造测试通过。
- CI Actions 并行/超时/缓存基线本地取不到，未改并发数/超时/缓存策略结论。
- 未 ALTER/DROP 表、未回填、未改上线契约、未放松生产限流；推送与日志未回显 token / 口令 / 密钥。
- BFF `modelHealthProbe` 定时器 flaky 仅作观察项：本轮未放宽断言、未改等待时长、未改业务源码。

## 七、遗留阻塞与下一步
- **BFF 定时循环 flaky**：`modelHealthProbe` 20ms 间隔 + 短 sleep 用例在并行高负载下存在抖动空间；待专项稳定性批次评估 fake timer 注入 / 等待余量，或在 CI 串行 worker 下运行该批次。
- **测试覆盖**：BFF/orchestrator/core 剩余未直测项经甄别为装配 / DB / WebSocket / 真实供应商 / 台账 / 端到端驱动；web 剩余未测项为请求封装、store 装配、mock 数据、浏览器耦合 SDK、纯静态字典与纯透传映射；大体量入口聚合器集成路径待 DB/网络环境可达后补真实缺口。
- **web Switch 文字联动**：a11y 改造后点说明文字不联动开关，是否恢复交互联动待产品/设计拍板，未获决策前不回退源码改造。
- **eslint 残留**：动态 `import()` 类型注解、type-only 混合块、no-duplicates、newline、import/first 等维持分级；随 simple-import-sort 独立分支或专项安全批次统一处理。
- **全量 eslint OOM**：本机单进程跑全量 SIGABRT，后续可评估分目录聚合或拆进程。
- **外部阻塞维持原状、不伪造通过**：monolith 117 个 `@SpringBootTest`、审计链 seq 1647；待拍板项维持 Bun 升级版本与隔离模型、web TS6 试点 D1–D6、四套 DDL + 339 选型、role_permissions 镜像、medical-qc 契约与权限口径、限流选项 B。
