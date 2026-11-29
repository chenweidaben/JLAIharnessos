# 巡检简报 2026-11-29 23:02 轮（RAG/医疗工具适配器 + BFF 脱敏/缓存纯函数补测 · sort 守卫补强 · eslint 残留复核持平）

## 概要
本轮长期待机唤醒，在既定边界内按"取证先行、小步落地、证据闭合再改"推进：①延续 orchestrator 纯判定/归一/过滤模块补测，为 `RetrievalEngineRagAdapter`（知识库登记判定、字段映射、分数 clamp、权威级别映射、权威限定与 TopK 截断、归一 NaN/负分边界）与 `MedicalToolInvoker`（注册表委托、只读风险等级推断）落地 bun:test 用例，orchestrator 目录回归 **232 pass / 0 fail**。②为 BFF 此前未直测的两个纯工具模块补测：`utils/mask.ts`（姓名/证件/手机掩码与 `maskBody` 递归脱敏）、`utils/queryCache.ts`（TTL 内存缓存参数校验/命中/清空/实例隔离/负缓存/即过期），BFF 全目录回归 **384 pass / 0 fail**。③eslint 残留四类规则只读取证复核：源码零改动、新测试 0 messages；本机全量 eslint 进程 OOM(SIGABRT 134) 未能重跑全量，计数沿用上一轮收口快照基线 **1291 errors / 3289 warnings** 持平，无新增证据闭合可落地项。④补强 simple-import-sort 留痕守卫：剥离逻辑识别多行 `import type {` 块，重算快照后 `verify-all` exit 0（2474 文件，EOL 漂移 0 / 主体改动 0 / 缺失 0 / 清单外改动 0）。

本轮 tracked 源码改动 **0**；新增 **4 个 TS 测试文件**；`web/`、services-python、CI、依赖、配置、DDL、业务契约零改动。双 typecheck exit 0；新测试文件 eslint **0 messages**。

## 一、基线与现场
- 起点 HEAD：`eca978eb82250d5e3b509f60fd7af3b5936dbe10`（上一轮推送）；分支 `consult-agent-m86`；提交前本地 HEAD 与 origin / gitcode / mirror 三远端 `ls-remote refs/heads/consult-agent-m86` 逐字一致；tracked modified 0，untracked 均为约定不入库的留痕/探针/台账/历史简报。
- 工具链：Node v22.23.2 / npm 10.9.8 / Bun 1.2.0（`C:\Users\lenovo\.bun\bin\bun.exe`）/ ESLint 9 + typescript-eslint 8.71.2 / Vitest 2.1.9 + jsdom 25.0.1；python 复用 `services-python/.venv` 内 pytest。
- 上轮收口 eslint 基线：**1291 errors / 3289 warnings**；本轮源码零改动、新测试 0 messages，计数判定持平；`no-explicit-any` 残留 **0**。

## 二、测试覆盖补强：orchestrator 两个适配器
重跑源/测试导入映射，甄别剩余未被测试直接导入模块；对含纯判定/派生/过滤分支、可注入内存 mock 隔离真实 IO 的模块落地用例。

| 新增测试文件 | 被测模块 | 用例 / 断言 | 覆盖分支 |
|---|---|---:|---|
| `tests/unit/orchestrator/ragAdapter.test.ts` | `adapters/ragAdapter.ts` `RetrievalEngineRagAdapter` | 7 / 20 | `hasKnowledgeBase` 空集合放行 / 非空按 Set 命中；检索结果字段映射、相关性分数 clamp 到 0-1；权威星级 5→guideline / 4→standard / 3→textbook；缺星级按发布机构正则（药典/指南/规范/卫健委/医学会/WHO/FDA）兜底 guideline、否则 general；`authoritativeOnly` 剔除 general；`topK` 截断；`clamp01` 双分数缺省记 0、负分与 NaN 收敛到 0。注入内存 mock 引擎（仅提供 `retrieve`），不触达真实向量库 |
| `tests/unit/orchestrator/medicalToolAdapter.test.ts` | `adapters/medicalToolAdapter.ts` `MedicalToolInvoker` | 5 / 9 | `has` / `riskLevel` 透传注册表、未注册返回 undefined；`isReadOnly` 工具未注册返回 false、无 `isReadOnly` 方法按 `riskLevel==='low'` 推断、带 `isReadOnly` 函数时现状仍按风险等级推断（不回调工具自带函数）。注入 mock 注册表与上下文提供者，不触达 confirmation / execute / metrics IO |

