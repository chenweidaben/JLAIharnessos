# r81/S62 第 7 批：简报禁写数字变机器约束 · 直连字面量台账 · 画像来源可信度端点

> 本简报正文**不复写任何门禁读数**（步数、通过/阻塞条数、耗时、文件数、用例数、分片进度、计划/入表数一律指向摘要 JSON 或证据文件）。
> 这是本批 P0 交付的规则本身：数字只许来自摘要 JSON 或由模板渲染。

## 0 本批四件事

- **P0（硬）**：把「简报正文禁写过程读数」从文档教训变成可判定的机器约束——规则 + 正负单测 + 全库普查 + 防洗稿的 sha 冻结基线。
- **P1（硬）**：交出 `absoluteFetchLiterals` 与 `otherAbsoluteLiterals` 的可核验分类台账，并正面回答「统一 API 层是否真被绕过、绕过部分是否可接受」。
- **P2**：产品面实质推进——健康画像「来源可信度与覆盖度」从纯函数推到运行态端点，带真 BFF + 真 HTTP 验收与反证。
- **P3**：环境与待拍板事项只记录、不动手。

## 1 P0：简报正文禁写过程读数 → 机器约束

**病因**：上一批实跑全过却判红，红因是简报正文手写的分片进度被年报校验器当成「耗时主张」——症状（耗时不可回溯）与病因（手写过程读数）错位。
教训只写进文档，换个模型或换个人照样踩，所以本批做成规则。

**规则**：正文出现「N/M 分片」「计划/入表硬写数字」→ 报专属 problem code；`steps=` 与「数字+步」仍由既有步数规则管，同一处不重复报两条；
已判红的 token 先遮蔽再算带单位数字主张，避免同处报出互相矛盾的结论。

**白名单只有一种，且不可洗稿**：历史简报按「基线登记 + sha 冻结」豁免；文件被改写即豁免失效并按新口径判红；
生效日当批及以后一律不接受豁免，基线写入器直接拒收这类文件。整篇跳过校验的开关不存在。

**实测**：新单测全绿（含负向必红、正向必绿、三条白名单反证、现网全库棘轮、问题码登记棘轮）；
全库普查零违规、零完整性错误、基线为空（现网历史简报在本规则下无需任何豁免）；既有步数规则的断言未改且仍绿。
读数与命令见 `docs/ops/prose-token-rule-20261223.md`。

## 2 P1：直连字面量分类台账（统一层是否被绕过）

**结论一句话**：统一 API 层在**生产页面 raw fetch 直连处被部分绕过**；`otherAbsolute` 那几条全部是注释、单一实现常量或配置默认值，
**不构成请求调用、不绕过统一层**。

- **分工**：`fetch` 直连清一色落在 `pages/` 下（顶层目录聚合只有 `pages`），全部为既有调用点；本批 codemod 之后 `web/` 目录
  相对基线提交零变更，因此「本批新增」为零——这一条用 `git diff` 实测，不靠自述。
- **九条「其它绝对路径」逐条核实**：文件:行逐条对照磁盘源码，形态为 JSDoc/行内注释、统一实现的版本前缀常量、以及两处
  `??` 回退的 baseURL 默认值；无 XMLHttpRequest、无 axios 调用、无测试脚本字符串。
- **豁免依据**：扫描器头注「fetch 与 href 按设计不改写」、自检项「fetch 不动」、测试目录排除规则、以及「注释/常量/配置默认值不是请求调用」。
  豁免只针对「是否改写/是否计入候选」，不等于绕过统一层是可接受的架构状态。
- **可接受性判断**：当前作为历史债可接受（URL 由 BFF 路径兜底、后端鉴权兜底），但鉴权注入、CSRF、信封解析、401 跳转与超时被分散到各页面手工实现，
  属规则漂移风险，不应长期保留 → **列入独立批次的待收敛清单**，本批不做改写（理由：大批量迁移需逐处核对鉴权头与信封行为，风险面独立）。

**可核验位置**：`docs/ops/legacy-prefix-inventory-20261223.md`（方法与逐条表）、`reports/ci/legacy-prefix-inventory-20261223.json`
（目录聚合、逐文件清单、对账段）、`scripts/ci/legacyApiPrefixInventory.ts`（可复跑分类器）。对账段显示台账复算与扫描器逐值一致。

## 3 P2：画像来源可信度与覆盖度（本批开工并已验收）

**产品价值**：医生/质控看一份画像时最常问两件事——「这一维到底有没有数据」「这个字段是谁给的、可不可信」。
本批把既有的字段级来源标注从「前端只能展示缺失原因」升级为**服务端统一判定 + 只读端点**，并给出后续候选清单与契约定性。

