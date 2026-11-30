# 巡检简报 2026-11-30 17:34 轮（门禁回归留证 · web utils 纯模块补测 8 文件）

## 概要
本轮长期待机唤醒，起点 HEAD `20bc7e1e`（14:44:03 门禁回归留证与纯模块补测、a11y 开关用例适配）。先复核现场基线（HEAD、三远端 SHA、工作区改动面、工具链、PG 状态），再在仓库内**实跑**本轮全部门禁（后端 tsc、web typecheck、BFF、orchestrator、python pytest、Java 聚合、web 全量 vitest）取真实退出码与计数，未沿用 `20bc7e1e` 旧基线数值充当本轮结果。随后对 web `src/utils` 未覆盖纯模块逐一读源码甄别，为 8 个零 IO、可确定性断言的纯函数/映射模块补测用例，共 **37 个用例**。本轮**未改动任何业务源码**，交付物为 8 个新增 web 测试文件及本简报。

## 一、基线与现场
- 起点 HEAD：`20bc7e1effa2aad97bd83d68d82984e636b27484`；分支 `consult-agent-m86`；提交前本地 HEAD 与 origin / gitcode / mirror 三远端 `ls-remote refs/heads/consult-agent-m86` 逐字一致（均为 `20bc7e1e…`，三端 MATCH）。
- tracked 工作区：本轮开始前干净；本轮仅新增 8 个 untracked web 测试文件，其余 untracked 均为约定不入库的探针 / 台账 / 历史简报 / 构建产物（`target/`、`_rep*`、`_probe_*`、`_seed_*`、`schema-backup-*.sql` 等）。
- 工具链：Node v22.23.2 / npm 10.9.8 / Bun 1.2.0（`C:\Users\lenovo\.bun\bin\bun.exe`）/ ESLint 9 + typescript-eslint 8.71.2 / Vitest 2.1.9 + jsdom 25.0.1 / JDK 17.0.19.10 / Maven 3.9.9（`C:\Users\lenovo\Tools\apache-maven-3.9.9\bin\mvn.cmd`）/ python `.venv` pytest 9.2.0。
- PG16 5432 在监听（count=2）；除本轮后台 mvn 派生 1 个 JVM 外，无 bun / java / mvn / python / pytest 门禁进程残留。

## 二、门禁与回归取证（真实退出码）
| 门禁 / 批次 | 结果 | 退出码 |
|---|---|---:|
| 后端根 `tsc --noEmit`（4096 堆） | 0 error | **0** |
| 前端 web `bun run --cwd web typecheck` | 0 error | **0** |
| BFF 全目录单测 | **545 pass / 0 fail / 1979 expect / 47 文件** | **0** |
| orchestrator 全目录单测 | **262 pass / 0 fail / 793 expect / 27 文件** | **0** |
| services-python pytest 全量（`services-python` 目录） | **28 passed / 1 warning** | **0** |
| Java 聚合 `mvn -f services-java/pom.xml test` | **BUILD SUCCESS**，Reactor 15 项全 SUCCESS；14 个 HIS 子模块 `No tests to run.`（无测试源码，非测试通过）；`[ERROR]` 计数 **0** | **0** |
| web 全量 vitest（`--maxWorkers=2 --minWorkers=1`） | **171 Test Files / 1397 Tests 全部 passed**，Duration 1226.32s | **0** |
| web 本轮新增 8 测试文件（串行 `--maxWorkers=1 --minWorkers=1`） | **8 文件 / 37 用例全部 passed** | **0** |

- BFF 对账：与上轮收口 **545 / 1979 / 47** 持平，本轮未并入 BFF 新用例。
- orchestrator 对账：与上轮收口 **262 / 793 / 27** 持平，本轮未并入 orch 新用例。
- python 对账：**28 passed** 持平；残留 1 条为 starlette/httpx 测试客户端 `StarletteDeprecationWarning`，非业务告警。
- Java 取证：本机 JDK17；monolith 独立 parent（java.version=21）不在根聚合内，其 117 个 `@SpringBootTest` 仍待 JDK21 工具链 + PG 可达后复跑，本轮未跑、未伪造通过。
- web 口径说明：全量 vitest 收集于本轮 8 个新测试文件落盘之前，故全量计数为 171 / 1397；8 个新文件按历史口径单文件串行取证全绿，合并口径为 **179 文件 / 1434 测试**。未重跑约 20 分钟全量以纳入新文件。

## 三、测试覆盖补强：web utils 8 个零 IO 纯模块
扫描 `web/src/utils` 导出与既有测试导入对照，逐一读源码判定；React Hook 耦合（`performance.ts`）、`import.meta.env` 依赖（`config.ts`）、时间依赖（`edObservation.hoursSince` 取 `Date.now()`）、`node:fs`/定时器/DB 装配类维持不补；其余 Mxx-A 模块仅导出 label/color 常量映射，无函数分支可测。

