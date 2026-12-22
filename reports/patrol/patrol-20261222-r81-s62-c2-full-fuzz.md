# 巡检简报 r81/S62 续跑 — 画像 C2 结构化 fuzz 全量转正与证据失真收口

- 时间：2026-12-22 15:00（UTC+8）
- 仓库：`D:\jianlan-repos\JLAIharnessos`，分支 `consult-agent-m86`
- 环境：Windows 桌面本机（12-16 起的双环境离线已解除，D 盘可读写）、Bun 1.2.0、Node v22、TypeScript 6.0.2、本机 PG 16.15（loopback 5433）、无 JDK21
- 定位：这是 r81/S62 的**续跑与纠偏**，不是新一轮开工。12-18 另一段会话已把 r81 主体入库（HEAD `f5503522`），本轮只补真实缺口并修掉「证据与声明不符」。

## 一、断点校正（开跑前实测，先纠正唤醒清单里已过时的三条）

| 唤醒清单的说法 | 实测结论 |
| --- | --- |
| 进度快照停在 12-16 22:41、5 天无新快照 | 属实（快照 version 1707 / `1797432104`），但仓库并非停摆：12-18 已有 6 个提交推进到 `f5503522` |
| C1 态④⑤待收尾 | 不成立：五态证据（`reports/ci/browser-r81/` 五份 state JSON + 索引 + 14 份日志 + state5 三份交叉核对）均已入库，为真浏览器 DOM 断言 |
| C3 待修 TS6 谓词名 + JSX snapshot 作用域 bug | 不成立：现行代码实测 TypeScript 6.0.2，`ts.is*` 谓词全部有效，`.tsx` 按扩展名取 `ts.ScriptKind.TSX`；`--check` 干净树 PASS，`--inject-drift` 判红，单测 6 pass / 0 fail |
| C2 fuzz 停在 150/1070 | **方向对但性质更严重**：入库证据是 `--limit` 截断跑，`summary.total=200`、`cases` 只覆盖 2 维，而 `dimensions` 声明十维共 1070，简报却被写成「结构化 fuzz 全量 200/200」 |

结论：**本轮唯一实质缺口是 C2 的全量性与证据自洽性**，其余断点描述属于上下文丢失后的误判。

## 二、C2 全量转正（本轮主交付）

跑法：`bun run scripts/ci/profileBundleFuzz.ts --workers=3 --out=<临时路径>`。3 worker 是本机稳态（6 worker 时此前 19/20 例 BFF 启动超时：本机物理内存 15.67GB、跑期可用内存常在 1GB 上下，BFF 单例工作集约 550MB）。fuzz 期间刻意不跑重型门禁，避免内存争用制造假红。

读数（`reports/ci/profile-bundle-fuzz-r81.json`，schema `profile-bundle-fuzz-r81@2`）：

- `total=1070`、`passed=1070`、`failed=0`、`crashes=0`、`startupFailures=0`
- `run.complete=true`、`run.problems=[]`、`declaredTotal=1070`、`targetTotal=1070`、`actualTotal=1070`
- 判据 D：`maxDurationMs=1258`（policy 上限 5000）、`peakRssMiB=573.8`（policy 上限 768）
- 判据 C：`externalRequests=0`、`dbConnections=0`（仅 127.0.0.1 loopback，mock + 真实 BFF 子进程，逐例新进程）
- 反向对照：NC1 注入的未登记码全部命中判红（`hits=5`），NC2 嵌套 `--negate` 退出码 `nc2Exit=1` 判红，外层健康基线 `baseline.pass=true`

逐维实跑 = 声明（十维，无缺口）：

| 维度 | 实跑/声明 | 维度 | 实跑/声明 |
| --- | --- | --- | --- |
| missing-required-field | 120/120 | empty-bundle | 100/100 |
| type-mismatch | 120/120 | duplicate-resource-id | 100/100 |
| deep-nesting | 110/110 | illegal-date | 120/120 |
| nan-infinity | 100/100 | bulk-entries | 100/100 |
| oversized-field | 100/100 | cyclic-self-reference | 100/100 |

