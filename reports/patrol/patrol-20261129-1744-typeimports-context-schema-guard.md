# 巡检简报 2026-11-29 17:44 轮（orchestrator 纯函数补测 · bff 覆盖评估 · type-imports 取证落地 4 处 · sort 守卫 bodyHash 增强）

## 概要
本轮长期停滞唤醒，在既定边界内按"取证先行、小步落地、证据闭合再改"推进：①延续 orchestrator 纯内存/纯类型模块补测思路，为 `WorkflowContext`、取消守卫、DSL zod 结构校验新增 **3 个 bun:test 文件**，orchestrator 目录回归 **191 pass / 0 fail**。②静态评估 bff/aggregator 纯函数覆盖：1986 个 aggregator 源文件中 1793 个零 IO 候选，对照 2137 个单测导入关系，未被直接导入的 9 个逐一核验为薄包装/含鉴权装配/模块级 Map 状态，非纯函数，本轮不强行补测。③`consistent-type-imports` 残留 6 处值/类型混合块逐处读源码复核使用位置，**4 处证据闭合落地为 type-only 导入**；2 处（enum 牵动 import 分组排序、zod 命名空间）维持挂起；16 处动态 `import()` 类型注解不可自动 fix，维持原状。④simple-import-sort 守卫在 EOL/缺失校验之上补强 **bodyHash 业务主体哈希**与**清单外文件未误改**校验，基线全量 verify exit 0。

本轮 tracked 改动 **4 个后端源码文件** + **3 个新增测试文件**；`web/`、CI、依赖、配置、DDL、业务契约零改动。双 typecheck exit 0；全量 eslint **errors 1291 持平**，warnings 3293→**3289（-4）**，增量全部来自 4 处 type-only 导入收敛，无新增 error、无其他规则新增告警。

## 一、基线与现场
- 起点 HEAD：`5c47b6dd57343c05a67e30f88cc30d62926a7c88`（上轮 ifirst/sort/stateMachine 轮推送）；分支 `consult-agent-m86`；提交前本地 HEAD 与 origin / gitcode / mirror 三远端 `ls-remote` 逐字一致；tracked modified 0，untracked 均为约定不入库的留痕/探针/台账。
- 工具链：Node v22.23.2 / npm 10.9.8 / Bun 1.2.0（`C:\Users\lenovo\.bun\bin\bun.exe`）/ ESLint 9 + typescript-eslint 8.71.2 / Vitest 2.1.9 + jsdom 25.0.1。
- 上轮收口 eslint 基线：**1291 errors / 3293 warnings**；本轮复测 1291 errors / **3289 warnings**；`no-explicit-any` 残留 **0**。

## 二、测试覆盖补强：orchestrator 三个纯内存/纯校验模块补测
沿上轮 `WorkflowStateMachine` 思路扫描零 IO 模块：`dsl/types.ts`、`nodes/types.ts` 为纯类型/枚举/接口（运行时无逻辑，不补测）；`resolver.ts` 仅把 deps 方法委托透传（测试价值低，不补）；`loader.ts` 含 YAML/JSON 解析与文件加载（有 IO，不在本轮纯内存范围）。挑出三个可确定性断言的模块补测，沿用同目录既有 `bun:test` + `@/` 别名风格，断言严格、不放宽、不伪造通过。

| 新增测试文件 | 被测模块 | 用例 / 断言 | 覆盖分支 |
|---|---|---:|---|
| `tests/unit/orchestrator/context.test.ts` | `engine/context.ts` `WorkflowContext` | 19 / 65 | 初始化默认值与透传、节点记录台账（开始/完成/失败/状态/重试计数/输出保留）、待人工台账幂等与只读副本、变量读写隔离、局部作用域栈与栈顶优先、表达式上下文 nodes 映射、求值/布尔/模板渲染、数据映射、快照与断点回填 |
| `tests/unit/orchestrator/cancelGuard.test.ts` | `nodes/types.ts` `assertNotCancelled` / `WorkflowCancelledError` | 3 / 6 | 守卫函数对未取消状态放行、对取消状态抛错并校验错误类与消息；错误类此前仅被 specialNodes 间接断言，本轮直接覆盖 |
| `tests/unit/orchestrator/schema.test.ts` | `dsl/schema.ts` `parseWorkflow`（zod 纯结构校验） | 10 / 17 | 合法路径默认值/名称兜底/显式保留；缺 meta、空节点数组、非法节点 ID、非 SemVer 版本、非法节点类型、非对象输入等拒绝分支 |

- 编写过程两处断言口径已修正：全局变量在表达式根 `vars.*` 嵌套、不平铺到表达式根；直接名查找只查根 locals/根字段，`input.age` 不能写成 `age`。
- 类型门禁：新测试文件初版在嵌套属性访问与联合 config 类型上触发 tsc 报错，已按既有 `snapshotStore.test.ts` 风格以 `?.` 链 + `as Record<string, unknown>` 逐层收窄；未使用非空断言 `!`、未使用 `any`。
- 回归：三文件单文件全绿；orchestrator 全目录 **191 pass / 0 fail，573 expect，18 文件**（基线 159 + context 19 + cancelGuard 3 + schema 10），无回归。三测试文件 eslint **0 messages**。

