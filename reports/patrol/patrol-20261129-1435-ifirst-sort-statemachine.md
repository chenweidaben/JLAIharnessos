# 巡检简报 2026-11-29 14:35 轮（import/first 低风险组落地 · import-sort 分批清单与 EOL 守卫 · 状态机纯函数补测 · wormArchive 恒 true 追溯）

## 概要
本轮长期停滞唤醒，在既定边界内按"取证先行、小步落地、证据闭合再改"推进：①`import/first` 低风险组二次确认被导入模块顶层无立即执行副作用后，**20 处上移清零**（纯类型 1 + 模板纯数据 10 + 两路由纯函数组 9）；中/高风险 3 处保持原状并注明理由。②`simple-import-sort` 分批清单、EOL 守卫脚本与独立分支复核流程固化为留痕方案，**未在主干批量重排**。③补测 orchestrator 纯内存状态机 `WorkflowStateMachine`，15 用例 / 56 断言全绿，orchestrator 目录回归 159/0。④`wormArchive` 聚合布尔 `allDigest`/`allSig` 恒 true 完成调用链追溯：当前控制流经 `ok` 短路不致误判，语义严谨性缺口属对外契约评审，维持挂起、不改主干业务逻辑。

本轮 tracked 改动 **4 个后端源码文件** + **1 个新增测试文件**；`web/`、CI、依赖、配置、DDL、业务契约零改动。双 typecheck exit 0；全量 eslint **errors 1291 持平**，warnings 3314→**3293（-21）**，增量全部来自 `import/first` 清零与少量 sort 位置平移，无新增违规。

## 一、基线与现场
- 起点 HEAD：`b8574d7d351ef755381e0242164f42d9b07f85f7`（12:24 轮 unused-vars 收敛后推送）；分支 `consult-agent-m86`；提交前本地 HEAD 与 origin / gitcode / mirror 三远端 `ls-remote` 逐字一致；tracked modified 0，untracked 均为约定不入库的留痕/探针/台账。
- 工具链：Node v22.23.2 / npm 10.9.8 / Bun 1.2.0 / ESLint 9 + typescript-eslint 8.71.2 / Vitest 2.1.9 + jsdom 25.0.1。
- 上轮收口 eslint 基线：**1291 errors / 3314 warnings**；本轮复测 1291 errors / **3293 warnings**。

## 二、import/first 低风险组二次确认与落地（20 处清零）
23 处跨 7 文件，按被导入模块顶层副作用性质分组。落地前逐模块复核顶层可执行语句，确认无定时器 / 写文件 / 网络 / 注册等立即执行副作用；ESM 提升后依赖仍先于本模块体加载，上移仅改变同文件内 import 相对顺序。

### 2.1 本轮落地（20 处）
| 分组 | 文件 | 上移内容 | 二次确认取证 |
|---|---|---|---|
| 纯类型 | `bff/aggregators/loginLockoutAggregator.ts` | `import type { RateLimiter }` 由中部移至文件顶部 | type-only，编译后擦除，零运行时风险 |
| 模板纯数据 | `medical-tools/emr/templates/index.ts` | 10 个模板常量 import 上移至类型导入后、re-export 前 | 10 个模板模块顶层均为 `export const` 数组 + `national({...})` 纯工厂构造，无 IO/定时器/注册副作用 |
| 路由纯函数组 | `bff/routes/internetHospital.ts` | 4 个 import 块上移至 auth import 后、`isDemo` 常量前 | 被导入 `internetPatientAggregator`/`internetHospitalAggregator`/`rootLogger` 顶层为 class/type/纯函数与自包含内存单例；`rootLogger` 文件/远程传输由运行期 `addGlobalTransport` 注入，顶层仅 `new ConsoleTransport()` 内存实例 |
| 路由纯函数组 | `bff/routes/internetPayment.ts` | 5 个 import 块上移 | 被导入 `userRepo`/`userView`/`internetPaymentAggregator`/`internetPrescriptionAggregator`/`rootLogger`：repo/aggregator 顶层 0 独立执行语句；`userView` L429 为模块内静态权限表 `Array.from` 派生装配（纯内存，无外部 IO）；`isDemo` 常量只读 env，不依赖待上移 import 求值 |

### 2.2 保持原状（3 处，中/高风险）
| 位置 | 风险 | 保持原状理由 |
|---|---|---|
| `inpatientDepositSettleAggregator.ts:371` | 中 | 交叉依赖 `./orderCpoeAggregator.js`，同域聚合器；orderCpoe 顶层可执行语句未做全量扫描，落地前需补全量顶层核验与导出顺序比对 |
| `pharmacyDispenseTradeAggregator.ts:393` | 中 | 同上，交叉依赖 `orderCpoeAggregator` |
| `bff/server.ts:6742` | 高 | `import { startMedmuseScheduler }` 紧邻 L6743 `startMedmuseScheduler()` 调度器装配调用，位于路由编译后装配链路中部；提前加载可能改变定时器/连接初始化时机，**不随风格批次上移** |

