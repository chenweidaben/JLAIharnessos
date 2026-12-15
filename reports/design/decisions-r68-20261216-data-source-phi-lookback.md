# R68 决策对比文档：数据源接入 / PHI 收窄 / Appointment 回溯时间口径

| 项 | 内容 |
| --- | --- |
| 产品正式名称 | 健澜AI原生医院操作系统OS |
| 仓库 / 分支 | `D:\jianlan-repos\JLAIharnessos` / `consult-agent-m86` |
| 文档编号 | decisions-r68-20261216-data-source-phi-lookback |
| 成文日期 | 2026-12-16 |
| 文档性质 | 决策对比（方案摆到「改一个配置/开关即可执行」的程度），**不替拍板人选择** |
| 本轮动作边界 | 只写本文档；不改代码、不跑测试/门禁、不连数据库、不做任何 git 写操作 |

> 本文所有文件路径与函数名均来自仓库只读取证（Read/Grep/Glob）。取证不到、无法从代码确认的内容，统一写入第 5 节「待核实清单」，不在正文里编造。

## 0. 阅读约束与共用基线

### 0.1 本轮三条硬约束（任何方案都不得违反）

| 编号 | 约束 | 取证出处 |
| --- | --- | --- |
| C1 | **零真实出网**：本轮数据源/FHIR 网关的一切验证只打 loopback（`127.0.0.1` / `localhost` / `::1`）契约桩；不连接任何院内网段、不发起真实外网请求 | `src/bff/agents/healthProfileSourcePort.ts` `checkFhirGatewayConfig()`（268 行）；`docs/ops/health-profile-runbook.md` 第 4 项「探针零外发」 |
| C2 | **只读 + 非主库库名**：任何直连库方案必须同时满足只读事务与语句白名单；库名只能是集成测试库 `jl_s10_it`，院内主库 `jlmedaios` 既不可读也不可写；host 仅允许 loopback | `src/bff/agents/healthProfileSource.ts` `parseTestDatabaseUrl()`（264 行）、`assertReadOnlyStatement()`（335 行）、`assertNoWriteStatements()`（350 行）、`makePostgresReadOnlyExecutor()`（364 行） |
| C3 | **审计留痕口径不变**：画像访问当前只写进程内结构化日志（`profile_access` 一行 JSON）与进程内有界计数，**不写 `audit.*`**；`audit.events` 持久化授权（seq1647）仍挂起，未授权前不得把确认记录/访问痕迹落库 | `src/bff/agents/profileAccessLog.ts`（头注释 6/13 行、`ProfileAccessSink` 196 行）；`docs/ops/health-profile-runbook.md`「回滚步骤」第 4 条、「本地合成 FHIR 源」节 |

### 0.2 既有门禁基线（改动影响面对照用）

| 层 | 位置 | 口径 |
| --- | --- | --- |
| 13 条 CI 前置门禁 | `scripts/ci/ciWorkflowPolicy.ts` `GATE_STEPS`（51 行起） | 新增/删除前置 step 必须登记到这里；单测断言 `GATE_STEPS.length` |
| 流水线编排器 | `scripts/ci/gateAll.ts`；步骤清单派生自 `ciWorkflowPolicy.ts` 的 `GATE_PIPELINE_STEPS`（210 行起，13 条由 `GATE_STEPS.map(...)` 派生） | 步骤清单只有一份，禁止另抄；`bun run gate:all` 红即停 |
| 画像契约冻结 | 366 行契约 + 前 177 行指纹；基线 JSON 由生成器确定性渲染，只许加不许破 | `scripts/ci/healthProfileContractCompat.ts --check`（第 7 条）、`healthProfileContractFreezeCheck.ts`、`healthProfileContractBaselineSync.ts`（第 9 条） |
| 画像开关登记 | `docs/ops/health-profile-runbook.md`「开关与环境变量矩阵」（7–18 行）；手册与代码由 `tests/unit/healthProfileRunbook.test.ts` 双向棘轮守护：手册写了代码没有的开关会红，代码新增开关手册未登记也会红 | 任何新开关拍板后必须同步进该矩阵，否则门禁红 |
| 既有画像单测群 | `tests/unit/healthProfile*.test.ts`（41 个文件） | 本文测试成本量级均以该群现有用例为对照基准 |

> 路径口径说明：任务提示中出现的 `src/bff/aggregators/healthProfile*.ts` 与实际取证不符。画像源/端口/传输/回溯模块实际位于 `src/bff/agents/`；`src/bff/aggregators/` 下与画像域相关的只有 `auditEventStore.ts`（审计存储后端）。待核实项见 5.1。

## 1. 现状基线（拍板前事实，逐字可核对）

### 1.1 数据源现状

| 事实 | 取证出处（文件 / 函数 / 行号） |
| --- | --- |
| `HEALTH_PROFILE_SOURCE` 当前只认 `memory` 与 `test-db-readonly` 两个取值；空串等同 `memory`；其它取值在构造期抛 `INVALID_CONNECTION_STRING`，不静默降级 | `src/bff/agents/healthProfileSource.ts` `resolveHealthProfileSource()`（573–595 行） |
| 内存源 `MemoryHealthProfileSource` 零 IO、零库依赖；未登记 patientRef 返回空 Bundle | `healthProfileSource.ts` `MemoryHealthProfileSource`（402–414 行） |
| 只读库源 `TestDbReadOnlyHealthProfileSource` 只 SELECT、只在 `jl_s10_it`、`BEGIN READ ONLY` 只读事务；构造期即校验铁律，不等到运行期 | `healthProfileSource.ts` `TestDbReadOnlyHealthProfileSource`（458–560 行） |
| 数据源端口契约 `HealthProfileSourcePort`（`read(patientRef, asOf)`）与三类适配外壳**已存在但未启用为默认**：`SourceAdapterPort`、`PortReadSource`、`asReadSource()` | `src/bff/agents/healthProfileSourcePort.ts`（69、130、166、182 行） |
| FHIR 网关实现 `FhirGatewayHealthProfileSource` 与 HTTP 传输层 `healthProfileFhirTransport.ts` **代码已在**，但默认不装配；`FHIR_GATEWAY_BASE_URL` / `FHIR_GATEWAY_TOKEN` 未设置或非法时，`read()` 抛 `SOURCE_NOT_CONFIGURED`，**零请求** | `healthProfileSourcePort.ts` `FhirGatewayHealthProfileSource`（349–491 行）、`resolveHealthProfileSourcePort()`（599–629 行）；`healthProfileFhirTransport.ts`（32–41 行常量） |
| 路由层惰性装配：`defaultHealthProfileSource()` 持 `cachedSource` 缓存；`mode === 'fhir-gateway'` 走端口装配，否则走既有 `resolveHealthProfileSource`；读路径外套并发闸 + 熔断两道护栏 | `src/bff/routes/healthProfile.ts` `defaultHealthProfileSource()`（77–97 行）、`withReadGuards()`（104–106 行）、`_setHealthProfileSourceForTest()`（109 行） |
| 既有传输硬约束：仅 GET、禁重定向、只接受 `application/fhir+json`、响应体上限 8MiB、分页 next 最多 3 跳、同源 + 防循环、单次超时复用 `PROFILE_READ_TIMEOUT_MS`（上限 30000ms） | `healthProfileFhirTransport.ts`（32/35/38/41 行）；`healthProfileSource.ts` `PROFILE_READ_TIMEOUT_MAX_MS`（122 行）、`resolveProfileReadLimits()`（130 行） |
| 合成 FHIR 源（进程内函数桩，非新数据源类型）已存在，用于在真实网关未拍板前跑通契约与全链路对拍；`FIXTURE_BASE_URL` 是 loopback 占位，`transport.networkUsed` 恒 false | `src/bff/agents/healthProfileFixtureSource.ts` `createFixtureHealthProfileSource()`（336 行）、`createFixtureFhirTransport()`（198 行）、`FIXTURE_BASE_URL`（58 行） |

