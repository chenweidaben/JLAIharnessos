# 巡检简报 · r81 / S62 第 4 批 · fuzz 证据 HEAD 对齐与全量跑成本度量

- 仓库：`D:\jianlan-repos\JLAIharnessos`，分支 `consult-agent-m86`
- 起点：干净树 `5fc7b5d9`（上一批 P0 收口提交，三端一致）
- 本轮性质：先取证、再改机制、再在改后 HEAD 重新取证并收尾；全程只 loopback、零写院内库、零真实出网

## 1. 本轮交付（按批次优先级）

### P0（上一轮已完成，本轮仅复核）

`report-v2` 与 `patient-profile-v3/report` 的 `/api/v1` 双前缀同类缺陷已在 `5fc7b5d9` 收口：抽仓内唯一实现 `web/src/api/apiPath.ts`（`LEGACY_VERSION_PREFIX` + 幂等 `normalizeApiPath`），fetch 层（`api/client.ts`）与 axios 层（`services/request.ts`）共用同一函数，两页字面量改为资源路径；真浏览器证据目录 `reports/ci/browser-legacy-prefix-20261222/` 随该提交入库。本轮未改动这两页，未重跑其浏览器回归。

### P1：fuzz 全量重跑 + 证据 HEAD 差值分级

问题根源不是「忘了重跑」，而是旧口径下告警**结构性无法消除**：证据只能在某个 HEAD 生成，进仓必然多一笔提交，而 amend/强推被红线禁止，于是「证据 HEAD ≠ 当前 HEAD」永远成立。

处理分三步：

1. 在干净树 `5fc7b5d9` 上跑全量 fuzz，得到与该 HEAD 零差值的证据（`1070` 例全通过、`crashes=0`、`complete=true`）。
2. 落地机制改造并提交为 `6986d264`：`scripts/ci/profileFuzzEvidenceGate.ts` 新增纯函数 `classifyHeadGap` 与 `resolveGapFiles`，按「证据 HEAD 与当前 HEAD 之间的文件清单」分四档——
   - `same`：零差值，照旧通过；
   - `evidence-only`：清单全部落在 `reports/**`、`docs/**`，降级为 INFO `EVIDENCE_HEAD_EVIDENCE_ONLY`，不再告警；
   - `code`：出现任何其它路径，照旧 WARN 并列出前三个代码路径（不再只有一句「落后」）；
   - `unknown`：清单取不到或为空，从严按旧口径告警。
   报告结构增 `infos[]`，facts 增 `headGapClass` / `headGapCodePaths`，CLI 增 INFO 行；**致命项与 exit 2 判据一字未改，不引入阈值、白名单、N 提交豁免**。取舍与五条被否决方案写入 `docs/ops/adr-0004-fuzz-evidence-head-gap-classification.md`。
3. 在 `6986d264` 上再跑一遍全量 fuzz（同种子、同口径），使最终入库的证据与最终代码 HEAD 之间的差值只由「证据与简报自身」构成，从而落在 `evidence-only` 档。

这样做的代价是同一批跑了两遍全量，收益是**证据与新代码 HEAD 真的对齐**，而不是靠改时间戳或放宽判据把告警摁掉。

收尾阶段还撞到一次**资源诱导假红**：在 `6986d264` 上以六路并发再跑全量时出现两例失败（一例读路径超时并被 BFF 判 `503 / 50300`，一例 BFF 两轮启动均未就绪），同期整机可用物理内存被其它程序压到三百余兆。两例都在 `illegal-date` 维度，而 BFF 与被测端点代码在这两个 HEAD 之间完全没动，属并发争抢而非代码回归；两例的判据、返回码与耗时均已写入成本度量记录的稳定性小节留痕。处置是**降并发取证**：最终入库证据以三路并发重跑，不调任何阈值、不改单例时长上限与启动就绪上限这两类判据，也不把这批失败「洗」成通过。

### P2：全量跑成本结构度量（只度量，不改实现）

记录：`docs/ops/fuzz-full-run-cost-20261222.md`。要点：

- 例级计时窗口（`durationMs`）只框住「画像读 + `/transport`」两次 fetch，合计约四百秒量级，只占墙钟约两成；其余八成在计时窗口之外。
- 只读探针（按 `buildChildEnv` 同口径起真 BFF，重复三遍）实测：BFF 冷启动到 `/health` 就绪约一千七百毫秒；读峰值 RSS 走 `spawnSync('powershell.exe', …)` 约一千三百毫秒，且**同步阻塞主线程**；子进程收到 SIGTERM 后真实退出只要五十毫秒左右，而清理处固定等待八百毫秒。
- 于是墙钟可分解为：峰值 RSS 的同步段（全局串行，约占七成）、可重叠的异步段（冷启动 + 读路径 + 收尾，约占两成）、残差（临时目录、端口探测、证据增量落盘，约占一成）；这也解释了 worker 从三路加到六路、墙钟只降约两成的现象。
- 结论：值得优化，且**不该动「每例独立进程 + 真 BFF」这条不变量**（共享进程会污染计数器/内存基线，`nc1Red` / `nc2Red` 反证同时失效）。推荐路线是先把峰值 RSS 采集去阻塞（或按判据强度决定是否抽样），再把固定等待换成等真实退出。本轮按纪律不改实现，也不预支收益。

