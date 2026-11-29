# 巡检简报 2026-11-29 20:18 轮（orchestrator 纯函数/边界补测延续 · python core 纯函数与 BFF 脱敏适配器补测 · eslint 残留复核持平）

## 概要
本轮长期待机唤醒，在既定边界内按"取证先行、小步落地、证据闭合再改"推进：①延续 orchestrator 纯内存/纯校验模块补测，在 `llmAdapter` 别名解析、`TriggerManager` cron 匹配与内存台账、`ExecutionRecorder` 摘要边界三个模块落地 bun:test 用例，orchestrator 目录回归 **220 pass / 0 fail**。②首次为 services-python `core` 纯函数补 pytest 用例（合规 endpoint 判定、PHI 正则脱敏、Bearer 脱敏、限流键命名与内存/Redis 计数判定），python 全量 **26 passed**。③复核 BFF 出参脱敏适配器 `adapters/desensitize.ts`（纯函数、此前未直测），补齐 10 个 bun:test 用例；`utils/mask.ts`、`utils/queryCache.ts` 既有测试已覆盖，不重复补。④eslint 残留四类规则只读取证复核：全量 **errors 1291 持平 / warnings 3289 持平**，`no-explicit-any` **0**；无新增证据闭合可落地项，维持上轮分级，不在主干强行 `--fix` 牵动 import 分组排序。

本轮 tracked 源码改动 **0**；新增 **5 个测试文件**（4 个 TS + 1 个 Python）；`web/`、CI、依赖、配置、DDL、业务契约零改动。双 typecheck exit 0；新测试文件 eslint **0 messages**。

## 一、基线与现场
- 起点 HEAD：`c87deb823cb97d09f732d8839826d759986eb8eb`（17:44 轮推送）；分支 `consult-agent-m86`；提交前本地 HEAD 与 origin / gitcode / mirror 三远端 `ls-remote refs/heads/consult-agent-m86` 逐字一致；tracked modified 0，untracked 均为约定不入库的留痕/探针/台账/历史简报。
- 工具链：Node v22.23.2 / npm 10.9.8 / Bun 1.2.0（`C:\Users\lenovo\.bun\bin\bun.exe`）/ ESLint 9 + typescript-eslint 8.71.2 / Vitest 2.1.9 + jsdom 25.0.1；python 复用 `services-python/.venv` 内 pytest。
- 上轮收口 eslint 基线：**1291 errors / 3289 warnings**；本轮复测 **1291 / 3289** 持平；`no-explicit-any` 残留 **0**。

## 二、测试覆盖补强：orchestrator 三个纯模块
沿上轮 `WorkflowContext` / cancelGuard / schema 思路，重跑源/测试导入映射，甄别其余零 IO 纯内存/纯类型/纯校验模块。

| 新增测试文件 | 被测模块 | 用例 / 断言 | 覆盖分支 |
|---|---|---:|---|
| `tests/unit/orchestrator/llmAdapter.test.ts` | `adapters/llmAdapter.ts` `resolveModelAlias` | 4 / 10 | 别名表直接命中、`claude-*` 前缀映射、未知/空串兜底 sonnet、大小写敏感现状；纯查表无 IO |
| `tests/unit/orchestrator/triggerManager.test.ts` | `trigger/TriggerManager.ts` `cronFieldMatches` / `cronMatches` 与内存台账 | 19 / 44 | cron 单值/列表/范围/步进/非法 NaN 字段判定；5 段校验与逐字段 AND；注册跳过 disabled、台账 size、注销保留他人、invoke 透传与默认 manual/api、事件名相等才 emit、同分钟去重、调度命中带 `scheduledAt`/`source`、不命中不调用、runner 抛错被捕获不中断后续。注入 mock runner，不 `start()`、不建真实定时器，日期参数注入 |
| `tests/unit/orchestrator/recorderSummary.test.ts` | `engine/recorder.ts` `ExecutionRecorder.summarize` 边界 | 6 / 18 | 空台账兜底（完成率 0、均值 undefined、模型调用空、干预/修改计数 0）；无前置创建直接决议不计干预、modified 仍计修改；非 modified 决议不计修改；多模型 calls/tokens 累加并按 modelId 字典序；多节点耗时均值；completed 缺 `durationMs` 不纳入均值 |

- 甄别后维持不补的模块：`engine/resolver.ts` 仅把 deps 三方法委托透传，测试价值低；`engine/snapshotService.ts` 的落快照/人工挂起合并/重试覆盖/迁移校验已由 `snapshotResume.test.ts` 经引擎端到端驱动覆盖，仅剩 `store=null` 防御短路一处，构造 `WorkflowContext` 夹具成本高、边际价值低；`engine/recorder.ts` 主聚合路径已被 `monitoringEvents.test.ts` 覆盖，本轮只补其未覆盖的边界分支。
- 测试 lint 约束沿用既有约定：不用非空断言 `!`、不用 `any`、不 `await expect(promise).resolves`（直接 `await promise`）、import 顺序交 eslint `--fix`；新文件 eslint 复核 0 messages。
- 回归：三文件单文件全绿；orchestrator 全目录 **220 pass / 0 fail，645 expect，21 文件**（上轮 214/0/627/20 + 本轮 recorderSummary 6 用例 / 18 expect / 1 文件），无回归。