### 1.2 PHI 现状（必须明示，任何方案不得默认改变）

| 事实 | 取证出处 |
| --- | --- |
| 唯一 PHI 码为 `patient_profile:read`，登记在 `PHI_EXPLICIT_ONLY_CODES`；`WILDCARD_EXEMPT_CODES` 由前者派生（单一来源，禁止第二份名单） | `src/bff/authz.ts`（104、111 行） |
| `decidePermission()` 判定顺序：显式码或 `'*'` 通配 → PHI 收窄（admin 不直通）→ admin 直通 → report 分组通配 → 拒绝；**`perms.includes(code) || perms.includes('*')` 即放行**，`basis='explicit'` | `src/bff/authz.ts` `decidePermission()`（223–246 行，通配命中在 232 行） |
| **现状残余**：`permissions:['*']` 的 admin 仍可读全量画像。第 13 条 PHI 权限面审计对该残余只记 `[WARN]`（`noteWildcardResidualRisk()`），不判红、不退出 1 | `scripts/ci/healthProfilePhiAuthzAudit.ts` `noteWildcardResidualRisk()`（367–380 行） |
| 演示登录路由对 `demo-admin` 与 `doctor_chen` 两个账号签发 `permissions: ['*']`；其余演示角色走 `ROLE_PERMISSIONS` 精确权限 | `src/bff/routes/auth.ts`（67–68 行、82 行） |
| `PROFILE_READ_DEFAULT_ROLES` 为空数组：临床角色默认不含 PHI 码，必须显式授权 | `src/bff/permissions.ts`（269 行） |
| 判定可观测按 `byBasis`（explicit / wildcard / admin / report-group / none）与 `byDenyCause`（unauthenticated / phi-admin-bypass-blocked / phi-wildcard-exempt / no-code）有界计数；`*` 命中在观测侧归 `wildcard` | `src/bff/agents/authzDecisionMetrics.ts`（32、42、107–116、120–129 行） |
| 第 13 条审计七项断言：端点门禁唯一 / 零内联角色判定 / 表↔源码双向对齐 / 码字面单一来源 / 清单派生 / 角色映射不含 PHI 码 / 判定运行时语义 | `scripts/ci/healthProfilePhiAuthzAudit.ts`（129–364 行）；映射表 `docs/security/phi-permission-endpoints.md` |
| 设计文档已登记三种细化路线但**本轮不落地**：拍板前不加白名单、不改签发策略、不放宽门禁 | `reports/design/2026-12-13-health-profile-top-design.md` §7.6.4（574–583 行）；`docs/ops/health-profile-runbook.md`「PHI 权限面审计与判定可观测」第 6 条 |

### 1.3 Lookback（回溯窗口）现状

| 事实 | 取证出处 |
| --- | --- |
| `asOf` / `lookbackDays` 均为可选查询参数；两个都不给 = 原路径，不引入默认窗口、不引入默认 `asOf`；`lookbackDays` 必须与 `asOf` 同时给 | `src/bff/agents/healthProfileReadQuery.ts` `resolveProfileReadQuery()`（80–111 行） |
| 回溯过滤是 `buildHealthProfile` **之前**插入的纯函数层；`lookbackDays` 不传/null 时返回同一个 Bundle 引用，输出与冻结基线逐字相等 | `src/bff/agents/healthProfileLookback.ts` `filterBundleByLookback()`（139–218 行）、`buildProfileWithLookback()`（224–231 行） |
| 窗口区间 1..3650 天；越界/非数字在纯函数层回落默认 365 天并记 `adjusted: true`；路由层不静默回落 | `healthProfileLookback.ts` `clampLookbackDays()`（69–77 行）；`healthProfileReadQuery.ts`（51–52、104–107 行） |
| 条目事件时间取数函数 `entryEventTime()` 当前候选字段：`period.start`、`effectivePeriod.start`、`effectiveDateTime`、`onsetDateTime`、`authoredOn`、`issued`、`recordedDate`、`date`；**未读** `resource.start`，也未读 `requestedPeriod` | `healthProfileLookback.ts` `entryEventTime()`（109–133 行） |
| 快照构建侧的 followups 映射：Encounter 取 `period.start ?? period.end`；Appointment 取 `resource.start ?? requestedPeriod[0].start` | `src/bff/agents/healthProfile.ts` followups 段（390–422 行，Appointment 在 406–415 行） |
| 已知口径不一致：一条 Appointment 若只带 `start`（或只带 `requestedPeriod`），快照映射能取到时间，回溯过滤却把它判为「无时间戳」保留（计入 `retainedUndated`），不进窗口剔除/保留判定；两侧时间基准不同 | 对照上述两处取证；既有 `tests/unit/healthProfileLookback.test.ts` 仅 1 例 Encounter 时间用例，无 Appointment 用例（见 4.1） |

### 1.4 审计与计数基线（三条决策共用）

| 面 | 现状 | 取证出处 |
| --- | --- | --- |
| 访问留痕 | `MEDMUSE_PROFILE_ACCESS_LOG=on` 时写一行 `profile_access` JSON；患者引用只以 `sha256:` 哈希出现；不写库、不写 `audit.*` | `profileAccessLog.ts`；runbook 矩阵第 16 行 |
| 传输证据码分桶 | 进程内有界计数（键数上限 32，溢出归 `OTHER`），重启清零，不持久化、不写 `audit.*` | `src/bff/agents/healthProfileEvidenceBuckets.ts`（30、57、62、91 行） |
| 判定计数 | `authz-metrics` 端点同上，进程内有界，无样本时 `available=false` + `window=null`，不编造假零 | `authzDecisionMetrics.ts`；runbook §S45-C2 |
| 审计存储后端 | `MemoryAuditStore`（进程内存）/ `PgAuditStore`（postgres.js + advisory lock）；`AUDIT_STORE=memory` 或 test 环境走 Memory | `src/bff/aggregators/auditEventStore.ts`（99、170、303–323 行） |

