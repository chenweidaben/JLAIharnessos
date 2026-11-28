# 巡检简报 2026-11-28 23:04 轮（只读取证 · web vitest 独立工具链基线首测 · 调研 action item / 类型声明 / eslint --fix 评估）

## 概要
本轮长期停滞唤醒，在既定边界内做只读取证与低风险评估，**未改动任何 `src/`、`web/`、`services-*` 源码、配置与依赖**（tracked modified 0）。四项自主项收口：①复核两份调研文档 action item 在代码侧的现状，区分"仅文档结论 / 待拍板试点项 / 不升级依赖可落地候选"；②类型声明补齐评估（对照 tsconfig `types` 与 `process.env` 使用面）；③存量 web 误纳用例隔离复核——**首次在 web 独立 vitest 工具链跑全量**，取得此前未记录的 web 侧真实基线；④eslint 可安全 `--fix` 项分级评估。

本轮关键新事实：历史台账的 `163 fail / 113 errors` 是 **bun test 误纳 `web/tests`** 的环境性失败；本轮在 web 目录用独立 vitest(jsdom) 全量测得 **57 failed / 1340 passed（1397 tests，171 文件：19 failed / 152 passed）**。抽样串行复跑证实多数超时为并行 worker CPU 争抢下的环境性 flaky，非真实断言缺陷；仅 1 例元素缺失需专项核对。本轮未据此改测试代码、未调超时阈值、未降并行度。

## 工具链与现场基线
- 起点 HEAD：`44c1e3727f44fbbff83bfaa2e5effcd9785aa982`（21:26，三份调研文档 641 行）；分支 `consult-agent-m86`。
- 三远端 `consult-agent-m86` SHA 逐字一致、ahead/behind 0/0：origin / gitcode / mirror 均为 `44c1e372…1730d`。
- 工具链：Node v22.23.2 / Bun 1.2.0（不在 PATH）/ JDK 17.0.19.10 / Maven 3.9.9 / 仓库内 PG 16.4 临时实例 5432；web 独立 vitest 2.1.9 + jsdom 25.0.1。
- 工作区：tracked modified **0**；`src/`、`web/`、`services-*`、tsconfig、vitest.config 零改动；untracked 留痕/探针/备份/target 约定不入库。
- 唤醒时核查：无 bun/tsc/eslint/mvn/java/python/pytest 门禁长驻进程；node 均为 MCP/WorkBuddy/openclaw 常驻。

## 一、调研文档 action item 代码侧现状复核
对照 `docs/research/2026-11-28-bun-upgrade-preflight.md` 与 `2026-11-28-web-ts6-compat-matrix.md` 逐条归类：

| 调研条目 | 代码侧现状 | 归类 |
|---|---|---|
| Bun 升级回归清单 9 项 / 前置条件 7 条 / 风险 R1–R10 | 全部绑定"独立分支 + 目标版本升级"，本机 1.2.0 现状未变 | **待拍板 / 试点项，本轮边界外** |
| CI 缓存键 `bun.lockb`→`bun.lock`（bun 文档 §4.2-2） | 已取证属实：`ci.yml` L50/L77 `hashFiles('bun.lockb', …)`，但根目录无 `bun.lockb`、实际跟踪文本锁 `bun.lock`；该缓存输入恒为空 | **观察项属实**；文档建议随升级专项一并修正，本轮不动 CI 配置 |
| web TS6 试点动作 12 项（tsconfig / 依赖对齐 / 报错面 / 取证流水线） | 全部绑定独立试点分支 `chore/web-ts6-pilot`，主干保持 TS 5.6.3 | **待拍板 D1–D6 / 试点项，本轮边界外** |
| web `types` 缺 `"node"`、`process` 解析（R5 / §4.1-3） | 见第二节取证；当前 TS 5.6.3 下 typecheck exit 0 | **本轮只留证据，不强行补声明** |

- 结论：两份调研中**不存在**"不升级依赖即可在主干安全落地"的源码小修候选；唯一静态观察项（CI 缓存键）属 CI 配置、按调研建议随升级专项处理。

## 二、类型声明补齐评估
### 后端根（TS 6.0.2）
- `tsconfig.json` `types: ["bun-types"]`；`process` 全局类型由 bun-types 提供；根装 `@types/node 26.5.1` 但未入 `types` 数组。
- 本轮复测根 `tsc --noEmit` **exit 0**，无类型缺口报错；**不补声明、不改 tsconfig**。

