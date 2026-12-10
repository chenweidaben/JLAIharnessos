# 巡检简报 2026-12-10 16:56 轮（磁盘解封恢复 · 全量门禁实跑 · 前端别名解析 P0 修复）

## 概要
本轮为磁盘阻塞解除后的首轮恢复性巡检（r23 因 C 盘 0.58GB 低于阈值暂停开发）。现场已迁至 D 盘主仓 `D:\jianlan-repos\JLAIharnessos`，本轮起点 HEAD `60f8d361`（分支 `consult-agent-m86`），三远端 origin / gitcode / mirror `ls-remote` 逐字 MATCH。

本轮完成三件事：
1. **承接 AI 上一轮遗留的 Java 聚合与 web 全量 vitest**，均真实执行并记录退出码与计数（未沿用任何历史数字）。
2. **专项定位 templateCatalog 3 例失败**：根因不在业务源码，而在**别名解析口径不一致**（tsconfig `@/knowledge/*` 指向仓库根，vite 指向 `web/src`），实测修复后 bun 批次由 2 pass / 3 fail 转为 **5 pass / 0 fail**。
3. 顺藤发现并修复一处**生产构建 P0**：7 个已路由页面的 `@/bff/aggregators/*` 导入在 vite 下解析到并不存在的 `web/src/bff`，构建必断；已按 tsconfig 口径补齐别名，并用 vite 解析器实测「解析 + 模块加载」均为 LOADED。

**未伪造项**：Java 聚合 `mvn -B test` 虽 BUILD SUCCESS，但**实际执行 0 个用例**（117 个 `@SpringBootTest` 位于未纳入根聚合的 `jlmedaios-monolith`，需 JDK21，本机仅 JDK17）；web 全量 vitest 三次运行均 exit 1，失败全部为超时，未宣称为通过。

## 一、基线与现场（实测）
- 仓库：`D:\jianlan-repos\JLAIharnessos`，分支 `consult-agent-m86`，HEAD `60f8d36109dd41af6976e4ca9f4e29e4fd4e08a6`（与唤醒告知一致）。
- 工作区：起点仅 1 项 tracked 改动 `docs/01-快速上手.md`（+38 行），untracked 0。
- 三远端：origin=https gitcode.com/weixin_46642356/JLMEDAIOS.git（URL 含 token，回显已脱敏）、gitcode=git@gitcode.com 同仓、mirror=git@ssh.github.com:chenweidaben/JLAIharnessos.git；`ls-remote refs/heads/consult-agent-m86` 与本地 HEAD 逐字 MATCH。
- 磁盘：C 13.71GB / 200.03GB，D 196.44GB / 64.53GB（C 盘阻塞已解除）。
- 工具链：Node v22.23.2、Bun 1.2.0、Maven 3.9.9、JDK 17.0.19.10（**无 JDK21**）、Python `.venv` 3.13.18。
- PostgreSQL：起点 5433 端口 **Connection refused**（进程已停、无监听），按既定流程以 `C:\postgres\data2` + `pg_ctl -o "-p 5433"` 恢复；恢复后 listen=2，`audit.events=2894`，未触碰 `C:\Users\lenovo\pgsql16\data`、仓库 `pgdata`、Temp `jlai\pgdata` 等旧集群。

## 二、遗留改动的归属判定
`docs/01-快速上手.md` 的新增内容为「Web 工作台一键启动」章节。逐条核实属实：
- `scripts/dev-workbench.sh`、`scripts/dev-workbench-launcher.mjs` 均存在；
- `.env` 中 `DEMO_MODE=1`；
- 文档所列 4 个演示账号与口令在 `src/bff/routes/auth.ts:105-110` 有对应实现；
- `web/vite.config.ts` 端口 5173 与 `/api` 代理配置一致。

判定：属上一提交 `60f8d361 chore(dev): 新增本地 Web 工作台一键启动脚本` 的配套文档遗漏，非本轮产物，内容真实。处置：单独提交 `d34a8f0c`（`docs: 补齐 Web 工作台一键启动说明`），未丢弃、未改写。