- 甄别后维持不补的模块：`engine/resolver.ts` 仅委托透传；`engine/snapshotService.ts` 落快照/挂起合并/重试/迁移校验已由 `snapshotResume.test.ts` 端到端覆盖，仅剩 `store=null` 防御短路，Context 夹具成本高、边际价值低；`factory.ts` 纯装配由引擎端到端覆盖；`nodes/registry.ts` 构造即装配 15 个 executor、Map 台账与既有 executor 测试重叠；`basicExecutors/controlExecutors/serviceExecutors`、`AgentInvoker` 含装配/IO/定时器边界。
- `medicalToolAdapter.invoke` 含双确认/执行/metrics IO，不在纯单测范围；`isReadOnly` 不回调工具自带函数、按风险等级推断属现状口径，测试锁定现状，不改业务语义。
- 测试 lint 约束沿用既有约定：不用非空断言 `!`、不用 `any`、可空类型经 `unknown` 逐层收窄、不 `await expect(promise).resolves`、import 顺序交 eslint `--fix`；新文件 eslint 复核 0 messages。
- 回归：两文件单文件全绿；orchestrator 全目录 **232 pass / 0 fail，674 expect，23 文件**（基线 220/645/21 + 本轮 12 用例 / 29 expect / 2 文件），无回归。

## 三、BFF 纯工具模块补测
既有 BFF 测试覆盖 `adapters/desensitize.ts` 另一套掩码实现；本轮甄别 `src/bff/utils` 下两个被生产引用、零 IO、可确定性断言的纯模块。

| 新增测试文件 | 被测模块 | 用例 / 断言 | 覆盖分支 |
|---|---|---:|---|
| `tests/unit/bff/mask.test.ts` | `utils/mask.ts` `maskName` / `maskIdCard` / `maskPhone` / `maskBody` | 13 / 36 | 姓名非字符串/空白/单字不掩码、多字首字单星；证件号非字符串/空透传、短输入星号不超 8、长号前 3 后 4；手机号短输入星号不超 4、长号前 3 后 4；`maskBody` 非对象值原样、命中姓名/证件/手机字段递归脱敏、字段名大小写不敏感、嵌套对象与数组递归、非字符串敏感值按空串脱敏且不改入参。本文件对齐 `utils/mask.ts` 口径（姓名单星、证件前 3 后 4），与 `adapters/desensitize.ts` 实现分别由各自测试锁定 |
| `tests/unit/bff/queryCache.test.ts` | `utils/queryCache.ts` `createCache` | 8 / 14 | 负 TTL / NaN / ±Infinity 抛 `RangeError`；写入后窗口内命中、未命中 undefined；同键覆盖以最新值为准；`clear` 全失效；两实例私有存储互不影响；负缓存（null / 空数组）可读；TTL=0 写入即过期恒 miss。不等待真实时间流逝 |

- 源码引用核实：`utils/mask.ts` 由 `middleware/audit.ts` 经 `maskBody` 生产引用；`utils/queryCache.ts` 由 `agents/agentContext.ts` 生产引用，非死代码。
- 未补项：`middleware/securityHeaders.ts` 读 `process.env` 含环境分支；`middleware/tenant.ts`、路由/聚合器含鉴权装配或 DB/网络 IO，证据不足不补纯单测。
- 回归：BFF 全目录 **384 pass / 0 fail，1234 expect，28 文件**，无回归。

## 四、services-python 覆盖复核（无新增）
扫描 `app/core` 全部纯函数：`config.is_forbidden`、`sensitive.mask_phi`、`audit_middleware._mask_token`、`rate_limit_store` 键名与内存/Redis 计数已由 `test_core_pure.py` 覆盖；`llm_client.py` 为 httpx 客户端与健康检查（有 IO）；`audit_middleware._write_audit` 写文件；`api_key_auth` 限流委托存储层、端到端鉴权由 `test_api_key_middleware.py` 覆盖；其余 `app/api/*` 为路由/LLM 调用。本轮无可离线确定性断言的新增纯函数，python 不新增用例。
- 回归：python 全量 **26 passed**，3 个既有 FastAPI `on_event` DeprecationWarning 与基线一致，无新增失败。

## 五、eslint 残留只读取证复核（无新增落地项）
基于上轮全量快照 `_rep31_eslint.json` 提取四类残留规则逐条复核使用位置与耦合性质；本轮源码零改动，新测试单文件 eslint 0 messages。

- `@typescript-eslint/consistent-type-imports` **18**：16 处 `` `import()` type annotations are forbidden ``（动态 `import()` 内联类型注解，不可自动 fix，维持挂起）；2 处普通 import 仅作类型——`orchestrator/dsl/loader.ts:12`（zod `z` 命名空间纯类型，可用性微妙，挂起）；`orchestrator/nodes/registry.ts:9`（`WorkflowNodeType` enum 仅类型位置，转 type 会触发 `simple-import-sort` 分组重排，随 sort 独立分支处理）。
- `import/no-duplicates` **2**：`bff/server.ts:181/757` 从 `./routes/patientPortal` 分别导入 `portalM454Routes`、`patientPortalRoutes` 两个具名导出；合并可消除重复，但两处被数百行其他 import 分隔，合并会牵动 import 分组排序，随 sort 独立分支处理，主干不动。
- `import/newline-after-import` **4**：`wormArchiveAggregator.ts:19/32`（createRequire 紧邻初始化链）、`server.ts:6742`（调度器装配耦合）、`medical-tools/emr/templates/index.ts:24`；纯空行风格，`--fix` 牵动分组排序，随 sort 分支统一处理。
- `import/first` **3**：`inpatientDepositSettleAggregator.ts:371`、`pharmacyDispenseTradeAggregator.ts:393`（模块中部静态 import，疑为打破循环依赖，提升顶部有时序风险，中风险挂起）；`server.ts:6742`（调度器装配耦合，高风险挂起）。
- 取证限制：本机全量 `eslint .` 进程退出码 **134（SIGABRT，堆/原生内存 OOM）**，4096MB 堆上限仍崩溃，未能在本轮重跑全量聚合；源码 tracked 改动为 0、新增测试 0 messages，故残留计数沿用上轮快照基线判定持平，未对源码做任何 eslint 风格改动。

