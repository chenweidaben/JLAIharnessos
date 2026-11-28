# 巡检简报 2026-11-29 06:26 轮（eslint 纯风格 prefer-const 首批安全落地 · web 慢用例只读取证 · 台账清点）

## 概要
本轮长期停滞唤醒，在既定边界内按"取证先行、小步落地"推进：①eslint 存量分级处置，首批仅落地最低风险的 `prefer-const`（25 处 / 17 文件，`let`→`const`），独立 dry-run 二次校验无重赋值，双 typecheck exit 0、改动文件 lint 复核 prefer-const 残留 0、新增 error 0；②web 三条 >30s 重型用例只读取证，未见可安全削减的重复渲染或长固定等待，本轮不改测试；③清点 unused/any 残留，any 已 0，unused 列入后续人工评审。

本轮 tracked 改动 **17 个后端文件、24 行变更（25 处声明，其中 1 处数组解构同行两变量）**，diff 逐行复核仅 `let`→`const`，无其他语义改动；`web/`、CI、依赖、配置零改动。

## 一、基线与现场
- 起点 HEAD：`02c3563aad24e14c039208ca8a836c2e0a9b166c`（03:11 轮串行全绿 flaky 闭环）；分支 `consult-agent-m86`；三远端一致、0/0。
- 工具链：Node v22.23.2 / npm 10.9.8 / Vitest 2.1.9 / ESLint 9 + typescript-eslint 8.71.2。
- 唤醒核查：无 bun/tsc/eslint/mvn/java/python/pytest 门禁长驻进程；node 常驻为桌面扩展，非门禁。
- eslint 现状基线（本轮重跑 `eslint src --format json` 取证，`_rep26_eslint.json`）：**1291 errors / 3385 warnings / 4676 problems**，3043 文件有问题；与上轮台账持平。

## 二、eslint 存量分级与本轮落地
### 2.1 规则分组取证（按 fixer 性质）
| 分级 | 规则（计数） | 性质 | 本轮处置 |
|---|---|---|---|
| 纯风格 / 可安全 fix | `prefer-const` 25 warn | 未再赋值的 `let`→`const`，fixer 语义保证安全 | **本批落地 25 处** |
| 纯风格 / 可 fix（挂起下批） | `simple-import-sort/imports` 2816、`/exports` 35；`import/first` 23；`import/no-duplicates` 8（3 fixable）；`import/newline-after-import` 4；`consistent-type-imports` 24（8 fixable） | 导入排序 / 位置 / 去重 / 类型导入 | 挂起，独立分批取证 |
| **语义敏感（禁批量 fix）** | `prefer-nullish-coalescing` 158、`prefer-optional-chain` 57 | `\|\|`→`??`、`&&`→`?.` 改变短路语义 | 禁批量 --fix，人工逐处评审 |
| 不可自动 fix | `no-unsafe-member-access` 373、`no-unsafe-assignment` 354、`no-non-null-assertion` 294、`no-unnecessary-type-assertion` 166、`no-unused-vars` 114、`no-redundant-type-constituents` 46 等 | 需人工改类型/拆断言 | 否 |

### 2.2 本批 prefer-const 落地过程与复核
- 取证：从基线 JSON 提取 25 处 `prefer-const` 明细（文件/行/变量名）。
- dry-run 二次校验：codemod 逐行匹配 `let <name>` 声明，并扫描声明行之后是否存在对该绑定的直接赋值（排除比较/属性赋值）；**23 处普通声明校验通过、0 处重赋值告警**；另 2 处为数组解构 `let [range, stepStr]`，人工核验两者只读后改为 `const`。
- 落地：23 处由 codemod 改写，1 处解构由人工 Edit；共 17 文件。
- 复核：
  - 后端根 `tsc --noEmit` **exit 0**（无错误输出）；web `tsc --noEmit` **exit 0**。
  - 17 个改动文件复跑 eslint：`prefer-const` 残留 **0**；现存 errors=2 经与改动前基线逐行比对**均为存量**（`pharmacyAssistantAggregator.ts:278` prefer-nullish-coalescing、`TriggerManager.ts:126` no-misused-promises），**新增 error 0**。
  - `git diff` 逐行核对：改动仅 `let`→`const`（含 1 处解构），无非声明行改动；两个历史 CRLF 噪音 aggregator 未纳入。

### 2.3 本批改动文件（17）
`vitalsParser.ts`、`competencyProfileV5Aggregator.ts`、`emrIntelligentV3ReportAggregator.ts`、`emrQcPersonalProfileV14Aggregator.ts`、`equipmentDeepAggregator.ts`、`indoorNavigationV5ReportAggregator.ts`、`medicalQualityV3ReportAggregator.ts`、`musePatientV5Aggregator.ts`、`nurseMuseAggregator.ts`、`nursingQualityV3ReportAggregator.ts`、`occupationalEnvironmentalV3ReportAggregator.ts`、`patientExperienceV3ReportAggregator.ts`、`pharmacyAssistantAggregator.ts`、`teachingDeepAggregator.ts`、`unionReportV2Aggregator.ts`、`wormArchiveAggregator.ts`、`TriggerManager.ts`。