## 三、门禁与回归取证（真实退出码）
| 门禁 / 批次 | 结果 | 退出码 |
|---|---|---:|
| 后端根 `tsc --noEmit`（4096 堆，v22 node 直调） | **0 error**（修前 1 error：`tests/unit/demoFallbackRoutes.test.ts(57,10)` TS2352） | **0** |
| 前端 web `tsc --noEmit` | **0 error** | **0** |
| web eslint（`vite.config.ts`、`vitest.config.ts`） | 0 error / 0 warning | **0** |
| web 生产构建 `vite build`（别名修复后） | **✓ built in 2m 27s**，产出 `dist/assets/*`（含 index 812.49kB、antd-vendor 1.36MB 等） | **0** |
| 根 eslint（`tests/unit/demoFallbackRoutes.test.ts`） | 0 error / 0 warning（--fix 前 2 error） | **0** |
| Java 聚合 `mvn -B test`（services-java，顺延两轮后实跑） | **BUILD SUCCESS**，15 模块，Total time 39.433s，**0 个用例执行**（14 个 “No tests to run”） | **0** |
| web 全量 vitest（第 1 次） | 183 文件 / 1473 用例：**2 failed / 1471 passed**，Duration 681.47s（2 例均 `Test timed out in 30000ms`） | **1** |
| web 全量 vitest（第 2 次，与 vite build 并发） | **20 文件 / 52 用例 failed**，Duration 1744.55s（全为 30/45/90s 超时） | **1** |
| web 全量 vitest（第 3 次，空机） | **31 文件 / 98 用例 failed**，Duration 2137.32s（全为超时） | **1** |
| `ris-page.test.tsx` 隔离 | **9 pass / 0 fail**，53.37s | **0** |
| `careComponents.test.tsx` 隔离 | **39 pass / 0 fail**，230.65s | **0** |
| BFF 子串批次 `bun test bff`（4 次） | 第 1 次 584/1；随后 **3 连 585 pass / 0 fail / 29859 expect / 51 文件** | **0**（首跑 1） |
| core | **104 pass / 0 fail / 15 文件** | **0** |
| ui | **109 pass / 0 fail / 7 文件** | **0** |
| logging | **21 pass / 0 fail / 2 文件** | **0** |
| orchestrator | **262 pass / 0 fail / 27 文件** | **0** |
| knowledge-platform | **199 pass / 0 fail / 15 文件** | **0** |
| data-platform | **17 pass / 0 fail / 2 文件** | **0** |
| config | **12 pass / 0 fail / 2 文件** | **0** |
| web knowledge 批次（修复前） | 2 pass / **3 fail** / 276 expect | **1** |
| web knowledge 批次（修复后） | **5 pass / 0 fail / 373 expect / 1 文件** | **0** |
| `tests/unit/demoFallbackRoutes.test.ts` 单文件 | **8 pass / 0 fail / 23 expect** | **0** |
| services-python `pytest tests/ -q` | **28 passed / 1 warning**（starlette testclient 弃用告警） | **0** |

### 3.1 关于 web 全量 vitest：失败性质判定
三次运行失败**全部是超时**，无一条断言失败。取证如下：
- 环境：`Win32_OperatingSystem.FreePhysicalMemory` = **0.27GB / 15.67GB**；16 逻辑核均载 24%；常驻 360tray、QQPCTray 等安全软件与多开浏览器/剪辑类应用；单测进程 33 个并发（默认线程池）。
- 现象：同一用例在隔离运行时 2–4s，在并发全量运行时膨胀到 20–90s（日志中可见 `✓ 未付作废：打开未付结算单 → 作废 89916ms`、`Saga 日志渲染 70955ms` 等），随后撞上 `testTimeout: 30_000`（`web/vitest.config.ts:30`）。
- 反证：两个失败文件隔离重跑全绿（9/9、39/39）；第 2、3 次运行失败面扩大与当时并发负载正相关。
结论：**这是本机内存饥饿 + 默认高并发的环境性抖动，不是代码回归**；断言层证据（1421–1471 通过）与隔离全绿共同支持该判定。本轮**未**修改任何 `testTimeout`、未减少 worker、未放宽断言。

