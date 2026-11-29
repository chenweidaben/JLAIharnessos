# 巡检简报 2026-11-30 04:35 轮（BFF 安全头/错误收敛/支付渠道/通知骨架/模板兜底补测 · 通知配置类型契约修正 · 无回归）

## 概要
本轮长期待机唤醒，在既定边界内按"取证先行、小步落地、证据闭合再改"推进：①延续 BFF 纯判定/纯校验/纯派生模块补测，为此前未直测的 `middleware/securityHeaders.ts`（固定安全头与 HSTS 条件附加）、`middleware/error.ts`（异常收敛与 DEMO 库不可用降级）、`providers/paymentProviders.ts`（mock/渠道回退/微信骨架安全约束）、`notify/notifyChannels.ts`（内存配置合并与 webhook 骨架分发）落地 bun:test 用例，并在既有 `agents/modelProvider.ts` 测试上追加 `TemplateFallbackProvider` 模板兜底纯派生 4 用例，BFF 全目录回归 **453 pass / 0 fail**。②证据闭合修正一处类型契约缺口：`setNotifyConfig` 运行时已对开关做部分合并，入参类型此前未深 Partial，新增 `NotifyConfigPatch` 接口对齐现状，**未改动任何运行时合并逻辑与业务语义**。③eslint 残留分目录小批取证；大目录 `aggregators`/`routes` 本机单进程 OOM(134) 未重跑，沿用快照只读复核，不凭旧快照新增全量计数结论。

## 一、基线与现场
- 起点 HEAD：`560fb8195d9a639818bbbf2de5b59231a1d3310c`；分支 `consult-agent-m86`；提交前本地 HEAD 与 origin / gitcode / mirror 三远端 `ls-remote refs/heads/consult-agent-m86` 逐字一致；tracked modified 仅本轮 1 个源码类型契约文件 + 1 个追加测试文件，untracked 均为约定不入库的留痕/探针/台账/历史简报。
- 工具链：Node v22.23.2 / npm 10.9.8 / Bun 1.2.0（`C:\Users\lenovo\.bun\bin\bun.exe`）/ ESLint 9 + typescript-eslint 8.71.2 / Vitest 2.1.9 + jsdom 25.0.1；python 复用 `services-python/.venv` 内 pytest。
- 上轮收口 eslint 基线：**1291 errors / 3289 warnings**；本轮源码仅类型契约收窄、新测试 0 error；`no-explicit-any` 残留 **0**。

## 二、测试覆盖补强：BFF 四个纯模块 + 模板兜底派生
扫描 `src/bff` 导出函数与既有测试导入对照，甄别零 IO、可确定性断言的纯判定/纯校验/纯派生项；装配类（factory/registry/invoker、端到端驱动、WeakMap/Map 台账、服务装配、WebSocket 运行时）维持不补。

| 测试文件 | 被测模块 | 用例 / 断言 | 覆盖分支 |
|---|---|---:|---|
| `tests/unit/bff/securityHeaders.test.ts`（新） | `middleware/securityHeaders.ts` `withSecurityHeaders` | 6 / 11 | 空响应补齐五项固定安全头（nosniff / DENY / no-referrer / XSS-Protection `1; mode=block` / CSP `default-src 'none'; frame-ancestors 'none'`）；已有同名头 `headers.has` 跳过不覆盖；保留原响应 status/statusText；HSTS 仅 `HTTPS=true` 或 `APP_ENV=prod` 附加，HTTP 开发环境不附加。env 用例后复位 |
| `tests/unit/bff/errorHandler.test.ts`（新） | `middleware/error.ts` `withErrorHandler` | 6 / 17 | 正常 handler 响应透传；普通异常收敛 500、响应体不含堆栈/SQL/内部细节、带 traceId；DEMO_MODE=1 下表未迁移（relation does not exist）/ DB 连接失败两类错误降级空数组 200；DEMO 下非 DB 异常仍 500；非 DEMO 下表未迁移错误不降级仍 500。`DEMO_MODE` 用例前后显式复位；响应体经 `unknown` 收窄为 `ApiResponse<unknown>`，不用 `any` |
| `tests/unit/bff/paymentProviders.test.ts`（新） | `providers/paymentProviders.ts` `createPaymentProvider` | 6 / 20 | mock 渠道确定性成功、raw 透传下单要素、流水号 `MOCK` 前缀；两次 mock 流水号互不相同；alipay/bank_card/default 回退 mock；wechat 未配凭据抛 `PAYMENT_NOT_CONFIGURED`；回调验签骨架拒绝未签名回调；四渠道构造不抛 |
| `tests/unit/bff/notifyChannels.test.ts`（新） | `notify/notifyChannels.ts` `getNotifyConfig` / `setNotifyConfig` / webhook 与三类事件分发 | 10 / 31 | 默认值与安全副本（外部改副本不影响内部态）；`setNotifyConfig` URL 非 string 保留原值、string 走 trim、开关按既有值部分合并；两 webhook 空 URL 跳过注明原因、有 URL 进入演示流程（不发真实 HTTP）；危急值/待审批/随访开关关闭返回 `[]`，开启分发两渠道。模块级内存配置 afterEach 复位 |
| `tests/unit/modelProvider.test.ts`（既有，追加） | `agents/modelProvider.ts` `TemplateFallbackProvider.chat` | 追加 4（文件现 8 / 31） | 回显最后一条 user 消息、confidence=low、degraded=true、toolCalls=[]、disclaimer=DEFAULT_DISCLAIMER；超长 user 消息截断 60 字加省略号；无 user 消息不附回显片段；多条消息取最后一条 user。纯派生、零 IO |