### 2.3 落地复核与对账
- 后端 `tsc --noEmit` **exit 0**；web `tsc --noEmit` **exit 0**。
- 4 改动文件 eslint 复核：`import/first` 残留 **0**。路由两文件 `simple-import-sort/imports` 各由 2 条降至 1 条（中部块并入顶部块，原块消失）；templates 合并块附带 1 条存量 sort 风格告警；`newline-after-import`、`simple-import-sort/exports` 仅行号平移、未新增。
- 全量增量：`import/first` 23→**3**（残留即 2.2 三处保持原状组，均 sev=1 warn）；warnings 3314→**3293（-21）**，对账：import/first 清零 -20、路由 sort -2、templates sort +1。

## 三、simple-import-sort 分批清单与 EOL 守卫（留痕，待拍板；不在主干落地）
- 范围实测：`src/bff/routes/` 纳入业务源码 **2474** 个 `.ts`（平铺 2468 + `admin/` 子目录 6）；排除测试文件 `imaging.test.ts`；测试/夹具一律不纳入。
- EOL 全量实测：CRLF **168**（6.8%）/ LF 2306；重排必须逐文件保留原换行符，禁止统一为 LF。
- 分批（字母序，每批 ≤350；admin 6 随末批）：

| 批次 | 文件数 | 字母段（首 ~ 尾） |
|---|---|---|
| 1 | 350 | DRGgroupStatsV13.ts ~ deptProfileV5.ts |
| 2 | 350 | deptSopV13.ts ~ emrQcConfidenceV14.ts |
| 3 | 350 | emrQcConfigV14.ts ~ geriatricsReportV2.ts |
| 4 | 350 | gradeNursingV13.ts ~ m327Routes.ts |
| 5 | 350 | m328Routes.ts ~ medmuseRoundReport.ts |
| 6 | 350 | medmuseStream.ts ~ postpartumCareV5Report.ts |
| 7 | 350 | postpartumVisit.ts ~ vtePreventionDetailV13.ts |
| 8 | 24 | vtePreventionMgmtV13.ts ~ users.ts（含 admin/ 6） |

- 留痕产物（不入库）：`_rep29_sort_manifest.json`（机读清单）、`_rep29_sort_eol.json`（EOL+SHA1 快照）、`_rep29_sort_plan.cjs`（枚举/分批）、`_rep29_sort_guard.cjs`（snapshot / verify 双模式守卫）、`_rep29_sort_plan.md`（方案与复核流程）。
- 守卫现状：已 snapshot 2474 文件，`verify 1` exit 0（EOL 漂移 0 / 缺失 0）。
- 拍板后流程：独立分支 `chore/import-sort-routes-batchN` → 守卫 snapshot → 仅对本批文件 `eslint --fix`（禁止全仓 `--fix`）→ 守卫 verify exit 0 → 双 tsc + 本批 eslint + `git diff` 抽查仅限 import/export 顺序 → 一批一提交。
- 其余待排目录（aggregators / agents / middleware / db / medical-tools / orchestrator）本轮未排批，另立方案。

## 四、测试覆盖补强：WorkflowStateMachine 纯内存状态机补测
- 现状：orchestrator 35 源文件 / 14 测试文件，测试按功能域命名，文件名机械映射不可靠；本地无覆盖率基线，本轮先挑零 IO、纯内存、未被直接测试的模块补测。
- 候选甄别：`dsl/types.ts`、`nodes/types.ts` 为纯类型/枚举/接口（运行时无逻辑，不补测）；`engine/state.ts` 的 `WorkflowStateMachine` 仅依赖枚举类型，`canTransitionTo`/`transition`/`isTerminal`/`isRunnable`/`isResumable` 全为纯内存状态判定，现有测试仅引用其错误类 `IllegalStateTransitionError`，未直接覆盖状态机。
- 新增 `tests/unit/orchestrator/stateMachine.test.ts`：**15 用例 / 56 断言**，严格按 `ALLOWED_TRANSITIONS` 迁移表覆盖初始判定、逐边 `canTransitionTo`、合法链、人工挂起恢复、暂停恢复、非法跃迁抛错并校验 `from`/`to` 字段与状态不变、终态拒绝再迁、FAILED/CANCELLED 修复重跑。
- 回归：单文件 15 pass / 0 fail；orchestrator 全目录 **159 pass / 0 fail**（基线 144 + 新增 15），483 expect 调用，无回归。新测试文件 eslint **0 messages**。
- aggregators 体量庞大且测试按功能域组织，本轮不批量补测；缺口清单与方法学列入下一轮，需覆盖率工具量化后按真实未覆盖路径补测，不放宽断言、不伪造通过。

