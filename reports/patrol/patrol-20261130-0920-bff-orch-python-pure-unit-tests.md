# 巡检简报 2026-11-30 09:20 轮（BFF 权限码登记 / orchestrator 注册表与版本比较 / python 限流短路补测 · 零源码改动 · 无回归）

## 概要
本轮长期待机唤醒，在既定边界内按"取证先行、小步落地、证据闭合再补"延续测试覆盖：甄别 BFF、orchestrator、services-python 中零 IO、可确定性断言的常量登记、纯 Map 查表、版本派生比较与鉴权短路判定模块，为此前未直测的 3 个 TS 模块与 1 条 python 安全边界落地用例。BFF 全目录回归 **521 pass / 0 fail / 1879 expect / 44 文件**，orchestrator **253 pass / 0 fail / 777 expect / 26 文件**，services-python **28 passed**；后端 tsc 与 web typecheck 双门禁 exit 0。本轮**零业务源码改动**，仅新增测试文件、修改既有 python 测试文件与测试内 import 排序；装配/IO/台账/端到端驱动类维持不补。

## 一、基线与现场
- 起点 HEAD：`97408fda5e959ffaae887576ddd89cd32ccb0e1c`；分支 `consult-agent-m86`；提交前本地 HEAD 与 origin / gitcode / mirror 三远端 `ls-remote refs/heads/consult-agent-m86` 逐字一致（均为 `97408fda…`）；tracked modified 仅 `services-python/tests/test_rate_limit_store.py`（测试文件）；其余 untracked 均为约定不入库的留痕/探针/台账/历史简报/构建产物与本轮 3 个新 TS 测试文件。
- 工具链：Node v22.23.2 / npm 10.9.8 / Bun 1.2.0（`C:\Users\lenovo\.bun\bin\bun.exe`）/ ESLint 9 + typescript-eslint 8.71.2 / Vitest 2.1.9 + jsdom 25.0.1；python 复用 `services-python/.venv` 内 pytest。
- 上轮收口 eslint 快照基线：**1291 errors / 3289 warnings**；本轮源码零改动，新测试文件 0 error；`no-explicit-any` 残留 **0**。

## 二、测试覆盖补强：BFF 权限码登记 + orchestrator 注册表/版本比较 + python 限流短路
扫描 `src/bff`、`src/orchestrator` 导出与既有测试导入对照，逐一读源码导出 + 既有测试 import 块人工判定；探针 basename 正则兼容 `.js` 后缀与无后缀两种 import 写法，避免既有无后缀引用被误判为未测。装配类（factory/invoker 服务装配、端到端驱动、Map/WeakMap 台账、WebSocket/DB 运行时、LLM/ASR/RAG 真实供应商标配）维持不补。

| 测试文件 | 被测模块 | 用例 / 断言 | 覆盖分支 |
|---|---|---:|---|
| `tests/unit/bff/permissions.test.ts`（新） | `bff/permissions.ts` 业务权限码常量登记 | 5 / 170 | 九组权限码非空且符合 `域:动作[:子动作]` 小写/数字/下划线/连字符格式；成对 `ALL_*_CODES` 数组与常量 `Object.values` 顺序一致；跨组权限码全局唯一无重复；咨询智能体 read/write/audit 三码契约值锁定、三码分属读/写/审计三类 |
| `tests/unit/orchestrator/nodeRegistry.test.ts`（新） | `orchestrator/nodes/registry.ts` 节点执行器注册中心 | 6 / 52 | 默认注册表内置执行器数量与 `WorkflowNodeType` 枚举一致；每类内置节点类型 `has`/`get` 命中；`register` 同类型覆盖既有实例且计数不重复增长；覆盖后原执行器不再被查得；`getDefaultNodeExecutorRegistry` 单例多次获取同一引用、单例内置全量类型。仅实例化执行器空构造器（无显式 constructor、无外部 IO），不触发 `execute` |
| `tests/unit/orchestrator/compareSemVer.test.ts`（新） | `orchestrator/agent/AgentRegistry.ts` 导出纯函数 `compareSemVer` | 5 / 12 | major 段更高/更低；minor 段比较（含两位数 minor 数值大小，1.10 > 1.9）；patch 段比较；三段相等返回 0；缺段按 0 补齐（两段与三段等价，1.0 ≡ 1.0.0） |
| `services-python/tests/test_rate_limit_store.py`（改，+2 用例） | `core/rate_limit_store.py` `_cache_key`、`core/api_key_auth.py` `check_rate_limit` 短路 | +2 | `_cache_key` 键名口径 `jianlan:ratelimit:<scope>:<identity>`；未知 API key 在鉴权层即短路拒绝返回 False，桩存储 `consume` 调用次数为 0（不消耗限流配额） |

