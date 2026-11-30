# 巡检简报 2026-11-30 21:39 轮（门禁回归留证 · web a11y clickableProps 纯工厂补测）

## 概要
本轮长期待机唤醒（约 95 分钟无源码写入），起点 HEAD `5f2c1ec5`（19:34:16 收口，web knowledge 模板目录 1 文件 5 用例 + 门禁回归简报）。先复核现场基线（HEAD、三远端 SHA、工作区改动面、工具链、PG 状态、门禁进程残留），再在仓库内**实跑**本轮全部门禁（后端 tsc、web typecheck、BFF、orchestrator、python pytest、Java 聚合、web 全量 vitest）取真实退出码与计数，未沿用 `5f2c1ec5` 旧基线数值充当本轮结果。随后延续 web/BFF/orchestrator 剩余可测模块甄别，为 1 个零 IO、确定性无障碍属性工厂补测用例（5 个用例）。本轮**未改动任何业务源码**，交付物为 1 个新增 web 测试文件及本简报。

## 一、基线与现场
- 起点 HEAD：`5f2c1ec5739f9e4541cc1cab446bb78bc587fefa`；分支 `consult-agent-m86`；提交前本地 HEAD 与 origin / gitcode / mirror 三远端 `ls-remote refs/heads/consult-agent-m86` 逐字一致（均为 `5f2c1ec5…`，三端 MATCH）。
- tracked 工作区：本轮开始前干净；本轮仅新增 1 个 untracked web 测试文件，其余 untracked 均为约定不入库的探针 / 台账 / 历史简报 / 构建产物（`target/`、`_rep*`、`_probe_*`、`_seed_*`、`schema-backup-*.sql`、本轮 `_rep_*_r4.txt/.ps1`、`web/vitest_*_r4.txt` 等）。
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
| web 全量 vitest（`--maxWorkers=2 --minWorkers=1`） | **180 Test Files / 1439 Tests 全部 passed**，Duration 1245.44s | **0** |
| web 本轮新增测试（串行 `--maxWorkers=1 --minWorkers=1`） | **1 文件 / 5 用例全部 passed**，Duration 7.24s | **0** |

- BFF 对账：与上轮收口 **545 / 1979 / 47** 持平，本轮未并入 BFF 新用例。
- orchestrator 对账：与上轮收口 **262 / 793 / 27** 持平，本轮未并入 orch 新用例。
- python 对账：**28 passed** 持平；残留 1 条为 starlette/httpx 测试客户端 `StarletteDeprecationWarning`，非业务告警。
- Java 取证：本机 JDK17；monolith 独立 parent（java.version=21）不在根聚合内，其 117 个 `@SpringBootTest` 仍待 JDK21 工具链 + PG 可达后复跑，本轮未跑、未伪造通过。
- web 口径说明：全量 vitest 收集于本轮新测试落盘之前，全量计数 180 / 1439（已含上一轮 templateCatalog 5 用例）；本轮新增 1 文件 5 用例按历史口径单文件串行取证全绿，合并口径为 **181 文件 / 1444 测试**。未重跑约 20 分钟全量以纳入本轮新文件。

## 三、测试覆盖补强：1 个零 IO 纯工厂
扫描 web `src/utils`、`src/knowledge`、`src/services`、`src/hooks`、`src/pwa`、`src/router` 与 BFF/orchestrator 未测导出，逐一读源码判定；HTTP 请求封装、store 装配、mock 数据、浏览器 API 耦合单例、运行时服务 / IO 绑定类、React Hook、时间依赖、`import.meta.env` 耦合维持不补。

| 测试文件 | 被测模块 | 用例 | 覆盖分支 |
|---|---|---:|---|
| `web/tests/unit/utils/a11y.test.ts`（新） | `utils/a11y.tsx` `clickableProps` | 5 | 返回 `role='button'` 且 `tabIndex=0`（可被键盘聚焦）；`onClick` 透传同一 handler 引用；Enter 键触发 handler 并 `preventDefault`；空格键触发 handler 并 `preventDefault`；其他按键（Tab）不触发 handler、也不阻止默认行为 |

- 测试 lint 约束沿用既有约定：vitest 导入 `describe/it/expect/vi`，别名 `@/`；类型导入 `import type`；不用非空断言 `!`、不用 `any`；可空/联合类型经 `as unknown as` 收窄。