### P3：环境级事项只补文档

`docs/ops/pending-decisions-20261222.md` 新增两节：JDK21 缺失（`java-monolith-it` / `monolith-mvn-test` 长期环境阻塞）与 Smart App Control 拦截 `plpgsql.dll`（`pg-integration` 不可本机取证）。两节均写「现状、所需输入、影响面、备选 A/B/C、需拍板一问」。**未安装 JDK、未改 SAC 策略、未改系统启动项。**

## 2. 关键读数与证据位置

| 项目 | 读数 | 证据位置 |
| --- | --- | --- |
| fuzz 全量（最终入库证据） | `1070` 例全通过、`crashes=0`、`complete=true`、`externalRequests=0`、`dbConnections=0` | `reports/ci/profile-bundle-fuzz-r81.json` |
| 峰值内存 / 例级最长读路径 | 约五百七十五兆字节 / 约一千五百毫秒 | 同上（`summary`） |
| 证据门禁单测 | `23` 例通过、失败 `0`、断言 `77` | `tests/unit/profileFuzzEvidenceGate.test.ts` |
| 差值分级决策记录 | 四档口径 + 五条被否决方案 | `docs/ops/adr-0004-fuzz-evidence-head-gap-classification.md` |
| 成本度量 | 分解表 + 探针读数 + R1/R2 路线 | `docs/ops/fuzz-full-run-cost-20261222.md` |
| 环境级待决 | 两项，各含所需输入与备选 | `docs/ops/pending-decisions-20261222.md` |

## 3. 诚实登记（未闭环，不当作已完成）

- `profileFailureFromError` 把任意 `404` 归 `NO_ENTRIES`，口径未拍板，未改。
- 仓内仍有大量页面写历史字面量 `/api/v1/...`，运行时由单层幂等剥离兜住；批量规范化（codemod + CI 禁止新增）尚未做，`c0903fe5` 已登记。
- 三项环境阻塞仍在：两处 Maven 集成批次缺 JDK21、`pg-integration` 被 SAC 拦 `plpgsql.dll`；均只在文档登记，未自行安装、未改策略。
- P2 的 R1/R2 只出结论未改代码；尤其「峰值内存判据能否抽样」涉及判据强度，需拍板后才能动。
- `classifyHeadGap` 依赖 `git log --name-only`，浅克隆下取不全即退回 `unknown` 从严档；CI 是否显式 `fetch-depth: 0` 未定。
- fuzz 运行期间证据文件被增量覆写（未完成时 `complete=false`，门禁会判 `RUN_INCOMPLETE`），因此「跑完前不提交证据路径」是硬纪律，本轮按此执行。
- 六路并发那次假红顺带暴露一件产品面事实：整机资源争抢时，被测端点会按其内部读超时策略返回 `503 / 50300`，随后又被例级时长上限判红。这既是最严判据该有的样子，也说明「读路径在资源争抢下的超时与背压」缺一条容量口径。本轮只登记、不代答：是补容量基线，还是把该类情形单列为独立档位，需拍板。
- 浏览器视口仍为 `0x0`，上一批的两页取证以「页面资源清单 + DOM 读数 + 服务端访问日志」三方对拍替代截图；本轮未新增浏览器取证。

## 4. 新增待拍板

- 峰值内存判据是否允许「抽样例采集」：只影响仪器成本，不影响每例独立进程语义，但会削弱该维度覆盖面。
- `evidence-only` 降级 INFO 的接受度：属提示口径调整（致命项未动）。若视为放宽判据，可撤回改为维持告警。
- 读路径容量口径：资源争抢下被测端点会按内部读超时返回 `503 / 50300` 并被时长上限判红。是补容量基线（含背压/排队策略），还是把该情形单列一档，需拍板。

## 5. 提交与三端核对

见文末门禁摘要区块（由流水线写入，正文不手抄）。

<!-- gate-summary:begin -->
摘要：`reports/gate-runs/gate-all-20261222-1107.json`｜HEAD `6986d264`｜branch `consult-agent-m86`｜dirty=true｜partial=false｜steps=33｜pass=30｜fail=0｜blocked=3｜skipped=0｜总耗时=616.3s｜区间=5fc7b5d9ebc26877fdf6dc1da998c62f537572cc..6986d264a9b1afc0a4d8b3641ee79dd1055312b2｜开始于 2026-12-22T11:07:59.818Z
步数口径：计划=34（含自指 1）｜入表=33｜门禁=16条｜计划内阻塞=3｜恒等式：计划−自指=入表（34−1=33）