| 测试文件 | 被测模块 | 用例 | 覆盖分支 |
|---|---|---:|---|
| `web/tests/unit/utils/cookie.test.ts`（新） | `utils/cookie.ts` `getCookie` / `getCsrfToken` | 8 | 普通值读取、缺失返回空串、值 URL 编解码还原、名称含空格按 `encodeURIComponent` 匹配、多段前缀不误匹配（`csrf-token` 不命中 `csrf-token-extra`）、段内前后空格 trim；CSRF Token 读取与未下发兜底空串。beforeEach 自清 cookie |
| `web/tests/unit/utils/bill.test.ts`（新） | `utils/bill.ts` `formatMoney` / `categoryLabel` / `statusLabel` | 8 | 整数补两位小数、不足位补零、负数保留两位；`null/undefined/NaN/±Infinity` 兜底 `0.00`；类别/状态已知映射与未知原样回退 |
| `web/tests/unit/utils/amDashboard.test.ts`（新） | `utils/amDashboard.ts` `isOverDddsThreshold` / `DDDS_PER100_THRESHOLD` | 3 | 等于阈值不越界（严格大于）、高于阈值越界、零与负数不越界 |
| `web/tests/unit/utils/infectionDashboard.test.ts`（新） | `utils/infectionDashboard.ts` `isOverDeviceThreshold` / `DEVICE_RATE_THRESHOLD` / `HAND_HYGIENE_MIN` | 4 | 等于阈值不越界、高于阈值越界、零与负数不越界；手卫生达标下限常量回归保护 |
| `web/tests/unit/utils/painClinic.test.ts`（新） | `utils/painClinic.ts` `nrsLevel` | 4 | 0–3 轻度、4–6 中度（边界 4）、7–10 重度（边界 7）、负数回退轻度 |
| `web/tests/unit/utils/doctorWorkbench.test.ts`（新） | `utils/doctorWorkbench.ts` `riskTag` / `RISK_COLOR` | 3 | red/yellow/green 三等级到颜色标签映射 |
| `web/tests/unit/utils/patientPortal.test.ts`（新） | `utils/patientPortal.ts` `hasUrgent` | 4 | 三项均无待办不高亮；未读通知 >0、押金为负、待填问卷 >0 任一满足即高亮 |
| `web/tests/unit/utils/surgicalChecklist.test.ts`（新） | `utils/surgicalChecklist.ts` `missingOf` | 3 | 七项全确认返回空清单；全未确认按序收集七项缺项；仅患者身份确认时收集其余六项 |

- 测试 lint 约束沿用既有约定：vitest 导入 `describe/it/expect`，别名 `@/`；不用非空断言 `!`、不用 `any`、可空/联合类型经收窄、数组类型 `T[]`；类型导入使用 `import type`。
- 重复实现观察项：`utils/patientBilling.ts` 的 `formatMoney` 与 `utils/bill.ts` 的 `formatMoney` 为重复实现（两份均为 `Number(n)` + `Number.isFinite` 兜底 + `toFixed(2)`）；抽取共享工具属生产重构决策，边界内未擅改，留待专项评估。

## 四、eslint 取证
本机全量 `eslint .` 与大目录在小堆内存下退出码 134（堆/原生内存 OOM），本轮未重跑全量；残留位置沿用历史快照明细只读复核，不凭旧快照新增全量计数结论。

| 复核范围 | errors | warnings | 备注 |
|---|---:|---:|---|
| `cookie.test.ts` | 0 | 0 | — |
| `bill.test.ts` | 0 | 0 | — |
| `amDashboard.test.ts` | 0 | 0 | — |
| `infectionDashboard.test.ts` | 0 | 0 | — |
| `painClinic.test.ts` | 0 | 0 | — |
| `doctorWorkbench.test.ts` | 0 | 0 | — |
| `patientPortal.test.ts` | 0 | 0 | — |
| `surgicalChecklist.test.ts` | 0 | 0 | — |

- 全量快照基线对照：**1291 errors / 3289 warnings** 持平；`no-explicit-any` 残留 **0**。

## 五、源码改动说明
- 本轮**未改动任何业务源码 / 默认值 / 契约 / 返回形态**：8 个新增 web 测试文件均为纯内存确定性断言，未触达 store / 夹具 / 生产实现。
- 测试断言对齐源码现状口径：未放宽断言、未跳过用例、未伪造通过；未改源码迁就测试。

## 六、红线复核
- 未升级 Bun/Node/依赖版本，未切 TS6 试点；未改四套漂移 DDL（256/349/350/369）与 339 选型、role_permissions 事实来源、medical-qc 契约、369 快照回写、350 旧表、限流选项 B。
- monolith 117 个 `@SpringBootTest` 待 JDK21 工具链 + PG 可达；审计链 seq 1647 待测试库授权与备份——具备条件前不动，未伪造测试通过。
- CI Actions 并行/超时/缓存基线本地取不到，未改并发数/超时/缓存策略结论。
- 未 ALTER/DROP 表、未回填、未改上线契约、未放松生产限流；推送与日志未回显 token / 口令 / 密钥。

## 七、遗留阻塞与下一步
- **测试覆盖**：BFF/orchestrator 剩余未直测项经甄别为装配 / DB / WebSocket / 真实供应商 / 台账 / 端到端驱动，维持不补；web utils 剩余未测项为 label/color 常量映射、React Hook、`import.meta.env`、时间依赖或 IO 耦合；大体量入口聚合器集成路径待 DB/网络环境可达后补真实缺口。
- **重复实现**：`patientBilling.formatMoney` 与 `bill.formatMoney` 重复，是否抽取共享属生产重构决策，挂起待评。
- **web Switch 文字联动**：上轮 a11y 改造将包裹 Switch 的 `<label>` 改 `<span>`，点说明文字不再联动开关；是否恢复交互联动待产品/设计拍板，未获决策前不回退源码改造。
- **eslint 残留**：动态 `import()` 类型注解、type-only 混合块、no-duplicates、newline、import/first 等维持分级；随 simple-import-sort 独立分支或专项安全批次统一处理。
- **全量 eslint OOM**：本机单进程跑全量 SIGABRT，后续可评估分目录聚合或拆进程。
- **外部阻塞维持原状、不伪造通过**：monolith 117 个 `@SpringBootTest`、审计链 seq 1647；待拍板项维持 Bun 升级版本与隔离模型、web TS6 试点 D1–D6、四套 DDL + 339 选型、role_permissions 镜像、medical-qc 契约与权限口径、限流选项 B。
