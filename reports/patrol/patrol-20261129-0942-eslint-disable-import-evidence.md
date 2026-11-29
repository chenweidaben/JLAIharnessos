# 巡检简报 2026-11-29 09:42 轮（冗余 eslint-disable 清理 · 导入规范族小批量安全落地 · import-sort 分批方案与 unused vars 取证）

## 概要
本轮长期停滞唤醒，在既定边界内按"取证先行、小步落地、反复打磨"推进 eslint 存量分级治理：①**31 处冗余 `eslint-disable` 指令逐条取证后移除**（16 文件，纯注释删除、0 代码行改动），file+rule 计数复核**净复活实例 0**；②导入规范族落地最低风险子集——`import/no-duplicates` 3 个重复声明块合并（连带 6 实例清零）、`consistent-type-imports` 2 个纯 interface 转 `import type`；③`simple-import-sort` 2830 文件只出按目录/模块分批方案与 CRLF 噪音取证，不在主干一次性重排；④`no-unused-vars` 114 条完成 args/vars 分类与 8 处 vars 候选分级，证据未闭合前不删。

本轮 tracked 改动 **21 个后端源码文件**；`web/`、CI、依赖、配置、DDL、业务契约零改动。双 typecheck exit 0；全量 eslint **errors 1291 持平**，warnings 3360→**3321（-39）**，无新增违规。

## 一、基线与现场
- 起点 HEAD：`f664a8123fbc6808e04ed6b3516d60ada1970ae0`（06:26 轮 prefer-const 首批落地后推送）；分支 `consult-agent-m86`；提交前本地 HEAD 与 origin / gitcode / mirror 三远端 `ls-remote` 逐字一致、0/0。
- 工具链：Node v22.23.2 / npm 10.9.8 / Bun 1.2.0 / ESLint 9 + typescript-eslint 8.71.2 / Vitest 2.1.9 + jsdom 25.0.1。
- eslint 现状基线（本轮开场重跑 `eslint src --format json` 取证，`_rep27_eslint.json`）：**1291 errors / 3360 warnings / 4651 problems**，3029 文件有问题。

## 二、冗余 eslint-disable 清理（本轮落地）
### 2.1 取证与形态核验
- 基线 JSON 中 31 条无 ruleId 的 `<parse-error>`，即 "Unused eslint-disable directive"（指令对应规则已不再命中，注释为冗余）。
- 逐条提取注释形态后确认：**全部 31 条均为 `// eslint-disable-next-line <rule>` 单规则行前注释**，无块级 `disable`/`enable` 配对，无多规则合并；其中 1 条 `PermissionChecker.ts:177` 注释带行尾 `-- Object.values 迭代宽化为 string…` 说明文字，剥离 `--` 后再匹配规则名。
- 分布：no-console 18；类型/其他 13（no-require-imports、no-unsafe-argument、no-unsafe-assignment、no-unused-vars、no-var-requires、no-explicit-any、no-constant-condition、no-unnecessary-type-assertion 各若干）。

### 2.2 落地与复活甄别
- codemod `_rep27_drop_disable.cjs`：dry-run 31 OK / 0 SKIP 后 apply；按各文件原 EOL 写回（`engine.ts` 为 CRLF，其余 15 文件 LF），避免整文件 EOL 噪音。
- 改动面：16 文件、31 行纯注释删除，**0 代码行改动**（numstat 全为 `0 additions / N deletions`）。
- 复活甄别（方法论）：首轮按 `file|rule|line` 比对基线出现 13 条 new/changed，系删注释行后后续行号前移造成的匹配假阳性；改用 `file|rule` 聚合计数对比（`_rep27_count_diff.cjs`，仅在这 16 文件内），结论 **net revived instances: 0**——移除 disable 后无任何被禁规则复活。
- 关键防护复核：`engine.ts` 仅 1 deletion、无整文件 EOL 转换（numstat 0/1，diff 仅 1 行注释删除）；两个历史 CRLF 噪音 aggregator（lessonRecord / teachingOnline）未纳入。

### 2.3 改动文件（16，纯注释删除）
`llmClientAggregator.ts`、`wormArchiveAggregator.ts`、`wormStoreFactory.ts`、`env.ts`、`medmuseScheduler.ts`、`llmAdapter.ts`、`audit.ts`、`sessionGuard.ts`、`adminTrends.ts`、`cryptoSignature.ts`、`server.ts`、`wsChat.ts`、`pool.ts`、`engine.ts`、`expression.ts`、`PermissionChecker.ts`。

## 三、导入规范族（本轮落地安全子集，其余挂起）
### 3.1 本批落地
| 规则 | 处置 | 证据 |
|---|---|---|
| `import/no-duplicates` | **3 个同模块重复声明块合并**：`roundReportService.ts`、`internetPatientAggregator.ts`、`AgentPackManager.ts`；值/类型导入按原混排并入单块，未改导入符号 | 合并后该 3 文件 no-duplicates 清零；连带同块内 nofix 实例一并消除，规则计数 8→**2**（残留 2 处见 3.3） |
| `consistent-type-imports` | **2 个纯 interface** 转 `import type`：`wormAuto.ts` 的 `AuditEvent`（interface）、`wormStore.ts` 的 `WormSegment`（interface） | 定义均为 `export interface`；规则计数 24→**22** |