### 2.4 挂起项与观察记录
- **导入规范族（下一批评估）**：`import/first` 23 处位于模块体中部，上移到顶需评估副作用执行顺序；`server.ts:6742`、`medical-tools/emr/templates/index.ts` 两处 `newline-after-import` 与 `import/first` 叠加，不宜单独补空行；`no-duplicates` 8 处仅 3 处可自动合并；`consistent-type-imports` 24 处仅 8 处可 fix，其余为 `import()` 类型注解。`simple-import-sort` 2816 处跨 2814 文件，diff 面过大，需独立分支分批。
- **未使用 eslint-disable 指令 31 处**（JSON 中无 ruleId，`Unused eslint-disable directive`）：冗余注释清理，须逐处确认被禁规则确已不触发后再删，本轮不动。
- **存量观察（非本轮引入，不改语义）**：`wormArchiveAggregator.ts` `allDigest`/`allSig` 恒为 `true`（校验失败路径已早返回带段级结果），`let` 本就未累积更新；改 `const` 运行时行为一致。是否补累积布尔逻辑属业务语义评审，挂起。

## 三、web 重型慢用例只读取证（本轮不改测试）
沿用上轮串行用时采样：单用例 >30s **3 条**、>20s **9 条**，max 42.16s。逐条核查测试结构、render 次数、等待写法：

| 用例 | 串行用时 | 取证结论 |
|---|---:|---|
| `pharmacy-page` 五 Tab 表格逐一切换 | 42.16s | 单 render；夹具各 2 行已最小；等待全为 findBy/waitFor，无固定 sleep；慢因 antd Tabs/Table/Modal 在 jsdom 渲染 |
| `data-governance-page` 全数据丰富渲染 | 33.94s | 单 render；夹具为覆盖五维/三严重级/四分级/手动分支所需，不宜砍；303 行有一处 `setTimeout(r, 300)` 固定等待（占比 <1%） |
| `careComponents` 护理记录草稿 | 33.51s | 39 用例各 render 一次，无固定 sleep，等待全为 waitFor/findBy；慢因 RoundStation/NursingStation/OrderBoard/CareWorkbench 重型表单 jsdom 渲染 |

- 测试工具 `test-utils.tsx` 仅包 ConfigProvider + AntdApp + MemoryRouter，无多余全局重组件。
- **结论**：未发现证据充分的重复渲染、长固定 sleep 或冗余等待可安全削减；慢主因为 jsdom 下 antd 重型组件渲染 + 异步轮询，夹具数据为分支覆盖所需。本轮**不改** `maxForks` / 全局 `testTimeout`，不补桩、不放松断言。
- 候选（后续，需配套确定性断言）：`data-governance-page.test.tsx:303` 的 300ms 固定 sleep 可改为 `waitFor` 等待对应 mock 调用/文本渲染，但收益 <0.3s，flaky 风险需单独评估。

## 四、unused / any 残留清点
- `@typescript-eslint/no-explicit-any`：**0 残留**，无收窄空间。
- `no-unused-vars` **114**：其中绝大多数为函数形参（args，适配器/回调/接口实现需保留位置，规则已 `argsIgnorePattern: '^_'`）；少量为赋值未用变量（vars），需逐个判定死代码 vs 预留扩展，**本轮不擅删**，列入后续人工评审。
- 未在主干落地任何 eslint 语义敏感类 `??`/`?.` 批量 fix。

## 五、门禁与回归取证（真实退出码）
| 门禁 / 批次 | 结果 | 退出码 |
|---|---|---:|
| 后端根 `tsc --noEmit`（本轮复测） | 0 error（日志 size 0） | **0** |
| 前端 web `tsc --noEmit`（本轮复测） | 0 error（日志 size 0） | **0** |
| 17 改动文件 eslint 复核 | prefer-const 残留 0；新增 error 0（2 个为存量） | 1（存量 problems） |
| web 全量并行 vitest / bun 全量 unit / Java 聚合 / Python pytest | 沿用基线，本轮未重跑 | — |

- 留痕（均不入库）：`_rep26_eslint.json`、`_rep26_eslint_stdout.txt`、`_rep26_eslint.exit.txt`、`_rep26_eslint_agg.cjs`、`_rep26_rules_detail.cjs`、`_rep26_codemod_preferconst.cjs`、`_rep26_lint_changed.json`/`.exit.txt`、`_rep26_lint_changed_agg.cjs`、`_rep26_diff_err.cjs`、`_rep26_unused_any.cjs`、`_rep26_tsc.exit.txt`、`_rep26_web_typecheck.exit.txt`。

## 六、红线复核
- 未升级 Bun/Node/依赖版本，未切 TS6；未改四套漂移 DDL 与 339、role_permissions 镜像、medical-qc 详情、369 快照、350 旧表、限流选项 B。
- 未 ALTER/DROP 表、未回填、未改上线契约、未放松生产限流、未暴露清场/重置端点；未回显 token/密钥。
- 未改生产业务语义；风格改动仅限 `let`→`const`。

## 七、遗留阻塞与下一步
- **下一批 eslint 候选**：导入规范族（import/first / no-duplicates / newline-after-import / type-imports）逐文件评估副作用顺序后小批量落地；`simple-import-sort` 2816 处需独立分支分批；31 处冗余 eslint-disable 指令逐处确认后清理；114 条 unused 中 vars 项人工判定死代码。
- **web 慢用例**：待 CI `web-build` 并行基线取得后，再定量 `maxForks` 与重型用例超时分层；300ms 固定 sleep 改确定性等待作为候选。
- **外部阻塞维持原状、不伪造通过**：monolith 117 个 `@SpringBootTest` 待 JDK21 工具链 + PG 可达；审计链 seq 1647 复测待测试库授权与备份。
- 待拍板项维持：Bun 升级版本与隔离模型、web TS6 试点 D1–D6、四套 DDL + 339 选型、role_permissions 事实来源、medical-qc 契约与权限口径。
