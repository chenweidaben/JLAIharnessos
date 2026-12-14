# r59 / S40 巡检简报 · 读路由可选窗口参数 / 证据码有界分桶 / 值班卡只读联动 / 门禁交付

- 轮次：r59（S40 四块 C1–C4）
- 时间：2026-12-14 15:59 CST（北京时间）
- 仓库：`D:\jianlan-repos\JLAIharnessos`，分支 `consult-agent-m86`
- 起点 HEAD：`e83e8532a749a91ab7b97cbf2111e9945744b924`（r58 收口，代码笔 + 简报笔）
- 本笔链：`112dcf40d8b28fd5b7a3ce3adcdb8048742daa24`（C1/C2/C3 代码 + 用例）→ 契约 §13 原因码表拆分笔 → 本简报笔

## C1 路由级 `asOf` / `lookbackDays` 可选接入（默认行为零变化）

新增 `src/bff/agents/healthProfileReadQuery.ts`：

- `PROFILE_READ_QUERY_PARAMS=['asOf','lookbackDays']`；未知查询参数一律忽略（不因此 400）。
- 7 个 400 原因码 + 固定文案（**不回显入参原文**）：`ASOF_DUPLICATE` / `ASOF_INVALID` / `ASOF_IN_FUTURE` /
  `LOOKBACK_DAYS_DUPLICATE` / `LOOKBACK_DAYS_NOT_INTEGER` / `LOOKBACK_DAYS_OUT_OF_RANGE` / `LOOKBACK_DAYS_WITHOUT_ASOF`。
- `resolveProfileReadQuery(query, now)`：带时区 ISO 正则、`^\d+$` 整数字面量、重复即 400、`asOf` 归一化为 UTC ISO、
  区间 1..3650、`asOf` 与当前时刻为闭区间（等于现在允许）。
- `buildProfileReadQueryContract()` 供 `/contract` 追加段使用。

路由 `src/bff/routes/healthProfile.ts`：

- 校验**前置于触碰数据源**：非法参数时数据源读次数为 0（loopback 计数源 `reads` 反证）。
- 两参数皆不给：响应键恰为 `[source,realDataSourceConnected,contract,read,snapshot]`，**不新增任何键**，快照与
  `tests/fixtures/health-profile-r43-baseline.json` 逐字相等（仅 `asOf` 替换）。
- 仅 `lookbackDays !== null` 时走 `buildProfileWithLookback`，并在末尾条件展开 `lookback` 段
  （`enabled/asOf/lookbackDays/windowStart/adjusted/totalEntries/retainedEntries/droppedFuture/droppedOlder/retainedUndated`，
  `totalEntries = retained + droppedFuture + droppedOlder`）。
- `/contract` 改为 `{...buildProfileContractEnvelope(), readQuery: buildProfileReadQueryContract()}`：**信封本体仍 9 键**
  （`PROFILE_CONTRACT_ENVELOPE_KEYS` 未动，§8 冻结句文本不漂移，契约文档前 177 行哈希不变），`readQuery` 末位追加。

HTTP 级用例（`tests/unit/healthProfileReadQueryWindow.test.ts`，11 例全绿）：

| # | 场景 | 断言要点 |
| --- | --- | --- |
| ① | 默认路径 | 键恰 5 个、无 `lookback` 字样、快照与 r43 基线逐字相等 |
| ② | `asOf=2026-12-13T10:00:00Z` + `lookbackDays=30` | diagnoses/medications 清空、labs 3 条、followups 1 条、redaction 不变、`lookback` 七项自洽 |
| ③ | `p-future`（含 2026-12-20 检验） | `totalEntries=9 / droppedFuture=1 / droppedOlder=2 / retained=6`，9.9 不入 labs |
| ④ | 未来 `asOf` | 400 `[ASOF_IN_FUTURE]`、`reads=0`、`/metrics` 仍 `available=false` |
| ⑤ | `lookbackDays=0` | 400 `OUT_OF_RANGE`、零请求 |
| ⑥ | `3651` | 400（不静默回落） |
| ⑦ | `1.5` | 400 `NOT_INTEGER` |
| ⑧ | 只给 `lookbackDays` | 400 `WITHOUT_ASOF` |
| ⑨ | `asOf` 重复 | 400 `DUPLICATE` |
| ⑩ | 日期-only `asOf=2026-12-13` | 400 `ASOF_INVALID`，消息不回显原文 |
| ⑪ | `/contract` | 前 9 键 = 信封键序常量、第 10 键 `readQuery` 且字段逐字 |