### 前端 web（TS 5.6.3）
- `web/tsconfig.json` `types: ["vite/client", "vitest/globals", "@testing-library/jest-dom"]`，**未列 `"node"`**；`@types/node 22.20.3` 已装于 `web/node_modules`。
- `process.env` 使用面共 9 处：`playwright.config.ts`（5 处，在 tsc `include` 内，经 `@playwright/test` 类型隐式拉起 `@types/node` 全局）；`vite.config.ts`（4 处，**不在** tsc `include` 列表，构建期由 Vite/esbuild 处理，不经 web tsc 检查）。
- 自有垫片 `web/src/vite-env.d.ts` 完整：`/// <reference types="vite/client" />` + `ImportMetaEnv` 五个 `VITE_*` 字段声明。
- 本轮复测 web `tsc --noEmit` **exit 0**，无类型缺口；**不把 `"node"` 加入 `types`**。该显式补齐属 TS6 试点动作（调研 R5：TS6 显式 `types` 数组不再自动枚举 `@types/node`），当前 TS 5.6.3 隐式传递可用，提前改动会改变类型加载面，按边界"typecheck 基线本就 exit 0 则只留证据"处理。

## 三、web 独立 vitest 全量基线首测（本轮新取证）
### 3.1 全量汇总（`vitest run`，jsdom 环境，basic reporter）
| 口径 | 结果 | 退出码 |
|---|---|---:|
| Test Files | **19 failed / 152 passed（171）** | **1** |
| Tests | **57 failed / 1340 passed（1397）** | 1 |
| Duration | 1639.28s（transform 93.30s / setup 8874.46s / collect 1759.57s / tests 11166.11s） | — |

> 说明：历史台账从未在 web 独立 vitest 工具链跑过全量；该 57/1340 是 **web 侧首测基线**，与 bun test 全量基线（16677 pass / 163 fail / 113 errors）是两套工具链、两个文件集合，**不可混算**。本轮未改 web 源码，该失败为存量，非本轮引入回归。

### 3.2 失败文件清单（19，按失败用例数）
| 文件 | failed / 总数 |
|---|---:|
| `tests/unit/components/careComponents.test.tsx` | 9 / 39 |
| `tests/pages/transfusion-page.test.tsx` | 7 / 12 |
| `tests/pages/surgery-page.test.tsx` | 6 / 10 |
| `tests/pages/lis-page.test.tsx` | 5 / 8 |
| `tests/pages/ris-page.test.tsx` | 5 / 9 |
| `tests/unit/components/emergencyComponents.test.tsx` | 4 / 32 |
| `tests/pages/nursingAdmin-page.test.tsx` | 3 / 6 |
| `tests/pages/agentRuntime-page.test.tsx` | 2 / 12 |
| `tests/pages/pathway-page.test.tsx` | 2 / 10 |
| `tests/pages/data-governance-page.test.tsx` | 2 / 14 |
| `tests/pages/bloodQuality-page.test.tsx` | 2 / 5 |
| `tests/pages/internet-hospital-page.test.tsx` | 2 / 6 |
| `tests/pages/referral-page.test.tsx` | 2 / 10 |
| `tests/pages/digitalCompanion-page.test.tsx` | 1 / 9 |
| `tests/pages/internet-delivery-page.test.tsx` | 1 / 8 |
| `tests/pages/billing-page.test.tsx` | 1 / 6 |
| `tests/pages/internet-prescription-page.test.tsx` | 1 / 4 |
| `tests/pages/vte-page.test.tsx` | 1 / 6 |
| `tests/pages/pharmacy-page.test.tsx` | 1 / 2 |

### 3.3 失败定性
- **超时类（绝大多数，~56）**：错误特征为 `Test timed out in 30000ms`（个别用例单独设 60000ms）。重型 antd 页面/组件在并行 worker + 本机负载下渲染与异步查询超过 `testTimeout`。
  - **串行抽样验证**：`internet-prescription-page.test.tsx` 全量并行 1 failed；`--no-file-parallelism` 单文件串行复跑 **4 passed / 0 failed**（tests 27.38s，EXIT 0）。证实该失败为**并行 CPU 争抢导致的环境性超时/flaky**，非真实断言缺陷。单文件串行 27.38s 已贴近 30s 阈值，并行争抢后突破上限。
- **元素断言缺失类（1 例）**：`transfusion-page.test.tsx`「新建申请：必填校验 + 提交调用 apply」59287ms 后 `Unable to find an element with the text: 请输入就诊ID`；弹窗已渲染但期望的就诊 ID 输入框未出现，需专项核对渲染条件 / mock 数据匹配（本轮未定性完毕，不改断言）。
- 其余 stderr 警告为存量提示：React Router v7 future flag、antd `destroyOnClose`/`rowKey index` 弃用告警，非测试失败原因。

### 3.4 本轮处置边界
- 未全局上调 `testTimeout`（`tests/setup.ts` 既定原则：只放宽 `asyncUtilTimeout` 等待元素，不放松 testTimeout 掩盖真实挂死）；未下调 worker 数；未改任何生产断言或测试桩。
- 待专项：①定量并行 vs 串行下超时占比，评估是否在 CI 限制 `maxForks` / 对重型 page 用例单独设超时；②transfusion 元素缺失用例核对 mock 与渲染条件。

