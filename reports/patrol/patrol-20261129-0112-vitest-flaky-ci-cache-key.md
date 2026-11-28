# 巡检简报 2026-11-29 01:12 轮（web vitest 57 失败定性 · 串行复跑转绿取证 · CI 缓存键缺陷修正）

## 概要
本轮临近停滞唤醒，在既定边界内推进测试稳定性专项与一处 CI 缓存键缺陷修正。两项自主项收口：①对 web 独立 vitest 全量 **57 失败**逐条归类，区分并行负载超时与真实断言/元素缺失，并以串行复跑取证；②评估并落地 CI 缓存键 `bun.lockb`→`bun.lock` 修正（不改任何依赖版本、不升级 bun）。

本轮唯一 tracked 改动为 `.github/workflows/ci.yml` 两处缓存键；`src/`、`web/`、`services-*` 源码与依赖零改动。复测后端 tsc、web typecheck 双 **exit 0**。定性结论：57 失败中 **56 条为 30/45/60/90/150s 超时、1 条元素缺失**；两个抽样文件（internet-prescription、transfusion）串行复跑全绿，证实均为**并行 worker CPU 争抢下的环境性 flaky**，非真实组件缺陷、非 mock 缺口。

## 工具链与现场基线
- 起点 HEAD：`3d64b0cdf17244b827968fe533627f2e80879fec`（23:52 只读取证简报）；分支 `consult-agent-m86`。
- 三远端 `consult-agent-m86` SHA 逐字一致、0/0：origin / gitcode / mirror 均为 `3d64b0cd…879fec`。
- 工具链：Node v22.23.2 / Bun 1.2.0 / JDK 17.0.19.10 / Maven 3.9.9；web 独立 vitest 2.1.9 + jsdom 25.0.1。
- 唤醒时核查：无 bun/tsc/eslint/mvn/java/python/pytest 门禁长驻进程；node 常驻经核为 WorkBuddy design-ardot 扩展，非门禁。
- 工作区：tracked modified 本轮仅 `ci.yml`；其余 untracked 为探针/留痕/备份/target，约定不入库。

## 一、web vitest 57 失败逐条定性
### 1.1 错误类型归类（基于 `_rep23_vitest_web.txt` 失败块按错误原因归属）
| 错误类型 | 用例数 | 说明 |
|---|---:|---|
| 超时 30000ms | 43 | 并行争抢下超默认 testTimeout |
| 超时 60000ms | 8 | 用例单独设 60s 仍超时 |
| 超时 45000ms | 3 | 用例单独设 45s 仍超时 |
| 超时 150000ms | 1 | pharmacy 重型表格切换 |
| 超时 90000ms | 1 | ris 报告书写/流转 |
| 元素缺失（element-not-found） | 1 | transfusion 新建申请「请输入就诊ID」 |
| **合计** | **57** | 超时 56 + 元素缺失 1 |

> 全量基线（上轮首测，未改 web 源码，本轮沿用）：Tests **57 failed / 1340 passed（1397）**；Test Files **19 failed / 152 passed（171）**。

### 1.2 19 个失败文件与用例数
| 文件 | failed |
|---|---:|
| `tests/unit/components/careComponents.test.tsx` | 9 |
| `tests/pages/transfusion-page.test.tsx` | 7 |
| `tests/pages/surgery-page.test.tsx` | 6 |
| `tests/pages/ris-page.test.tsx` | 5 |
| `tests/pages/lis-page.test.tsx` | 5 |
| `tests/unit/components/emergencyComponents.test.tsx` | 4 |
| `tests/pages/nursingAdmin-page.test.tsx` | 3 |
| `tests/pages/pathway-page.test.tsx` | 2 |
| `tests/pages/referral-page.test.tsx` | 2 |
| `tests/pages/data-governance-page.test.tsx` | 2 |
| `tests/pages/bloodQuality-page.test.tsx` | 2 |
| `tests/pages/internet-hospital-page.test.tsx` | 2 |
| `tests/pages/agentRuntime-page.test.tsx` | 2 |
| `tests/pages/internet-prescription-page.test.tsx` | 1 |
| `tests/pages/internet-delivery-page.test.tsx` | 1 |
| `tests/pages/digitalCompanion-page.test.tsx` | 1 |
| `tests/pages/pharmacy-page.test.tsx` | 1 |
| `tests/pages/billing-page.test.tsx` | 1 |
| `tests/pages/vte-page.test.tsx` | 1 |

