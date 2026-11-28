# 巡检简报 2026-11-29 03:11 轮（web vitest 剩余 17 文件串行批量复核 · 全量 flaky 定性收口）

## 概要
本轮续接上一轮 web vitest 失败专项，对并行全量基线中剩余 **17 个失败文件、49 用例**逐文件串行复跑取证（独立进程、`--no-file-parallelism`），区分环境性 flaky 与真实缺陷/mock 缺口。

**结论：19 个原失败文件（含上一轮已复核 2 个 + 本轮 vte 探针 1 个 + 本轮批次 16 个）串行复跑全部转绿，合计 208 用例 0 串行失败；未发现串行仍复现的真实组件缺陷、mock 桩缺口或断言/元素缺失。** 测试基础设施本轮**零改动**：无证据充分的桩缺失或等待不足需修正；未放松生产断言、未跳过用例、未改组件业务语义。

本轮 tracked 改动为 **0**；仅新增本简报入库，其余串行留痕（`_rep25_*`）约定不入库。复测后端根 tsc、web typecheck 双 **exit 0**。

## 一、基线与现场
- 起点 HEAD：`7770adf0641e5ec00734af63ae087429f3d26c33`（01:27 CI 缓存键修正 + flaky 定性简报）；分支 `consult-agent-m86`；三远端一致、0/0。
- 工具链：Node v22.23.2 / npm 10.9.8 / Vitest 2.1.9 + jsdom 25.0.1 / antd 5.29.3 / React 19.3.0。
- 唤醒时核查：无 bun/tsc/eslint/mvn/java/python/pytest 门禁长驻进程；node 常驻为 WorkBuddy/桌面扩展，非门禁。
- 沿用基线（本轮未重跑全量）：web 并行全量 57 failed / 1340 passed（19 文件）；eslint 1291 errors / 3385 warnings；bun unit 16677 pass / 163 fail / 113 errors；Java 聚合 BUILD SUCCESS；Python pytest 12 passed。

## 二、17 文件串行批量复核结果（本轮批次 16 + vte 探针 1）
复跑方式：`npx vitest run <file> --no-file-parallelism`，每文件独立进程，顺序执行；留痕 `_rep25_serial_01..16.txt` / `.exit.txt`，探针 `_rep25_probe_vte.txt`。

| # | 测试文件 | 并行 fail | 串行结果 | 串行 Duration | 退出码 |
|---:|---|---:|---|---:|---:|
| 01 | `tests/unit/components/careComponents.test.tsx` | 9 | 39 passed / 0 failed | 426.20s | 0 |
| 02 | `tests/pages/surgery-page.test.tsx` | 6 | 10 passed / 0 failed | 105.52s | 0 |
| 03 | `tests/pages/ris-page.test.tsx` | 5 | 9 passed / 0 failed | 109.28s | 0 |
| 04 | `tests/pages/lis-page.test.tsx` | 5 | 8 passed / 0 failed | 93.72s | 0 |
| 05 | `tests/unit/components/emergencyComponents.test.tsx` | 4 | 32 passed / 0 failed | 155.38s | 0 |
| 06 | `tests/pages/nursingAdmin-page.test.tsx` | 3 | 6 passed / 0 failed | 56.76s | 0 |
| 07 | `tests/pages/pathway-page.test.tsx` | 2 | 10 passed / 0 failed | 57.98s | 0 |
| 08 | `tests/pages/referral-page.test.tsx` | 2 | 10 passed / 0 failed | 146.93s | 0 |
| 09 | `tests/pages/data-governance-page.test.tsx` | 2 | 14 passed / 0 failed | 129.63s | 0 |
| 10 | `tests/pages/bloodQuality-page.test.tsx` | 2 | 5 passed / 0 failed | 58.78s | 0 |
| 11 | `tests/pages/internet-hospital-page.test.tsx` | 2 | 6 passed / 0 failed | 44.45s | 0 |
| 12 | `tests/pages/agentRuntime-page.test.tsx` | 2 | 12 passed / 0 failed | 77.83s | 0 |
| 13 | `tests/pages/internet-delivery-page.test.tsx` | 1 | 8 passed / 0 failed | 39.57s | 0 |
| 14 | `tests/pages/digitalCompanion-page.test.tsx` | 1 | 9 passed / 0 failed | 30.57s | 0 |
| 15 | `tests/pages/pharmacy-page.test.tsx` | 1 | 2 passed / 0 failed | 60.49s | 0 |
| 16 | `tests/pages/billing-page.test.tsx` | 1 | 6 passed / 0 failed | 79.86s | 0 |
| P | `tests/pages/vte-page.test.tsx`（探针） | 1 | 6 passed / 0 failed | 46.78s | 0 |
| — | **本轮小计（16 文件）** | **48** | **186 passed / 0 failed** | — | **0** |

加上一轮已复核：`internet-prescription-page` 4/4、`transfusion-page` 12/12，exit 0。

