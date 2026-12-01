# 巡检简报 2026-12-01 11:31 轮（门禁回归留证 · data-platform 标识符转义纯函数补测）

## 概要
本轮长期待机唤醒（约 96 分钟无新提交），起点 HEAD `65c0c478`（09:27:53 收口，门禁回归 + 纯模块四次甄别，1 文件 +69）。先复核现场基线（HEAD、三远端 SHA、工作区改动面、工具链、PG 状态、门禁进程残留），再在仓库内**实跑**本轮全部门禁（后端 tsc、web typecheck、BFF、orchestrator、python pytest、Java 聚合、web 全量 vitest）取真实退出码与计数，未沿用旧基线数值充当本轮结果。

本轮在既有覆盖基础上补扫 src 一级目录与 `tests/unit` 对照，定位到 `src/data-platform/dataQuality.ts` 导出的 SQL 标识符转义纯函数 `qi()` 此前未被任何单测引用；为其补齐零 IO 内存断言 7 例。其余未测模块经甄别为 DB 事务 / 外部供应商装配 / 浏览器 SDK / React 组件 / 纯静态字典 / 类型定义，不纳入纯单测。

## 一、基线与现场
- 起点 HEAD：`65c0c47818694b34e37fdbea2fe8e756c982cf3b`；分支 `consult-agent-m86`；提交前本地 HEAD 与 origin / gitcode / mirror 三远端 `ls-remote refs/heads/consult-agent-m86` 逐字一致（三端 MATCH）。
- tracked 工作区：本轮开始前干净；新增 1 个 bun:test 测试文件（见第三节）；其余 untracked 均为约定不入库的探针 / 台账 / 历史简报 / 构建产物（`target/`、`_rep*`、`_probe_*`、`_seed_*`、`schema-backup-*.sql`、本轮 `_rep_*_r10.txt/.ps1`、`web/vitest_out_r10.txt` 等）。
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
| web 全量 vitest（`--maxWorkers=2 --minWorkers=1`） | **182 Test Files / 1466 Tests 全部 passed**，Duration 1294.47s | **0** |

- BFF 对账：**545 / 1979 / 47**，与上轮收口持平；本轮未并入 BFF 新用例。
- orchestrator 对账：**262 / 793 / 27** 持平；本轮未并入 orch 新用例。
- python 对账：**28 passed** 持平；残留 1 条为 starlette/httpx 测试客户端 `StarletteDeprecationWarning`，非业务告警。
- Java 取证：本机 JDK17；monolith 独立 parent（java.version=21）不在根聚合内，其 117 个 `@SpringBootTest` 仍待 JDK21 工具链 + PG 可达后复跑，本轮未跑、未伪造通过。
- web 对账：**182 文件 / 1466 测试**通过；本轮新增 bun:test 位于 `tests/unit/data-platform`，不在 web vitest 扫描范围，web 计数与上轮持平；web 侧未新增测试。
- 本轮新增 bun:test 单文件串行（`bun test tests/unit/data-platform/dataQuality.test.ts`）：**7 pass / 0 fail / 10 expect / 1 文件**，退出码 **0**；文件级 eslint **0 error / 0 warning**。

## 三、本轮补测：data-platform 标识符转义纯函数
- 被测源码：`src/data-platform/dataQuality.ts` 导出的 `qi(name: string): string`——SQL 标识符以双引号包裹，内部双引号翻倍转义（`"` → `""`）；不做字符合法性校验。该函数为安全敏感的注入防护纯逻辑，零 IO、无时钟 / 随机数 / 浏览器 API 依赖。
- 加载安全性核查：模块对 `../db/pool.js` 为内联 `type` 导入（编译期擦除，运行时不加载连接池）；运行时值依赖仅 `../db/rowText.js`（纯文本化工具，已由 `tests/unit/db/rowText.test.ts` 覆盖）；`pool.ts` 模块级仅声明惰性 `null` 变量，无模块级建连。测试可纯内存运行。
- 新增测试：`tests/unit/data-platform/dataQuality.test.ts`（bun:test，7 例）：
  1. 普通标识符以双引号包裹（`patient` / `visit_detail` / `col1`）；
  2. 单个内部双引号翻倍（`a"b` → `"a""b"`）；
  3. 连续双引号逐个翻倍（`a""b` → `"a""""b"`）；
  4. 首尾双引号同样翻倍（`"x"` → `"""x"""`）；
  5. 空字符串包裹为一对双引号；
  6. 中文 / 空格 / 连字符原样包裹，不做合法性校验；
  7. 反斜杠原样保留（双引号字符串内不作为转义符）。