## 三、services-python core 纯函数补测
既有 python 测试仅 `test_health.py`、`test_api_key_middleware.py`（TestClient 端到端鉴权，12 passed）。本轮扫描 `app/core`，挑出零 IO、可确定性断言的纯判定/脱敏/计数函数，新建 `services-python/tests/test_core_pure.py`（14 用例）：

| 被测模块 | 函数 | 覆盖分支 |
|---|---|---|
| `core/config.py` | `is_forbidden` | 四个境外 endpoint 前缀及其子路径命中；本地 vLLM、纯文本、空串不命中（`startswith` 大小写敏感现状） |
| `core/sensitive.py` | `mask_phi` | 空/None 透传；18 位身份证（含 X）、11 位手机号正则替换；"患者/病人" 后接 2–3 字姓名脱敏；无 PHI 文本原样 |
| `core/audit_middleware.py` | `_mask_token` | 空/非 Bearer → `none`；长 token 保留前 4 + `****`；短 token → `****` |
| `core/rate_limit_store.py` | `_cache_key` / `MemoryRateLimitStore` / `RedisRateLimitStore` | 键命名 `jianlan:ratelimit:<scope>:<identity>`；内存桶同窗口限额内放行、超限拒绝；按身份/范围隔离；Redis 实现注入 mock 客户端，按自增计数与 limit 判定，并校验键名/TTL(ms)/步长入参 |

- 编写修正：姓名正则为贪婪 2–3 字量词，尾部再跟汉字时会截断，断言按既有真实语义收敛为"患者/病人 + 无后续汉字"场景，不改源码规则。
- 未补项：`llm_client.py` 含 httpx 客户端与健康检查（有 IO）；`encounter_memory.py` 的 `_load_memory`/`_save_memory` 读写本地 JSON；`audit_middleware._write_audit` 写文件——均含 IO/状态，不强行补纯单测。
- 回归：python 全量 **26 passed**（既有 12 + 新增 14），3 个既有 DeprecationWarning 与基线一致，无新增失败。

## 四、BFF 出参脱敏适配器补测与覆盖复核
- `src/bff/adapters/desensitize.ts` 四个掩码函数 + `desensitizePatient` 浅拷贝脱敏均为纯函数、零 IO，此前无测试直接导入。新建 `tests/unit/bff/desensitizeAdapter.test.ts`（10 用例 / 20 断言）：`maskName` 首字 + 其余长度星号；`maskPhone` 前 3 后 4、长度不足 7 固定四星；`maskIdCard` 前 4 后 4、长度不足 8 固定十星；`maskMrn` 前 4 后 2、长度不足 6 原样；`desensitizePatient` 命中字段按类型脱敏、非字符串字段跳过、不改入参。
- 既有覆盖复核：`src/bff/utils/mask.ts`（maskName/maskIdCard/maskPhone/maskBody）已由 `tests/unit/mask.test.ts` 覆盖；`src/bff/utils/queryCache.ts` 已由 `tests/unit/queryCache.test.ts` 覆盖；不重复补。
- 其余未被测试直接导入的 BFF 入口，沿用上轮 #196 结论：薄包装 / 鉴权装配 / 模块级 Map 状态，非纯函数，需集成环境，证据不足不补测。

## 五、eslint 残留只读取证复核（计数持平，无新增落地项）
基于本轮全量快照 `_rep31_eslint.json` 提取四类残留规则，逐条读源码复核使用位置与耦合性质：

- `@typescript-eslint/consistent-type-imports` **18**：16 处 `` `import()` type annotations are forbidden ``（动态 `import()` 内联类型注解，不可自动 fix，维持挂起）；2 处普通 import 仅作类型——`orchestrator/dsl/loader.ts:12`（zod `z` 命名空间，仅 `z.ZodError['issues']` 类型位置，类型导入可用性微妙，挂起）；`orchestrator/nodes/registry.ts:9`（`WorkflowNodeType` enum 仅类型位置，转 type 会触发 `simple-import-sort` 分组重排，随 sort 独立分支处理）。
- `import/no-duplicates` **2**：`bff/server.ts:181/757` 重复导入 `./routes/patientPortal`，跨距离重复无法安全自动合并，维持。
- `import/newline-after-import` **4**：`wormArchiveAggregator.ts:19/32`（createRequire 紧邻初始化链、安全敏感归档模块）、`server.ts:6742`（调度器装配耦合）、`medical-tools/emr/templates/index.ts:24`（纯聚合导出补空行候选）。按"导入格式族随 simple-import-sort 独立分支统一处理、不在主干零散改格式"边界，本轮均维持原状。
- `import/first` **3**：`inpatientDepositSettleAggregator.ts:371`、`pharmacyDispenseTradeAggregator.ts:393`（模块中部静态 import，疑为打破与 `orderCpoeAggregator` 的循环依赖，提升顶部有装配时序风险，中风险挂起）；`server.ts:6742`（调度器装配耦合，高风险挂起）。
- 结论：本轮无新增证据闭合的低风险可落地项，未对源码做任何 eslint 风格改动；全量计数与上轮收口基线逐规则持平。