## 三、bff/aggregator 纯函数覆盖评估（静态对照，不强行补测）
- 静态扫描 1986 个 aggregator 源文件，初筛零 IO 且导出函数候选 **1793**；再扫描全部 2137 个 `tests/unit` 测试文件导入的 aggregator 模块，已直接覆盖 **1867**，未被测试直接导入仅 **9** 个。
- 9 个未直接导入入口逐一核验：
  - `emrQcKnowledgeV14Aggregator`：薄包装，底层 `src/knowledge/emr/qcKnowledgeBaseV14` 已被 `tests/unit/emrQcKnowledgeV14.test.ts` 覆盖；
  - `sbarAggregator` / `surgicalChecklistAggregator`：纯判断函数（canClose/isComplete/nextStatus、isPassed/missingItems）在 `medical-tools/nursing/sbar.ts`、`surgicalChecklist.ts`，已有 `sbar.test.ts`、`surgicalChecklist.test.ts` 覆盖；
  - 其余入口聚合器（chat / dashboard / emrVersion / infectionDashboard / patient360 等）含鉴权、装配或模块级 Map 状态（如 `patient360Aggregator` 的 `const seeds = new Map()`），非纯函数，需集成环境，证据不足不补测。
- 结论：bff 纯函数覆盖已较充分；大体量入口聚合器的集成路径待 DB/网络环境可达后再评估，本轮不放宽断言、不伪造通过。

## 四、consistent-type-imports 残留取证分级（落地 4 · 挂起 2 · 动态注解 16 维持）
基于上轮全量快照 `_rep29_eslint.json` 提取 22 处：16 处 `` `import()` type annotations are forbidden ``（动态 import 类型注解，不可自动 fix，维持挂起）；6 处值/类型混合块逐处读源码、Grep 绑定全部出现位置，区分类型注解位置与运行时值位置（`new` / 静态成员 / `Enum.MEMBER` 比较）后判定。

### 4.1 本轮落地（4 处，证据闭合）
| 文件 | 绑定 | 取证结论 | 落地方式 |
|---|---|---|---|
| `orchestrator/adapters/voiceAsrToolAdapter.ts:12` | `AsrService`（class） | 仅 L20 构造参数类型注解出现，无 `new`、无静态成员引用 | 值导入 → `import type` |
| `security/audit/aiAudit.ts:21` | `AuditLogger`（class） | 仅 L280/L283/L511 类型注解出现，无 `new`、无静态引用；`LogContext` 原已内联 type | 混合块整体 → `import type { AuditLogger, LogContext }` |
| `security/auth/AdminPermissionService.ts:21` | `PermissionAction`、`PermissionModule`（enum） | 全部出现在字段类型/参数类型位置，无 `Enum.MEMBER` 值比较；同块 `ConfirmationType`/`DataScope`/`PermissionDecision`/`RoleCode`/`SecurityError` 仍作值使用，保留值导入 | 混合块内联 `type PermissionAction`、`type PermissionModule` |
| `security/auth/PermissionConfigStore.ts:22` | `DataScope`/`PermissionAction`/`PermissionModule`/`RoleCode`（enum） | 全部类型注解位置，无值比较 | 整块 → `import type` |

### 4.2 维持挂起（2 处混合块）
| 位置 | 绑定 | 挂起理由 |
|---|---|---|
| `orchestrator/nodes/registry.ts:9` | `WorkflowNodeType`（enum） | 取证仅类型位置、转 type 本身安全；但 type/value 分组变化会触发 `simple-import-sort` 重排，`--fix` 会连带移动存量 value import 顺序（已实测 diff 确认）。按"不在主干批量重排"边界，随 simple-import-sort 独立分支一并处理，本轮回退该文件至基线 |
| `orchestrator/dsl/loader.ts:12` | `z`（zod 命名空间） | 仅 L34 `z.ZodError['issues']` 类型注解；zod 命名空间纯类型导入（`import type { z }`）在当前类型导出结构下可用性未验证，属微妙项，维持挂起 |

### 4.3 其他残留规则（维持原状，沿用前序分级）
- `import/no-duplicates` **2**：`server.ts:181`、`server.ts:757`，同从 `./routes/patientPortal` 跨距离重复导入，无法自动合并。
- `import/newline-after-import` **4**：`wormArchiveAggregator.ts:19/32`（createRequire 紧邻初始化链）、`server.ts:6742`、`templates/index.ts:24`。
- `import/first` **3**（全 sev=1 warn）：`inpatientDepositSettleAggregator.ts:371`、`pharmacyDispenseTradeAggregator.ts:393`（中风险，交叉依赖 orderCpoeAggregator，顶层未全量扫描）、`server.ts:6742`（高风险，调度器装配耦合）。
- 落地复核：4 改动文件 eslint 复核，存量告警（prefer-nullish-coalescing、simple-import-sort、no-non-null-assertion）均为基线既有、行号未新增；type-only 转换未引入新规则告警。