## 四、甄别未补项结论
- web `src/utils` 纯静态字典组（`cdi` / `cga` / `dischargePlan` / `followupAppt` / `mdt` / `mdtTreatmentPlan` / `nutritionConsult` / `picc` / `rehabTreatment` / `satisfactionSurvey` / `sbar` / `stopbang` / `transfusionReaction`）：仅导出 `LABEL` / `COLOR` 常量表，无函数、无分支 / 兜底 / 枚举校验，测试本质为键值相等断言，边际价值低，本轮未补。
- `utils/edObservation.ts`：含 `Date.now()` 时间依赖，结果随当前时刻漂移，非确定性纯函数，本轮未补。
- `utils/config.ts`：读取 `import.meta.env` 运行时环境变量，测试需注入构建期环境，非纯函数，本轮未补。
- `utils/performance.ts`：React Hook（`useDebounce`/`useThrottle`/`useVirtualList`）+ `Date.now()` + `PerformanceObserver` 浏览器耦合，本轮未补。
- `utils/a11y.tsx` 其余导出（`LiveRegion` / `useFocusTrap` / `useEscapeKey` / `A11yButton`）：React 组件 / Hook / DOM 事件监听耦合，需渲染与 DOM 环境，本轮仅纳入无 Hook、无渲染的 `clickableProps` 工厂。
- `utils/patientBilling.ts` `formatMoney`：与 `bill.ts` `formatMoney` 逐字重复实现，后者已全分支覆盖；重复实现是否抽取共享属待拍板生产重构，未获决策前不合并、不平行补测。
- `utils/responsive.ts`：已由 `tests/unit/responsiveBreakpoints.test.ts` 全覆盖（断点边界、非法值兜底、字号四舍五入），本轮不重复补。
- web `services/api/*`（数百个请求封装）、`store/*`（zustand 装配）、`mock/*`（本地数据）、`router/guards.tsx`（组件 / Hook / store 装配 / `window.location`）为 IO / 装配 / 数据 / 路由耦合，不纳入纯单测；BFF/orchestrator 其余未测项为运行时服务、快照持久化、节点执行器集成路径，待 DB/网络环境可达后补真实缺口。

## 五、eslint 取证
本机全量 `eslint .` 与大目录在小堆内存下退出码 134（堆/原生内存 OOM），本轮未重跑全量；残留位置沿用历史快照明细只读复核，不凭旧快照新增全量计数结论。

| 复核范围 | errors | warnings | 备注 |
|---|---:|---:|---|
| `web/tests/unit/utils/a11y.test.ts` | 0 | 0 | 单文件 `eslint --format json`，exit 0 |

- 全量快照基线对照：**1291 errors / 3289 warnings** 持平；`no-explicit-any` 残留 **0**。

## 六、源码改动说明
- 本轮**未改动任何业务源码 / 默认值 / 契约 / 返回形态**：1 个新增 web 测试文件为纯内存确定性断言，未触达 store / 夹具 / 生产实现。
- 测试断言对齐源码现状口径：未放宽断言、未跳过用例、未伪造通过；未改源码迁就测试。

## 七、红线复核
- 未升级 Bun/Node/依赖版本，未切 TS6 试点；未改四套漂移 DDL（256/349/350/369）与 339 选型、role_permissions 事实来源、medical-qc 契约、369 快照回写、350 旧表、限流选项 B。
- `patientBilling.formatMoney` 与 `bill.formatMoney` 重复实现是否抽取共享，属生产重构决策，未获拍板前不擅合并。
- monolith 117 个 `@SpringBootTest` 待 JDK21 工具链 + PG 可达；审计链 seq 1647 待测试库授权与备份——具备条件前不动，未伪造测试通过。
- CI Actions 并行/超时/缓存基线本地取不到，未改并发数/超时/缓存策略结论。
- 未 ALTER/DROP 表、未回填、未改上线契约、未放松生产限流；推送与日志未回显 token / 口令 / 密钥。

## 八、遗留阻塞与下一步
- **测试覆盖**：BFF/orchestrator 剩余未直测项经甄别为装配 / DB / WebSocket / 真实供应商 / 台账 / 端到端驱动；web 剩余未测项为请求封装、store 装配、mock 数据、浏览器耦合 SDK、纯静态字典与纯透传映射；大体量入口聚合器集成路径待 DB/网络环境可达后补真实缺口。
- **web Switch 文字联动**：a11y 改造后点说明文字不联动开关，是否恢复交互联动待产品/设计拍板，未获决策前不回退源码改造。
- **eslint 残留**：动态 `import()` 类型注解、type-only 混合块、no-duplicates、newline、import/first 等维持分级；随 simple-import-sort 独立分支或专项安全批次统一处理。
- **全量 eslint OOM**：本机单进程跑全量 SIGABRT，后续可评估分目录聚合或拆进程。
- **外部阻塞维持原状、不伪造通过**：monolith 117 个 `@SpringBootTest`、审计链 seq 1647；待拍板项维持 Bun 升级版本与隔离模型、web TS6 试点 D1–D6、四套 DDL + 339 选型、role_permissions 镜像、medical-qc 契约与权限口径、限流选项 B。