纯函数用例 `tests/unit/healthProfileReadQuery.test.ts`（20 例）：归一化（+08:00 → UTC、毫秒、边界 1/3650、
等于当前时刻）、未知参数忽略、14 组非法入参逐一对应原因码、固定文案不回显入参、契约面与码表同源。

> 实测发现（不改 S39 冻结语义）：`RICH_BUNDLE` 的 Appointment 只带 `start`，`entryEventTime` 不解析 `start`，
> 30 天窗口下随访只会进 `retainedUndated`。为不改动 S39 语义，未改 `entryEventTime`，改用 `p-future` 夹具
> 端到端证明 `droppedFuture`（用例③）。

## C2 证据码有界分桶 + 落点书面定案

新增 `src/bff/agents/healthProfileEvidenceBuckets.ts`：

- `PROFILE_EVIDENCE_BUCKET_MAX_KEYS=32`（**含 `OTHER` 占的一席**，真实码键至多 31）；`PROFILE_EVIDENCE_BUCKET_OTHER='OTHER'`。
- 可入桶码全集 35 个 = 31 issue-type + 2 verdict + 2 分页拒绝码（`PAGINATION_MULTIPLE_NEXT` / `PAGINATION_BUNDLE_MULTIPLE_NEXT`）；
  全集 > 上限，故 `OTHER` 归并是可达路径而非摆设。
- `recordProfileEvidenceBucket`：未登记码**不原样入库**，直接计 `OTHER`（自由文本/未来上游码不外传）；超上限新键并入 `OTHER`；
  已存在键达上限后仍可累加（上限只挡新键）。
- `getProfileEvidenceBucketReport()`：零样本返回 **null**（不返回 `{}`、不补 0），过滤 0 计数，返回 `{codes,keyCount,otherCount}`。
- **落点决策 = 追加 `/transport` 第 9 键 `evidenceBuckets`**（理由写入模块头注释与契约文档 §14）：证据码本就是传输层属性；
  另开端点需再注册静态路由于 `:patientRef` 之前并复刻 `patient_profile:read` 权限面，收益为负；§10 冻结的是既有键的类型与顺序，
  末尾追加单键不动任何既有键。

`healthProfileFhirTransportMetrics.ts`：`FhirTransportReport` 增加 `evidenceBuckets`；`FHIR_TRANSPORT_REPORT_KEYS` 8→9
（双向 Record 守卫同步）；`recordFhirTransportOperationOutcome` 内同时入桶；`resetFhirTransportMetrics` 一并清零；`withBreaker` 的 `Omit` 扩为 6 键。

`healthProfileSourcePort.ts`：`read()` 分页裁决处 try/catch 记 `recordPaginationEvidenceBucket(error)`（仅
`isHealthProfileSourceError && code==='PROFILE_READ_QUERY'` 且消息命中两个分页多 next 标记时）；纯函数 `resolveNextPageUrl` 仍无副作用。

根因修复（本轮真实踩坑）：`gen-health-profile-contract-doc.ts` 首次运行报
`ReferenceError: Cannot access 'FHIR_HTTP_MAX_BODY_BYTES' before initialization` —— 导入环
`healthProfileFhirTransport → …Metrics → …EvidenceBuckets → healthProfileOperationOutcome → healthProfileFhirTransport`，
operationOutcome 在模块顶层读该常量。修法：`parseOperationOutcome` 改默认参数 `maxBytes = FHIR_HTTP_MAX_BODY_BYTES`（调用期求值），
分桶模块改函数式 `profileEvidenceBucketCodes()` / `profileEvidencePaginationCodes()` + 懒构建白名单，模块求值期不读兄弟模块常量。