## 2. 决策项 ①：真实数据源接入方式与 FHIR 网关选型

### 2.1 约束（本轮不放宽）

- 本轮**零真实出网**：任何选型在本轮都只能以 loopback 契约桩 / 注入传输完成验证（C1）。
- 直连库路线必须满足只读事务 + 语句白名单 + 库名 `jl_s10_it` + loopback host（C2）。
- 选型落地后不得破坏既有冻结契约（366 行 + 前 177 行指纹）与既有六类读失败原因码分类。
- 本项目录只做方案对照，不在本节给出推荐结论。

### 2.2 可选方案总览

| 方案 | 取数通道 | 传输方式 | 默认装配态 | 本轮可验证度 |
| --- | --- | --- | --- | --- |
| A（现状）内存源 `memory` | 进程内 Bundle 夹具 | none（零 IO） | 已默认 | 进程内单测，不连库不联网 |
| B 直连只读库 `test-db-readonly` | 本地集成测试库只读事务 | pg-readonly | 未默认（需显式开关 + `TEST_DATABASE_URL`） | 仅 loopback 只读契约；真实 PG 仅限集成批次 |
| C FHIR 网关 `fhir-gateway` | 网关 `GET /Patient/{patientRef}/$everything?asOf=` | http-fhir（Bearer） | 未装配（双配置任一缺失即零请求） | 仅 loopback mock 契约；传输层代码已就位 |
| D 其它只读视图 / 新适配器 | 待拍板（院内只读视图 / 只读账号 / 适配层直连） | 待核实 | 未实现 | 本轮不可验证，需先出设计 |

> D 为备选登记项：现有 `ProfileSourceKind` 联合类型（`healthProfileSource.ts` 32 行）与 `HealthProfilePortKind`（`healthProfileSourcePort.ts` 50 行）尚未包含该通道；是否需要新增 kind、复用哪一层端口，见 5.2 待核实。

### 2.3 各方案对现有代码 / 门禁 / 审计的影响面

#### 方案 A：内存源（现状）

| 面 | 具体位置 | 影响说明 |
| --- | --- | --- |
| 代码 | `healthProfileSource.ts` `MemoryHealthProfileSource`；`healthProfileSourcePort.ts` `SourceAdapterPort`；`routes/healthProfile.ts` `defaultHealthProfileSource()` | 零改动；现状即默认 |
| 门禁 | 第 5 条 `healthProfileSwitchDrill.ts`、第 7 条契约兼容、第 8 条不变量 smoke、第 11 条切换闸决策层、第 12 条切换闸执行器 | 不新增断言面；既有 loopback 演练继续通过 |
| 审计 | `profileAccessLog.ts`、`healthProfileEvidenceBuckets.ts` | 不产生语句清单；`statements` 为空数组；证据桶无传输样本 |
| 风险 | 数据为演示包，不代表上游真实形状；夹具与真实 Bundle 漂移需靠合成源对拍兜底 | — |

#### 方案 B：直连只读库 `test-db-readonly`

| 面 | 具体位置 | 影响说明 |
| --- | --- | --- |
| 代码 | `healthProfileSource.ts` `TestDbReadOnlyHealthProfileSource`、`parseTestDatabaseUrl()`、`assertReadOnlyStatement()`、`makePostgresReadOnlyExecutor()`；`healthProfileSourcePort.ts` `SourceAdapterPort` 适配；`routes/healthProfile.ts` `resolveHealthProfileSource()` 分支 | 适配外壳已就位；如需新表/新查询口径，改动落在只读源的 `read()`（473–532 行）与 `PROFILE_BUNDLE_TABLE`（417 行） |
| 护栏 | `resolveProfileReadLimits()`（超时/行数上限）；`withReadGuards()`（并发闸 + 熔断）；`classifyProfileReadFailure()`（六类原因码） | 既有护栏复用；任何新失败必须归入既有六类，不得新增「未分类」通道 |
| 门禁 | 第 3 条 `check-test-db.ts`（测试库预检，只读）；第 5 条演练；第 6 条 `profileAccessLogCountCheck.ts --fixture`；契约兼容/冻结 | 直连库相关断言已在；新增表/查询需同步预检与夹具比对 |
| 审计 | `statements` 清单随读取返回；只读断言 `assertNoWriteStatements()` 每次读取后执行；访问留痕仍走 `profileAccessLog.ts`，不落 `audit.*` | 必须复核：集成批次禁止连主库 `jlmedaios`；`TEST_DATABASE_URL` 不得与 `.env` 的 `DATABASE_URL` 逐字相同（`parseTestDatabaseUrl` 304–310 行） |
| 数据面约束 | 库名仅 `jl_s10_it`；host 仅 loopback；只读事务 + 语句白名单（SELECT/WITH/SHOW/EXPLAIN） | 既有 fail-closed 铁律，不放宽 |

#### 方案 C：FHIR 网关 `fhir-gateway`

| 面 | 具体位置 | 影响说明 |
| --- | --- | --- |
| 代码 | `healthProfileSourcePort.ts` `FhirGatewayHealthProfileSource`、`buildRequestPlan()`、`resolveNextPageUrl()`、`checkFhirGatewayConfig()`、`describeFhirGatewayStartup()`；`healthProfileFhirTransport.ts` `createFetchFhirTransport()`；`routes/healthProfile.ts` `defaultHealthProfileSource()` 的 `fhir-gateway` 分支（80–87 行） | 传输层与端口实现已就位；本轮不新增外发代码。配置自检 fail-closed：baseUrl 协议（https 或 loopback http）、禁 userinfo/查询串/片段、禁双斜杠、令牌长度 ≥16（`FHIR_GATEWAY_TOKEN_MIN_LENGTH`，242 行） |
| 门禁 | 第 5 条演练（host 断言仅 loopback）；第 8 条 smoke（合成源全链路 3 页对拍）；第 10 条 PII 扫描（`Authorization`/`Bearer `/令牌不出日志与错误）；第 11/12 条切换闸；第 13 条不直接相关 | 若改请求路径模板/分页口径，需同步契约文档与基线（第 7、9 条） |
| 审计 | `healthProfileFhirTransportMetrics.ts`（请求数/跳数/429/5xx/超时/重定向拒绝/体积超限）；`healthProfileEvidenceBuckets.ts`（OperationOutcome 码 + 分页拒绝码）；启动日志 `tokenMasked='***'` | 令牌永不进错误消息/日志；`sanitizeUrlForMessage()` 只回 origin+path |
| 数据面约束 | 仅 GET；禁重定向；只吃 `application/fhir+json`；8MiB 体上限；3 跳分页上限；同源 + 防循环 | 既有硬约束，见 `healthProfileFhirTransport.ts` 32–41 行 |
| 风险 | 网关地址/令牌一旦配齐即进入装配路径；配置非法在装配期抛 `SOURCE_NOT_CONFIGURED`（503 语义），零请求 | 本轮不得把基址指向院内真实网段 |

