# r54 巡检简报 · S35 数据源与传输健康上屏 / 端点访问审计 / 演练进 CI 硬门禁

- 巡检轮次：r54（阶段 S35，C1–C4 全部落地）
- 记录时间：2026-12-14 06:58（Asia/Shanghai）
- 起点基线：HEAD `04d5164c3f0f5cdb257263308ebf38ca1e159335`（r53 简报提交），工作区仅 `?? _s10_it_setup.sql`
- 本轮边界（未破）：院内 `jlmedaios` 零读写；未建新表；未写 `audit.*`；路由默认 `memory`、FHIR 默认 `configured=false`、`MEDMUSE_FHIR_MAPPING=off`、`MEDMUSE_PROFILE_ACCESS_LOG=off` 全部未改默认；既有 12 键/9 键契约与 `profile-a` golden 一字未动；测试只打 loopback，真实外网 0 次；阈值/基线/用例零放宽。

## C1 前端上屏「数据源与传输健康」卡（前端零重算零求和）

新增 `web/src/components/healthProfile/ProfileSourceTransportCard.tsx`（一个卡片两段）：

- **左段数据源**（消费 `GET /api/v1/patient-profile/source`）：`kind`（四值中文名映射，`memory`/`test-db-readonly`/`fhir-gateway`/`unknown`）、`configured`、`servingReads`、`writePolicy`、`limitsEnforced`（附 `timeoutMs`/`maxRows` 服务端原值）、`baseOrigin`、`reasonCode`；
- **右段传输**（消费 `GET /api/v1/patient-profile/transport`）：`requests`/`hops`/`status429`/`status5xx`/`timeouts`/`redirectRejected`/`bodyTooLarge`/`responseBytes`/`lastErrorCode`/`lastRequestAt` 十个字段逐个原样渲染，**不做合计、不做比率、不做单位换算后再算**；
- **三态文案严格分离**：`transport-not-assembled` →「传输层未装配」；`no-transport-samples` →「暂无传输样本」；仅 `available=true && window!==null` 才渲染计数块。前两态**不渲染任何 0 计数块**，`window=null` 时**连时间窗都不渲染**（`lastRequestAt` 节点根本不出现）；
- **`tokenPresent` 只呈现「已配置 / 未配置」布尔**，UI 不出现令牌原文、长度、`Authorization`、`Bearer`；
- **`baseOrigin` 展示前加形态守卫** `isRenderableBaseOrigin()`：只接受 `协议//host:port`，出现 `@`（userinfo）、`?`、`#`、路径的一律**不展示该值**（改显示「连接串形态异常，本页不展示」），避免前端成为凭据出口；守卫只决定「显示与否」，不改写服务端值。

API 层新增 `web/src/api/healthProfile.ts` 的类型与唯一加载入口：`ProfileSourceDescriptorView` / `ProfileFhirTransportReport`（含三态 `reason` 联合类型）、`loadProfileSourceDescriptor()` / `loadProfileFhirTransport()`（失败复用 `profileFailureFromError`，503 → `SERVICE_NOT_READY`）。

页面接入：`web/src/pages/patient-profile/index.tsx` 同一次 effect 内加载 metrics + source + transport（不轮询），卡片放在读健康度卡之上（录入页与详情页都上屏）。

组件测试 `web/src/components/healthProfile/__tests__/ProfileSourceTransportCard.test.tsx` **8 例全 PASS**，含反向断言：

1. 有样本：十个计数逐个原样（`请求 3 次`、`分页跳数 1`、`响应字节 530`…），并断言**不出现「请求 4 次」**（3+1 未被前端求和）；
2. 未装配：`data-testid=profile-transport-counts` / `-requests` / `-last-request` / `-state` 全部 `null`，文本不含「0 次」；
3. 暂无样本：同样零计数、零时间窗；
4. `tokenPresent=false`：无「已配置」徽标，文本不含 `tokenPresent` / `Bearer` / `Authorization`；
5. `fhir-gateway` 未装配：`servingReads=false` + `reasonCode=token-too-short-min-16` 展示，`tokenPresent=true` 时只出「已配置」徽标（不出现 `drill-token`）；
6. `baseOrigin` 含 userinfo / 查询串：值不展示（`profile-source-base-origin-value` 为 `null`），文本不含 `pwd` / `sslmode`；并用 `isRenderableBaseOrigin` 正反 5 例自证；
7. 端点 503：显示「画像服务未就绪」，不渲染配置状态；
8. 尚未加载：两段 only 待加载文案，无任何计数与配置状态。