### 全量 19 文件汇总结论
- 串行合计 **208 passed / 0 failed**；16 批次退出码全 0；留痕中 `FAIL` 块计数全 0。
- 原并行 57 失败（56 超时 + 1 transfusion 元素缺失）**全部在串行下转绿**；无一条串行仍超时、断言失败或元素缺失。
- 定性：57 失败均为**并行 worker CPU 争抢**下 React 渲染、antd 校验与异步查询被推迟出等待窗口的环境性 flaky；**非真实组件缺陷、非 mock 缺口、非生产断言问题**。

## 三、单用例串行用时分布（worker/超时分层评估输入）
剥离 ANSI 转义后对 16 文件单用例计时采样（174 条可解析用例）：
- 单用例 >30s：**3 条**；>20s：**9 条**；max **42.16s**。
- Top 慢用例：
  1. 42.16s `pharmacy-page` 在线：五个 Tab 表格逐一切换渲染全部列，刷新与动作按钮可用
  2. 33.94s `data-governance-page` 全数据丰富渲染：所有 Tab 维度/严重级/状态/分级/手动分支全覆盖
  3. 33.51s `careComponents` 新建护理记录：体征/出入量/措施/风险评分保存为草稿
  4. 26.85s `careComponents` 新建护理记录：取消不保存
  5. 23.54s `referral-page` 待处理：取消；23.12s 拒绝：填写原因
  6. 22.07s `ris-page` 报告书写：建草稿 + 保存草稿 + AI 辅助 + 提交
- 3 条 >30s 用例串行下均在其文件内单独设置的更长超时限额（45/60s 档）内通过，未触顶；与基线记录“部分重型用例已单独设 45/60/90/150s”一致。

### worker/超时配置评估（本轮不改）
- **本轮不修改** `web/vitest.config.ts` 的 worker 数、`maxForks` 或全局 `testTimeout`/`hookTimeout`，延续上一轮决策：①本机多核 + 常驻进程争抢与 CI 2 核环境不同，缺 CI `web-build` 实际失败基线；②`setup.ts` 既定原则是不靠放松 `testTimeout` 掩盖真实挂死；③降并发会拉长 CI。
- 上述 3 条 >30s、9 条 >20s 用例作为后续取得 CI 侧基线后，定量 `maxForks` 与重型用例超时分层的输入。

## 四、测试基础设施加固评估（本轮零改动）
- 串行全绿，未复现任何 mock 桩缺失、异步等待不足或元素缺失问题；**不新增/修改** setup 桩、等待机制或测试断言。
- 未跳过任何 flaky 用例，未改宽断言，未修改组件生产业务语义；未触碰生产源码契约。
- 无串行仍失败项，故不存在“定位为真实组件缺陷但本轮擅改生产源码”的情况。

## 五、门禁与回归取证（真实退出码）
| 门禁 / 批次 | 结果 | 退出码 |
|---|---|---:|
| 后端根 `tsc --noEmit`（本轮复测） | 0 error（日志 size 0） | **0** |
| 前端 web `tsc --noEmit`（本轮复测） | 0 error（日志 size 0） | **0** |
| 本轮 16 文件串行 vitest | 186 passed / 0 failed，FAIL 块 0 | **0**（逐文件） |
| vte 探针串行 vitest | 6 passed / 0 failed | **0** |
| web 全量并行 vitest（基线） | 57 failed / 1340 passed，本轮未重跑 | 1（存量 flaky） |
| eslint `src` / bun 全量 unit / Java 聚合 / Python pytest | 沿用基线，本轮未重跑 | — |

- 留痕（均不入库）：`_rep25_serial_01..16.txt` / `.exit.txt`、`_rep25_probe_vte.txt`、`_rep25_parse.cjs`、`_rep25_slow.cjs`、`_rep25_serial_run.ps1`、`_rep25_tsc.txt`/`.exit.txt`、`_rep25_web_typecheck.txt`/`.exit.txt`。

## 六、红线复核
- 未升级 bun / TypeScript / Vite / Vitest / antd 大版本，未切 TS6；未改四套漂移 DDL 与 339、role_permissions 镜像、medical-qc 详情、369 快照、350 旧表、限流选项 B。
- 未在主干落地 eslint 语义敏感类 `??`/`?.` 批量 fix；未 ALTER/DROP 表、未回填、未改上线契约、未放松生产限流、未暴露清场/重置端点；未回显 token/密钥。
- 本轮无生产源码、无测试文件、无 CI 配置改动。

## 七、遗留阻塞与下一步
- **CI 侧基线待取得**：CI `web-build` job 实际并行 vitest 失败/耗时数据出来后，再定量 `maxForks` 与重型用例超时分层；当前 3 条 >30s、9 条 >20s 为候选分层对象。
- **外部阻塞维持原状、不伪造通过**：monolith 117 个 `@SpringBootTest` 待 JDK21 工具链 + PG 可达；审计链 seq 1647 复测待测试库授权与备份。
- 待拍板项维持：Bun 升级目标版本与隔离模型、web TS6 试点 D1–D6、四套 DDL + 339 选型、role_permissions 事实来源、medical-qc 契约与权限口径。
- 并行全量 57 失败已完成“抽样 → 全量串行”取证闭环；后续若 CI 复现并行超时，再回到 `maxForks`/超时分层议题。