分桶用例（`tests/unit/healthProfileEvidenceBuckets.test.ts`，10 例）：空桶 null 且前 8 键逐字不变 / 同码累加 / 单值与桶同源 /
未登记码含 `TOKEN-SECRET-abc123` 只计 OTHER 且序列化不含原文 / 空白入参忽略 / 35 码触发 32 键上限（前 31 保留、`otherCount=4`）/
达上限后旧键仍累加 / reset 一并清零 / OTHER 不在白名单。

端到端入桶证据（非构造入参）：`tests/unit/healthProfilePaginationLinkHeader.test.ts` ③⑥ 追加 loopback 全栈断言，
两例分页拒绝后 `/transport.evidenceBuckets.codes` 分别为 `{PAGINATION_MULTIPLE_NEXT:1}`、`{PAGINATION_BUNDLE_MULTIPLE_NEXT:1}`（18 例全绿）。

## C3 前端值班卡证据码只读联动（不出假值）

`web/src/api/healthProfile.ts`：`ProfileEvidenceBucketView`、报告第 9 键、`PatientProfileResponse.lookback?`、
`ProfileLookbackStats`、`PatientProfileReadQuery`、`getPatientProfile` 第三参、`ProfileContractEnvelope.readQuery?`。

`web/src/components/healthProfile/ProfileSourceTransportCard.tsx`：新增 `EvidenceSegment` 与 `visibleEvidenceEntries()`
（过滤非正/非有限计数；`lastOperationOutcomeCode` 为 null 且桶空 → 整段 `return null`；`window=null` 早退分支不渲染证据段；
组件只格式化不重算）；口径文案改为「熔断累计两项与证据码仅在真实发生后追加展示…不用 0 占位」。

组件用例新增 6 例（`ProfileSourceTransportCard.test.tsx` 17 例全绿）：有值逐码原样（`forbidden 2 次` 等，且不出现合计假值）/
空桶整段不渲染且无「0 次」/ 桶存在但计数全 0 被过滤 / `window=null` 两种原因下证据段完全不出 / 只有单码无分桶 / 敏感字面断言
（文本不含 `TOKEN`、`Bearer`、`Authorization`、`diagnostic`）。

## 门禁实跑结果（r59，逐条实测）

| # | 门禁 | 结果 | 实测数字 |
| --- | --- | --- | --- |
| 1 | 根 tsc | PASS | exit=0，0 error |
| 2 | web tsc | PASS | exit=0，0 error |
| 3 | eslint-gate | PASS（零劣化） | 当前 1291 error / 511 文件 = 基线 1291 / 511 |
| 4 | 根单测全量 | PASS | files=2265/2265 tests=17966 pass=17966 fail=0 耗时 267.2s |
| 5 | 契约文档 `--check` | PASS | 366 行，与代码同源；前 177 行 SHA256=`256ffe67c32f20a659b00de699a52230dba440bfec2bbdbfad2661d4f3723701`（未变） |
| 6 | 错误码矩阵 `--check` | PASS | 16 + 3 行 |
| 7 | authz-bypass-scan | PASS | java 内联违规 0、门禁调用点 5/5；python 0/0；画像门禁 3/3 |
| 8 | label-literal-scan | PASS | 扫描 4583 个后端文件，标签字面量 0、版本拼接 0 |
| 9 | golden | PASS | `[golden-gate] 结论 PASS，exit=0` |
| 10 | build bench `--assert` | PASS | frozen p50=0.04ms / p95=0.153ms；synthetic p50=1.699ms / p95=4.466ms（3× 阈值内） |
| 11 | concurrency bench `--assert` | PASS（CI=1） | 仅 schema/平台/不变量断言，on-c1..c8 结构断言通过 |
| 12 | switch-drill | PASS | 6/6，hosts=127.0.0.1、externalRequests=0、回滚后 kind=memory |
| 13 | pytest | PASS | 46 passed, 1 warning |
| 14 | Java 聚合 | PASS | `mvn -B compile -DskipTests` 15 模块 BUILD SUCCESS（35.9s） |
| 15 | monolith | PASS | `clean compile` BUILD SUCCESS（1:51）；`test-compile` BUILD SUCCESS（53.4s） |
| 16 | PG 集成 anchor-a | PASS | 42 例 / 8 文件 / 0 fail |
| 17 | PG 集成 anchor-b | PASS | 6 例 / 0 fail |
| 18 | PG 集成 anchor-cd | PASS | 45 例 / 5 文件 / 0 fail |
| 19 | PG 集成 anchor-e | PASS | 4 例 / 0 fail |
| 20 | PG 集成 profile-a（连跑 3 次） | PASS | 3×4 例全绿（33 expect 每次） |
| 21 | web 定向四套 | PASS | 4 files / 43 tests |
| 22 | AnchorReviewBoard（单独跑） | PASS | 27 tests（194s） |