### 3.2 关于 Java：BUILD SUCCESS 但零用例
`mvn -B test` 在 `services-java` 根聚合跑通 15 个模块（root + 14 个 HIS 服务），耗时 39.433s，其中 14 个模块明确输出 `No tests to run`，全量日志 **0 条 `Tests run:`**。
实测 `services-java` 下共 **117 个 `*Test.java`，全部位于 `jlmedaios-monolith`**，而根 `pom.xml` 的 `<module>` 列表不含 monolith；monolith 独立 parent 声明 `<java.version>21</java.version>`，本机仅有 JDK 17.0.19.10。
→ 判定：Java 侧「聚合绿灯」**不代表有测试被执行**；117 个 `@SpringBootTest` 仍被 **JDK21 工具链缺失**阻塞（PG 现已可达，不构成阻塞）。此项如实登记，不虚报为「Java 测试通过」。

## 四、templateCatalog 3 例失败专项（根因已定位并修复）
### 4.1 现象
`web/tests/unit/knowledge/templateCatalog.test.ts`（5 例）在 bun 下 2 pass / 3 fail：模板 id 列表不符、两次调用非独立拷贝、外部篡改后二次读取被污染。

### 4.2 根因：同一 specifier 在两个工具下解析到两份不同实现
| 工具 | 解析依据 | `@/knowledge/templates/templateCatalog` 实际落点 |
|---|---|---|
| vitest | `web/vitest.config.ts` 仅 `'@' → ./src` | `web/src/knowledge/templates/templateCatalog.ts`（6 模板、id 与断言一致、`fields` 逐层深拷贝） |
| tsc / bun | `web/tsconfig.json` 中 `"@/knowledge/*": ["../src/knowledge/*"]` | `src/knowledge/templates/templateCatalog.ts`（仓库根：`OUTPATIENT_LITE` / `CARDIOLOGY_INPATIENT` / `GENERAL_SURGERY_INPATIENT` / `ICU_INPATIENT` / `AI_GENERATED`，返回模块级共享数组、**不做拷贝**） |

即：断言本身没错，web 侧实现也没错——错的是**同一路径别名在不同工具下指向不同文件**，bun 读到的是根目录那份已漂移的实现。

### 4.3 处置
`web/tsconfig.json` 删除 `"@/knowledge/*"` 覆盖（保留 `"@/bff/*"`），使 tsc 与 vite/bun 同口径指向 `web/src`。依据：全仓 `@/knowledge/*` 仅被 `web/src/pages/emr-template-management/index.tsx` 与上述测试使用，web 侧存在同名实现，删除不影响其他模块。
验证：bun knowledge 批次 **5 pass / 0 fail / 373 expect**；vitest 同文件 **5/5 pass**；web `tsc --noEmit` 仍 0 error。

## 五、顺藤发现的生产构建 P0：`@/bff/*` 在 vite 下解析到不存在的目录
- 事实：`web/src/pages/` 下 7 个**已注册路由**的页面（`emr-defect-stats`、`emr-grade-dashboard`、`emr-qc-ranking`、`emr-qc-rule-recommendation`、`emr-sla-monitor`、`emr-template-review`、`qc-rule-config`）合计引用 7 个 `@/bff/aggregators/*V14Aggregator`。
- 这 7 个聚合器**只存在于仓库根 `src/bff/aggregators/`**；`web/src/bff` **目录不存在**（`Test-Path` = False）。
- `web/vite.config.ts` 原仅配置 `'@' → ./src`，无 `@/bff` 别名、无 tsconfig-paths 插件 → 解析结果为 `D:/…/web/src/bff/aggregators/…`（不存在的路径），`vite build` 必然 `Could not resolve`，dev 下访问这些路由亦 500。
- git 历史：`git log -S"@/bff" -- web/vite.config.ts web/vitest.config.ts` **无任何记录**，即该别名从未在 vite 侧存在过；页面与 tsc 口径却一直依赖它 → 属长期潜伏的构建断链。