旧证据处置：同路径覆盖为全量证据（旧 200 例内容可从 `f5503522` 取回），替换关系写进了提交信息，不做静默丢档。

## 三、防复发：把「声明 = 实跑」变成机检

12-18 那次事故的机制是「`--limit` 小样本未指定 `--out`，默认路径正好覆盖全量证据位」，靠人眼看不住。本轮补的是判据而不是自觉：

- `scripts/ci/profileBundleFuzzCore.ts`：新增纯函数 `assessEvidenceCompleteness()`——全量模式要求 `cases` 数等于维度声明总和且每维实跑数等于声明数；限量模式要求等于 `min(limit, 声明总和)`；`summary.total` 与 `cases` 条数不符、出现未登记维度，一律判不自洽。
- `scripts/ci/profileBundleFuzz.ts`：证据写入 `run{limit,declaredTotal,targetTotal,actualTotal,complete,perDimension,problems}`；全量模式下证据不自洽即打印原因并退出非 0（不再可能「少跑还绿」）；证据 `git.head` 改为运行时只读 `rev-parse` 取值，修掉此前写死 `a347eb10` 的滞后元数据。
- `tests/unit/profileBundleFuzzEvidence.test.ts`：11 例，其中 3 例直接读已交付证据文件做机检（十维声明=实跑=`summary.total`、每维 ≥100、`failed=0`、无未登记码、零出网零库连、两组反向对照判红、阈值与 gateBaseline 未被改动）。**该用例替换前在旧 200 例证据上实跑为 10 pass / 1 fail，报出「实跑 200 例 ≠ 全量 1070 例」与 8 个维度缺口 —— 判据对本次缺陷有效，不是恒真断言。**

仍未改的一处（登记，不擅动）：`--limit` 跑未指定 `--out` 时默认覆盖证据路径的策略没变，属于同源风险，`assessEvidenceCompleteness` 只是事后判据。

## 四、门禁实跑（干净树 HEAD `7ea24809`）

按用户既定口径逐项实跑，逐步结果、exit 与耗时见本文末摘要区块（步数口径由区块单一派生，正文不手抄）：

- 根 `node node_modules/typescript/bin/tsc --noEmit`：0 错。
- `web` 目录同命令：0 错。
- `services-java` `mvn -B compile -DskipTests`（15 模块，JDK17）：0 错。
- `services-python` `.venv\Scripts\python -m pytest tests/ -q`：真实退出码 0（预检确认解释器可用）。
- lint 基线：`error=1291`、`files=511`，与基线持平，未上调。
- 根全量单测：`files=2314`、`tests=18563`，pass=18563、fail=0。
- 前端画像域定向：`tests=107`，全过。
- 契约冻结：366 行 + 前 177 行指纹 + 基线文件零 diff，PASS。

**本机 PG 曾停机（本轮实际发现）**：`C:\postgres\data2` 的 postmaster.pid 停在 12-18 14:54（pid 12500 已不存在），PG 不是 Windows 服务、重启后不自恢复，导致 06:26 那次 `gate:all` 在 `gate-3` 测试库预检判红（`Failed to connect 127.0.0.1:5433`），现场证据已入库。已用 `pg_ctl` 把本机 PG 拉回并做只读验证（`version()`=PostgreSQL 16.15、`port=5433`、库列表含 `jlmedaios`/`jl_s10_it`），未写任何业务数据；随后干净树全量门禁转绿。

未跑（不得写成通过）：`java-monolith-it`、`monolith-mvn-test`（本机无 JDK21）、`pg-integration`（Smart App Control 拦 `plpgsql.dll`），三项在摘要里记 blocked:env。

## 五、入库与同步