## C2 两新端点纳入访问审计与 runbook

`src/bff/agents/profileAccessLog.ts` 扩展（字段集**一字不改**，仍 11 键）：

- 新增 `PROFILE_ACCESS_PATIENT_SCOPE_NOT_APPLICABLE='not-applicable'`、`ProfileAccessHashAlgorithm='sha256'|'not-applicable'`、`PROFILE_ACCESS_ENDPOINT_SOURCE_PREFIX='endpoint:'`；
- 新增 `buildProfileAccessEndpointEvent()`：输入类型**没有 patientRef 字段**（类型层面不给伪造机会），输出 `patientRefHash`/`hashAlgorithm`/`asOf` 三字段写显式 `not-applicable`、`source` 写 `endpoint:<path>`；`endpointPath` 必须以 `/` 开头且不含查询串/片段（`ENDPOINT_PATH_RE`）；空权限码、未登记结果码一律抛错；
- 新增 `isNonPatientScopeEvent()`（审计侧分流用，纯判值）。

`src/bff/routes/healthProfile.ts` 接入：

- `/source` 与 `/transport` 都调用 `recordEndpointAccess()`：开关仍只认 `MEDMUSE_PROFILE_ACCESS_LOG=on`，**off 时连事件都不构造、零输出**；结果码复用既有四码（`OK` / `PERMISSION_DENIED` / `BAD_REQUEST` / `INTERNAL_ERROR`，**未新增第五码**）；
- `/source` 增加 try/catch：`describeProfileSource` 抛错时记 `INTERNAL_ERROR` 并回**固定文案 + 500**（绝不把连接串/令牌/环境变量值带进响应或错误消息）；
- 403 → 记 `PERMISSION_DENIED`；401 在鉴权中间件即被挡、**不落审计**（不把未进入处理链的访问记成已审计）。

测试 `tests/unit/profileAccessLog.test.ts` **+6 例**（18 pass）：字段集与患者维度事件逐字相同且冻结、三字段 `not-applicable`、`source=endpoint:<path>`、`patientRefHash` 不匹配 `^sha256:`、患者事件不被误判为非患者维度、非法输入四类抛错、结果码字典仍四码。
测试 `tests/unit/healthProfileHttp.test.ts` **+5 例**（36 pass）：默认 off 零审计行（两个端点都试）；on + 200 恰一行且键序等于 `PROFILE_ACCESS_EVENT_FIELDS`、`actorId=doc-s26`、`mappingMode=off`、无 `patientRef` 键；on + 403 记 `PERMISSION_DENIED` 且路径写实；on + 401 零行；审计行不含令牌/主机/Bearer（用真实 secret 与 `fhir.example.internal` 反证）。

runbook `docs/ops/health-profile-runbook.md`：

- 新增节 **「`/source` 与 `/transport` 值班处置」**：5 项（`/source` 先看 `kind` 与 `configured`；`/source` 的 reason 码表逐条对照；`/transport` 先分清三态；`/transport` 有样本时看哪几个数；**禁止把 `baseOrigin` 或令牌状态发到外部群**）；
- reason 码表 13 行：`TEST_DATABASE_URL_MISSING` / `FORBIDDEN_DATABASE` / `INVALID_CONNECTION_STRING` / `base-url-missing` / `token-missing` / `base-url-scheme-not-https-or-loopback` / `base-url-has-userinfo` / `base-url-has-query` / `base-url-has-fragment` / `base-url-has-double-slash` / `base-url-unparsable` / `token-too-short-min-16` / `SOURCE_NOT_CONFIGURED`，每行给「谁看 / 做什么」；
- 写明审计口径（三字段 `not-applicable`、`source=endpoint:<path>`、不伪造 patientRef、不新增第五码）与红线（令牌原文/长度/`Authorization` 任何场景不得出现）；
- 约定：`MEDMUSE_PROFILE_ACCESS_LOG` 矩阵行补注「患者维度不适用端点写 `not-applicable`」；适用范围由「三个端点」改为五个端点；5 分钟清单新增第 6 条（看 `/source` 与 `/transport`）。