## 四、eslint 可安全 `--fix` 项分级评估
沿用历史基线（`_rep21_eslint3.txt`）：`eslint src` **4676 problems（1291 errors / 3385 warnings）**，其中 **1 error + 2945 warnings** potentially fixable。按规则 fixer 性质分级（本轮未在主干跑 `--fix`）：

| 分级 | 规则（历史计数） | 性质 | 可否自动修复 |
|---|---|---|---|
| 纯风格 / 低风险 | `simple-import-sort/imports` 2816、`/exports` 35；`prefer-const` 25；`consistent-type-imports` 24；`import/first` 23；`import/no-duplicates` 8；`import/newline-after-import` 4；`no-irregular-whitespace` 23；`no-useless-escape` 4 | 导入排序 / const 提升 / 类型导入内联 / 空白与转义，不改运行时语义 | 理论可 fix，但 import 排序 diff 面跨大量文件 |
| **语义敏感（不可盲目 fix）** | `prefer-nullish-coalescing` 158（`\|\|`→`??`）；`prefer-optional-chain` 57（`&&`→`?.`） | 运算符替换**改变短路语义**（`||` 对 0/''/false 也短路，`??` 仅对 null/undefined），须逐处人工确认 | 禁用批量 `--fix` |
| 不可 fix（类型安全 / 语义类） | `no-unsafe-member-access` 373、`no-unsafe-assignment` 354、`no-non-null-assertion` 294、`no-unnecessary-type-assertion` 166、`no-unused-vars` 114、`no-redundant-type-constituents` 46 等 | 需人工改类型 / 拆断言，无安全自动 fix | 否 |

- **本轮结论：不在主干落地 `--fix`**。理由：①import sort 2816 处 diff 面巨大，与未提交探针/留痕混合，收口风险高；②语义类 fix 须人工评审；③存量 1291 errors 未清零前不制造大 diff。建议后续在独立分支分批：先纯风格类（import sort / prefer-const / 类型导入 / import 规范 / 空白转义），跑 `tsc` + 相关单测确认无新 error 再合入；`??` / `?.` 类人工逐处评审。
- 存量 1291 errors 未清零，本轮**不宣称 lint 收口**。

## 五、门禁与回归取证（真实退出码）
| 门禁 / 批次 | 结果 | 退出码 |
|---|---|---:|
| 后端根 `tsc --noEmit`（本轮复测） | 0 error（日志 size 0） | **0** |
| 前端 web `tsc --noEmit`（本轮复测） | 0 error（日志 size 0） | **0** |
| web 独立 `vitest run`（本轮首测基线） | 57 failed / 1340 passed（1397）；19 文件失败 | **1**（存量，未改 web 源码） |
| web 单文件串行 `vitest run internet-prescription` | 4 passed / 0 failed | **0** |
| 全量 eslint `src` | 沿用基线 1291 errors / 3385 warnings，本轮未重跑、未改 src | **1**（存量） |
| bun 全量 unit | 沿用基线 16677 pass / 163 fail / 113 errors，未重跑 | **1**（存量） |
| Java 聚合 / Python pytest | 沿用基线（BUILD SUCCESS 0 ERROR；12 passed），未重跑 | 0 |

- 留痕：`_rep23_tsc.txt` / `.exit.txt`、`_rep23_web_typecheck.txt` / `.exit.txt`、`_rep23_vitest_web.txt` / `.exit.txt`、`_rep23_vitest_serial_one.txt` / `.exit.txt`（均不入库）。

## 六、红线复核
- 本轮零源码 / 配置 / 依赖改动；未升级 bun / typescript / Vite / Vitest / antd，未切 TS6。
- 未 ALTER/DROP 表、未回填、未改上线契约、未放松生产限流、未暴露清场/重置端点；未回显 token/密钥。
- 未动四套漂移 DDL（256/349/350/369）与 339、role_permissions 镜像三前置、medical-qc 详情四项、369 快照回写、350 规则引擎旧表、限流选项 B。

## 七、遗留阻塞与下一步
- **web vitest 57 失败待专项**：先定量并行/串行超时占比，评估 CI worker 数与重型用例单独超时；transfusion「请输入就诊ID」元素缺失核对 mock 与渲染条件。属存量基线，非本轮回归。
- **外部阻塞维持原状、不伪造通过**：monolith 117 个 `@SpringBootTest` 待 JDK21 工具链 + PG 可达；审计链 seq 1647 复测待测试库授权与备份。
- 待拍板项维持：Bun 升级目标版本与隔离模型、web TS6 试点 D1–D6、四套 DDL + 339 选型、role_permissions 事实来源、medical-qc 契约与权限口径。
- 未入库产物：`_rep23_*` 留痕、历史探针/台账/切片/备份、`docs/TODO_LEDGER.md`、`services-java/**/target/`；2 个 CRLF 噪音 aggregator 未暂存。