| 提交 | 内容 |
| --- | --- |
| `692b2dcc` | S62-C2 fuzz 全量转正：1070/1070 全绿 + 证据自洽机检（core 判据 / runner 守卫 / 证据机检用例 / 全量证据） |
| `c47e7c08` | 补交 12-18 三次 `gate:all` 运行摘要（0642 / 0654 / 0715，按归属单独 add，未混入无关产物） |
| `fb3925d8` | 补交 12-18 三次审计链 watch 证据（0642 / 0654 / 0715） |
| `7ea24809` | 回补 12-22 两次 `gate:all` 现场证据（PG 停机判红 + 一次主动中止跑的快照） |

三端（本地 / `origin` GitCode / `mirror` GitHub）逐字核对结果与最终提交号写在交付回复里（本文件不自证自身所在提交）。分支无 upstream，推送按 `git push origin HEAD` 与 `git push mirror HEAD` 显式执行，fast-forward，无 amend、无强推。

## 六、未完成与遗留（不自行处置）

1. **C1 五态证据采集于 `c0903fe5`（统一版本前缀幂等剥离）之前**，该修复只动 `client.ts` 路径归一化、已有两条前端单测覆盖，但**修复后没有重跑浏览器五态回归**——这是本轮唯一未闭环的验收项，列入下一轮。
2. `profileBundleFuzz` 仍是独立脚本，未进 `GATE_STEPS`（挂接要同批改 5 处硬编码断言并整体回归 `gate:all`）。
3. `--limit` 未指定 `--out` 覆盖默认证据位的策略未变（见 §三）。
4. PG 不是 Windows 服务，重启不自恢复；是否注册为服务/加自启脚本，需拍板。
5. `gate-all` 里 `reportSync` 只接受固定命令参数，正文带单位数字必须能回溯摘要事实集，本次靠「读数写成 `key=value`、步数交给区块」规避；是否给 report-sync 加 `--facts` 传参，需拍板。
6. 既有七项待拍板沿用不变：809 行处置 A/B/C、审计库是否与院内主库分离、真实数据源与 FHIR 网关选型、PHI 收窄三选 + JDK21/SAC 处置、`jlmedaios-work` 归属与是否推送、`Appointment.start` 是否计入回看窗、读路径是否新增 body 空闲上限看门狗（新阈值）。

## 七、结论

C2 由「200 例限量跑被当成全量」转成真全量：十维逐维实跑等于声明、总数 `1070`、零失败零崩溃零出网零库连，且证据自洽性从人工自觉变成可执行判据（在旧证据上确实判红）。C1 五态、C3 机检经复核已在 12-18 入库且现行代码可跑绿，「TS6 谓词 / JSX snapshot」两条"待修 bug"在现行代码不存在，属上下文丢失后的误报，本节据此纠正。门禁在干净树上全绿，未跑三项如实记 blocked:env。唯一未闭环的是 C1 在双前缀修复后的浏览器回归，已明确列入下一轮，不以既有证据冒充。

<!-- gate-summary:begin -->
摘要：`reports/gate-runs/gate-all-20261222-0648.json`｜HEAD `7ea24809`｜branch `consult-agent-m86`｜dirty=true｜partial=false｜steps=32｜pass=29｜fail=0｜blocked=3｜skipped=0｜总耗时=520.9s｜区间=f5503522a43dd21c18ab2b2ae33d52a7d6d5aecf..7ea2480949a108af602940a4f6430fc72a6ef069｜开始于 2026-12-22T06:48:04.082Z
步数口径：计划=33（含自指 1）｜入表=32｜门禁=16条｜计划内阻塞=3｜恒等式：计划−自指=入表（33−1=32）