`scripts/ci/healthProfileRunbookPolicy.ts` 新增 `OPS_ENDPOINT_TRIAGE_SECTION` / `OPS_ENDPOINT_TRIAGE_ITEMS` / `parseNumberedItems()` / `checkOpsEndpointTriageText()`，并**并入总棘轮 `checkRunbookText`**（删节、缺项、私增第 6 项、重复项都失败）。
测试 `tests/unit/healthProfileRunbook.test.ts` **+7 例**（25 pass）：节与 5 项逐字相等、13 个 reason 码全在表内、审计口径与红线齐备、四条反证（删节 → 红 / 删「禁止外发」项 → 红 / 私增第 6 项 → 红 / 重复项 → 红）。

## C3 切换演练纳入 CI 硬门禁（含真实失败反证）

- `.github/workflows/ci.yml` 在 `unit-test` 作业内新增真实 step（位于契约文档 `--check` 之后、`bun run test:unit` 之前）：
  `- name: 数据源切换演练（loopback mock，6 项 PASS 表，任一项 FAIL 即失败)` / `run: bun run scripts/ci/healthProfileSwitchDrill.ts`；
  **无 `continue-on-error`、无 `if:`、无 `|| true`**；
- `scripts/ci/ciWorkflowPolicy.ts` 的 `GATE_STEPS` 登记为 **第 5 条**（`run` 行整行相等，`mustPrecede=['bun run test:unit']`），复用同一份唯一性/位置/禁跳过/依赖链/`needs` 规则；
- 结构棘轮测试 `tests/unit/authzBypassCiStep.test.ts` 更新到 5 条并新增 2 条反证（删演练 step → 红；加 `continue-on-error` → 红；夹带 `|| true` → run 行不再整行相等 → 唯一性 + 存在性双红）。旁路扫描侧已实测输出 **「CI 结构棘轮：PASS（前置门禁 step 5 条）」**。

**真实失败反证（不是声称，是跑出来的）**：

| 步骤 | 操作 | 实测结果 |
| --- | --- | --- |
| 1 基线 | 原样跑 `bun run scripts/ci/healthProfileSwitchDrill.ts` | 6 项全 PASS，`hosts=127.0.0.1 externalRequests=0 restored=memory → PASS`，**exit=0** |
| 2 破坏 | 把第 3 项断言 `driftedLimits.timeoutMs === 3000` 改成 `=== 3001`（`git diff --stat` 显示 `1 file changed, 1 insertion(+), 1 deletion(-)`） | 第 3 项 FAIL，表尾 `→ FAIL`，**exit=1** |
| 3 还原 | 改回 `=== 3000` | `git diff --stat` **空**（内容与 `04d5164c` 逐字一致），重跑 6 项全 PASS，**exit=0** |

## C4 门禁实跑（全部当轮实测，非声称）

| 门禁 | 结果 |
| --- | --- |
| 根 tsc（`node node_modules/typescript/bin/tsc --noEmit`） | **exit=0** |
| web tsc（`web` 目录同命令） | **exit=0** |
| lint 棘轮（`scripts/ci/eslint-gate.mjs`） | 基线 1291 error / 511 文件，当前 **1291 / 511 持平，零新增债** |
| 根单测（`scripts/ci/run-unit-tests.mjs`） | **files=2253/2253 tests=17809 pass=17809 fail=0 skip=0 todo=0，277.8s**（较 r53 的 17791 增 18 例：profileAccessLog +6、healthProfileHttp +5、runbook +7） |
| golden | p0 4/4、p1 4/4、p2 2/2，`结论 PASS，exit=0` |
| pytest（`services-python` venv） | **46 passed**，exit=0 |
| Java 聚合（`services-java`，JDK17） | 15 模块 **BUILD SUCCESS**，exit=0 |
| monolith release17 双编译 | `clean compile -Dmaven.compiler.release=17` **BUILD SUCCESS**；`test-compile` **BUILD SUCCESS** |
| 真实 PG（`jl_s10_it` @ 127.0.0.1:5433） | `pg_isready` accepting；**anchor-a 42 / anchor-b 6 / anchor-cd 45 / anchor-e 4 全 exit=0**；**profile-a 连跑 3 次全 exit=0**（12.10s / 10.69s / 10.34s，每次 4 tests） |
| 前端定向（单独跑） | `AnchorReviewBoard.test.tsx` **27 passed，238.93s** |
| 前端定向（画像） | `ProfileReadHealthCard` + `HealthProfilePanel` + `healthProfile.loadError` + `PatientProfileEntry` + `ProfileSourceTransportCard` **5 文件 41 passed**（33 + 新增 8），50.37s |
| 三语言旁路扫描 | `authz-bypass-scan` **PASS**（java 内联违规 0、门禁调用点 5/5；python 内联违规 0；画像门禁 3/3；CI 结构棘轮 PASS 5 条） |
| runbook 双向棘轮 | 25 pass（含 S35-C2 新增 7 例与四条反证） |
| 标签字面量扫描 | **扫描 4577 个后端文件：标签字面量 0、版本拼接 0、派生出口已引用，PASS** |
| 契约文档 `--check` | **PASS，177 行与代码同源** |
| 错误码矩阵 `--check` | **PASS（16 + 3 行）** |
| 切换演练 | 6 项 PASS 表，`hosts=127.0.0.1 externalRequests=0`，**exit=0**（另含上文失败反证 exit=1/exit=0 闭环） |
| CI 结构棘轮 | 5 条 gate step 唯一、位置正确、无跳过、依赖链完整（单测覆盖 + 旁路扫描输出） |
| perf `--assert` | **PASS**（frozen p50=0.055ms / p95=0.941ms，synthetic p50=1.546ms / p95=5.049ms，与基线 3× 内） |