- 甄别后维持不补：BFF 侧 `agentContext`（getDb + queryCache + async 装配）、`agentEngine`（async IO 装配）、`medmuseRepo`（DB IO）、`roundReportService`（async IO）、`events/outbox`（未被生产引用的预留骨架）、`mfaRuntime`（服务装配台账）、`middleware/cache`（LRU Map + `Date.now`，类未导出仅单例，与 queryCache 同类边际价值低）、`middleware/log`（console 格式化、void 无可断言返回值）、`middleware/rateLimit`（进程内 Map 台账 + 时间窗 + 分布式 token IO）、`permissions` 咨询组既有 security/integration 测试已引用、`persistentHumanTaskHandler`（装配）、`signLogWriter`（async 写 IO）、`wsChat`（WebSocket 装配）。
- orchestrator 侧 `AgentInvoker`/`snapshotService`/`basicExecutors`/`controlExecutors`/`serviceExecutors`/`resolver`（三行闭包委托工厂，边际低）/`factory` 前序已甄别为装配/IO/台账；`trigger/TriggerManager` 与 cron 匹配器由既有 `triggerManager.test.ts` 全分支闭合；`mockRuntime` 为测试夹具性质。
- 测试 lint 约束沿用既有约定：不用非空断言 `!`、不用 `any`、可空/联合类型经 `instanceof` 或 `unknown as` 收窄、不用 `await expect(promise).resolves/.rejects`、数组类型用 `T[]`；`nodeRegistry.test.ts` 一处 import 排序 warning 经单文件 `eslint --fix` 对齐既有风格，逗号后空格手工补齐，未在主干批量重排。

## 三、services-python 覆盖复核
`app/core` 纯函数（`config.is_forbidden`、`sensitive.mask_phi`、`audit_middleware._mask_token`、`rate_limit_store` 内存/Redis mock/factory/配额/隔离）已由 `test_core_pure.py` / `test_rate_limit_store.py` 覆盖；本轮补充 `_cache_key` 键命名与未知 key 短路两条边界断言。`llm_client` 为 httpx 客户端（有 IO），`_write_audit` 写文件，`_audit_file_for_today` 依赖日期与路径，鉴权端到端由 `test_api_key_middleware.py` 覆盖；`app/api/*` 大量 AI 路由为 FastAPI 端点装配/IO，维持不补。

## 四、源码改动说明
- 本轮**未改动任何业务源码**：3 个交付物为新增 TS 测试文件，1 个为既有 python 测试文件追加用例；测试内 import 分组排序经单文件 `--fix`，未触达 `src/` 运行时逻辑、默认值、契约与返回形态。
- 测试断言对齐源码现状口径：未放宽断言、未跳过用例、未伪造通过；补测过程中权限码格式正则初版漏放连字符（`consult-agent`），按源码实际字符类修正，未改源码迁就测试。

## 五、eslint 残留分目录取证
本机全量 `eslint .` 与大目录在小堆内存下退出码 **134（SIGABRT，堆/原生内存 OOM）**；本轮仅对 3 个新 TS 测试文件做文件级复核。

| 文件 | errors | warnings | 备注 |
|---|---:|---:|---|
| `bff/permissions.test.ts` | 0 | 0 | — |
| `orchestrator/nodeRegistry.test.ts` | 0 | 0 | import 排序 warning 已单文件 `--fix` 清零，逗号后空格补齐 |
| `orchestrator/compareSemVer.test.ts` | 0 | 0 | — |

- **取证限制**：大目录 `aggregators`（1986 文件）、`routes`（2475 文件）单进程即 OOM，本轮未重跑；残留位置沿用 rep31 快照明细只读复核（18 type-imports = 16 动态 `import()` 注解不可自动 fix + loader zod 命名空间 + registry enum；2 no-duplicates；4 newline；3 import/first），**不凭旧快照新增全量计数结论**；全量 1291 / 3289 为快照基线对照值。
- 本轮未对源码做 eslint 风格 `--fix`；18 type-imports、2 no-duplicates、4 newline、3 import/first 维持既有分级挂起。

## 六、simple-import-sort 守卫（留痕，不入库）
- 2474 文件 8 批清单 `_rep29_sort_manifest.json`、EOL/SHA1 快照 `_rep29_sort_eol.json`、增强守卫 `_rep30_sort_guard2.cjs`（bodyHash 剥离 import/re-export 与多行 `import type {` 块 + 清单外未误改校验）、快照 `_rep30_sort_snapshot.json` 沿用，`verify-all` exit 0。
- 本轮未新增批次、未在主干批量重排；落地仍须独立分支 + 每批 tsc/eslint/diff 复核。