#### 方案 D：其它只读视图 / 新适配器（登记项，未实现）

| 面 | 具体位置 | 影响说明 |
| --- | --- | --- |
| 代码 | 待定：可能新增 `HealthProfileSource` 实现类与端口 kind；现有 `resolveHealthProfileSource()`（573 行）与 `resolveHealthProfileSourcePort()`（599 行）两处工厂需同步 | 现状联合类型未登记该通道；先出设计再评估改动面 |
| 门禁 | 切换闸决策层/执行器需新增场景；契约兼容基线可能追加查询参数或枚举 | 待核实 5.2 |
| 审计 | 沿用 `statements`/传输计数口径；具体留痕字段取决于通道形状 | 待核实 |

### 2.4 灰度与回滚路径（一行开关可退）

| 方案 | 灰度开关 / 装配点 | 回滚动作（一行） | 回滚后校验 |
| --- | --- | --- | --- |
| A | 现状默认，无开关 | — | — |
| B | `HEALTH_PROFILE_SOURCE=test-db-readonly` + `TEST_DATABASE_URL`（仅 `jl_s10_it`）；路由 `defaultHealthProfileSource()` 装配 | `HEALTH_PROFILE_SOURCE` 置回 `memory`（或删除该项）并重启 BFF；`TEST_DATABASE_URL` 不保留 | `/contract` 口径与 memory 基线逐字一致；跑 `gen-health-profile-contract-doc.ts --check`（runbook 回滚第 6 项） |
| C | `HEALTH_PROFILE_SOURCE=fhir-gateway`；配齐 `FHIR_GATEWAY_BASE_URL` / `FHIR_GATEWAY_TOKEN` 才装配 | 不设置（或清空）两个网关变量且不装配端口；`HEALTH_PROFILE_SOURCE` 回 `memory`；重启 BFF | `/source` 端点 `kind=memory`、`configured=true`、`servingReads=false`；`/transport` 落 `transport-not-assembled` 三态之一 |
| D | 待定（新 kind 开关，拍板后登记进 runbook 矩阵） | 待定：参照 B/C 的「开关回 memory + 重启」模式 | 待定 |

> 回滚纪律：开关回滚先于代码回滚；禁止为让页面变绿而绕过 fail-closed 校验；代码回滚只允许 fast-forward / 追加 `revert`，禁止 `--amend` 或强推（runbook「回滚步骤」）。

### 2.5 测试成本对照

| 方案 | 单测量级（纯函数/注入桩，不连库不联网） | 是否需要真实 PG | 集成/契约证据 |
| --- | --- | --- | --- |
| A | 既有群：`healthProfileSource.test.ts`（17 例）、`healthProfileSourcePort.test.ts`（14 例）等；零新增 | 否 | 既有 fixture 对拍 |
| B | 只读拦截/事务语义/非法库名/非 loopback host/连接串逐字比对：既有约 10–15 例已覆盖；新查询口径预计追加 3–6 例（注入假执行器 `ReadOnlyExecutor`，不触真实库） | 单测否；真实 PG 仅 `pg-integration` 批次的 profile 批（当前环境 SAC 拦 `plpgsql.dll`，标 `blocked:env`，不计通过） | 第 3 条预检 + 第 6 条夹具计数 + 切换演练 |
| C | 既有：`healthProfileFhirTransport.test.ts`（15 例）、`healthProfileFhirGatewayChain.test.ts`、`healthProfileFhirRouteAssembly.test.ts`；新网关形状预计追加 5–10 例（注入 `FhirHttpTransport` + loopback fetch 桩，全局 fetch 0 次断言） | 否（HTTP 通道不依赖 PG） | 第 5 条演练 6 项 PASS 表；第 8 条 smoke 合成源全链路；第 10 条 PII 扫描 |
| D | 待核实：取决于适配器形状；端口契约测试需补 3 类不变量（fail-closed / 零写入 / 超时上限） | 待定 | 待定 |

## 3. 决策项 ②：PHI 收窄三选（S45 起登记的未决项）

### 3.1 现状与硬约束（重申）

- 现状：`permissions:['*']` 的 admin 仍可读全量画像；第 13 条审计对该残余记 `[WARN]`，不判红。
- **任何方案在拍板前都不得默认改变现状**：不加白名单、不改演示签发策略、不放宽第 13 条门禁断言。
- 三条路线与设计文档 §7.6.4 一一对应：(a) 显式持码 / (b) 受限子角色 / (c) 读前二次确认。
- 判定唯一入口仍是 `decidePermission()`；路由层禁止内联角色判断（第 13 条断言 2）。

### 3.2 可选方案与影响面

#### 方案 (a)：admin 必须显式持 `patient_profile:read` 码（剔除 `*` 对 PHI 的直通）

| 面 | 具体位置 | 影响说明 |
| --- | --- | --- |
| 判定核心 | `src/bff/authz.ts` `decidePermission()`（232 行通配命中分支）；`PHI_EXPLICIT_ONLY_CODES`（104 行）、`WILDCARD_EXEMPT_CODES`（111 行） | 拟把 `'*'` 从 PHI 码的显式命中里剔除：PHI 码只认权限清单里的逐字码，不认通配；非 PHI 码的 admin 直通与 report 分组通配口径不变 |
| 签发侧 | `src/bff/routes/auth.ts` 演示签发（67–68、82 行）；真实登录/JWT 组装处（待核实 5.3） | 现状 `['*']` 令牌在方案落地后将不再读得到 PHI；演示账号需改为显式持码或保留现状由开关控制 |
| 可观测 | `authzDecisionMetrics.ts` `classifyAllowedBasis()`（107 行）、`classifyDenyCause()`（120 行） | 现有 `wildcard` 档在 PHI 上不再出现放行；被挡的 `*` 主体需归到既有拒绝原因码（是否新增 cause 待拍板，不擅自扩枚举） |
| 门禁 | 第 13 条 `healthProfilePhiAuthzAudit.ts`：断言 5（清单派生）、断言 7（判定运行时语义，含 5 个 admin 变体）、`noteWildcardResidualRisk()` 的 WARN 口径 | 方案落地后断言 7 的语义需同步更新；WARN 是否转为 PASS 需随拍板口径写入；映射表 `docs/security/phi-permission-endpoints.md` 不变（端点集合未变） |
| 代码/注册表 | `src/bff/permissions.ts` `HEALTH_PROFILE_PERMISSIONS`（257 行） | 码定义不变；不把 PHI 码塞进 `ROLE_PERMISSIONS`（断言 6 会报红） |