**判定规则要点（都是实测改出来的）**：
- 维度是否「有数据」以构建期完整性为准并合取「确有代表条目」——否则空画像里的空壳维度会被算成有数据；
- 字段账本只统计「代表条目上实际存在」的字段——否则契约声明却缺席的字段会被算成「未归因」，让「全归因」档位永远不可达（等于伪造一个不可达档位）；
- 档位优先级为「读取降级 > 无可归因字段 > 部分归因/维度缺失 > 全归因」，每档都带稳定原因码。

**边界**：取独立只读端点，主读路径的快照键与信封键一字不动（契约文档生成器与逐字棘轮未被触碰）；
报文不含患者引用、姓名与任何字段取值；读失败不编造「降级汇总」。
**跨源一致性不做**：当前读路径是单源，没有多源合并层就没有冲突可判，硬造「一致性」指标等于伪造证据——已列为候选。

**验收（实跑）**：纯函数与路由单测全绿（四档判定表、空画像、映射模式切换、无 PHI、401/403/入参非法/正常读取）；
运行态用真 BFF 子进程 + loopback mock FHIR 网关 + 真 HTTP 打通五个用例（含鉴权与入参拒绝），
并用反转主用例的反证证明判据会红。证据见 `reports/ci/profile-trust-summary-e2e-20261223.json` 与
`reports/ci/profile-trust-summary-e2e-negate-20261223.json`；设计、候选清单与未闭环见
`docs/ops/health-profile-trust-summary-20261223.md`。

**门禁抓到本批自身的两处真缺陷（红证据全部保留）**：
1. 该端点首次进全量门禁，PHI 权限面审计以「新增源码端点未在映射表登记 = 漏审计」判红并 fail-fast。
   处置：补 `docs/security/phi-permission-endpoints.md` 映射表行（仍复用同一个 PHI 码，不新立码）。
2. 补完映射后再跑，`unit-full` 判红：新增 handler 把「读失败 → 响应码」的单一来源表达式复制了一份，
   使既有反证「删掉该表达式必须变红」失去判别力（替换一处后字面仍在）。
   处置：把表达式收敛为模块级共享函数，两个 handler 都只调用它，字面全文件唯一。
两处红都不是「改断言放水」，而是**规则该抓的**：新端点漏登记、同一契约表达式被复制，恰恰是单测发现不了的。
红摘要 `reports/gate-runs/gate-all-20261223-0636.json` 与 `gate-all-20261223-0642.json` 均已入库，未删、未改写。

## 4 P3：环境与待拍板（只记录，不动手）

- 待拍板各项本轮仍未表态，未代答、未擅自推进任何依赖授权的事项；
- 未安装 JDK21、未改 Smart Access Control、未把 PG 注册为 Windows 服务、未动系统启动项；
- 本批未运行 fuzz，故无需要按资源诱导登记的失败样本；若下批运行仍限三并发 worker、不调阈值。
- 记录位置：`docs/ops/pending-decisions-20261222.md` 末尾新增「第 7 批环境与待拍板状态」。

## 5 仍未闭环

- P2 的前端卡片未开工（服务端判据已固定，剩展示接入）；
- 跨源一致性、时间轴趋势、临床可解释性依据链三项为候选，需产品口径拍板（时间窗粒度、依据链暴露范围）；
- 直连 `fetch` 的统一层收敛列入独立批次，本批只登记台账与判定；
- 待拍板各项仍等用户表态。

## 6 证据索引

| 主题 | 位置 |
| --- | --- |
| P0 规则与普查 | `docs/ops/prose-token-rule-20261223.md`；`reports/ci/prose-token-baseline-20261223.json`；`tests/unit/gateSummaryReportProseRules.test.ts` |
| P1 台账 | `docs/ops/legacy-prefix-inventory-20261223.md`；`reports/ci/legacy-prefix-inventory-20261223.json`；`scripts/ci/legacyApiPrefixInventory.ts` |
| P2 产品 | `docs/ops/health-profile-trust-summary-20261223.md`；`src/bff/agents/healthProfileTrustSummary.ts`；`src/bff/routes/healthProfile.ts`；`tests/unit/healthProfileTrustSummary.test.ts`；`scripts/ci/profileTrustSummaryE2E.ts` |
| P2 运行态证据 | `reports/ci/profile-trust-summary-e2e-20261223.json`；`reports/ci/profile-trust-summary-e2e-negate-20261223.json` |
| P3 记录 | `docs/ops/pending-decisions-20261222.md`（末尾第 7 批附记） |

<!-- gate-summary:begin -->
摘要：`reports/gate-runs/gate-all-20261223-0653.json`｜HEAD `54cfd725`｜branch `consult-agent-m86`｜dirty=true｜partial=false｜steps=34｜pass=31｜fail=0｜blocked=3｜skipped=0｜总耗时=696.4s｜区间=54cfd725543b9a04f16a14688b7543da9d70a87f..54cfd725543b9a04f16a14688b7543da9d70a87f｜开始于 2026-12-23T06:53:53.952Z
步数口径：计划=35（含自指 1）｜入表=34｜门禁=17条｜计划内阻塞=3｜恒等式：计划−自指=入表（35−1=34）

