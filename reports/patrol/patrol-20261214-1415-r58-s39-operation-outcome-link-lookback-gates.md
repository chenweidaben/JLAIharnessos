# r58 / S39 巡检简报 · OperationOutcome 证据解析 / Link 头分页 / asOf 回溯窗口 / 门禁交付

- 时间：2026-12-14 14:15（UTC+8）
- 仓库：`D:\jianlan-repos\JLAIharnessos`（分支 `consult-agent-m86`）
- 起点提交：`bd86b23ff02b798acdca64e6e64a04d2c65d2f62`（r57 简报）
- 代码提交：`8a3f88ea00e772965ea6d4c22654f7f5daadf8ef`
- 三端核对（`git rev-parse HEAD` + `git ls-remote` 逐字）：local = origin = mirror = `8a3f88ea00e772965ea6d4c22654f7f5daadf8ef`（MATCH）

## C1 FHIR `OperationOutcome` 结构化安全解析（只作证据，不改权威映射）

- 新增纯函数 `parseOperationOutcome(bodyText)`（`src/bff/agents/healthProfileOperationOutcome.ts`）：
  - 体积沿用传输层 8MiB 判据；只允许 JSON 且 `resourceType=OperationOutcome`；
  - 只取 `issue[0].code`（FHIR issue-type 白名单 31 值）与 `severity`（fatal/error/warning/information）；
    其余 issue 只做**白名单成员判断**（计数 `unknownIssueCodes`），未知 code 原文不外传；
  - 未知 code → `UNKNOWN_ISSUE_CODE`；非 JSON / 超限 / 无 issue → `UNPARSEABLE`；
  - **绝不**读取/返回 `diagnostic` / `details.text` / `expression`。
- `/transport` 末尾追加第 8 键 `lastOperationOutcomeCode`（无失败体为 null）；既有 7 键顺序、`window` 10 键、
  三态语义不变；`lastErrorCode` 语义不变（错误码仍由 `FHIR_HTTP_STATUS_TO_CODE` 唯一决定）。
- 端口层 4xx/5xx 分支在抛错前记录证据码（唯一入口 `recordFhirTransportOperationOutcome`），
  错误消息与既往完全一致（只含 URL 与 Retry-After，不含任何请求体内容）。
- 契约文档生成器同步第 8 键说明与 §10 计数口径；`docs/api/health-profile-contract.generated.md` 重生成
  **309 → 314 行**，`--check` PASS；前 177 行哈希仍 `256ffe67c32f20a659b00de699a52230dba440bfec2bbdbfad2661d4f3723701`。
- 泄漏反证（`tests/unit/healthProfileOperationOutcomeLeak.test.ts`，5 例全过，loopback 全栈）：
  1. 4xx 敌意 `diagnostic` 植入 `TOKEN-SECRET-abc123` / 患者姓名 / `patientRef` / 血型 → 接口响应体、
     `/transport`、`/source`、console 日志、错误消息**均不出现任何标记**；证据码 `invalid`；
  2. 错误体非 JSON → 不崩溃，`UNPARSEABLE`，权威映射仍 404→QUERY；
  3. 错误体真实 >8MiB → 传输层先拦（`[TRUNCATED]`），证据码保持 null（不编造结论）；
  4. 未知 issue code → `UNKNOWN_ISSUE_CODE`，未知 code 原文不出现在任何出口；
  5. 错误体写 `not-found` 但 HTTP 404 仍映射 QUERY（证据与错误码解耦的反证）。

## C2 分页 `Link` 头（RFC 5988）

- `FhirHttpResponse` 追加可选 `linkHeader`（既有测试桩无需改造）；新增 `parseHttpLinkHeaderNext`
  （顶层逗号切分，`<...>` 与引号内不切；`rel` 多 token；相对地址以当前页为基；畸形头 `malformed=true`）。