#### 方案 (b)：仅 `admin_phi` 类角色可读（新增受审计 PHI 运维子角色）

| 面 | 具体位置 | 影响说明 |
| --- | --- | --- |
| 角色注册 | `src/bff/permissions.ts`；`src/bff/view/userView.ts` `ROLE_PERMISSIONS`（31 行起，admin 数组 32 行起）；角色→权限绑定读取入口 `src/db/repositories/rolePermissionRepo.ts`（待核实其在请求路径上的调用面） | 现状源码中**尚未登记** `admin_phi` 角色（仅设计文档/巡检报告提及，见 5.4）；方案需新增角色条目与角色-码绑定 |
| 判定核心 | `src/bff/authz.ts` `decidePermission()` 与 `decideRoleAccess()`（196 行）；`AuthzSubject.roles` / `permissions` 投影 | 需明确：是「持该角色 + 显式码」双条件，还是角色直接映射 PHI 码；后者会触碰第 13 条断言 6「角色映射不含 PHI 码」，门禁口径必须同步重写并登记 |
| 签发侧 | `src/bff/routes/auth.ts` 演示角色视图；真实登录角色装配 | 新角色需在演示矩阵与真实签发两侧都有落点；`basis` 需评估是否新增一档（现有 admin / explicit / report-group / none / wildcard） |
| 门禁 | 第 13 条断言 6（角色映射零 PHI 码）、断言 7（语义表）；`docs/security/phi-permission-endpoints.md`；前端角色/菜单显隐基线（第 10 条字面基线 `WEB_LITERAL_BASELINE`） | 角色膨胀带来新的「谁持有该角色」治理面；角色台账需同步院内权限管理流程 |
| 可观测 | `authzDecisionMetrics.ts` byBasis / byDenyCause | 新角色命中需要可辨识档位；无样本不补零口径不变 |

#### 方案 (c)：admin 读前二次确认（一次性票据 / 审批留痕）

| 面 | 具体位置 | 影响说明 |
| --- | --- | --- |
| 交互与判定 | 路由层 `src/bff/routes/healthProfile.ts` 六个 PHI 端点；`requirePermissionCode()` 单入口（`src/bff/middleware/auth.ts`）；新增票据签发/校验环节 | 二次确认发生在权限码判定之后、返回快照之前；需定义票据一次性、有效期、与主体/患者引用绑定关系 |
| 存储 | `src/bff/aggregators/auditEventStore.ts` `MemoryAuditStore` / `PgAuditStore`；或新增票据存储 | **约束 C3**：`audit.events` 持久化授权（seq1647）仍挂起；确认记录本身即新的 PHI 侧写，在审计链未授权前无法闭环留痕。票据存储落点（进程内短期票据 vs 持久化）待核实 5.5 |
| 前端 | 画像页面/组件显隐与二次确认交互（`web/src`，具体文件待核实 5.6） | 跨前后端改动面最大；需配合一次性票据换取流程 |
| 门禁 | 第 13 条断言不直接覆盖「确认票据」；第 10 条 PII 扫描需确认票据/患者引用不进日志；契约基线可能追加确认态字段 | 票据字段入契约前需走第 7 条兼容检查（只许加键） |
| 审计 | 确认动作留痕口径待定；在 `audit.*` 未授权前只能落进程内日志（`profileAccessLog.ts` 口径） | 不可把确认记录写入院内主库 |

### 3.3 灰度与回滚路径

| 方案 | 灰度开关（拟议名，拍板后登记 runbook 矩阵） | 回滚动作 | 回滚后口径 |
| --- | --- | --- | --- |
| (a) | 拟议 `PHI_WILDCARD_BLOCK`（`off`/`on`；`off` 维持现状 `*` 直通） | 开关置回 `off` 并重启；判定分支回到现状 | `*` 主体恢复可读 PHI；第 13 条回到 WARN 口径 |
| (b) | 拟议角色 `admin_phi` + 拟议开关 `PHI_RESTRICTED_ROLE`（`off` 维持现状） | 撤销角色注册与绑定；开关回 `off`；门禁断言回到现状版本 | 角色映射与判定语义回到 S45 现状 |
| (c) | 拟议 `PHI_CONFIRMATION_REQUIRED`（`off`/`on`；`off` 维持现状直读） | 开关回 `off`；票据环节不签发；前端确认态关闭 | 读路径回到现状判定；无残留票据校验 |

> 以上开关名均为**拟议**，尚未在代码与 runbook 矩阵中登记；拍板后须按 0.2 节棘轮要求同步手册，否则 `healthProfileRunbook.test.ts` 报红。任何方案的回滚都不得通过放宽第 13 条断言或修改映射表列语义来消红。

### 3.4 测试成本对照

| 方案 | 单测量级（纯函数/内存桩，无需真实 PG） | 是否需要真实 PG | 门禁/观测新增面 |
| --- | --- | --- | --- |
| 现状（对照基准） | 既有：`healthProfileEndpointAuthz.test.ts`（14 例：4 身份 × 端点 + 通配/相邻码 403）、`healthProfileRoute.test.ts`（11 例：非 PHI 码 admin 直通不变）；第 13 条审计语义 13 组判定用例 | 否 | 既有断言 1–7 |
| (a) | 预计追加 4–8 例：`*` 对 PHI 拒 / `*` 对非 PHI 仍通 / 逐字码放行 / 演示 `*` 账号 403 归因；判定纯函数直接覆盖，注入 `AuthzSubject` 即可 | 否 | 断言 7 语义表更新；`wildcard` 档观测口径用例 |
| (b) | 预计追加 6–10 例：新角色双条件 / 角色映射不含 PHI 码 / 缺码拒 / 非该角色 admin 拒；角色-码绑定解析需可注入 | 否（角色权限读取仓库若接 PG，集成批次另算） | 断言 6 口径重写；角色菜单显隐前端基线复核 |
| (c) | 预计追加 8–14 例：票据签发/一次性/过期/主体绑定/患者引用绑定/缺票据 403；票据存储若为进程内可纯函数覆盖 | 票据若落持久化存储才需 PG 集成；本轮无 PG 路径 | 确认态契约字段；PII 扫描复核；审计留痕口径用例 |

## 4. 决策项 ③：`Appointment.start` / `requestedPeriod` 是否计入 lookback 事件时间

### 4.1 现状与不一致点