**未执行（如实标注，不得写成通过）**：`java-monolith-it` 与 monolith `mvn -B test` —— 本机仅 JDK17、JDK21 未装，仍属外部阻塞；本轮只做 release17 的 `clean compile` + `test-compile`。

## 变更清单

| 类别 | 文件 |
| --- | --- |
| 前端新增 | `web/src/components/healthProfile/ProfileSourceTransportCard.tsx`、`web/src/components/healthProfile/__tests__/ProfileSourceTransportCard.test.tsx` |
| 前端改动 | `web/src/api/healthProfile.ts`（S35-C1 类型 + 两个加载入口）、`web/src/pages/patient-profile/index.tsx`（同一次 effect 加载 + 卡片上屏） |
| 后端改动 | `src/bff/agents/profileAccessLog.ts`（非患者维度事件）、`src/bff/routes/healthProfile.ts`（两端点审计接入 + `/source` try/catch） |
| CI | `.github/workflows/ci.yml`（演练 step）、`scripts/ci/ciWorkflowPolicy.ts`（GATE_STEPS 第 5 条）、`scripts/ci/healthProfileRunbookPolicy.ts`（运维端点处置节棘轮） |
| 文档 | `docs/ops/health-profile-runbook.md`（新节 + 13 行 reason 码表 + 矩阵补注 + 适用范围 + 清单第 6 条） |
| 测试 | `tests/unit/profileAccessLog.test.ts`、`tests/unit/healthProfileHttp.test.ts`、`tests/unit/healthProfileRunbook.test.ts`、`tests/unit/authzBypassCiStep.test.ts` |

## 遗留与待拍板（未代为决定）

- 数据源接入方式（FHIR 网关 vs 直连只读库）；FHIR 网关选型；`MEDMUSE_FHIR_MAPPING` 切 enforce 时点；`risk` 二次授权生效口径；标签版本治理归属；`birthDate` 是否直出；标签 slug 分隔符统一 `-`/`_`；「患者详情页→画像页」入口参数来源；
- JDK21 安装（解锁 monolith `mvn -B test` 与 `java-monolith-it`）；审计链 seq1647 备份授权（现仍零写 `audit.*`）；Bun 升级；GitCode token 轮换；pagefile 迁 D 盘；`pgcrypto.dll`（58P01）；`.env` 的 `DATABASE_URL` 是否改 `jl_s10_it`；漂移 DDL（256/339/349/350/369）A/B/C 选型；`MultiTenantService` 立项；4 条 Lombok `callSuper` 警告；`authz-bypass-scan` 的 `.ts` 命名偏差；web TS6 试点 D1–D6；`role_permissions` 全量镜像语义；medical-qc 契约与权限口径；限流选项 B；`formatMoney` 抽共享；Switch 文案 UX；Linux 平台性能基线是否重采。
- 观测遗留：`security/detect-possible-timing-attacks` 警告（token 长度比较）仍为 warning，本轮未改动该比较逻辑、也未放宽任何阈值；`?? _s10_it_setup.sql` 与本轮 `_gate_unit_r54.log` 为本地临时件，不入库。