### 3.2 type-imports 风险核验（6 fixable 挂起）
8 处 fixable 逐标识符核验定义性质（enum / class / zod schema / 纯 type）：

| 文件 | 标识符 | 定义性质 | 本轮处置 |
|---|---|---|---|
| `voiceAsrToolAdapter.ts:12` | `AsrService` | `export class`（仅类型注解，无 new/静态调用） | 挂起（class，保守） |
| `loader.ts:12` | `z`（zod 命名空间） | 仅 `z.ZodError['issues']` 类型位置引用 | 挂起（类型命名空间，微妙） |
| `nodes/registry.ts:9` | `WorkflowNodeType` | `export enum` | 挂起（enum 运行时值） |
| `audit/aiAudit.ts:21` | `AuditLogger` | `export class`（仅类型注解） | 挂起（class，保守） |
| `AdminPermissionService.ts:21` | `PermissionAction`、`PermissionModule` | `export enum`，混合声明块 | 挂起（enum；若落地须内联 `type` 标注而非整行 `import type`） |
| `PermissionConfigStore.ts:22` | `DataScope`、`PermissionAction`、`PermissionModule`、`RoleCode` | 均 `export enum` | 挂起（enum 运行时值） |

- 其余 16 处 nofix 为 `` `import()` 类型注解 ``，不在自动 fix 范围。
- 兜底说明：enum/class 即便当前仅类型位置引用，转 `import type` 后若后续新增值使用，`tsc` 可经 TS1361 类诊断捕获；本批遵循"只落纯 type 定义"的保守边界，class/enum/zod 留独立批次 + 完整回归。

### 3.3 挂起项取证
- `import/no-duplicates` 残留 **2 nofix**：`server.ts:181`、`server.ts:757` 同从 `./routes/patientPortal` 重复导入，跨距离且分属不同路由挂载段，不宜自动合并。
- `import/first` **23 处**（7 文件）：import 位于模块体中部，上移到文件顶部会改变依赖模块的求值时机（ESM 提升后按声明顺序求值），对带顶层副作用的注册/初始化/定时器模块存在行为风险；本轮**不上移**，列为逐文件副作用顺序评估专项。
- `import/newline-after-import` **4 处**：`server.ts:6742`、`medical-tools/emr/templates/index.ts:14` 与 `import/first` 叠加，不宜单独补空行；`wormArchiveAggregator.ts:19/32` 处 `createRequire` 紧邻初始化链，空行调整收益低。本轮全部挂起。

## 四、simple-import-sort 分批方案取证（不在主干落地）
- 现状：`simple-import-sort/imports` **2816**、`/exports` **35**，共命中 **2830 个 `.ts` 源码文件**（测试/夹具类仅 2 个，无快照/生成物混入）。
- 按一级目录分布：

| 目录 | 文件 | imports | exports |
|---|---:|---:|---:|
| bff | 2622 | 2620 | 12 |
| db | 119 | 118 | 1 |
| medical-tools | 36 | 35 | 1 |
| orchestrator | 20 | 19 | 11 |
| knowledge-platform | 9 | 8 | 1 |
| skills | 5 | 4 | 1 |
| cache / voice / security / tenant / core / data / integration / resilience | 各 1–4 | — | — |

- `bff/routes` 二级目录 2409 文件（按业务域一文件一路由），`bff/aggregators` 180、`bff/agents` 20。
- **CRLF 噪音采样**：前 300 个命中文件中 47 个含 CR（约 15.7%）；已知两个 CRLF 噪音 aggregator 本轮未命中 sort。落地前批次脚本必须做 EOL 守卫，仅重排 import 块、保留文件原换行符。
- **建议方案（待独立分支执行，不在本轮落地）**：
  1. 切独立分支；按 `bff/routes`（再按字母/子域拆 5–8 批，每批 ~300–500 文件）→ `bff/aggregators` → `bff/agents`/middleware/jobs → `db` → 其余散件顺序推进。
  2. 每批前置：检测文件 EOL 并标注；跑 `eslint --fix` 仅作用于 simple-import-sort 两条规则。
  3. 每批回归：后端 `tsc --noEmit` + 该批 eslint 复核 sort 清零 + `git diff` 确认变动集中在文件头 import 块、无业务行改动。
  4. 风险：纯排序无语义变更，但 diff 噪音大、与并行分支易冲突；禁止主干一次性全量重排。

## 五、no-unused-vars 清点与分级（本轮不删）
- 总量 **114**：args（形参）**106**——适配器/回调/接口实现的位置签名，规则已 `argsIgnorePattern: '^_'`，**保留不动**；vars 候选 **8**（含 2 个 catch 绑定）。