- 回溯窗口由 `asOf` + `lookbackDays` 界定；条目在窗口内保留，晚于 `asOf` 计 `droppedFuture`，早于 `windowStart` 计 `droppedOlder`，无时间戳保留并计 `retainedUndated`（`healthProfileLookback.ts` 180–201 行）。
- `entryEventTime()` 既有候选不含 Appointment 的 `start` 与 `requestedPeriod`；而快照构建侧 `healthProfile.ts` 对 Appointment 的取时顺序是 `start` 优先、`requestedPeriod[0].start` 兜底。
- 既有测试：`healthProfileLookback.test.ts` 共 8 例，其中时间解析仅 1 例 Encounter `period.start`；无 Appointment、无 `requestedPeriod` 用例（取证：167 行附近）。
- 影响面：证据码分桶（`healthProfileEvidenceBuckets.ts`）当前只覆盖传输错误码与分页拒绝码；followup 维度的缺失/冲突码在快照构建层产出（`healthProfile.ts` followups 段），与回溯过滤不共享时间取数函数。

### 4.2 可选方案与影响面

#### 方案 A（现状）：Appointment 的 `start` / `requestedPeriod` 不计入事件时间

| 面 | 具体位置 | 影响说明 |
| --- | --- | --- |
| 代码 | `healthProfileLookback.ts` `entryEventTime()`（109–133 行） | 零改动；Appointment 无既有候选时间时落 `retainedUndated` |
| 快照侧 | `healthProfile.ts` followups 映射（406–415 行） | 不变；两侧时间基准继续不一致（已知口径差） |
| 门禁 | 第 8 条 smoke（含 5 项 lookback 窗口边界不变量）；契约兼容/冻结 | 不新增断言；既有基线逐字不变 |
| 风险 | 长窗口下仅带预约时间的 Appointment 不被窗口剔除，可能出现在早于 `windowStart` 的快照里；`retainedUndated` 计数升高时值班难区分「缺时间」与「口径未覆盖」 | — |

#### 方案 B：计入 `start` 优先、`requestedPeriod[0].start` 兜底（与快照映射同口径）

| 面 | 具体位置 | 影响说明 |
| --- | --- | --- |
| 代码 | `healthProfileLookback.ts` `entryEventTime()` 候选列表追加 `resource.start` 与 `requestedPeriod[0].start`，顺序对齐 `healthProfile.ts` 411 行 | 纯函数改动；取数顺序必须与快照侧逐字一致，避免两侧再次漂移 |
| 一致性 | 两侧共用同一取时顺序；后续可评估是否抽取共享时间解析函数（该抽取属重构，待拍板，不在本轮范围） | 注意：`entryEventTime` 目前服务所有资源类型，追加候选需回归既有 Encounter/Observation 等口径 |
| 门禁 | 第 8 条 smoke 窗口边界用例；第 7 条契约兼容（stats 字段 `retainedUndated` 等不变，仅计数口径变化）；契约冻结指纹复核 | 不新增报文键；计数语义变化需在 runbook 口径说明 |
| 测试 | 追加 Appointment 用例：`start` 命中 / 仅 `requestedPeriod` 命中 / 两者皆缺落 undated / 晚于 asOf 剔除 / 早于 windowStart 剔除 | 纯函数，无需真实 PG |

#### 方案 C：仅计入 `requestedPeriod`（预约意图时间），不含 `start`

| 面 | 具体位置 | 影响说明 |
| --- | --- | --- |
| 代码 | `entryEventTime()` 只追加 `requestedPeriod[0].start`，不读 `resource.start` | 口径语义：窗口按「预约意图」而非「实际就诊」裁剪；与快照侧 `start` 优先顺序不同，两侧仍有意保留差异 |
| 快照侧 | `healthProfile.ts` followups 映射不动 | 需在文档中显式说明两侧口径差异是有意为之，避免被误判为缺陷 |
| 门禁 | 同方案 B；契约 stats 字段不变 | 计数口径变化需 runbook 说明 |
| 测试 | 追加：仅 `requestedPeriod` 命中 / 有 `start` 但 `requestedPeriod` 缺失时落 undated（与快照侧取 `start` 形成对照断言） | 纯函数，无需真实 PG |

#### 方案 D（登记项）：双时间戳分别入桶

| 面 | 具体位置 | 影响说明 |
| --- | --- | --- |
| 代码 | 待定：预约时间与就诊时间分别记录，窗口判定与证据码分桶各取一者 | 现有 `entryEventTime()` 单值返回；双时间戳需改返回形状，可能触碰契约 stats 结构 |
| 门禁 | 第 7 条兼容基线（改返回形状属结构性变更，需版本化窗口）；第 8 条 smoke | 待核实 5.7：既有契约是否预留双时间戳位置 |
| 测试 | 量级高于 B/C：双字段解析、冲突优先级、分桶映射；纯函数为主 | 否 |

### 4.3 灰度与回滚路径

| 方案 | 灰度开关（拟议名） | 回滚动作 | 回滚后口径 |
| --- | --- | --- | --- |
| A | 现状；既有 `lookbackDays` 不传即禁用窗口过滤（`filterBundleByLookback` 141–158 行返回原引用） | — | 逐字现状 |
| B | 拟议 `PROFILE_LOOKBACK_APPT_TIME`（`off` / `start-first`；默认 `off`） | 开关回 `off`；`entryEventTime()` 候选回到现状列表 | 计数与过滤回到现状口径 |
| C | 拟议 `PROFILE_LOOKBACK_APPT_TIME`（`requested-period-only` 取值） | 同上，回 `off` | 同上 |
| D | 待定（双时间戳结构开关） | 待定 | 待定 |

> 既有保护：`lookbackDays` 未提供时窗口完全不启用，Bundle 原样返回、冻结基线逐字相等；任何开关口径改动都不得破坏这条禁用路径。

### 4.4 测试成本对照

| 方案 | 单测量级 | 是否需要真实 PG | 备注 |
| --- | --- | --- | --- |
| A | 既有 8 例；零新增 | 否 | 现状回归 |
| B | 预计追加 5–8 例（Appointment 两字段命中/缺失/边界剔除/undated 对照）；回归既有 8 例 Encounter 口径 | 否 | 纯函数，注入 Bundle 对象即可 |
| C | 预计追加 4–7 例（`requestedPeriod` 优先口径 + 与快照侧对照） | 否 | 纯函数 |
| D | 预计追加 10+ 例（双时间戳 + 分桶）；需先做契约形状评估 | 否 | 结构改动风险最高 |

## 5. 待核实清单