- 同模块其余导出：`checkRule` 为 async + DB 执行器 IO 路径，不在纯单测范围；`lakehouseEtl.ts` 导出的 `runLakehousePipeline` / `runSingleJob` 均为 DB 事务加工编排，私有 `toIso` / `lastWatermarkSql` / `keyOf` 未导出，不纳入纯单测。

## 四、测试覆盖甄别结论
按既有口径扫描 web `src/utils`、`src/knowledge`、`src/services`、`src/pages/builder`、`src/monitoring`、`src/hooks`，BFF 顶层 / agents / utils / view，orchestrator engine / nodes / pack / trigger，python `app/core` 与 `app/api`，`src/core`、`src/resilience`、`src/cache`、`src/medical-tools`、`src/security`、`src/saga`、`src/db`，并补扫 `src/data-platform`、`src/internet-hospital`，逐一读源码判定。

- **saga 编排器**：`src/saga/saga.ts` 的 `runSaga` 为依赖注入式纯编排（action / compensate / hooks 由调用方传入，无外部 IO），成功顺序执行、正向失败逆序补偿、补偿失败升级 `SagaCompensationError`、无补偿步骤跳过、异步 action 五分支已由 `tests/unit/saga.test.ts` 全覆盖。
- **db 行值工具**：`src/db/rowText.ts` 的 `toText` / `toTextOrNull` 已由 `tests/unit/db/rowText.test.ts` 全覆盖。
- **data-platform**：除 `qi` 外，`checkRule` 与湖仓 ETL 全链路为 DB 事务路径，不纳入纯单测。
- **internet-hospital**：实名 / 微信登录的 LocalDemo / Real / ThirdParty Provider 为外部供应商 / IO 装配，`types.ts` 为纯类型定义，不纳入纯单测。
- **web 一级目录对照**：`api` / `services` 为 HTTP 请求封装；`assets` / `styles` 为静态资源；`mock` 为 mock 数据；`router` 为路由装配；`types` 为纯类型定义；`components` / `pages` 为 React 组件 / DOM 事件耦合；`monitoring` 为浏览器单例 SDK（`window` / `navigator.sendBeacon` / `PerformanceObserver` / `Date.now()` / `Math.random()` 耦合）；`hooks` 三个 Hook 与 `knowledge/templateCatalog` 均已有测试。
- **web utils 未测项**：系列 `LABEL` / `COLOR` 纯静态字典、React Hook + web-vitals 耦合、`formatMoney` 重复实现待拍板、纯字段透传映射维持不补。
- **medical-tools / security / orchestrator / python / BFF / core / resilience / cache**：覆盖结论沿用前轮——规则与聚合器为工具链装配 / mock 耦合，安全哈希 / 脱敏 / 信号量 / 缓存 / 纯判定已测，剩余为 DB / WebSocket / 真实供应商 / 台账 / 端到端驱动。

## 五、eslint 取证
- 本轮新增测试文件单文件 eslint：**0 error / 0 warning**（`npx eslint tests/unit/data-platform/dataQuality.test.ts --format json`，退出码 0）。
- 本机全量 `eslint .` 与大目录在小堆内存下退出码 134（堆/原生内存 OOM），本轮未重跑全量；残留位置沿用历史快照明细只读复核，不凭旧快照新增全量计数结论。
- 全量快照基线对照：**1291 errors / 3289 warnings** 持平；`no-explicit-any` 残留 **0**。

## 六、源码改动说明
- 本轮**未改动任何业务源码 / 默认值 / 契约 / 返回形态**，也未改动既有测试断言与等待时长；仅新增 1 个纯函数单测文件并完成门禁实跑与甄别。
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
- **测试覆盖**：BFF/orchestrator/core 剩余未直测项经甄别为装配 / DB / WebSocket / 真实供应商 / 台账 / 端到端驱动；web 剩余未测项为请求封装、store 装配、mock 数据、浏览器耦合 SDK、纯静态字典与纯透传映射；data-platform 其余为 DB 事务路径；大体量入口聚合器集成路径待 DB/网络环境可达后补真实缺口。
- **web Switch 文字联动**：a11y 改造后点说明文字不联动开关，是否恢复交互联动待产品/设计拍板，未获决策前不回退源码改造。
- **eslint 残留**：动态 `import()` 类型注解、type-only 混合块、no-duplicates、newline、import/first 等维持分级；随 simple-import-sort 独立分支或专项安全批次统一处理。
- **全量 eslint OOM**：本机单进程跑全量 SIGABRT，后续可评估分目录聚合或拆进程。
- **外部阻塞维持原状、不伪造通过**：monolith 117 个 `@SpringBootTest`、审计链 seq 1647；待拍板项维持 Bun 升级版本与隔离模型、web TS6 试点 D1–D6、四套 DDL + 339 选型、role_permissions 镜像、medical-qc 契约与权限口径、限流选项 B。