### PG 集群（如实记录）

开跑前 `pg_isready` 为 `no response`（r58 后停库）；按 runbook 拉起
`pg_ctl start -D C:\postgres\data2 -l C:\postgres\data2\startup-r59.log -w`，崩溃恢复完成后 `accepting connections`，
随后批次全部通过。集成库 `jl_s10_it`；院内主库 `jlmedaios` 零读写、零建表、零 `audit.*` 写入。
`startup-r59.log` 中一条 `role "lenovo" does not exist` 为运维侧 `psql` 登录角色提示，与集成批次无关（批次全程走 `postgres@127.0.0.1:5433/jl_s10_it`）。

## 未跑项（如实标注，不得记为通过）

- `java-monolith-it`：JDK21 未安装，未执行。
- monolith `mvn -B test`（真实测试执行）：同上，仅做到 `test-compile`。
- 未做任何真实出网请求；未触碰 GitHub/GitCode 之外的系统；未向院内发通知。

## 开关默认与冻结面（未改动）

`HEALTH_PROFILE_SOURCE=memory`、`MEDMUSE_FHIR_MAPPING=off`、`MEDMUSE_PROFILE_ACCESS_LOG=off`、`PROFILE_READ_BREAKER=off`、
并发默认 2、FHIR `configured=false`；12 键快照 / 9 键信封 / `profile-a` golden / 契约文档前 177 行哈希 / §10 既有结构 均未变。
证据桶为**进程内内存态**：重启清零、不持久化、不写 `audit.*`。

## 提交与三端 SHA

| 端 | SHA（`git rev-parse HEAD` / `git ls-remote`） |
| --- | --- |
| 本地 HEAD（代码笔） | `112dcf40d8b28fd5b7a3ce3adcdb8048742daa24` |
| origin（gitcode） | 推送 `e83e8532..112dcf40`（fast-forward） |
| mirror（github） | 推送 `e83e8532..112dcf40`（fast-forward） |

简报笔推送后，三端 SHA 以最终 `rev-parse` + `ls-remote` 实测值为准（见交付消息）。

## 待用户拍板（不代劳）

1. `lookbackDays` 灰度取值与是否改路由默认行为（本轮默认完全不启用）。
2. `/transport` 第 9 键证据桶是否上值班页常显（本轮仅类型 + 有值才展示，未改默认渲染开关）。
3. 分页多 next 是否改「取首个」策略（当前一律拒绝并 500）。
4. 熔断阈值/冷却取值与开启时点；`PROFILE_READ_MAX_CONCURRENCY` 灰度取值。
5. 数据源接入方式（FHIR 网关 vs 直连只读库）与网关选型；`MEDMUSE_FHIR_MAPPING` / `MEDMUSE_PROFILE_ACCESS_LOG` 开启时点。
6. JDK21 安装（解除 `java-monolith-it` 与 monolith `mvn test` 阻塞）。
7. 其余历史未决项（审计链 seq1647 备份授权、Bun 升级、GitCode token 轮换、pagefile 迁 D 盘、`pgcrypto.dll`、漂移 DDL 选型等）不变。