## 五、wormArchive `allDigest`/`allSig` 恒 true 观察项追溯
- 代码位置：`wormArchiveAggregator.ts` `verifyReal()` L486-487 写死 `const allDigest = true; const allSig = true;`，未按 `checks` 累积布尔。
- 调用链追溯：
  - 摘要/签名失败分支（L493-501）：返回**段级真实值** `digestValid: c.digestValid, signatureValid: c.signatureValid`，未用恒 true。
  - 链断裂分支（L489-491）：段尚未做摘要/签名校验即早返回，聚合布尔仍为 true。
  - seq 不连续分支（L507-510）：digest/sig 已通过，返回 true 语义成立。
  - 空链（L483）与成功路径（L516）：空集全称量词为真 / 全段通过，true 与累积布尔结果一致。
  - 外层 `verify()`（L585/L604）：`valid = realChainValid && seqContinuity.valid && ... && real.digestValid && real.signatureValid`，其中 `realChainValid = real.ok`；任何失败路径均 `ok:false` 短路，聚合布尔恒 true **不会**把 `valid` 翻成 true。
- 测试取证：`wormArchive.test.ts` 仅在通过场景断言 `digestValid/signatureValid === true`；失败场景只断言 `valid=false` / `brokenScope`，**无测试锁定失败分支的聚合布尔值**。
- 结论：当前控制流下恒 true **不构成误判漏洞**；唯一语义缺口是链断裂分支对"未校验"的段报 true（偏乐观），理想实现应为累积布尔或引入"未判定"三态。是否改造属对外契约/审计报告展示语义评审，证据不足，**维持挂起，不在主干改业务逻辑**。

## 六、门禁与回归取证（真实退出码）
| 门禁 / 批次 | 结果 | 退出码 |
|---|---|---:|
| 后端根 `tsc --noEmit`（本轮复测） | 0 error | **0** |
| 前端 web `tsc --noEmit`（本轮复测） | 0 error | **0** |
| orchestrator 单测（含新增状态机） | 159 pass / 0 fail，483 expect | **0** |
| 全量 eslint 复核（对上轮收口快照） | errors **1291 持平**；warnings 3314→**3293（-21）**；增量仅 `import/first` 与 sort 位置平移 | 1（存量 problems） |

- web 全量 vitest / bun 全量 unit（orchestrator 以外目录）/ Java 聚合 / Python pytest：沿用基线，本轮未重跑；web 慢用例维持既有取证结论，不改 `maxForks` / 全局超时。
- 本轮源码改动仅为 import 位置上移，行为等价，未改业务逻辑；新增测试覆盖既有状态机真实分支，未放宽任何断言。
- 留痕（均不入库）：`_rep29_ifirst.cjs`、`_rep29_tpl_side.cjs`、`_rep29_mod_side.cjs`、`_rep29_diff_rules.cjs`、`_rep29_ifirst_resid.cjs`、`_rep29_cov_map.cjs`、`_rep29_sort_plan.cjs`、`_rep29_sort_guard.cjs`、`_rep29_sort_plan.md`、`_rep29_eslint.json`、`_rep29_lint4.json`、`_rep29_lint_test.json`、`_rep29_sort_manifest.json`、`_rep29_sort_eol.json`、`_rep29_tsc.exit.txt`、`_rep29_web_tsc.exit.txt`。

## 七、红线复核
- 未升级 Bun/Node/依赖版本，未切 TS6 试点；未改四套漂移 DDL 与 339、role_permissions 镜像、medical-qc 契约、369 快照、350 旧表、限流选项 B。
- monolith 117 个 `@SpringBootTest` 待 JDK21 工具链 + PG 可达；审计链 seq 1647 待测试库授权与备份——具备条件前不动，未伪造测试通过。
- CI Actions 并行基线本地取不到，未改并发数/超时/缓存策略结论。
- 未 ALTER/DROP 表、未回填、未改上线契约、未放松生产限流；未回显 token/密钥。

## 八、遗留阻塞与下一步
- **import/first**：残留 3 处中/高风险保持原状；中风险 2 处待 orderCpoeAggregator 顶层可执行语句全量扫描后再评估，高风险 `server.ts:6742` 调度器装配耦合不动。
- **simple-import-sort**：方案与守卫就绪，待拍板是否切独立分支分批执行；aggregators 等其余目录批次另立。
- **测试覆盖**：下一轮在覆盖率工具量化基础上，继续甄别后端纯函数/分支；aggregators 大体量模块按功能域对照现有测试补真实缺口。
- **wormArchive**：聚合布尔语义评审（累积布尔 / 三态）待业务与对外契约确认；维持挂起。
- **外部阻塞维持原状、不伪造通过**：monolith 117 个 `@SpringBootTest`、审计链 seq 1647；待拍板项维持 Bun 升级版本与隔离模型、web TS6 试点 D1–D6、四套 DDL + 339 选型、role_permissions 事实来源、medical-qc 契约与权限口径、限流选项 B。
