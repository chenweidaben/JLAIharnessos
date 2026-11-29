# 巡检简报 2026-11-29 12:24 轮（unused-vars 候选逐条复核收敛 · import/first 副作用分组取证 · import-sort 分批方案细化）

## 概要
本轮长期停滞唤醒，在既定边界内按"取证先行、小步落地、证据闭合再删"推进：①`no-unused-vars` 8 条 vars 候选逐条 grep 全文件引用与读取位置，**7 条证据闭合后安全收敛**（5 处去未用绑定/删冗余导入、2 处 catch 改可选绑定），1 处模块级预留字段保留；106 条 args 形参属契约签名，保留不动。②type-imports 剩余 6 处 class/enum/zod 复核维持值导入挂起；③`import/first` 23 处完成副作用求值顺序只读取证分组，本轮不上移；④`simple-import-sort` 分批方案细化到 routes 平铺文件字母段切批。

本轮 tracked 改动 **7 个后端源码文件**；`web/`、CI、依赖、配置、DDL、业务契约零改动。双 typecheck exit 0；全量 eslint **errors 1291 持平**，warnings 3321→**3314（-7）**，增量全部来自 `no-unused-vars`，无新增违规。

## 一、基线与现场
- 起点 HEAD：`b377d242877ea4ae1d1d8e226ef49fb21f8ec1cf`（09:42 轮 disable/import 治理后推送）；分支 `consult-agent-m86`；提交前本地 HEAD 与 origin / gitcode / mirror 三远端 `ls-remote` 逐字一致、0/0；tracked modified 0。
- 工具链：Node v22.23.2 / npm 10.9.8 / Bun 1.2.0 / ESLint 9 + typescript-eslint 8.71.2。
- 上轮收口 eslint 基线：**1291 errors / 3321 warnings**；本轮复测 1291 errors / **3314 warnings**。

## 二、no-unused-vars 8 条 vars 候选逐条复核
总量 114：args（形参）**106** 属适配器/回调/接口实现位置签名，规则 `argsIgnorePattern: '^_'`，**全部保留不动**；vars 候选 **8** 逐条取证如下。

### 2.1 本轮收敛（7 处）
| # | 位置 | 标识符 | 取证结论 | 处置 |
|---|---|---|---|---|
| 1 | `adminUserAggregator.ts:95` | `target` | `getUserDetail(id)` 内部用户不存在即 `throw notFound`，承担**存在性校验副作用**；返回对象本函数内零读取 | 保留校验调用，去未用绑定：`await getUserDetail(id);` |
| 2 | `chatAggregator.ts:522` | `assistantMsg` | `appendMessage(...)` 返回值全程未用；落库副作用保留，后续 `finalMsg` 才回传前端 | 去返回值绑定：`await appendMessage(...)` |
| 3 | `pathwayAggregator.ts:417` | `enrollment` | `loadEnrollmentForMutate` 承担 `notFound`（不存在）+ `conflict`（状态非 in_path）双重校验；返回对象本函数内零读取 | 保留校验调用，去未用绑定：`await loadEnrollmentForMutate(enrollmentId);` |
| 4 | `settlementAnalyticsRepo.ts:9` | `db` | 模块级 `getDb()` 惰性单例，本文件零读取；`listAllSummaries` 走 `listSummaries()` 内部自取连接；`getDb` 仅返回共享池句柄、无本模块专属初始化 | 删除 `const db = getDb();` 及未用的 `import { getDb }` |
| 5 | `KeyManager.ts:159` | `oldKey` | `getDataKey(keyId)` 密钥不存在/解密失败均 `throw EncryptionError`，承担**存在性 + 可解密性前置校验**；返回 Buffer 零读取 | 保留校验调用，去未用绑定：`await this.getDataKey(keyId);` |
| 6 | `personalAgentAdoption.ts:122` | `err` | `catch (err)` 块内降级演示数据，err 零引用、未记日志 | 改可选 catch 绑定：`catch {` |
| 7 | `LogStorage.ts:176` | `error` | `catch (error)` 块内读取失败跳过该文件，error 零引用；同文件 L172 已有 `catch {` 先例 | 改可选 catch 绑定：`catch {` |