- 端口层 `resolveNextPageUrl` 裁决优先级：`bundle.link[rel=next]` 优先（恰好 1 个即采用）→ bundle 多 next 拒
  `[PAGINATION_BUNDLE_MULTIPLE_NEXT]` → 无 bundle next 回落 Link 头（1 个采用、多 next 拒 `[PAGINATION_MULTIPLE_NEXT]`）
  → 畸形头视作单页；同源校验、循环检测、`FHIR_HTTP_MAX_PAGINATION_HOPS=3` 语义全部不变。
- `tests/unit/healthProfilePaginationLinkHeader.test.ts` 8 例全过（6 例 loopback + 2 例纯函数）：
  仅 Link 头 3 页跑通（第 1 页绝对 URL、第 2 页相对 URL；requests=3 / hops=2）；bundle 与头并存取 bundle（page=9 零请求）；
  双 next 拒；畸形头单页；跨源拒（外部 origin 零请求）；bundle 双 next 拒；头解析多 token/引号内逗号；裁决优先级。

## C3 `asOf` 回溯窗口纯函数

- 新增 `src/bff/agents/healthProfileLookback.ts`：`filterBundleByLookback(bundle,{asOf,lookbackDays})` +
  组合器 `buildProfileWithLookback`（过滤发生在 `buildHealthProfile` **之前**，构建零改动）。
- 未给 `lookbackDays`（undefined/null）= **完全不启用**：返回同一对象引用，快照 `JSON.stringify`
  与 `buildHealthProfile` 逐字相等（`tests/unit/healthProfileLookback.test.ts` ①，8 例全过）；
  合法 `1..3650`，越界/非整数/非数字 → 回落默认 365 并记 `adjusted=true`；
  晚于 `asOf` → `droppedFuture`，早于窗口起点 → `droppedOlder`，无时间戳 → 保留计 `retainedUndated`；
  计数显式返回且自洽（`totalEntries = retainedEntries + droppedFuture + droppedOlder`）；六维与 `redaction` 不变形；
  `asOf` 非法直接 `TypeError`（与 `buildHealthProfile` 同口径）。
- runbook 新增「## 集成测试库前置检查（S39-C3）」节（4 项：`pg_isready` 判就绪 / 停止态先
  `pg_ctl start -D C:\postgres\data2` / 只对 `jl_s10_it` 跑集成 / 环境阻塞不得写成通过），
  `checkRunbookText` 并入该节双向校验（缺节/缺项/私自增项/重复项/证据字面缺失均红），
  `tests/unit/healthProfileRunbook.test.ts` 新增 6 例（含 4 个反证）全过。

## 门禁实跑结果（r58）