- 甄别后维持不补：`parseEnv` / `runtimeEnv` / `toolRegistry` / `parseLLMAdapterEnv` / `buildCitationBlock` / `searchKnowledge` / `sentinel.evaluate` / `modelProvider.getCircuitState` / 门诊与住院各纯模块既有测试已覆盖；`events/outbox.ts` 内存事件台账未被 src 其他文件 import（预留骨架，与 IntegrationBus 两套）；`mfaRuntime.getMfaService` 服务装配台账、`wsChat` WebSocket 运行时装配、`permissions.ts` 纯常量登记、`middleware/tenant.ts` WeakMap 台账 + resolver 装配；`OpenAICompatibleModelProvider` 需 fetch mock + sleep 重试，属 IO 边界。
- 测试 lint 约束沿用既有约定：不用非空断言 `!`、不用 `any`、可空/联合类型经 `instanceof` 或 `unknown as` 收窄、不用 `await expect(promise).resolves/.rejects`、import 顺序交 eslint `--fix`；数组类型用 `T[]` 不用 `Array<T>`。

## 三、services-python 覆盖复核（无新增）
`app/core` 纯函数（`config.is_forbidden`、`sensitive.mask_phi`、`audit_middleware._mask_token`、`rate_limit_store` 键名与计数、`MemoryRateLimitStore`、Redis mock、factory、`check_rate_limit` / `check_ip`）已由 `test_core_pure.py` / `test_rate_limit_store.py` 覆盖；`llm_client` 为 httpx 客户端（有 IO），`_write_audit` 写文件，鉴权端到端由 `test_api_key_middleware.py` 覆盖。本轮无可离线确定性断言的新增纯函数，python 不新增用例。

## 四、源码类型契约修正（证据闭合，无业务语义变化）
- `notify/notifyChannels.ts`：`setNotifyConfig(patch: Partial<NotifyConfig>)` 中 `Partial` 仅浅化顶层，`enabled` 类型仍是完整 `NotifyEventSwitches`，与运行时 `{ ...memoryConfig.enabled, ...(patch.enabled ?? {}) }` 的部分合并行为不一致；测试传入部分开关被 tsc 判缺字段。新增导出 `NotifyConfigPatch`（`wechatWebhookUrl?` / `dingTalkWebhookUrl?` / `enabled?: Partial<NotifyEventSwitches>`），签名改用该类型；**合并逻辑、默认值、返回副本均未改动**。
- 调用方核对：`routes/notifyConfig.ts` 经 `normalizeEnabled` 返回完整开关或 `undefined`，兼容深 Partial；未发现其他调用方。
- diff 统计：`notifyChannels.ts` +9/-2（新增接口块 + 签名类型替换）；`modelProvider.test.ts` +46（追加 4 用例）。

## 五、eslint 残留分目录取证
本机全量 `eslint .` 与 `src/bff` 整目录在小堆内存下退出码 **134（SIGABRT，堆/原生内存 OOM）**；按小目录分批跑通取证。本轮本轮触达目录实测：

| 目录 / 文件 | errors | warnings | 备注 |
|---|---:|---:|---|
| `bff/middleware` | 0 | 5 | 5 处 `simple-import-sort/imports` 存量排序 warning，归 sort 独立分支，不在主干重排 |
| `bff/notify` | 0 | 0 | 本轮类型契约文件干净 |
| `bff/providers/paymentProviders.ts` | 0 | 1 | `no-unused-vars` sev=1：骨架 `verifyCallback` 占位参数 `payload` 未用，验签能力待接入，挂起不改 |
| `bff/agents/modelProvider.ts` | 1 | 0 | `273:13` `no-unsafe-assignment` 存量（fetch message 解析），本轮未改该行 |
| `bff/routes/notifyConfig.ts` | 1 | 1 | `55:20` `no-unnecessary-type-assertion` 与 `16:1` import 排序，均为本轮未触达行的存量 |

- **取证限制**：大目录 `aggregators`（1986 文件）、`routes`（2475 文件）单进程即 OOM；该两目录本轮未重跑，残留位置沿用 rep31 快照明细只读复核（2 no-duplicates、4 newline、3 import/first、其余 type-imports），**不凭旧快照新增全量计数结论**；全量 1291 / 3289 为快照基线对照值。
- 本轮未对源码做 eslint 风格 `--fix`；仅两个新测试文件的 import 排序 warning 经 `--fix` 对齐既有风格。18 type-imports（16 处动态 `import()` 注解不可自动 fix + loader zod 命名空间 + registry enum 随 sort 分组）、2 no-duplicates、4 newline、3 import/first 维持既有分级挂起。