### 处置与验证
- `web/vite.config.ts`、`web/vitest.config.ts`：`resolve.alias` 改为**数组形式**，`{ find: '@/bff', replacement: '../src/bff' }` 置于 `'@'` **之前**（数组按顺序首个命中）。
- 用 vite 官方解析器实测（`createServer` + `pluginContainer.resolveId` + `ssrLoadModule`，探针脚本用后即删）：
  - 修复前：`@/bff/aggregators/emrDefectStatsV14Aggregator => web/src/bff/aggregators/emrDefectStatsV14Aggregator`（不存在）
  - 修复后：`=> src/bff/aggregators/emrDefectStatsV14Aggregator.ts [LOADED]`；`qcRuleConfigV14Aggregator [LOADED]`；`@/pages/emr-defect-stats [LOADED]`；`@/pages/emr-template-management [LOADED]`；`@/knowledge/templates/templateCatalog => web/src/… [LOADED]`
- web eslint 两配置文件 0 error / 0 warning；web `tsc --noEmit` 0 error。

## 六、源码 / 配置改动清单
| 文件 | 改动性质 | 说明 |
|---|---|---|
| `tests/unit/demoFallbackRoutes.test.ts` | 测试侧类型 / lint | `findRoute` 补显式返回类型并以 `as unknown as` 桥接（原 `as` 触发 TS2352）；`Array<T>` → `T[]`；删除 `makeCtx` 多余断言。**未改任何断言语义**，8 pass / 0 fail 复核通过 |
| `web/tsconfig.json` | 构建配置 | 删除 `"@/knowledge/*": ["../src/knowledge/*"]`，消除 tsc/runtime 指向不同文件 |
| `web/vite.config.ts` | 构建配置 | 新增 `@/bff` → `../src/bff` 别名（数组形式，先于 `@`） |
| `web/vitest.config.ts` | 测试配置 | 同上，与 vite / tsconfig 三处统一 |

未改动任何业务源码、默认值、对外契约、既有断言与等待时长。

## 七、红线复核
- 未升级 Bun/Node/依赖；未切 TS6 试点；未改四套漂移 DDL、role_permissions 镜像、medical-qc 契约、限流选项 B 等待拍板项。
- 未 ALTER/DROP 表、未回填、未改上线契约；未放宽 `testTimeout`、未减 worker、未跳过用例、未伪造通过。
- 未删除用户数据（含回收站 5.68GB、Downloads 旧安装包），未动非本仓库目录。
- 推送日志与简报未回显 token / 口令 / 密钥。

## 八、遗留阻塞与下一步
1. **monolith 117 个 `@SpringBootTest`**：阻塞于 **JDK21 缺失**（monolith `java.version=21`，本机仅 17）。PG 5433 已可达。需安装 JDK21 或将 monolith 纳入独立 CI 作业后方可执行。
2. **web 全量 vitest 门禁**：本机物理内存仅剩 0.27GB / 15.67GB，默认 16+ worker 并发下必然超时。建议在 CI（Linux、内存充足）执行；若须本机执行，需先释放内存并用 `--maxWorkers` 收敛并发（属门禁环境决策，未擅自改动配置）。
3. **`vite build` 已在本轮闭环**：修复后完整生产构建 `✓ built in 2m 27s`、exit 0、产出 `dist/assets/*`；后续若涉及新页面/新别名，仍需回归该构建门禁。
4. **根 eslint 无法覆盖 `web/*`**：根 `eslint.config` 的 projectService 不含 web 文件（`Parsing error: … was not found by the project service`），web 自身 lint 需在 web 目录执行；属既有工程结构问题，未在本轮改动。
5. **BFF 首跑 1 例 flaky**：`bun test bff` 首跑 584/1、随后三连 585/0；与既有 `modelHealthProbe` 定时器抖动观察项同源，未改断言与等待时长。
6. 维持挂起：HybridRetriever 三路融合/rerank 夹具、`lakehouseEtl` DB 事务、connectors 私有 helper、python AI 路由、`ConfigManager` 单例、Bun 升级、web TS6 试点 D1–D6、审计链 seq1647 授权备份。