### 1.3 串行复跑取证（`--no-file-parallelism`，独立进程）
| 文件 | 并行结果 | 串行结果 | 定性 |
|---|---|---|---|
| `internet-prescription-page.test.tsx` | 1 failed / 4 | **4 passed / 0 failed**（tests 27.38s，EXIT 0） | 并行 flaky |
| `transfusion-page.test.tsx` | 7 failed / 12 | **12 passed / 0 failed**（tests 108.29s，EXIT 0） | 并行 flaky |

- 两个样本（短交互单测 + 重型表单流程）串行均全绿，与超时/元素缺失特征一致：并行 worker 争抢 CPU 后，React 渲染、antd 校验与异步查询超过等待窗口。
- 其余 17 文件 49 用例尚未逐一串行复跑；错误类型全部为超时，与已证实的并行负载模式同类，**列为待串行批量复核**，不臆断为真实缺陷。

## 二、transfusion「请输入就诊ID」元素缺失专项核对
- **测试**：`transfusion-page.test.tsx` L130「新建申请：必填校验 + 提交调用 apply」——空表单点确定后，`waitFor(() => within(dlg).getByText('请输入就诊ID'))`。
- **组件**：`src/pages/transfusion/index.tsx` L145，`visitId` Form.Item `label="就诊ID"`、`rules=[{required:true,message:'请输入就诊ID'}]`；`handleApply` L55-62 先 `form.validateFields()`，失败 catch 就地返回、antd 展示校验提示。
- **mock**：`beforeEach` 已回填 `listTransfusions / getTransfusion / applyTransfusion` 等全部 BFF 桩，路由挂载条件齐全，无 mock 缺口。
- **定性**：组件校验文案、字段、提交逻辑与测试断言一致；串行复跑该用例 **20.58s 通过**。并行下 `validateFields` 异步校验 + 错误提示渲染被 CPU 争抢推迟，未在 `waitFor` 默认窗口内挂载，导致 `getByText` 抛 element-not-found。**属并行负载导致的异步等待不足，非真实组件缺陷、非 mock 缺口**。

## 三、重型用例超时与 worker 分配加固评估（本轮不改配置）
- **现状**：`web/vitest.config.ts` `environment: jsdom`、`globals: true`、`testTimeout: 30000`、`hookTimeout: 30000`、`clearMocks/restoreMocks`；部分重型用例已单独设 45/60/90/150s。CI `web-build` job 调用 `npx vitest run`（ubuntu-latest，未显式限 worker）。
- **评估**：超时根因为并行 worker CPU 争抢叠加重型 antd 页面/组件渲染耗时；可选加固方向为限制 `maxForks` 或对重型用例分层设超时。
- **本轮决策：不在主干改 vitest worker 数 / 全局超时**。理由：①本机多核 + 常驻进程争抢与 CI 2 核环境不同，尚无 CI 侧 web 测试失败基线支撑降并发；②`setup.ts` 既定原则是不放松 `testTimeout` 掩盖真实挂死；③降并发会拉长 CI 时长。建议待取得 CI `web-build` 实际 vitest 结果后，再定量 `maxForks` 与重型用例超时分层。
- 测试桩（`tests/setup.ts`：localStorage/sessionStorage/matchMedia/canvas/IntersectionObserver/ResizeObserver/getComputedStyle/scrollTo/URL.createObjectURL/rAF）已复核完备，本轮无需补桩。

## 四、CI 缓存键缺陷修正（已落地）
### 4.1 现状缺陷取证
- `ci.yml` L50 / L77 根后端 bun 依赖缓存原键：`hashFiles('bun.lockb', 'package-lock.json', 'package.json')`。
- 按 `.gitignore` L64-71 既定包管理器策略：后端用 bun、提交根 `bun.lock`；web 用 npm、提交 `web/package-lock.json`；根 `package-lock.json` 与 `bun.lockb` 均被忽略。
- 实测：根目录**无** `bun.lockb`；根 `package-lock.json` 未被 git 跟踪（CI checkout 后不存在）；跟踪的真实锁为根 `bun.lock`（lockfileVersion 2）。原键两个锁输入在 CI 中均为空，有效输入仅 `package.json` → **`bun.lock` 变化不会使 node_modules 缓存失效**，可能命中陈旧依赖。