## 七、门禁与回归取证（真实退出码）
| 门禁 / 批次 | 结果 | 退出码 |
|---|---|---:|
| 后端根 `tsc --noEmit`（4096 堆，本轮复测） | 0 error | **0** |
| 前端 web `tsc --noEmit`（本轮复测） | 0 error | **0** |
| orchestrator 单测（含本轮 2 个新文件） | 253 pass / 0 fail，777 expect，26 文件 | **0** |
| BFF 全目录单测（含本轮 1 个新文件） | 521 pass / 0 fail，1879 expect，44 文件 | **0** |
| services-python pytest 全量 | 28 passed，3 warnings | **0** |
| 本轮 3 个新 TS 测试文件 eslint 复核 | 0 error / 0 warning | **0** |
| 全量 eslint 复核 | 本机 OOM(134) 未重跑；沿用快照基线 **1291 errors / 3289 warnings** 持平；`no-explicit-any` **0** | — |

- BFF 对账：上轮收口 516/1709/43 → 本轮 **521/1879/44**，净增 5 用例 / 170 expect / 1 文件。
- orchestrator 对账：上轮收口 242/713/24 → 本轮 **253/777/26**，净增 11 用例 / 64 expect / 2 文件（nodeRegistry 6/52、compareSemVer 5/12）。
- python 对账：上轮收口 26 passed → 本轮 **28 passed**，净增 2 用例。
- web 全量 vitest：本轮 `web/` 零改动，沿用既有串行 **208 passed / 0 failed** 取证基线，未重跑全量；不改 `maxForks` / 全局超时 / 缓存策略。
- 留痕（均不入库）：`_rep37_map.cjs` 覆盖映射探针，及前序 `_rep36_*` / `_rep35_*` / `_rep34_*` / `_rep33_*` / `_rep32_*` / `_rep31_*` / `_rep30_*` / `_rep29_*` 系列探针与台账。

## 八、代码质量复核
- 本轮零源码改动；二次走查测试触达的权限码登记、节点注册表、版本比较、限流存储模块，测试断言与源码现状口径一致，未发现证据闭合的真实缺陷。
- `wormArchive` 恒 true 观察项证据不足继续挂起：当前控制流经 `real.ok` 短路不致误判，链断裂分支语义偏乐观属对外契约评审，不在主干改业务语义。

## 九、红线复核
- 未升级 Bun/Node/依赖版本，未切 TS6 试点；未改四套漂移 DDL（256/349/350/369）与 339 选型、role_permissions 镜像、medical-qc 契约、369 快照回写、350 旧表、限流选项 B。
- monolith 117 个 `@SpringBootTest` 待 JDK21 工具链 + PG 可达；审计链 seq 1647 待测试库授权与备份——具备条件前不动，未伪造测试通过。
- CI Actions 并行基线本地取不到，未改并发数/超时/缓存策略结论。
- 未 ALTER/DROP 表、未回填、未改上线契约、未放松生产限流；未回显 token/密钥。

## 十、遗留阻塞与下一步
- **测试覆盖**：继续甄别后端纯函数/边界；大体量入口聚合器集成路径待 DB/网络环境可达后补真实缺口；`middleware/cache.ts` LRU 淘汰/命中移末尾与 `queryCache` 同类、边际价值低，是否补测未定论；`middleware/rateLimit.ts` 进程内 Map 台账 + 时间窗边界维持不补；`resolver.ts` 三行闭包委托工厂边际低，维持不补。
- **eslint 残留**：16 处动态 `import()` 类型注解、2 处 type-only 混合块、2 处 no-duplicates、4 处 newline、3 处 import/first 维持分级；随 simple-import-sort 独立分支或专项安全批次统一处理。
- **全量 eslint OOM**：本机单进程跑全量 SIGABRT，后续可评估分目录聚合或拆进程；基线计数以快照对照为准。
- **simple-import-sort**：增强守卫与 8 批清单就绪，待拍板是否切独立分支分批执行。
- **外部阻塞维持原状、不伪造通过**：monolith 117 个 `@SpringBootTest`、审计链 seq 1647；待拍板项维持 Bun 升级版本与隔离模型、web TS6 试点 D1–D6、四套 DDL + 339 选型、role_permissions 事实来源、medical-qc 契约与权限口径、限流选项 B。
