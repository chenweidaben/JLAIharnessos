# 巡检简报 2026-11-30 06:43 轮（BFF/orchestrator 纯查表/规则压缩/派生判定/策略裁决补测 · 零源码改动 · 无回归）

## 概要
本轮长期待机唤醒，在既定边界内按"取证先行、小步落地、证据闭合再补"推进测试覆盖：甄别 BFF 与 orchestrator 中零 IO、可确定性断言的纯查表、规则压缩、派生聚合、策略裁决模块，为此前未直测的 8 个模块落地 bun:test 用例。BFF 全目录回归 **516 pass / 0 fail / 1709 expect / 43 文件**，orchestrator **242 pass / 0 fail / 713 expect / 24 文件**，services-python **26 passed**；后端 tsc 与 web typecheck 双门禁 exit 0。本轮**零源码改动**，仅新增测试文件与测试内 import 排序；装配/IO/台账/端到端驱动类维持不补。

## 一、基线与现场
- 起点 HEAD：`057a3e17671ce8a27c72d4c363f0392fb32acc00`；分支 `consult-agent-m86`；提交前本地 HEAD 与 origin / gitcode / mirror 三远端 `ls-remote refs/heads/consult-agent-m86` 逐字一致；tracked modified 为空；untracked 275，均为约定不入库的留痕/探针/台账/历史简报与本轮 8 个新测试文件。
- 工具链：Node v22.23.2 / npm 10.9.8 / Bun 1.2.0（`C:\Users\lenovo\.bun\bin\bun.exe`）/ ESLint 9 + typescript-eslint 8.71.2 / Vitest 2.1.9 + jsdom 25.0.1；python 复用 `services-python/.venv` 内 pytest。
- 上轮收口 eslint 快照基线：**1291 errors / 3289 warnings**；本轮源码零改动，新测试文件 0 error；`no-explicit-any` 残留 **0**。

## 二、测试覆盖补强：BFF 七个纯模块 + orchestrator 适配器组合器
扫描 `src/bff`、`src/orchestrator` 导出函数与既有测试导入对照，逐一读源码导出 + 既有测试 import 块人工判定；装配类（factory/registry/invoker 服务装配、端到端驱动、WeakMap/Map 台账、WebSocket/DB 运行时、LLM/ASR 真实供应商标配）维持不补。

| 测试文件 | 被测模块 | 用例 / 断言 | 覆盖分支 |
|---|---|---:|---|
| `tests/unit/bff/agents/agentRegistry.test.ts`（新） | `agents/agentRegistry.ts` 岗位注册表 | 4 / 127 | 七个已登记角色码查表命中、条目字段自洽；未知/空/大小写不一致返回 null（现状大小写敏感、不归一）；`listAgentEntries` 与注册表键、查表结果逐字段一致；工具清单为非空字符串数组且无重复 |
| `tests/unit/bff/agents/contextSummary.test.ts`（新） | `agents/contextSummary.ts` 规则式上下文摘要 | 15 / 27 | `shouldSummarize` 阈值边界（19/20 不触发、21 触发、自定义阈值、非数组兜底）；`summarizeMessages` 话题起点保留、诊断/医嘱·决定/审批结论标签抽取、去重、超长截断、无实体与无有效内容兜底、消息计数；`splitForSummary` 未触发全量进 recent、触发时早期走摘要 + 最近 N 条、自定义 recentCount |
| `tests/unit/bff/agents/multimodality.test.ts`（新） | `agents/multimodality.ts` DEMO 解析与 OCR 摘要 | 8 / 26 | `parseLabReport` fileName/mime 透传、固定 5 项血常规、H/N/L flag 归类、异常项统计与列名；`summarizeOcrResult` 空/纯空白兜底、空白折叠与空行滤除、数据行优先、无数据行退化、行数截断到 12、异常标记计数 |
| `tests/unit/bff/agents/kbSearchTool.test.ts`（新） | `agents/kbSearchTool.ts` 关键词检索与引用块 | 9 / 29 | 空查询/纯标点/无命中返回 []；命中字段映射（title/snippet/source/updatedAt/demo）；标题命中权重高于正文；同分按 updatedAt 近者优先；结果上限 5；默认内置库条目均 demo；`buildCitationBlock` 空命中空串、非空编号《标题》（来源） |
| `tests/unit/bff/agents/agentMetrics.test.ts`（新） | `agents/agentMetrics.ts` `buildHealthBoard` 纯派生 | 11 / 26 | 空快照 healthy 空看板与时间戳透传；低失败率快响应 healthy；样本不足不熔断降 warning；样本达标 + 失败率达阈值 critical 熔断；慢响应 warning；失败率 warning 阈值；失败数超调用数钳制；overall critical 优先于 warning、无熔断有 warning 为 warning；看板调用数降序 + 同数字典序；totals 汇总与整体平均 |
| `tests/unit/bff/agents/sentinel.test.ts`（新） | `agents/sentinel.ts` 策略裁决与自批前置校验 | 5 / 13 | `evaluate` info 直接放行、warning 已确认放行/未确认拦截、critical 兜底拦截；`resolveApprovalTicket` critical 申请人 ≠ 审批人前置校验，自批在落库前抛 `SELF_APPROVAL_FORBIDDEN`（try/catch 收错，不用 rejects） |
| `tests/unit/bff/agents/toolRegistry.test.ts`（新） | `agents/toolRegistry.ts` 审方规范化/超支聚合/随访排序 | 11 / 26 | `normalizeReviewPrescriptionArgs` approve/reject 映射、opinion 兜底、comment 兼容、reject 缺意见抛 `OPINION_REQUIRED_ON_REJECT`、prescriptionId/decision 非法抛错；`summarizeOverspendByGroup` 仅正超支纳入、分组累计、降序、金额到分、空输入汇总；`sortFollowupsByDue` 逾期优先 + 日期升序、不改入参 |
| `tests/unit/orchestrator/voiceAsrToolAdapter.test.ts`（新） | `adapters/voiceAsrToolAdapter.ts` 组合器与 ASR 适配器 | 10 / 39 | `CompositeToolInvoker` 空列表兜底、按注册顺序路由、同名首命中、isReadOnly/riskLevel 委托与未命中兜底、空值过滤；`VoiceAsrToolInvoker` 工具名判定、恒只读低风险、非本工具 `TOOL_NOT_FOUND`、缺 audioRef `INVALID_INPUT`、内存 mock AsrService 成功字段映射、转写抛错收敛 `ASR_FAILED` 不向上抛 |

