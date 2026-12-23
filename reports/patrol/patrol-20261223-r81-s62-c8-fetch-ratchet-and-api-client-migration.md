# r81/S62 第 8 批：fetch 直连棘轮守门 · 首批页面迁移到统一请求层 · 画像趋势端点

> 本简报正文**不复写任何过程读数**（步数、通过/阻塞条数、耗时、文件数、用例数、分片进度、计划/入表数一律指向摘要 JSON 或证据文件）。

## 0 本批三件事

- **P0-a（硬）**：把「`fetch` 直连只许降不许升」做成机器守门——基线单一来源、负向必红、回滚判绿、正负单测，接在既有门禁步骤末尾（不新增步骤）。
- **P0-b（硬）**：完成首批页面从手写 `fetch` 迁移到 `@/api/client`，并把「为什么先这批、其余押后」写成可核验理由。
- **P1 / 产品面第二项（P2-B）**：健康画像「来源可信度趋势 / 时间轴」只读端点落地，含接口级 E2E 与正常态 / PHI 拒 / 上游失败的判据。
- **P3**：环境与待拍板事项只记录、不动手。

## 1 P0-a：`fetch` 直连数的单调棘轮

**判据（可判定，不看自觉）**：基线唯一来源是一份 JSON（schema 固定），模块源码内**不允许出现基线数值本身**（单测直接扫模块源码，防"把基线写进代码再改代码"的洗白）。缺失或损坏的基线判红（不许用「没有基线」冒充零违规）；实测高于基线判红；持平判绿；低于基线判绿并给「可下调」建议，但**不自动改**——基线变动必须留在 git 里；历史值回抬、或当前基线与历史末条不同源，一律判红；下调计算函数直接拒绝任何抬升。

**接在既有步骤里**：不新增门禁步骤，棘轮段跑在既有直连门禁步骤末尾，失败即让该步骤退出码非零，步数与计划口径不变。

**正负举证（都实跑）**：先在同一批里把基线显式下调到实测值（留历史条目，基线与末条同源）；随后临时插入一处 raw `fetch`，门禁实测高于基线判定为红并退出码非零；精确回滚后实测回落、门禁判绿。全过程读数与退出码见 `reports/ci/fetch-absolute-ratchet-evidence-20261223.json`。

## 2 P0-b：首批迁移到统一请求层

**为什么先这批**：直连台账把 raw `fetch` 分成两类——「手工补鉴权头」的文件，与其余依赖后端会话/Cookie 兜底的文件。前者是把鉴权头、信封解析、401 处置在大量文件里各写一遍的子集，语义重复最重、与后端契约分叉风险最高；首批取其中管理台目录，因为同目录内语义最接近（只读为主、少量写），便于一次把"行为差异"钉死，出问题好定位。逐值清单与对账见 `docs/ops/legacy-prefix-inventory-20261223.md`。

**为什么其余押后（不是漏做）**：其余直连的收敛方式取决于一个尚未确认的**外部前提**——这些页面的身份是否由后端会话/Cookie 兜底。统一层走的是显式 Bearer + CSRF 语义，前提未定时硬迁会改变浏览器实际凭据来源，错了就是整页静默 401，且难以小步回滚。所以押后条件是「先确认后端会话/Cookie 兜底方式」，属技术前置，不在本批拍板。

**按设计保留的 raw `fetch`（写在代码注释里，不遮掩）**：备份导出要读 `Content-Disposition` 取文件名、且响应是文件而非 JSON 信封；备份导入与人流导入是后端按 rawBody 透传原始 JSON 文本，统一层固定 `JSON.stringify` 会改报文格式。这三处保留，不计入下降。

**已知行为差异（写进提交信息）**：写操作失败的业务码分支并入 `catch`，弹窗标题沿用原 `catch` 文案（如「网络异常」），**正文仍是后端错误消息**（业务码与 traceId 都在异常对象里）；三态、字段名、以及「辅助接口失败不阻断主列表」的 `.catch(() => null)` 语义一字未动。

**验收（四项齐）**：
- 逐文件静态核对：迁移文件内零 `fetch(`、零 `/api/v1` 字面量（头部注释里的文档引用也一并改为资源路径），且未引入 XHR / EventSource / WebSocket 其它直连形态；
- 接口级实跑：用演示模式 BFF（只 loopback、无数据库连接、零真实出网、零院内数据写入）把本批页面依赖的读端点逐个打通，状态与业务码齐绿，读数见 `reports/ci/admin-api-migration-probe-20261223.json`；
- 真浏览器抽样：生产构建 + 本地静态服务 + 真 BFF，用真 Chromium 打开页面并与后端真值对照；反证含「未登录访问受限页 → 跳登录」与「非授权角色调管理端点 → 403」，见 `reports/ci/admin-pages-browser-20261223.json`（含截图）；
- 门禁读数：直连数由基线降到新基线，差额与"迁走的调用点"逐值一致，棘轮判绿，见 `reports/ci/fetch-absolute-ratchet-evidence-20261223.json`。