| 编号 | 待核实项 | 如何核实 |
| --- | --- | --- |
| 5.1 | 任务提示称聚合器在 `src/bff/aggregators/healthProfile*.ts`；取证显示画像源/端口/lookback 均在 `src/bff/agents/`，aggregators 下仅 `auditEventStore.ts`。确认两套目录的职责边界与历史归属 | 全仓 `Glob src/bff/**/healthProfile*.ts` 与 `src/bff/aggregators/*` 清单比对；查 `git log` 目录归属 |
| 5.2 | 方案 D（只读视图/新适配器）是否需要新增 `ProfileSourceKind` / `HealthProfilePortKind` 取值；现有两处工厂的扩展点是否够用 | 阅读 `healthProfileSource.ts` 32 行、`healthProfileSourcePort.ts` 50 行联合类型与两处 `resolve*` 工厂；对照夹具源 `healthProfileFixtureSource.ts` 的注册方式 |
| 5.3 | 真实登录/JWT 组装处对 `permissions` claim 的签发路径（演示路由之外），方案 (a) 改 `*` 口径时需同步的签发落点 | Grep `signJwt` / `permissions` claim 组装于 `src/bff/middleware/auth.ts` 与登录路由；核对 `rolePermissionRepo` 读取面 |
| 5.4 | `admin_phi` 角色在源码（`src/`、`services-java/`、`services-python/`）中是否已有登记或预留枚举 | Grep `admin_phi` / `phi` 角色名；查角色种子数据与 `ROLE_PERMISSIONS` 全表 |
| 5.5 | 方案 (c) 二次确认票据的存储落点：进程内短期票据、`audit.events`、还是新表；seq1647 授权恢复前的过渡口径 | 阅读 `auditEventStore.ts` 后端选择（303–323 行）与 runbook「审计留痕」节；核对设计文档 §7.6.4 第 3 方案备注 |
| 5.6 | 前端画像页面/组件中二次确认交互与权限显隐的具体文件；PHI 码字面前端基线（4 文件 / 11 处）余量 | 检索 `web/src` 中 `patient_profile:read` 与画像页面路由；对照第 13 条脚本 `WEB_LITERAL_BASELINE`（249 行） |
| 5.7 | 方案 D 双时间戳是否与既有契约 stats 结构兼容；`ProfileLookbackStats`（35–52 行）是否允许追加键 | 对照 `healthProfileContract.ts` 信封键序与 `healthProfileContractCompat.ts` 基线规则（只许加不许破） |
| 5.8 | 仓库夹具/合同中 Appointment 资源实际带 `start` 与 `requestedPeriod` 的形状分布 | 阅读 `healthProfileFixtureSource.ts` 夹具定义与 `tests/unit/healthProfileFixtureParity.test.ts` |

## 6. 拍板后最小改动清单

> 下表为「拍板后需要改动的最小清单」预览：每行给出拟议开关名 / 落点文件 / 默认值 / 改动后行为。**未拍板前所有默认值保持现状**；拟议开关登记进 `docs/ops/health-profile-runbook.md` 矩阵后，由 `tests/unit/healthProfileRunbook.test.ts` 双向棘轮守护。清单不含任何代码改写细节，具体实现待拍板后另出设计。

| # | 开关 / 配置名 | 落点文件（函数 / 位置） | 默认值 | 改动后行为（拍板选定方案时） |
| --- | --- | --- | --- | --- |
| 1 | `HEALTH_PROFILE_SOURCE` | `src/bff/routes/healthProfile.ts` `defaultHealthProfileSource()`；`src/bff/agents/healthProfileSource.ts` `resolveHealthProfileSource()`；`src/bff/agents/healthProfileSourcePort.ts` `resolveHealthProfileSourcePort()` | `memory`（空串等同） | 方案 B：切 `test-db-readonly`（仅 `jl_s10_it` + loopback + 只读事务）；方案 C：切 `fhir-gateway`；其余取值构造期抛 `INVALID_CONNECTION_STRING`，不降级 |
| 2 | `FHIR_GATEWAY_BASE_URL` | `src/bff/agents/healthProfileSourcePort.ts` `checkFhirGatewayConfig()` / `FhirGatewayHealthProfileSource`；路由装配分支（80–87 行） | 空（未配置） | 方案 C：配齐且合法（https 或 loopback http、无 userinfo/查询串/片段/双斜杠）才参与网关装配；非法即 `SOURCE_NOT_CONFIGURED`，零请求 |
| 3 | `FHIR_GATEWAY_TOKEN` | 同上；`authorizedHeaders()`（392 行） | 空（未配置） | 方案 C：非空且长度 ≥16 才视为已配置；仅用于 `Authorization: Bearer` 头，日志/错误恒掩码 `***` |
| 4 | `TEST_DATABASE_URL` | `src/bff/agents/healthProfileSource.ts` `parseTestDatabaseUrl()` / `TestDbReadOnlyHealthProfileSource` | 无默认（未设置即不可用） | 方案 B：指向 `jl_s10_it` 的 loopback 只读库；不得与 `.env` 的 `DATABASE_URL` 逐字相同；指向 `jlmedaios` 或非 loopback host 一律构造期拒绝 |
| 5 | `PHI_WILDCARD_BLOCK`（拟议，方案 a） | `src/bff/authz.ts` `decidePermission()`（232 行通配分支）；`PHI_EXPLICIT_ONLY_CODES` / `WILDCARD_EXEMPT_CODES` | `off`（现状：`*` 视为显式全授） | `on` 时：PHI 码不认 `*` 通配，只认逐字显式码；非 PHI 码的 admin 直通与 report 分组通配不变；第 13 条断言 7 语义表同步更新 |
| 6 | `admin_phi` 角色 + `PHI_RESTRICTED_ROLE`（拟议，方案 b） | `src/bff/permissions.ts`；`src/bff/view/userView.ts` `ROLE_PERMISSIONS`；`src/bff/routes/auth.ts` 签发；`src/bff/authz.ts` `decidePermission()` / `decideRoleAccess()` | 角色未登记；开关 `off` | `on` 时：仅持 `admin_phi` 角色（按拍板口径叠加显式码）可读 PHI；第 13 条断言 6 角色映射口径与映射表同步重写；观测档位按需扩展 |
| 7 | `PHI_CONFIRMATION_REQUIRED`（拟议，方案 c） | `src/bff/routes/healthProfile.ts` 六个 PHI 端点；`src/bff/middleware/auth.ts` `requirePermissionCode()`；票据存储落点（见 5.5）；`web/src` 确认交互 | `off`（现状直读） | `on` 时：PHI 读取须先换取一次性确认票据（绑定主体 + 患者引用 + 有效期），票据校验通过才返回快照；留痕在 `audit.*` 授权前仅落进程内日志 |
| 8 | `PROFILE_LOOKBACK_APPT_TIME`（拟议，方案 ③） | `src/bff/agents/healthProfileLookback.ts` `entryEventTime()`（109–133 行）；对照 `src/bff/agents/healthProfile.ts` followups 映射（406–415 行） | `off`（现状候选列表） | `start-first`：`start` 优先、`requestedPeriod[0].start` 兜底入窗口判定；`requested-period-only`：仅 `requestedPeriod[0].start` 入窗口；`off` 回到现状，无时间戳条目落 `retainedUndated` |
| 9 | `MEDMUSE_FHIR_MAPPING`（既有，旁系开关） | `src/bff/agents/healthProfileEnforce.ts` `resolveFhirMappingMode()`（35 行） | `off` | 与三项决策正交；`enforce` 时按 FHIR R4 映射校验并产出原因码；本轮不随选型改动 |
| 10 | `MEDMUSE_PROFILE_ACCESS_LOG`（既有，旁系开关） | `src/bff/agents/profileAccessLog.ts` 开关门（201 行） | `off` | 与三项决策正交；`on` 时写进程内 `profile_access` JSON，不写 `audit.*` |