- 甄别后维持不补：`agentContext`（getDb + queryCache + async 装配）、`medmuseRepo`（IO）、`roundReportService`（async IO）、`mfaRuntime`（服务装配台账）、`rateLimit.ts`（进程内 Map 台账 + 时间窗 + 分布式 token IO）、`persistentHumanTaskHandler`（装配）、`signLogWriter`（async 写 IO）、`wsChat`（WebSocket 装配）、`sessionGuard`（DB IO + Map 台账）、`modelRouter`/`modelRegistry`/`modelProvider`/`agentAdmission`/`modelHealthProbe` 既有测试已覆盖；orchestrator 侧 `AgentInvoker`/`snapshotService`/`basicExecutors`/`controlExecutors`/`serviceExecutors`/`resolver`/`factory` 前序已甄别为装配/IO/台账；`mockRuntime` 为测试夹具性质；`llm_client`/`_write_audit` 为 IO。
- 测试 lint 约束沿用既有约定：不用非空断言 `!`、不用 `any`、可空/联合类型经 `instanceof` 或 `unknown as` 收窄、不用 `await expect(promise).resolves/.rejects`、数组类型用 `T[]`；import 排序 warning 经单文件 `eslint --fix` 对齐既有风格，未在主干批量重排。

## 三、services-python 覆盖复核（无新增）
`app/core` 纯函数（`config.is_forbidden`、`sensitive.mask_phi`、`audit_middleware._mask_token`、`rate_limit_store` 键名/计数/内存与 Redis mock/factory/`check_rate_limit`/`check_ip`）已由 `test_core_pure.py` / `test_rate_limit_store.py` 覆盖；`llm_client` 为 httpx 客户端（有 IO），`_write_audit` 写文件，鉴权端到端由 `test_api_key_middleware.py` 覆盖。本轮无可离线确定性断言的新增纯函数，python 不新增用例。

## 四、源码改动说明
- 本轮**未改动任何业务源码**：8 个交付物均为新增测试文件；测试内 import 分组排序经单文件 `--fix`，未触达 `src/` 运行时逻辑、默认值、契约与返回形态。
- 测试断言对齐源码现状口径：未放宽断言、未跳过用例、未伪造通过；发现的两处测试初始断言与源码口径不符（摘要兜底前提、慢响应平均耗时口径）已在补测过程中按源码现状修正，未改源码迁就测试。