**本批新发现（影响后续排期）**：按生产构建的路由表实测，全站只有极少数已挂载路由页在使用统一请求层，本批迁移的页面里也只有一个是路由可达的；其余是**未注册路由的历史子页**，浏览器里根本到不了。所以「真浏览器抽样」的取样只能是「本批可达页 + 同层既有可达页」，未挂载页的等价证据由接口级实跑与逐文件静态核对承担。**是否把历史子页挂回路由会改变管理台可见面，属待拍板，本批不加路由。**

## 3 P2-B：画像「来源可信度趋势 / 时间轴」

**用户价值**：把「一页式可信度汇总」升级为沿时间轴的逐窗口视图——哪几段有数据、哪几段缺记录、哪段读取失败，避免把「没查到」误判成「没有病」。

**口径要点（都是判据，不是展示口径）**：窗口逐窗**串行**读取，避免并发闸被同一次趋势请求占满；每窗口仍复用既有可信度判定，不另立一套；无数据窗口如实记 absent **不补零**；读取失败窗口标 degraded 且账本置空并带上游原因码（**失败既不是 0 也不是 absent**）；报文零 PHI；权限码与 PHI 收窄闸、并发闸、熔断器与汇总端点同源，失败转响应码走同一个共享函数（不复制表达式）。窗口粒度**不擅自定产品默认**，只接受调用方显式传入并做上限校验。

**为什么不做「跨源一致性」**：当前读路径是单源，没有合并层就没有冲突可判；硬造「一致性」指标等于伪造证据。此项仍属候选。

**验收（实跑）**：纯函数与路由单测全绿；接口级 E2E 用真 BFF 子进程 + loopback mock 网关 + 真 HTTP，覆盖正常多窗、无数据窗、未登录拒、无权限码拒、上游失败降级、越界入参拒六类，并用反转主用例的 `--negate` 证明判据会红（退出码非零）。正常态我另用演示模式 BFF 独立复跑过一遍（管理员 200、非授权角色 403、越界与非法入参 400）。证据见 `reports/ci/profile-trend-e2e-20261223.json` 与 `reports/ci/profile-trend-e2e-negate-20261223.json`；设计与未闭环见 `docs/ops/health-profile-trend-20261223.md`。

## 4 P3：环境与待拍板（只记录，不动手）

- 待拍板各项本轮仍未表态，**未代答**、未推进任何依赖授权的事项；
- 未安装 JDK21、未改 Smart App Control、未把 PG 注册为 Windows 服务、未动系统启动项；
- PG 本批未重启、未改配置、未连库写入；门禁的测试库步骤仍是只读预检口径；
- fuzz 本批未运行；下批若运行仍限三并发 worker、不调阈值；
- 记录位置：`docs/ops/pending-decisions-20261222.md` 末尾新增「第 8 批环境与待拍板状态」，其中新增两项待拍板（历史子页是否挂回路由、趋势窗口默认粒度）与一项技术前置（后端会话/Cookie 兜底方式确认）。

## 5 仍未闭环

- 其余无手工鉴权头的直连收敛，等「后端会话/Cookie 兜底方式」确认后才动；
- 未挂载历史子页的路由归属待拍板；
- 画像趋势的前端时间轴 / 趋势图未开工（服务端判据已固定，剩展示接入；窗口默认粒度待拍板）；
- 「跨源一致性」仍不可做（单源无合并层）。

## 6 证据索引

| 主题 | 位置 |
| --- | --- |
| 棘轮模块与判据 | `scripts/ci/fetchAbsoluteRatchet.ts`；`reports/ci/fetch-absolute-baseline.json`；`tests/unit/fetchAbsoluteRatchet.test.ts` |
| 棘轮正负举证 | `reports/ci/fetch-absolute-ratchet-evidence-20261223.json` |
| 迁移范围与理由 | `docs/ops/api-layer-consolidation-batch1-20261223.md` |
| 接口级实跑 | `reports/ci/admin-api-migration-probe-20261223.json` |
| 真浏览器抽样 | `reports/ci/admin-pages-browser-20261223.json`；`reports/ci/browser-shots/` |
| 趋势端点 | `src/bff/agents/healthProfileTrend.ts`；`docs/ops/health-profile-trend-20261223.md`；`src/bff/routes/healthProfile.ts` |
| 趋势运行态证据 | `reports/ci/profile-trend-e2e-20261223.json`；`reports/ci/profile-trend-e2e-negate-20261223.json` |
| PHI 映射登记 | `docs/security/phi-permission-endpoints.md` |
| P3 记录 | `docs/ops/pending-decisions-20261222.md`（末尾第 8 批附记） |

<!-- gate-summary:begin -->
摘要：`reports/gate-runs/gate-all-20261223-0752.json`｜HEAD `a19125f8`｜branch `consult-agent-m86`｜dirty=true｜partial=false｜steps=34｜pass=31｜fail=0｜blocked=3｜skipped=0｜总耗时=1643.3s｜区间=a19125f80ca998251500ab1d5b6898a8a530e56f..a19125f80ca998251500ab1d5b6898a8a530e56f｜开始于 2026-12-23T07:52:29.954Z
步数口径：计划=35（含自指 1）｜入表=34｜门禁=17条｜计划内阻塞=3｜恒等式：计划−自指=入表（35−1=34）