| id | 步骤 | 结果 | exit | 耗时(ms) |
| --- | --- | --- | --- | --- |
| typecheck-root | 根 tsc --noEmit | PASS | 0 | 33780 |
| typecheck-web | web tsc --noEmit | PASS | 0 | 58799 |
| gate-1 | 权限旁路扫描（authz 单一出口棘轮） | PASS | 0 | 9415 |
| gate-2 | 画像契约文档同源门禁（生成器 --check，漂移即失败） | PASS | 0 | 346 |
| gate-3 | 测试库预检（对象存在性 + 迁移文件一致性，只读） | PASS | 0 | 592 |
| gate-4 | 权限旁路扫描（Python 侧，与 TS 同源策略） | PASS | 0 | 9471 |
| gate-5 | 数据源切换演练（loopback mock，6 项 PASS 表，任一项 FAIL 即失败） | PASS | 0 | 391 |
| gate-6 | 画像事件条数比对固定夹具（进程内，不连库） | PASS | 0 | 385 |
| gate-7 | 画像契约向后兼容门禁（基线只许加不许破，违者列出路径与新旧值） | PASS | 0 | 418 |
| gate-8 | 画像关键不变量轻量 smoke（14 项断言表，含窗口边界与合成源全链路，任一项 FAIL 即失败） | PASS | 0 | 533 |
| gate-9 | 画像契约产物随生成器同批（提交图机检，缺生成器即失败） | PASS | 0 | 2103 |
| gate-10 | 画像敏感字面扫描（六类禁止字面 + 分类白名单棘轮，违规即失败） | PASS | 0 | 427 |
| gate-11 | 画像切换闸决策层（6 项计划 + 11 场景表，缺证据即失败） | PASS | 0 | 405 |
| gate-12 | 画像切换闸执行器（15 场景表 + fail-closed 零装配不变式） | PASS | 0 | 349 |
| gate-13 | PHI 权限面单一来源审计（端点门禁唯一 + 表↔源码对齐 + 角色映射零 PHI 码） | PASS | 0 | 7308 |
| gate-14 | 环境隔离前置断言（生效 DATABASE_URL 不得指向院内主库，命中即整条流水线失败） | PASS | 0 | 479 |
| gate-15 | PG 客户端身份前置断言（命令缺 -U 或连接串无 userinfo 即失败） | PASS | 0 | 2650 |
| gate-16 | 审计链完整性门禁（基线守卫 + 哈希口径棘轮 + 跨进程连续性判据，库不可用记 blocked:env） | PASS | 0 | 3132 |
| lint-baseline | lint 基线（1291 error / 511 文件，只许持平或下降） | PASS | 0 | 117829 |
| unit-full | 根全量单测（run-unit-tests.mjs） | PASS | 0 | 168559 |
| web-vitest-profile | 前端画像域定向测试（页面级 + 组件级） | PASS | 0 | 22625 |
| pytest | Python 单测（services-python；解释器不可用记 blocked:env，不算测试失败） | PASS | 0 | 4713 |
| mvn-compile | Java 编译（services-java，15 模块，JDK17） | PASS | 0 | 13624 |
| monolith-compile | monolith clean compile（JDK17） | PASS | 0 | 38991 |
| monolith-test-compile | monolith test-compile（JDK17） | PASS | 0 | 19506 |
| contract-freeze | 契约冻结（366 行 + 前 177 行指纹 + 基线文件未改） | PASS | 0 | 1349 |
| bench-build | 构建性能断言（3× 基线） | PASS | 0 | 411 |
| bench-concurrency | 并发性能断言（8 配置，3× 基线） | PASS | 0 | 1569 |
| golden | golden 评测门禁（P0 阻断） | PASS | 0 | 719 |
| java-monolith-it | java-monolith-it（集成批次） | blocked:env（本机无 JDK21（monolith 集成批次要求 JDK21 运行时），本轮不跑，不得写成通过） | — | 0 |
| monolith-mvn-test | monolith mvn -B test | blocked:env（同上：无 JDK21） | — | 0 |
| pg-integration | PG 集成三批（anchor-a/b/profile） | blocked:env（Smart App Control 拦 C:/postgres/pgsql/lib/plpgsql.dll，本机不可解；最多一次取证复跑，不盲跑） | — | 0 |

整体：PASS｜阻塞（未跑）：java-monolith-it、monolith-mvn-test、pg-integration
<!-- gate-summary:end -->