## 五、eslint 残留分目录取证
本机全量 `eslint .` 与大目录在小堆内存下退出码 **134（SIGABRT，堆/原生内存 OOM）**；本轮仅对 8 个新测试文件做文件级复核。

| 文件 | errors | warnings | 备注 |
|---|---:|---:|---|
| 7 个 BFF 新测试文件 | 0 | 0 | import 排序 warning 已单文件 `--fix` 清零 |
| `orchestrator/voiceAsrToolAdapter.test.ts` | 0 | 0 | import 排序 warning 已单文件 `--fix` 清零 |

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
| orchestrator 单测 | 242 pass / 0 fail，713 expect，24 文件 | **0** |
| BFF 全目录单测（含本轮 7 个新文件） | 516 pass / 0 fail，1709 expect，43 文件 | **0** |
| services-python pytest 全量 | 26 passed，3 warnings | **0** |
| 本轮 8 个新测试文件 eslint 复核 | 0 error | **0** |
| 全量 eslint 复核 | 本机 OOM(134) 未重跑；沿用快照基线 **1291 errors / 3289 warnings** 持平；`no-explicit-any` **0** | — |

- BFF 对账：上轮收口 453/1435/36 → 本轮 **516/1709/43**，净增 63 用例 / 274 expect / 7 文件。
- orchestrator 对账：上轮收口 232/674/23 → 本轮 **242/713/24**，净增 10 用例 / 39 expect / 1 文件。
- 稳定性说明：BFF 全目录首跑出现 1 条既有定时循环/会话态用例偶发失败，连续复跑两次均 0 fail；判定为既有测试并发时序 flaky，非本轮回归，本轮未改该测试与相关源码。
- web 全量 vitest：本轮 `web/` 零改动，沿用既有串行 **208 passed / 0 failed** 取证基线，未重跑全量；不改 `maxForks` / 全局超时 / 缓存策略。
- 留痕（均不入库）：`_rep35_map.cjs` 覆盖映射探针（basename 子串匹配不可靠，结论未据其下判断）、`_rep36_bff_out.txt` 全量回归落盘，及前序 `_rep33_*` / `_rep32_*` / `_rep31_*` / `_rep30_*` / `_rep29_*` 系列探针与台账。

## 八、代码质量复核
- 本轮零源码改动；二次走查测试触达的注册表、规则压缩、聚合、裁决、适配器模块，测试断言与源码现状口径一致，未发现证据闭合的真实缺陷。
- `wormArchive` 恒 true 观察项证据不足继续挂起：当前控制流经 `real.ok` 短路不致误判，链断裂分支语义偏乐观属对外契约评审，不在主干改业务语义。

## 九、红线复核
- 未升级 Bun/Node/依赖版本，未切 TS6 试点；未改四套漂移 DDL（256/349/350/369）与 339 选型、role_permissions 镜像、medical-qc 契约、369 快照回写、350 旧表、限流选项 B。
- monolith 117 个 `@SpringBootTest` 待 JDK21 工具链 + PG 可达；审计链 seq 1647 待测试库授权与备份——具备条件前不动，未伪造测试通过。
- CI Actions 并行基线本地取不到，未改并发数/超时/缓存策略结论。
- 未 ALTER/DROP 表、未回填、未改上线契约、未放松生产限流；未回显 token/密钥。

## 十、遗留阻塞与下一步
- **测试覆盖**：继续甄别后端纯函数/边界；大体量入口聚合器集成路径待 DB/网络环境可达后补真实缺口；`middleware/cache.ts` LRU 淘汰/命中移末尾与 `queryCache` 同类、边际价值低，是否补测未定论；`middleware/rateLimit.ts` 进程内 Map 台账 + 时间窗边界维持不补。
- **eslint 残留**：16 处动态 `import()` 类型注解、2 处 type-only 混合块、2 处 no-duplicates、4 处 newline、3 处 import/first 维持分级；随 simple-import-sort 独立分支或专项安全批次统一处理。
- **全量 eslint OOM**：本机单进程跑全量 SIGABRT，后续可评估分目录聚合或拆进程；基线计数以快照对照为准。
- **simple-import-sort**：增强守卫与 8 批清单就绪，待拍板是否切独立分支分批执行。
- **外部阻塞维持原状、不伪造通过**：monolith 117 个 `@SpringBootTest`、审计链 seq 1647；待拍板项维持 Bun 升级版本与隔离模型、web TS6 试点 D1–D6、四套 DDL + 339 选型、role_permissions 事实来源、medical-qc 契约与权限口径、限流选项 B。