| id | 步骤 | 结果 | exit | 耗时(ms) |
| --- | --- | --- | --- | --- |
| typecheck-root | 根 tsc --noEmit | PASS | 0 | 87014 |
| typecheck-web | web tsc --noEmit | PASS | 0 | 147119 |
| gate-1 | 权限旁路扫描（authz 单一出口棘轮） | PASS | 0 | 26204 |
| gate-2 | 画像契约文档同源门禁（生成器 --check，漂移即失败） | PASS | 0 | 628 |
| gate-3 | 测试库预检（对象存在性 + 迁移文件一致性，只读） | PASS | 0 | 1079 |
| gate-4 | 权限旁路扫描（Python 侧，与 TS 同源策略） | PASS | 0 | 26140 |
| gate-5 | 数据源切换演练（loopback mock，6 项 PASS 表，任一项 FAIL 即失败） | PASS | 0 | 629 |
| gate-6 | 画像事件条数比对固定夹具（进程内，不连库） | PASS | 0 | 512 |
| gate-7 | 画像契约向后兼容门禁（基线只许加不许破，违者列出路径与新旧值） | PASS | 0 | 535 |
| gate-8 | 画像关键不变量轻量 smoke（14 项断言表，含窗口边界与合成源全链路，任一项 FAIL 即失败） | PASS | 0 | 938 |
| gate-9 | 画像契约产物随生成器同批（提交图机检，缺生成器即失败） | PASS | 0 | 2630 |
| gate-10 | 画像敏感字面扫描（六类禁止字面 + 分类白名单棘轮，违规即失败） | PASS | 0 | 681 |
| gate-11 | 画像切换闸决策层（6 项计划 + 11 场景表，缺证据即失败） | PASS | 0 | 916 |
| gate-12 | 画像切换闸执行器（15 场景表 + fail-closed 零装配不变式） | PASS | 0 | 976 |
| gate-13 | PHI 权限面单一来源审计（端点门禁唯一 + 表↔源码对齐 + 角色映射零 PHI 码） | PASS | 0 | 23098 |
| gate-14 | 环境隔离前置断言（生效 DATABASE_URL 不得指向院内主库，命中即整条流水线失败） | PASS | 0 | 644 |
| gate-15 | PG 客户端身份前置断言（命令缺 -U 或连接串无 userinfo 即失败） | PASS | 0 | 6525 |
| gate-16 | 审计链完整性门禁（基线守卫 + 哈希口径棘轮 + 跨进程连续性判据，库不可用记 blocked:env） | PASS | 0 | 4605 |
| gate-17 | 历史 API 前缀字面量门禁（web/src 零直连 /api/v1，自检 + 扫面下限 + 候选即失败） | PASS | 0 | 14557 |
| profile-fuzz-evidence | 画像 Fuzz 证据门禁（r81 证据自洽 + 零出网零库连 + HEAD 归属，篡改即判红） | PASS | 0 | 6108 |
| lint-baseline | lint 基线（1291 error / 511 文件，只许持平或下降） | PASS | 0 | 459107 |
| unit-full | 根全量单测（run-unit-tests.mjs） | PASS | 0 | 408074 |
| web-vitest-profile | 前端画像域定向测试（页面级 + 组件级） | PASS | 0 | 184244 |
| pytest | Python 单测（services-python；解释器不可用记 blocked:env，不算测试失败） | PASS | 0 | 10711 |
| mvn-compile | Java 编译（services-java，15 模块，JDK17） | PASS | 0 | 49121 |
| monolith-compile | monolith clean compile（JDK17） | PASS | 0 | 117438 |
| monolith-test-compile | monolith test-compile（JDK17） | PASS | 0 | 56597 |
| contract-freeze | 契约冻结（366 行 + 前 177 行指纹 + 基线文件未改） | PASS | 0 | 2330 |
| bench-build | 构建性能断言（3× 基线） | PASS | 0 | 823 |
| bench-concurrency | 并发性能断言（8 配置，3× 基线） | PASS | 0 | 2459 |
| golden | golden 评测门禁（P0 阻断） | PASS | 0 | 907 |
| java-monolith-it | java-monolith-it（集成批次） | blocked:env（本机无 JDK21（monolith 集成批次要求 JDK21 运行时），本轮不跑，不得写成通过） | — | 0 |
| monolith-mvn-test | monolith mvn -B test | blocked:env（同上：无 JDK21） | — | 0 |
| pg-integration | PG 集成三批（anchor-a/b/profile） | blocked:env（Smart App Control 拦 C:/postgres/pgsql/lib/plpgsql.dll，本机不可解；最多一次取证复跑，不盲跑） | — | 0 |

整体：PASS｜阻塞（未跑）：java-monolith-it、monolith-mvn-test、pg-integration
<!-- gate-summary:end -->