| id | 步骤 | 结果 | exit | 耗时(ms) |
| --- | --- | --- | --- | --- |
| typecheck-root | 根 tsc --noEmit | PASS | 0 | 33507 |
| typecheck-web | web tsc --noEmit | PASS | 0 | 63318 |
| gate-1 | 权限旁路扫描（authz 单一出口棘轮） | PASS | 0 | 10068 |
| gate-2 | 画像契约文档同源门禁（生成器 --check，漂移即失败） | PASS | 0 | 526 |
| gate-3 | 测试库预检（对象存在性 + 迁移文件一致性，只读） | PASS | 0 | 660 |
| gate-4 | 权限旁路扫描（Python 侧，与 TS 同源策略） | PASS | 0 | 9676 |
| gate-5 | 数据源切换演练（loopback mock，6 项 PASS 表，任一项 FAIL 即失败） | PASS | 0 | 408 |
| gate-6 | 画像事件条数比对固定夹具（进程内，不连库） | PASS | 0 | 374 |
| gate-7 | 画像契约向后兼容门禁（基线只许加不许破，违者列出路径与新旧值） | PASS | 0 | 367 |
| gate-8 | 画像关键不变量轻量 smoke（14 项断言表，含窗口边界与合成源全链路，任一项 FAIL 即失败） | PASS | 0 | 612 |
| gate-9 | 画像契约产物随生成器同批（提交图机检，缺生成器即失败） | PASS | 0 | 1254 |
| gate-10 | 画像敏感字面扫描（六类禁止字面 + 分类白名单棘轮，违规即失败） | PASS | 0 | 464 |
| gate-11 | 画像切换闸决策层（6 项计划 + 11 场景表，缺证据即失败） | PASS | 0 | 374 |
| gate-12 | 画像切换闸执行器（15 场景表 + fail-closed 零装配不变式） | PASS | 0 | 349 |
| gate-13 | PHI 权限面单一来源审计（端点门禁唯一 + 表↔源码对齐 + 角色映射零 PHI 码） | PASS | 0 | 7306 |
| gate-14 | 环境隔离前置断言（生效 DATABASE_URL 不得指向院内主库，命中即整条流水线失败） | PASS | 0 | 436 |
| gate-15 | PG 客户端身份前置断言（命令缺 -U 或连接串无 userinfo 即失败） | PASS | 0 | 2244 |
| gate-16 | 审计链完整性门禁（基线守卫 + 哈希口径棘轮 + 跨进程连续性判据，库不可用记 blocked:env） | PASS | 0 | 2927 |
| gate-17 | 历史 API 前缀字面量门禁（web/src 零直连 /api/v1，自检 + 扫面下限 + 候选即失败） | PASS | 0 | 5030 |
| profile-fuzz-evidence | 画像 Fuzz 证据门禁（r81 证据自洽 + 零出网零库连 + HEAD 归属，篡改即判红） | PASS | 0 | 2301 |
| lint-baseline | lint 基线（1291 error / 511 文件，只许持平或下降） | PASS | 0 | 184438 |
| unit-full | 根全量单测（run-unit-tests.mjs） | PASS | 0 | 189374 |
| web-vitest-profile | 前端画像域定向测试（页面级 + 组件级） | PASS | 0 | 83591 |
| pytest | Python 单测（services-python；解释器不可用记 blocked:env，不算测试失败） | PASS | 0 | 6050 |
| mvn-compile | Java 编译（services-java，15 模块，JDK17） | PASS | 0 | 18937 |
| monolith-compile | monolith clean compile（JDK17） | PASS | 0 | 43817 |
| monolith-test-compile | monolith test-compile（JDK17） | PASS | 0 | 24183 |
| contract-freeze | 契约冻结（366 行 + 前 177 行指纹 + 基线文件未改） | PASS | 0 | 832 |
| bench-build | 构建性能断言（3× 基线） | PASS | 0 | 418 |
| bench-concurrency | 并发性能断言（8 配置，3× 基线） | PASS | 0 | 2093 |
| golden | golden 评测门禁（P0 阻断） | PASS | 0 | 493 |
| java-monolith-it | java-monolith-it（集成批次） | blocked:env（本机无 JDK21（monolith 集成批次要求 JDK21 运行时），本轮不跑，不得写成通过） | — | 0 |
| monolith-mvn-test | monolith mvn -B test | blocked:env（同上：无 JDK21） | — | 0 |
| pg-integration | PG 集成三批（anchor-a/b/profile） | blocked:env（Smart App Control 拦 C:/postgres/pgsql/lib/plpgsql.dll，本机不可解；最多一次取证复跑，不盲跑） | — | 0 |

整体：PASS｜阻塞（未跑）：java-monolith-it、monolith-mvn-test、pg-integration
<!-- gate-summary:end -->