### 6.1 清单使用纪律

1. 每条改动落地前，先过 runbook「切换数据源前必须过的 6 项」（构造期 fail-closed / 只读双重证明 / 超时与行数上限 / 探针零外发 / 错误分类映射 / 一行回滚到 memory）。
2. 涉及契约面（报文键、枚举、查询参数）的改动，必须同批带生成器重写基线与契约文档（第 7、9 条门禁），禁止手改基线 JSON。
3. 涉及 PHI 判定的改动，第 13 条审计七项断言与 `docs/security/phi-permission-endpoints.md` 三处同改；不得用表格列语义放宽门禁。
4. 任何回滚优先走开关回退（一行配置 + 重启 BFF）；代码回滚只允许 fast-forward / 追加 `revert`，不改写远端历史。

## 附录 A：关键文件与函数索引

| 模块 | 文件 | 关键函数 / 常量 |
| --- | --- | --- |
| 数据源（既有实现） | `src/bff/agents/healthProfileSource.ts` | `MemoryHealthProfileSource`、`TestDbReadOnlyHealthProfileSource`、`resolveHealthProfileSource()`、`parseTestDatabaseUrl()`、`assertReadOnlyStatement()`、`assertNoWriteStatements()`、`makePostgresReadOnlyExecutor()`、`resolveProfileReadLimits()`、`classifyProfileReadFailure()`、`PROFILE_BUNDLE_TABLE` |
| 数据源端口 / 网关 | `src/bff/agents/healthProfileSourcePort.ts` | `HealthProfileSourcePort`、`SourceAdapterPort`、`asHealthProfileSourcePort()`、`PortReadSource`、`asReadSource()`、`FhirGatewayHealthProfileSource`、`buildRequestPlan()`、`resolveNextPageUrl()`、`checkFhirGatewayConfig()`、`describeFhirGatewayStartup()`、`resolveHealthProfileSourcePort()`、`FHIR_GATEWAY_TOKEN_MIN_LENGTH` |
| FHIR 传输层 | `src/bff/agents/healthProfileFhirTransport.ts` | `FhirHttpTransport`、`createFetchFhirTransport()`、`FHIR_HTTP_ALLOWED_METHODS`、`FHIR_HTTP_MAX_BODY_BYTES`、`FHIR_HTTP_MAX_PAGINATION_HOPS`、`FHIR_HTTP_ACCEPT`、`parseRetryAfter()`、`isSameOrigin()`、`sanitizeUrlForMessage()` |
| 合成源（loopback 桩） | `src/bff/agents/healthProfileFixtureSource.ts` | `createFixtureHealthProfileSource()`、`createFixtureFhirTransport()`、`fixturePageBundles()`、`loadFixtureBundleFile()`、`FIXTURE_BASE_URL` |
| 路由装配 | `src/bff/routes/healthProfile.ts` | `defaultHealthProfileSource()`、`withReadGuards()`、`_setHealthProfileSourceForTest()`、`loadEnvFileText()` |
| 只读端点 descriptor | `src/bff/agents/healthProfileSourceDescriptor.ts` | `describeProfileSource()`、`PROFILE_SOURCE_DESCRIPTOR_KEYS` |
| 查询参数 | `src/bff/agents/healthProfileReadQuery.ts` | `resolveProfileReadQuery()`、`PROFILE_READ_QUERY_PARAMS`、`PROFILE_READ_QUERY_BAD_REQUEST_REASONS` |
| 回溯窗口 | `src/bff/agents/healthProfileLookback.ts` | `entryEventTime()`、`resolveLookbackWindow()`、`filterBundleByLookback()`、`buildProfileWithLookback()`、`clampLookbackDays()` |
| 快照构建 | `src/bff/agents/healthProfile.ts` | `buildHealthProfile()`、followups 段（Encounter / Appointment 取时） |
| 鉴权判定 | `src/bff/authz.ts` | `decidePermission()`、`decideRoleAccess()`、`isAdminSubject()`、`matchReportGroupWildcard()`、`PHI_EXPLICIT_ONLY_CODES`、`WILDCARD_EXEMPT_CODES` |
| 权限注册 | `src/bff/permissions.ts` | `HEALTH_PROFILE_PERMISSIONS`、`ALL_HEALTH_PROFILE_PERMISSION_CODES`、`PROFILE_READ_DEFAULT_ROLES` |
| 角色映射 | `src/bff/view/userView.ts` | `ROLE_PERMISSIONS`、`buildRoleView()` |
| 演示签发 | `src/bff/routes/auth.ts` | 演示账号视图（`demo-admin` / `doctor_chen` 签发 `['*']`） |
| 判定观测 | `src/bff/agents/authzDecisionMetrics.ts` | `classifyAllowedBasis()`、拒绝原因归类、`AUTHZ_METRICS_BASIS_KEYS`、`AUTHZ_METRICS_DENY_CAUSES` |
| 访问留痕 | `src/bff/agents/profileAccessLog.ts` | `ProfileAccessSink`、开关门、`renderProfileAccessLine()` |
| 证据码分桶 | `src/bff/agents/healthProfileEvidenceBuckets.ts` | `recordProfileEvidenceBucket()`、`getProfileEvidenceBucketReport()`、`resetProfileEvidenceBuckets()` |
| 审计存储后端 | `src/bff/aggregators/auditEventStore.ts` | `MemoryAuditStore`、`PgAuditStore`、`getAuditStore()`、`initAuditStore()` |
| 门禁策略 | `scripts/ci/ciWorkflowPolicy.ts` | `GATE_STEPS`（13 条）、`GATE_PIPELINE_STEPS`、`GATE_PREREQUISITES` |
| 流水线编排 | `scripts/ci/gateAll.ts` | 计划生成 / 校验 / 摘要落盘 / 简报同步 |
| PHI 权限面审计 | `scripts/ci/healthProfilePhiAuthzAudit.ts` | 七项断言 + `noteWildcardResidualRisk()` |
| 运维手册 | `docs/ops/health-profile-runbook.md` | 开关矩阵、切换前 6 项、值班处置、回滚步骤、契约基线纪律 |
| PHI 端点映射表 | `docs/security/phi-permission-endpoints.md` | 端点 ↔ 权限码 ↔ 门禁处数（机检逐行解析） |
| 顶层设计 | `reports/design/2026-12-13-health-profile-top-design.md` | §7.6 PHI 收窄口径；§7.6.4 三方案登记 |