## 六、simple-import-sort 守卫（沿用现状，未改动）
2474 文件 8 批清单（`_rep29_sort_manifest.json`）、EOL/SHA1 快照（`_rep29_sort_eol.json`）、增强守卫 `_rep30_sort_guard2.cjs`（bodyHash 剥离 import/re-export 后业务主体 SHA1 + 清单外 fullHash 未误改校验）与快照 `_rep30_sort_snapshot.json` 沿用上轮基线；本轮未新增批次、未在主干批量重排。落地仍须独立分支 + 每批 tsc/eslint/diff 复核。

## 七、门禁与回归取证（真实退出码）
| 门禁 / 批次 | 结果 | 退出码 |
|---|---|---:|
| 后端根 `tsc --noEmit`（本轮复测） | 0 error | **0** |
| 前端 web `tsc --noEmit`（本轮复测） | 0 error | **0** |
| orchestrator 单测（含本轮 recorderSummary） | 220 pass / 0 fail，645 expect，21 文件 | **0** |
| BFF 脱敏适配器单测 | 10 pass / 0 fail，20 expect，1 文件 | **0** |
| services-python pytest 全量 | 26 passed（既有 12 + 新增 14），3 warnings | **0** |
| 全量 eslint 复核 | errors **1291 持平**；warnings **3289 持平**；`no-explicit-any` **0** | 1（存量 problems） |
| 4 个新 TS 测试文件 eslint 复核 | **0 messages** | **0** |

- web 全量 vitest：本轮 `web/` 零改动，沿用既有串行 **208 passed / 0 failed** 取证基线，未重跑全量；不改 `maxForks` / 全局超时 / 缓存策略。
- 本轮未改任何业务源码；新增测试覆盖既有模块真实分支，未放宽断言、未跳过用例、未伪造通过。
- 留痕（均不入库）：`_rep31_eslint.json`、`_rep31_resid.cjs`、`_rep31_map.cjs`、`_rep31_lint_tests.json`、`_rep31_lint_rec.json`、`_rep31_lint_bff.json`、`_rep31_lint_all.json`，及前序 `_rep30_*` / `_rep29_*` / `_rep28_*` / `_rep27_*` 系列探针与台账。

## 八、红线复核
- 未升级 Bun/Node/依赖版本，未切 TS6 试点；未改四套漂移 DDL（256/349/350/369）与 339 选型、role_permissions 镜像、medical-qc 契约、369 快照回写、350 旧表、限流选项 B。
- monolith 117 个 `@SpringBootTest` 待 JDK21 工具链 + PG 可达；审计链 seq 1647 待测试库授权与备份——具备条件前不动，未伪造测试通过。
- CI Actions 并行基线本地取不到，未改并发数/超时/缓存策略结论。
- 未 ALTER/DROP 表、未回填、未改上线契约、未放松生产限流；未回显 token/密钥。

## 九、遗留阻塞与下一步
- **测试覆盖**：下一轮继续在覆盖率量化基础上甄别后端纯函数/边界；`snapshotService` 类边界待有低成本 Context 夹具后评估；大体量入口聚合器集成路径待 DB/网络环境可达后补真实缺口。
- **eslint 残留**：2 处 type-only 混合块、2 处 no-duplicates、4 处 newline、3 处 import/first 维持上轮分级；随 simple-import-sort 独立分支或专项安全批次统一处理。
- **simple-import-sort**：增强守卫与 8 批清单就绪，待拍板是否切独立分支分批执行；aggregators/agents/middleware/db/medical-tools/orchestrator 批次另立。
- **wormArchive 恒 true 观察项**：当前控制流经 `real.ok` 短路不致误判，链断裂分支语义偏乐观属对外契约评审，证据不足继续挂起，不在主干改业务语义。
- **外部阻塞维持原状、不伪造通过**：monolith 117 个 `@SpringBootTest`、审计链 seq 1647；待拍板项维持 Bun 升级版本与隔离模型、web TS6 试点 D1–D6、四套 DDL + 339 选型、role_permissions 事实来源、medical-qc 契约与权限口径、限流选项 B。