| id | 步骤 | 结果 | exit | 耗时(ms) |
| --- | --- | --- | --- | --- |
| typecheck-root | 根 tsc --noEmit | PASS | 0 | 39716 |
| typecheck-web | web tsc --noEmit | PASS | 0 | 62716 |
| gate-1 | 权限旁路扫描（authz 单一出口棘轮） | PASS | 0 | 10058 |
| gate-2 | 画像契约文档同源门禁（生成器 --check，漂移即失败） | PASS | 0 | 437 |
| gate-3 | 测试库预检（对象存在性 + 迁移文件一致性，只读） | PASS | 0 | 657 |
| gate-4 | 权限旁路扫描（Python 侧，与 TS 同源策略） | PASS | 0 | 9596 |
| gate-5 | 数据源切换演练（loopback mock，6 项 PASS 表，任一项 FAIL 即失败） | PASS | 0 | 464 |
| gate-6 | 画像事件条数比对固定夹具（进程内，不连库） | PASS | 0 | 392 |
| gate-7 | 画像契约向后兼容门禁（基线只许加不许破，违者列出路径与新旧值） | PASS | 0 | 388 |
| gate-8 | 画像关键不变量轻量 smoke（14 项断言表，含窗口边界与合成源全链路，任一项 FAIL 即失败） | PASS | 0 | 533 |
| gate-9 | 画像契约产物随生成器同批（提交图机检，缺生成器即失败） | PASS | 0 | 1483 |
| gate-10 | 画像敏感字面扫描（六类禁止字面 + 分类白名单棘轮，违规即失败） | PASS | 0 | 443 |
| gate-11 | 画像切换闸决策层（6 项计划 + 11 场景表，缺证据即失败） | PASS | 0 | 406 |
| gate-12 | 画像切换闸执行器（15 场景表 + fail-closed 零装配不变式） | PASS | 0 | 366 |
| gate-13 | PHI 权限面单一来源审计（端点门禁唯一 + 表↔源码对齐 + 角色映射零 PHI 码） | PASS | 0 | 7147 |
| gate-14 | 环境隔离前置断言（生效 DATABASE_URL 不得指向院内主库，命中即整条流水线失败） | PASS | 0 | 465 |
| gate-15 | PG 客户端身份前置断言（命令缺 -U 或连接串无 userinfo 即失败） | PASS | 0 | 2890 |
| gate-16 | 审计链完整性门禁（基线守卫 + 哈希口径棘轮 + 跨进程连续性判据，库不可用记 blocked:env） | PASS | 0 | 2656 |
| profile-fuzz-evidence | 画像 Fuzz 证据门禁（r81 证据自洽 + 零出网零库连 + HEAD 归属，篡改即判红） | PASS | 0 | 1057 |
| lint-baseline | lint 基线（1291 error / 511 文件，只许持平或下降） | PASS | 0 | 118707 |
| unit-full | 根全量单测（run-unit-tests.mjs） | PASS | 0 | 185713 |
| web-vitest-profile | 前端画像域定向测试（页面级 + 组件级） | PASS | 0 | 25613 |
| pytest | Python 单测（services-python；解释器不可用记 blocked:env，不算测试失败） | PASS | 0 | 6567 |
| mvn-compile | Java 编译（services-java，15 模块，JDK17） | PASS | 0 | 14204 |
| monolith-compile | monolith clean compile（JDK17） | PASS | 0 | 67816 |
| monolith-test-compile | monolith test-compile（JDK17） | PASS | 0 | 50533 |
| contract-freeze | 契约冻结（366 行 + 前 177 行指纹 + 基线文件未改） | PASS | 0 | 1302 |
| bench-build | 构建性能断言（3× 基线） | PASS | 0 | 741 |
| bench-concurrency | 并发性能断言（8 配置，3× 基线） | PASS | 0 | 2348 |
| golden | golden 评测门禁（P0 阻断） | PASS | 0 | 849 |
| java-monolith-it | java-monolith-it（集成批次） | blocked:env（本机无 JDK21（monolith 集成批次要求 JDK21 运行时），本轮不跑，不得写成通过） | — | 0 |
| monolith-mvn-test | monolith mvn -B test | blocked:env（同上：无 JDK21） | — | 0 |
| pg-integration | PG 集成三批（anchor-a/b/profile） | blocked:env（Smart App Control 拦 C:/postgres/pgsql/lib/plpgsql.dll，本机不可解；最多一次取证复跑，不盲跑） | — | 0 |

整体：PASS｜阻塞（未跑）：java-monolith-it、monolith-mvn-test、pg-integration
<!-- gate-summary:end -->