| 分级 | 位置 | 标识符 | 取证结论 |
|---|---|---|---|
| A 待确认取值副作用后收敛 | `adminUserAggregator.ts:95` | `target` | `getUserDetail(id)` 取值后本函数内零读取；取值或承担存在性校验/抛错副作用，删前需确认 |
| A | `chatAggregator.ts:522` | `assistantMsg` | `appendMessage(...)` 返回值丢弃；落库副作用保留，可改为不接返回值 |
| A | `pathwayAggregator.ts:417` | `enrollment` | `loadEnrollmentForMutate(...)` 取值后本函数内零读取（后续用 `exec`）；取值或承担归属/状态校验 |
| A | `settlementAnalyticsRepo.ts:9` | `db` | 模块级 `getDb()` 零读取；需确认 `getDb()` 无必要初始化副作用 |
| A | `KeyManager.ts:159` | `oldKey` | `getDataKey(keyId)` 取值后零读取；密钥轮换流程，谨慎，需配套单测回归 |
| B catch 未绑定 | `personalAgentAdoption.ts:122` | `err` | `catch (err)` 未用，降级演示数据；可改可选 catch 绑定 `catch {` |
| B catch 未绑定 | `LogStorage.ts:176` | `error` | `catch (error)` 未用，读取失败跳过；可改 `catch {` |
| C 模块级预留 | `wormArchiveAggregator.ts:140` | `signerKeyId` | 模块级 `let`，密钥轮换/审计语义预留；段对象字段 `seg.signerKeyId` 另计，删除需业务确认 |

- **结论**：8 处证据尚未完全闭合（取值函数副作用、预留语义待确认），本轮不删；列入后续人工评审，A 类确认无副作用后优先收敛，B 类改可选 catch 绑定，C 类保留。

## 六、门禁与回归取证（真实退出码）
| 门禁 / 批次 | 结果 | 退出码 |
|---|---|---:|
| 后端根 `tsc --noEmit`（本轮复测） | 0 error | **0** |
| 前端 web `tsc --noEmit`（本轮复测，`bun run --cwd web typecheck`） | 0 error | **0** |
| 全量 eslint 复核 | errors **1291 持平**；warnings 3360→**3321（-39）**；problems 4651→4612；文件 3029→3023 | 1（存量 problems） |

- 规则计数 diff（after−before）：`<parse-error>` −31；`consistent-type-imports` −2；`import/no-duplicates` −6；**其余规则计数无变化，无新增违规、无规则复活**。
- web 全量并行 vitest / bun 全量 unit / Java 聚合 / Python pytest：沿用基线，本轮未重跑；web 慢用例维持上轮取证结论（3 条 >30s、9 条 >20s，主因 antd jsdom 渲染），不改 `maxForks` / 全局超时。
- 留痕（均不入库）：`_rep27_eslint.json`、`_rep27_eslint_after.json`、`_rep27_agg.cjs`、`_rep27_import_detail.cjs`、`_rep27_disable_*.cjs/json`、`_rep27_eol.cjs`、`_rep27_drop_disable.cjs`、`_rep27_lint_changed.json`、`_rep27_count_diff.cjs`、`_rep27_cti.cjs`/`_rep27_cti2.cjs`、`_rep27_ifirst.cjs`、`_rep27_sort_plan.cjs`/`_rep27_sort_bff.cjs`/`_rep27_sort_routes.cjs`、`_rep27_unused.cjs`、`_rep27_after_diff.cjs`、`_rep27_tsc2/3.exit.txt`、`_rep27_web_tsc.exit.txt`。

## 七、红线复核
- 未升级 Bun/Node/依赖版本，未切 TS6 试点；未改四套漂移 DDL 与 339 选型、role_permissions 事实来源、medical-qc 契约口径、369 快照回写、350 旧表、限流选项 B。
- monolith 117 个 `@SpringBootTest` 待 JDK21 工具链 + PG 可达；审计链 seq 1647 待测试库授权与备份——具备条件前不动，未伪造测试通过。
- CI Actions 并行基线本地取不到，未改并发数/超时/缓存策略结论。
- 未 ALTER/DROP 表、未回填、未改上线契约、未放松生产限流；未回显任何 token / 口令。本轮代码改动仅限导入声明合并、类型标注与冗余注释删除。

## 八、遗留阻塞与下一步
- **下一批 eslint 候选**：type-imports 中 class/enum/zod 6 处，待逐标识符值/类型位置复核 + 完整回归后小批量落地；`import/first` 23 处逐文件评估模块副作用求值顺序；newline-after-import 随 import/first 批次解耦处理；unused vars A/B 类证据闭合后收敛。
- **simple-import-sort**：按第四节方案切独立分支分批回归，EOL 守卫先行。
- **外部阻塞维持原状、不伪造通过**：monolith 117 个 `@SpringBootTest`、审计链 seq 1647；待拍板项维持 Bun 升级版本与隔离模型、web TS6 试点 D1–D6、四套 DDL + 339 选型、role_permissions 事实来源、medical-qc 契约与权限口径。