### 2.2 保留（1 处，C 类模块级预留）
| 位置 | 标识符 | 保留理由 |
|---|---|---|
| `wormArchiveAggregator.ts:138` | `signerKeyId` | 模块级 `let`，密钥轮换/审计标识预留；段对象字段 `seg.signerKeyId` 与 `signing.keyId` 另计。虽当前模块变量零读取，属安全审计追溯字段，删除需业务确认，本轮保留 |

### 2.3 复核结果
- 后端根 `tsc --noEmit` **exit 0**；7 改动文件 eslint 复核：`no-unused-vars` 仅剩 `KeyManager.ts:130` 的 `purpose`——该条为**方法参数（args）**，属接口签名，不在 vars 范围，保留。
- 7 文件现存 errors/warnings（`prefer-nullish-coalescing`、`prefer-optional-chain`、`no-empty-function`、`simple-import-sort/imports`）经定位均为**存量**，不在本轮改动行；无新增违规。
- 全量增量：`no-unused-vars` 114→**107**（-7）；残留 107 = 106 args + 1 vars 预留。

## 三、type-imports 剩余 6 处复核（维持挂起）
沿用上轮定义性质取证，本轮复核结论不变，**class / enum / zod 属运行时值，维持值导入，不转 `import type`**：

| 文件 | 标识符 | 定义性质 | 处置 |
|---|---|---|---|
| `voiceAsrToolAdapter.ts:12` | `AsrService` | `export class` | 挂起（class） |
| `loader.ts:12` | `z`（zod 命名空间） | 类型命名空间，仅 `z.ZodError['issues']` 引用 | 挂起（微妙） |
| `nodes/registry.ts:9` | `WorkflowNodeType` | `export enum` | 挂起（enum 值） |
| `audit/aiAudit.ts:21` | `AuditLogger` | `export class` | 挂起（class） |
| `AdminPermissionService.ts:21` | `PermissionAction`、`PermissionModule` | `export enum`，混合块 | 挂起（enum；落地须内联 `type` 标注） |
| `PermissionConfigStore.ts:22` | `DataScope`、`PermissionAction`、`PermissionModule`、`RoleCode` | 均 `export enum` | 挂起（enum 值） |

## 四、import/first 23 处副作用求值顺序只读取证（本轮不上移）
23 处跨 7 文件，import 位于模块体中部。ESM 提升后模块按 import 出现顺序加载依赖；中部 import 上移改变的是其依赖模块顶层副作用的相对执行时机。逐文件分组取证：

| 分组 | 文件 / 位置 | 依赖性质 | 上移风险 | 处置 |
|---|---|---|---|---|
| 纯类型导入 | `loginLockoutAggregator.ts:218` `import type { RateLimiter }` | type-only，编译后擦除 | 零运行时风险 | 记录为最易收敛项，待同批风格批次处理 |
| 纯数据 / 纯函数依赖 | `templates/index.ts:18-27`（10 个模板常量模块）；`internetHospital.ts:22-51`、`internetPayment.ts:23-37`（aggregator 标注纯函数、repo、view、logger） | 被导入模块顶层为 class/type/纯函数定义，未见立即执行副作用 | 低风险；repo/logger 单例顶层仍需落地前二次确认 | 挂起，列入下批评估 |
| 业务聚合器交叉依赖 | `inpatientDepositSettleAggregator.ts:371`、`pharmacyDispenseTradeAggregator.ts:393` → `orderCpoeAggregator.js` | 同域聚合器；抽查 orderCpoe 前 60 行顶层仅 class/type/接口字段，无立即执行语句 | 中风险；落地前需全量核顶层可执行语句与导出顺序 | 挂起 |
| 高风险装配耦合 | `server.ts:6742` `startMedmuseScheduler` | import 与紧邻 L6743 `startMedmuseScheduler()` 调用绑定，位于路由编译后的装配链路中部；模块顶层若有定时器/连接初始化，提前加载改变副作用顺序 | 高风险 | **保持原状**，不随风格批次上移 |

- 路由两文件（internetHospital / internetPayment）中部被 `const isDemo = process.env.DEMO_MODE...` 环境变量常量打断 import 块；该常量不依赖待上移 import 的求值结果，上移不改变其取值，但仍按保守边界保持原状。
- 本轮未改动任何 import 位置 / 副作用链。