## 六、simple-import-sort 守卫补强（留痕，不入库）
- 2474 文件 8 批清单（`_rep29_sort_manifest.json`）、EOL/SHA1 快照（`_rep29_sort_eol.json`）沿用；增强守卫 `_rep30_sort_guard2.cjs` 本轮补强一处盲区：`stripImports` 多行块识别正则由 `import {` 扩展为 `import {` / `import type {`，避免多行 `import type {` 块的类型成员行被误纳入业务主体 bodyHash（重排后误报"业务主体改动"）。
- 重算快照 `_rep30_sort_snapshot.json` 后 `verify-all` **exit 0**：2474 文件，EOL 漂移 0 / 主体改动 0 / 缺失 0 / 清单外改动 0。
- 本轮未新增批次、未在主干批量重排；落地仍须独立分支 + 每批 tsc/eslint/diff 复核。

## 七、门禁与回归取证（真实退出码）
| 门禁 / 批次 | 结果 | 退出码 |
|---|---|---:|
| 后端根 `tsc --noEmit`（本轮复测） | 0 error | **0** |
| 前端 web `tsc --noEmit`（本轮复测） | 0 error | **0** |
| orchestrator 单测（含本轮 ragAdapter / medicalToolAdapter） | 232 pass / 0 fail，674 expect，23 文件 | **0** |
| BFF 全目录单测（含本轮 mask / queryCache） | 384 pass / 0 fail，1234 expect，28 文件 | **0** |
| services-python pytest 全量 | 26 passed，3 warnings | **0** |
| 4 个新 TS 测试文件 eslint 复核 | **0 messages** | **0** |
| 全量 eslint 复核 | 本机 OOM(134) 未重跑；沿用上轮基线 **1291 errors / 3289 warnings** 持平；`no-explicit-any` **0** | — |

- web 全量 vitest：本轮 `web/` 零改动，沿用既有串行 **208 passed / 0 failed** 取证基线，未重跑全量；不改 `maxForks` / 全局超时 / 缓存策略。
- 本轮未改任何业务源码；新增测试覆盖既有模块真实分支，未放宽断言、未跳过用例、未伪造通过。
- 留痕（均不入库）：`_rep32_eslint.json`（OOM 空快照）、`_rep32_lint_rag.json`、`_rep32_lint_med.json`、`_rep32_lint_bff.json`，及前序 `_rep31_*` / `_rep30_*` / `_rep29_*` 系列探针与台账。

## 八、红线复核
- 未升级 Bun/Node/依赖版本，未切 TS6 试点；未改四套漂移 DDL（256/349/350/369）与 339 选型、role_permissions 镜像、medical-qc 契约、369 快照回写、350 旧表、限流选项 B。
- monolith 117 个 `@SpringBootTest` 待 JDK21 工具链 + PG 可达；审计链 seq 1647 待测试库授权与备份——具备条件前不动，未伪造测试通过。
- CI Actions 并行基线本地取不到，未改并发数/超时/缓存策略结论。
- 未 ALTER/DROP 表、未回填、未改上线契约、未放松生产限流；未回显 token/密钥。

## 九、遗留阻塞与下一步
- **测试覆盖**：下一轮继续甄别后端纯函数/边界；`snapshotService` 类边界待有低成本 Context 夹具后评估；大体量入口聚合器集成路径待 DB/网络环境可达后补真实缺口。
- **eslint 残留**：16 处动态 `import()` 类型注解、2 处 type-only 混合块、2 处 no-duplicates、4 处 newline、3 处 import/first 维持分级；随 simple-import-sort 独立分支或专项安全批次统一处理。
- **全量 eslint OOM**：本机单进程跑全量 5245 文件 SIGABRT，后续可评估分目录聚合或提升堆/拆进程；基线计数以快照对照为准。
- **simple-import-sort**：增强守卫与 8 批清单就绪，待拍板是否切独立分支分批执行；aggregators/agents/middleware/db/medical-tools/orchestrator 批次另立。
- **wormArchive 恒 true 观察项**：当前控制流经 `real.ok` 短路不致误判，链断裂分支语义偏乐观属对外契约评审，证据不足继续挂起，不在主干改业务语义。
- **外部阻塞维持原状、不伪造通过**：monolith 117 个 `@SpringBootTest`、审计链 seq 1647；待拍板项维持 Bun 升级版本与隔离模型、web TS6 试点 D1–D6、四套 DDL + 339 选型、role_permissions 事实来源、medical-qc 契约与权限口径、限流选项 B。