## 六、simple-import-sort 守卫（留痕，不入库）
- 2474 文件 8 批清单 `_rep29_sort_manifest.json`、EOL/SHA1 快照 `_rep29_sort_eol.json`、增强守卫 `_rep30_sort_guard2.cjs`（bodyHash 剥离 import/re-export 与多行 `import type {` 块 + 清单外未误改校验）、快照 `_rep30_sort_snapshot.json` 沿用，`verify-all` exit 0。
- 本轮未新增批次、未在主干批量重排；落地仍须独立分支 + 每批 tsc/eslint/diff 复核。

## 七、门禁与回归取证（真实退出码）
| 门禁 / 批次 | 结果 | 退出码 |
|---|---|---:|
| 后端根 `tsc --noEmit`（4096 堆，本轮复测） | 0 error | **0** |
| 前端 web `tsc --noEmit`（本轮复测） | 0 error | **0** |
| orchestrator 单测 | 232 pass / 0 fail，674 expect，23 文件 | **0** |
| BFF 全目录单测（含本轮 4 个新文件） | 453 pass / 0 fail，1435 expect，36 文件 | **0** |
| services-python pytest 全量 | 26 passed，3 warnings | **0** |
| 本轮 4 个新测试文件 + 追加文件 eslint 复核 | 0 error | **0** |
| 全量 eslint 复核 | 本机 OOM(134) 未重跑；沿用快照基线 **1291 errors / 3289 warnings** 持平；`no-explicit-any` **0** | — |

- BFF 对账：上轮收口 425/1356/32 → 本轮 **453/1435/36**，净增 28 用例 / 79 expect / 4 文件（4 个新测试文件合计 28 用例 / 79 expect；`modelProvider.test.ts` 同文件追加 4 用例，不增文件数）。
- 稳定性说明：BFF 全目录首跑 `modelHealthProbe.test.ts` 一条定时循环用例（重复启动先停旧循环）在并发压力下偶发旧探针回调残留，单文件复跑 12/0 绿、全目录复跑 453/0 绿；判定为既有定时循环用例的并发时序 flaky，非本轮回归，本轮未改该测试与探针源码。
- web 全量 vitest：本轮 `web/` 零改动，沿用既有串行 **208 passed / 0 failed** 取证基线，未重跑全量；不改 `maxForks` / 全局超时 / 缓存策略。
- 本轮源码仅类型契约收窄，未改业务行为；新增测试覆盖既有模块真实分支，未放宽断言、未跳过用例、未伪造通过。
- 留痕（均不入库）：`_rep34_map_bff.cjs` 覆盖映射探针（导入正则匹配偏低，结论未据其下判断），及前序 `_rep33_*` / `_rep32_*` / `_rep31_*` / `_rep30_*` / `_rep29_*` 系列探针与台账。

## 八、代码质量复核
- 二次走查本轮测试触达的 `securityHeaders.ts` / `error.ts` / `paymentProviders.ts` / `notifyChannels.ts` / `modelProvider.ts`：测试断言与源码现状口径一致；除第四节类型契约缺口外，未发现其他证据闭合的真实缺陷。
- `wormArchive` 恒 true 观察项证据不足继续挂起：当前控制流经 `real.ok` 短路不致误判，链断裂分支语义偏乐观属对外契约评审，不在主干改业务语义。

## 九、红线复核
- 未升级 Bun/Node/依赖版本，未切 TS6 试点；未改四套漂移 DDL（256/349/350/369）与 339 选型、role_permissions 镜像、medical-qc 契约、369 快照回写、350 旧表、限流选项 B。
- monolith 117 个 `@SpringBootTest` 待 JDK21 工具链 + PG 可达；审计链 seq 1647 待测试库授权与备份——具备条件前不动，未伪造测试通过。
- CI Actions 并行基线本地取不到，未改并发数/超时/缓存策略结论。
- 未 ALTER/DROP 表、未回填、未改上线契约、未放松生产限流；未回显 token/密钥。

## 十、遗留阻塞与下一步
- **测试覆盖**：继续甄别后端纯函数/边界；大体量入口聚合器集成路径待 DB/网络环境可达后补真实缺口；`snapshotService` 类边界待低成本 Context 夹具后评估。
- **eslint 残留**：16 处动态 `import()` 类型注解、2 处 type-only 混合块、2 处 no-duplicates、4 处 newline、3 处 import/first 维持分级；随 simple-import-sort 独立分支或专项安全批次统一处理。
- **全量 eslint OOM**：本机单进程跑全量 SIGABRT，后续可评估分目录聚合或拆进程；基线计数以快照对照为准。
- **simple-import-sort**：增强守卫与 8 批清单就绪，待拍板是否切独立分支分批执行。
- **外部阻塞维持原状、不伪造通过**：monolith 117 个 `@SpringBootTest`、审计链 seq 1647；待拍板项维持 Bun 升级版本与隔离模型、web TS6 试点 D1–D6、四套 DDL + 339 选型、role_permissions 事实来源、medical-qc 契约与权限口径、限流选项 B。