## 五、simple-import-sort 分批方案细化（不在主干落地）
- 现状（基线）：`simple-import-sort/imports` 2816、`/exports` 35，共 **2830 个 `.ts` 源码文件**；测试/夹具类仅 2 个，无快照/生成物混入。
- 目录分布：`bff` 2622（其中 `routes` **2409** = 平铺文件 2403 + `admin/` 子目录 6；`aggregators` 180、`agents` 20、middleware 5 等）、`db` 119、`medical-tools` 36、`orchestrator` 20，其余散件 ≤9。
- **批次切分建议（独立分支执行）**：
  1. 切独立分支；`bff/routes` 2403 平铺文件按文件名首字母/范围拆 6–8 批，每批 ~300–400；`admin/` 6 文件随 routes 末批。
  2. 顺序：routes 字母段 → `bff/aggregators` 180 → `bff/agents`/middleware/jobs → `db` 119 → `medical-tools`/`orchestrator` 及散件。
- **前置守卫**：
  - 每批先检测文件 EOL；sort fixer 仅重排 import 块，**保留文件原换行符**（采样前 300 个命中文件 47 个含 CR，约 15.7%；已知两个 CRLF 噪音 aggregator 不命中 sort，仍纳入守卫排除清单）。
  - 已知 CRLF 噪音文件：`lessonRecordAggregator.ts`、`teachingOnlineAggregator.ts`，批次脚本显式排除。
- **每批回归**：后端 `tsc --noEmit` + 该批 eslint 复核 sort 清零 + `git diff` 确认变动集中在文件头 import 块、无业务行改动；无把握的批次回滚。
- 风险：纯排序无语义变更，但 diff 噪音大、与并行分支易冲突；**禁止主干一次性全量重排**。

## 六、门禁与回归取证（真实退出码）
| 门禁 / 批次 | 结果 | 退出码 |
|---|---|---:|
| 后端根 `tsc --noEmit`（本轮复测） | 0 error | **0** |
| 前端 web `tsc --noEmit`（本轮复测） | 0 error | **0** |
| 全量 eslint 复核（对上轮收口快照） | errors **1291 持平**；warnings 3321→**3314（-7）**；增量仅 `no-unused-vars` -7 | 1（存量 problems） |

- web 全量 vitest / bun 全量 unit / Java 聚合 / Python pytest：沿用基线，本轮未重跑；web 慢用例维持既有取证结论（3 条 >30s、9 条 >20s，主因 antd jsdom 渲染），不改 `maxForks` / 全局超时。
- 本轮改动为未用绑定移除 / 冗余导入删除 / catch 可选绑定，行为等价，未新增业务路径，不补测试、不放宽断言；现有类型门禁与静态门禁覆盖。
- 留痕（均不入库）：`_rep28_tsc.exit.txt`、`_rep28_web_tsc.exit.txt`、`_rep28_eslint.json`、`_rep28_lint7.json`、`_rep28_ifirst.cjs`、`_rep28_sort_routes.cjs`、`_rep28_after_diff.cjs`。

## 七、红线复核
- 未升级 Bun/Node/依赖版本，未切 TS6 试点；未改四套漂移 DDL 与 339、role_permissions 镜像、medical-qc 契约、369 快照、350 旧表、限流选项 B。
- monolith 117 个 `@SpringBootTest` 待 JDK21 工具链 + PG 可达；审计链 seq 1647 待测试库授权与备份——具备条件前不动，未伪造测试通过。
- CI Actions 并行基线本地取不到，未改并发数/超时/缓存策略结论。
- 未 ALTER/DROP 表、未回填、未改上线契约、未放松生产限流；未回显 token/密钥。

## 八、遗留阻塞与下一步
- **unused-vars**：残留 107 条中 106 args 契约保留；唯一 vars 预留 `wormArchiveAggregator.signerKeyId` 待业务确认密钥轮换追溯语义后再定去留。
- **import/first**：纯类型 1 处与纯数据/纯函数组（templates、两路由）待下批二次确认被导入模块顶层无副作用后评估上移；`server.ts:6742` 装配耦合保持原状。
- **type-imports**：class/enum/zod 6 处待逐标识符值/类型位置复核 + 完整回归后小批量落地。
- **simple-import-sort**：按第五节独立分支分批方案推进，EOL 守卫先行。
- **外部阻塞维持原状、不伪造通过**：monolith 117 个 `@SpringBootTest`、审计链 seq 1647；待拍板项维持 Bun 升级版本与隔离模型、web TS6 试点 D1–D6、四套 DDL + 339 选型、role_permissions 事实来源、medical-qc 契约与权限口径。