| 门禁 | 命令要点 | 结果 |
| --- | --- | --- |
| 根 tsc | `node node_modules/typescript/bin/tsc --noEmit` | 0 error |
| web tsc | `web` 目录同命令 | 0 error |
| lint 棘轮 | `scripts/ci/eslint-gate.mjs` | 1291 error / 511 文件（与基线**相等**，新文件零错误） |
| 根单测 | `scripts/ci/run-unit-tests.mjs` | files=**2262/2262** tests=**17925 pass** fail=0（213.6s；较 r57 +3 文件 / +27 例） |
| golden | `eval:golden --assert` 口径 | p0 4/4 p1 4/4 p2 2/2，结论 PASS exit=0 |
| 契约文档 | `gen-health-profile-contract-doc.ts --check` | PASS（314 行，与代码同源） |
| 前 177 行指纹 | PowerShell UTF-8 + SHA256 | `256ffe67c32f20a659b00de699a52230dba440bfec2bbdbfad2661d4f3723701`（不变） |
| 错误码矩阵 | `healthProfileErrorCodeMatrix.ts --check` | PASS（16 + 3 行） |
| 旁路扫描 | `authz-bypass-scan.ts` | PASS（画像门禁 3/3、helper 78/78、java 0/5/5、python 0） |
| 标签扫描 | `healthProfileLabelLiteralScan.ts` | PASS（4581 文件；较 r57 +2 = 两个新模块） |
| build bench | `healthProfileBuildBench.ts --assert` | PASS（frozen p50 0.033/p95 0.153ms；synthetic p50 1.215/p95 2.491ms，基线 s31-v1，倍数 3×） |
| 并发 bench | `healthProfileConcurrencyBench.ts --assert` | PASS（on-c1..c8 吞吐 62.28→263.66/s；`CI=1` 形态同跑 PASS，跳过计时仅留不变量） |
| 切换演练 | `healthProfileSwitchDrill.ts` | 6 项 PASS，`hosts=127.0.0.1 externalRequests=0 restored=memory` |
| pytest | `services-python -m pytest tests/ -q` | 46 passed |
| Java 聚合 | `mvn -B compile -DskipTests` | 15 模块 BUILD SUCCESS（37.1s） |
| monolith | `clean compile` + `test-compile`（release=17） | 均 BUILD SUCCESS（1:36 / 0:44） |
| PG 集成 | `run-integration-tests.ts --batch=…` | anchor-a 42×3、anchor-b 6、anchor-cd 45、anchor-e 4、profile-a 4×3，**全 exit=0** |
| 前端 画像四套 | `vitest run`（4 files） | 4 files / 37 passed（42.87s） |
| 前端 AnchorReviewBoard | 单独跑 | 27 passed（216.24s） |

### PG 集群就绪（按新 runbook 节执行，如实记录）

- 开跑前实测：`pg_isready -h 127.0.0.1 -p 5433` → `no response`（exit=2），**停止态**；
  按新节 `pg_ctl start -D C:\postgres\data2 -l C:\postgres\data2\startup-r58.log -w` 拉起，
  启动期间经历一次崩溃恢复 checkpoint（日志见 `C:\postgres\data2\startup-r58.log`）；
  之后 `pg_isready` → `accepting connections`（exit=0），PG 批次全 exit=0。
- 只写/读测试库 `jl_s10_it`；院内主库 `jlmedaios` 零读写、未建表、未写 `audit.*`。

## 未跑项（如实标注，不得记为通过）

- `java-monolith-it` 与 monolith `mvn -B test`：**未跑**（本机仅有 JDK 17，缺 JDK 21），与历轮口径一致。
- 任何真实出网请求：**零**（全部 loopback；演练 `externalRequests=0`）。

## 开关默认与冻结面（未改动）

- `HEALTH_PROFILE_SOURCE=memory`、`MEDMUSE_FHIR_MAPPING=off`、`MEDMUSE_PROFILE_ACCESS_LOG=off`、
  `PROFILE_READ_BREAKER=off`、并发默认 2、FHIR 网关 `configured=false` 未装配 —— 全部保持默认。
- 既有 12 键快照 / 9 键信封 / `profile-a` golden 一字未动；`/transport` 仅末尾追加第 8 键。
- 本轮为**追加提交**（无 `--amend`、无强推），代码与简报分两笔。

## 待用户拍板（不代劳）

- `lookbackDays` 灰度取值、是否改路由默认行为（本轮只交付纯函数 + 组合器，默认完全不启用）。
- 数据源接入方式（FHIR 网关 vs 直连只读库）、FHIR 网关选型、多 next 的实际处置策略（现为稳定原因码拒绝）。
- `OperationOutcome` 证据码是否需要在值班页面上屏（本轮只入 `/transport`，未改前端渲染口径）。
- 其余历史未决项（JDK21 安装、审计链 seq1647 备份授权、Bun 升级、GitCode token 轮换等）不变。

## 下一轮建议（S40 候选，待确认）

1. 证据码与前端值班卡联动（只读展示，仍不渲染「0 次」假值）；
2. `asOf`/`lookbackDays` 的路由级可选参数接入（需先定灰度与默认口径）；
3. 分页/错误体两类证据的指标化（按原因码分桶，仍不持久化、不写 `audit.*`）。