### 4.2 本轮改动（仅缓存键路径，无版本耦合）
```diff
- key: ${{ runner.os }}-bun-${{ hashFiles('bun.lockb', 'package-lock.json', 'package.json') }}
+ key: ${{ runner.os }}-bun-${{ hashFiles('bun.lock', 'package.json') }}
```
- 两处（typecheck、lint  job 缓存块）一致替换；`restore-keys` 不变。
- 不改动 `BUN_VERSION`（1.4.2）、Node 版本、任何依赖版本，不升级 bun。
- 同类引用核对：`release.yml` 仅 `bun install --frozen-lockfile`，无 actions/cache 键；`pages.yml` 为文档 Pages 部署，无 bun 依赖缓存；web 步骤 L229-230 `cache: npm` + `cache-dependency-path: web/package-lock.json` 已正确指向 web 锁，未改动。

### 4.3 校验
- diff 仅两行缓存键；`${{ }}` 模板 19 对 19 配对完整；两处 `hashFiles('bun.lock', 'package.json')` 路径均为仓库根跟踪文件。
- 本地无 actions/cache 运行环境，缓存命中效果待下次 CI 运行验证；首次运行预计缓存 miss 重建，属预期。

## 五、门禁与回归取证（真实退出码）
| 门禁 / 批次 | 结果 | 退出码 |
|---|---|---:|
| 后端根 `tsc --noEmit`（本轮复测） | 0 error（日志 size 0） | **0** |
| 前端 web `tsc --noEmit`（本轮复测） | 0 error（日志 size 0） | **0** |
| web 串行 `vitest run internet-prescription` | 4 passed / 0 failed | **0** |
| web 串行 `vitest run transfusion-page` | 12 passed / 0 failed | **0** |
| web 全量 `vitest run`（上轮首测基线） | 57 failed / 1340 passed，本轮未重跑 | **1**（存量 flaky） |
| 全量 eslint `src` | 沿用基线 1291 errors / 3385 warnings，未重跑 | **1**（存量） |
| bun 全量 unit / Java 聚合 / Python pytest | 沿用基线，未重跑 | — |

- 留痕：`_rep24_tsc.txt` / `.exit.txt`、`_rep24_web_typecheck.txt` / `.exit.txt`、`_rep24_vitest_serial_transfusion.txt` / `.exit.txt`（均不入库）。

## 六、红线复核
- 本轮未升级 bun / TypeScript / Vite / Vitest / antd 大版本，未切 TS6；未改四套漂移 DDL 与 339、role_permissions 镜像、medical-qc 详情、369 快照、350 旧表、限流选项 B。
- 未在主干落地 eslint 语义敏感类 `??`/`?.` 批量 fix；未 ALTER/DROP 表、未回填、未改上线契约、未放松生产限流、未暴露清场/重置端点；未回显 token/密钥。
- CI 改动仅限缓存键命中对象，不涉及生产源码契约与依赖版本。

## 七、遗留阻塞与下一步
- **web vitest 剩余 17 文件 49 用例待串行批量复核**：验证是否全部并行 flaky；随后再评估 CI `maxForks` 与重型用例超时分层。
- **CI 缓存键修正待下次 Actions 运行验证**缓存命中；本地无法实测 actions/cache 行为。
- **外部阻塞维持原状、不伪造通过**：monolith 117 个 `@SpringBootTest` 待 JDK21 工具链 + PG 可达；审计链 seq 1647 复测待测试库授权与备份。
- 待拍板项维持：Bun 升级目标版本与隔离模型、web TS6 试点 D1–D6、四套 DDL + 339 选型、role_permissions 事实来源、medical-qc 契约与权限口径。
- 未入库产物：`_rep24_*` 留痕、历史探针/台账/切片/备份、`docs/TODO_LEDGER.md`、`services-java/**/target/`；2 个 CRLF 噪音 aggregator 未暂存。