## 五、simple-import-sort 守卫增强（留痕，不入库；不在主干批量重排）
在 `_rep29_sort_guard.cjs` 的 EOL 类型 + 文件缺失校验之上，新增 `_rep30_sort_guard2.cjs` 两类防误改校验：
- **bodyHash 业务主体哈希**：剥离顶层 `import` 语句与 `export { ... } from` 再导出后，对剩余业务主体文本计算 SHA1。simple-import-sort 只重排 import/export 成员与语句顺序，业务主体应逐字不变；重排后 bodyHash 与快照不一致即判业务代码被改动，阻断该批合并。顶层 `export const/function/class/interface/type` 属业务主体，保留参与哈希。
- **清单外文件 fullHash 校验**：`verify <batchNo>` 时，本批之外的清单文件整文件哈希必须与快照一致，防止误把其他批次纳入 `--fix`。
- 模式：`snapshot`（记录 EOL + fullHash + bodyHash）、`verify <batchNo>`（本批 EOL/body 校验 + 清单外未改）、`verify-all`（全量一致性复核）。
- 基线取证：2474 文件快照落 `_rep30_sort_snapshot.json`；`verify-all` exit 0（EOL 漂移 0 / 主体改动 0 / 缺失 0 / 清单外改动 0）。探针抽样 200 文件：import/re-export 残留 **0**，bodyHash 对业务改动 **200/200 敏感**。
- 边界不变：仍须独立分支 + 每批 tsc/eslint/diff 复核；不在主干批量重排；aggregators 等其余目录另立批次方案。

## 六、门禁与回归取证（真实退出码）
| 门禁 / 批次 | 结果 | 退出码 |
|---|---|---:|
| 后端根 `tsc --noEmit`（本轮复测） | 0 error | **0** |
| 前端 web `tsc --noEmit`（本轮复测） | 0 error | **0** |
| orchestrator 单测（含 3 个新增文件） | 191 pass / 0 fail，573 expect，18 文件 | **0** |
| 全量 eslint 复核（对上轮收口快照） | errors **1291 持平**；warnings 3293→**3289（-4）**；`consistent-type-imports` 22→**18**；`no-explicit-any` **0** | 1（存量 problems） |

- web 全量 vitest：本轮 `web/` 零改动，沿用既有串行 **208 passed / 0 failed** 取证基线，未重跑全量；web 慢用例维持既有结论，不改 `maxForks` / 全局超时。
- bun 全量 unit（orchestrator 以外目录）/ Java 聚合 / Python pytest：沿用基线，本轮未重跑。
- 本轮源码改动仅为 import 类型标注调整，编译后类型导入擦除，运行时行为等价；新增测试覆盖既有模块真实分支，未放宽任何断言、未跳过用例。
- 留痕（均不入库）：`_rep30_eslint.json`、`_rep30_lint_changed.json`、`_rep30_lint_tests.json`、`_rep30_resid.cjs`、`_rep30_agg_pure.cjs` / `.json`、`_rep30_agg_map.cjs`、`_rep30_agg_uncovered.json`、`_rep30_sort_guard2.cjs`、`_rep30_sort_snapshot.json`、`_rep30_probe_strip.cjs`，及前序 `_rep29_*` / `_rep28_*` / `_rep27_*` 系列。

## 七、红线复核
- 未升级 Bun/Node/依赖版本，未切 TS6 试点；未改四套漂移 DDL（256/349/350/369）与 339 选型、role_permissions 镜像、medical-qc 契约、369 快照回写、350 旧表、限流选项 B。
- monolith 117 个 `@SpringBootTest` 待 JDK21 工具链 + PG 可达；审计链 seq 1647 待测试库授权与备份——具备条件前不动，未伪造测试通过。
- CI Actions 并行基线本地取不到，未改并发数/超时/缓存策略结论。
- 未 ALTER/DROP 表、未回填、未改上线契约、未放松生产限流；未回显 token/密钥。

## 八、遗留阻塞与下一步
- **type-imports**：`registry.ts:9` 随 simple-import-sort 独立分支处理；`loader.ts:12` zod 命名空间纯类型导入待类型导出结构验证；16 处动态 `import()` 类型注解不可自动 fix，维持挂起。
- **simple-import-sort**：增强守卫与 8 批清单就绪，待拍板是否切独立分支分批执行；aggregators/agents/middleware/db/medical-tools/orchestrator 批次另立。
- **测试覆盖**：下一轮在覆盖率工具量化基础上继续甄别后端纯函数/分支；大体量入口聚合器集成路径待 DB/网络环境可达后补真实缺口。
- **wormArchive 恒 true 观察项**：当前控制流经 `real.ok` 短路不致误判，链断裂分支语义偏乐观属对外契约评审，证据不足继续挂起，不在主干改业务语义。
- **外部阻塞维持原状、不伪造通过**：monolith 117 个 `@SpringBootTest`、审计链 seq 1647；待拍板项维持 Bun 升级版本与隔离模型、web TS6 试点 D1–D6、四套 DDL + 339 选型、role_permissions 事实来源、medical-qc 契约与权限口径、限流选项 B。
