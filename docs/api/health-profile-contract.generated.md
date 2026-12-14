# 健康画像契约（自动生成片段）

> 本文件由 `scripts/ci/gen-health-profile-contract-doc.ts` 从代码常量生成，**禁止手改**。
> 重新生成：`bun run docs:health-profile-contract`；校验：`bun run docs:health-profile-contract --check`。
> 漂移由 `tests/unit/healthProfileContractDoc.test.ts` 逐字棘轮拦截（代码改了不重生成即失败）。

契约版本：`v1` · 标签 registry 版本：`v1`

## 1. 快照顶层键（12 个，顺序即契约）

| # | 键 | 口径 |
| --- | --- | --- |
| 1 | `version` | 契约版本（= PROFILE_CONTRACT_VERSION） |
| 2 | `patientRef` | 患者引用（非直接标识符；直接标识符在 redaction 中剥离） |
| 3 | `asOf` | 快照口径时点（ISO-8601 UTC） |
| 4 | `demographics` | 人口学维度（birthDate / gender / ageYears，ageYears 由服务端算） |
| 5 | `diagnoses` | 诊断维度条目数组 |
| 6 | `medications` | 用药维度条目数组 |
| 7 | `labs` | 检验维度条目数组（含 conflict 冲突标记） |
| 8 | `followups` | 随访维度条目数组 |
| 9 | `risk` | 风险分层（level / score / basis） |
| 10 | `missing` | 缺失项数组（结构与 code 见下文原因码字典） |
| 11 | `completeness` | 六维完整性（present / partial / absent） |
| 12 | `redaction` | 脱敏段（strippedFields） |

新增/删除顶层键必须同步：`assertSnapshotMatchesContract()`、`tests/fixtures/health-profile-r43-baseline.json`、前端 `ProfileContractEnvelope` 与本文件（重生成）。

## 2. 契约信封键（9 个，顺序即契约）

| # | 键 | 说明 |
| --- | --- | --- |
| 1 | `contractVersion` | 契约版本 |
| 2 | `snapshotKeys` | 快照 12 顶层键（顺序即契约） |
| 3 | `dimensions` | 六维维度名清单 |
| 4 | `dimensionFields` | 六维字段集 |
| 5 | `missingFields` | missing 项结构字段 |
| 6 | `missingCodes` | 缺失原因码字典 |
| 7 | `redactionFields` | 脱敏段结构字段 |
| 8 | `mappingMode` | FHIR 映射生效模式（off / enforce，默认 off） |
| 9 | `labelRegistryVersion` | 标签 registry 版本（当前 v1） |

信封键只增不改：快照顶层键不受信封扩展影响，r43 冻结基线逐字成立。

## 3. 六维字段集

| 维度 | 字段 |
| --- | --- |
| `demographics` | `birthDate`、`gender`、`ageYears` |
| `diagnoses` | `code`、`system`、`display`、`onsetDate`、`clinicalStatus` |
| `medications` | `code`、`system`、`display`、`status`、`authoredOn` |
| `labs` | `code`、`display`、`value`、`unit`、`effectiveAt`、`conflict` |
| `followups` | `plannedAt`、`status`、`kind` |
| `risk` | `level`、`score`、`basis` |

缺失原因码（4）：

| 原因码 | 含义 |
| --- | --- |
| `NO_ENTRIES` | 该维度无任何条目（空集，不等于缺失字段） |
| `UNSUPPORTED_RESOURCE` | FHIR 资源类型暂不支持映射 |
| `CONFLICTING_VALUES` | 同字段多来源取值冲突，保留冲突标记不合并 |
| `INVALID_FIELD` | 字段取值不满足契约类型/枚举，拒绝入快照 |

missing 项结构字段：`dimension`、`code`、`detail`
脱敏段结构字段：`strippedFields`
完整性取值：`present`、`partial`、`absent`

## 4. 读隔离原因码字典

| 原因码 | 触发条件 | HTTP | 业务码 |
| --- | --- | --- | --- |
| `TIMEOUT` | 读取超过 PROFILE_READ_TIMEOUT_MS | 503 | `SERVICE_NOT_READY` |
| `CONNECTION` | 连接被拒/中断/套接字关闭 | 503 | `SERVICE_NOT_READY` |
| `QUERY` | SQL/查询执行异常（语法、类型、权限） | 500 | `INTERNAL_ERROR` |
| `TRUNCATED` | 返回行数超过 maxRows 上限（拒绝返回截断结果） | 500 | `INTERNAL_ERROR` |
| `CLOSE` | 连接关闭过程异常（close 抛错，仍保证幂等） | 503 | `SERVICE_NOT_READY` |
| `SOURCE_CLOSED` | 数据源已关闭（超时/异常后的后续读取快速失败） | 503 | `SERVICE_NOT_READY` |

默认上限：`PROFILE_READ_TIMEOUT_MS=3000`、`PROFILE_READ_MAX_ROWS=500`；取值非法（空串 / 0 / 负数 / 小数 / 非数字）一律回落默认，超限一律 `TRUNCATED` 而非静默截断。

超时硬上限：`PROFILE_READ_TIMEOUT_MS` 超过 `30000`（ms）按非法取值处理回落默认——任何实现都不得把单次画像读取拖到 30s 以上。

## 5. 标签 v1 registry（9 键）

| 键 | 维度 | 展示名 | 状态 | 敏感 | 二次授权 | 派生字段 | 口径摘要 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `demographics:sex:v1` | `demographics` | 性别 | `defined` | 否 | 否 | `gender` | 直接取 birthDate 对应的 gender 枚举值，不推断、不改写。 |
| `diagnoses:chronic_condition:v1` | `diagnoses` | 慢性病诊断 | `defined` | 否 | 否 | `code`、`clinicalStatus` | clinicalStatus 为 active / recurrence 的诊断纳入；慢病人群清单与阈值待数据源接入后细化。 |
| `medications:active_medication:v1` | `medications` | 在用药品 | `defined` | 否 | 否 | `code`、`status` | status = active 的用药条目；状态枚举归一待后续版本。 |
| `labs:abnormal_lab:v1` | `labs` | 异常检验 | `reserved` | 否 | 否 | `code`、`value`、`unit` | 结构已登记；异常阈值与参考区间口径待数据源接入后细化。 |
| `followups:upcoming:v1` | `followups` | 即将到来随访 | `defined` | 否 | 否 | `plannedAt`、`status` | status 为 booked / pending 且 plannedAt 不早于 asOf 的条目；状态枚举归一待后续版本。 |
| `risk:high_risk:v1` | `risk` | 高危分层 | `reserved` | 是 | 是（仅标记，不参与鉴权） | `level` | level ∈ {high}（medium 不并入高危）；敏感维度，读取授权口径待拍板。 |
| `diagnoses:acute_condition:v1` | `diagnoses` | 急性发作诊断 | `reserved` | 否 | 否 | `code`、`onsetDate`、`clinicalStatus` | 结构已登记；急性判定口径待定义。 |
| `labs:trend_worsening:v1` | `labs` | 检验趋势恶化 | `reserved` | 否 | 否 | `code`、`value`、`unit`、`effectiveAt` | 依赖跨日期纵向数据，本版不实现；结构预登记。 |
| `followups:overdue:v1` | `followups` | 逾期随访 | `reserved` | 否 | 否 | `plannedAt`、`status` | 结构已登记；逾期阈值口径待定义。 |
以上 9 行由服务端 registry 派生出口 `buildProfileLabelRegistryExport()` 生成（按维度 demographics=1 / diagnoses=2 / medications=1 / labs=2 / followups=2 / risk=1；按状态 defined=4 / reserved=5 / deprecated=0）——新增标签只要登记进 registry，本表与所有服务端标签输出自动跟上，不存在第二份硬编码清单。

标签迁移失败码（3）：

| 失败码 | 语义 |
| --- | --- |
| `UNKNOWN_LABEL` | 未登记标签：整批失败，拒绝而非静默丢弃 |
| `NEWER_VERSION` | v2+ 标签：不得用旧口径解释新标签 |
| `MALFORMED_LABEL` | 结构不合法（空串 / 非 dimension:slug[:version] / slug 字符非法） |

## 6. 标签 slug 分隔符口径

实现**同时接受** `-` 与 `_`：迁移解析正则 `^[a-z0-9_-]+$` 对两种分隔符都放行（语法层）。
registry canonical 一律用 `_`（如 `chronic_condition` / `active_medication` / `abnormal_lab` / `high_risk`）；
命中判定按登记键逐字比对，因此当前**未登记 `-` 变体**，`diagnoses:chronic-condition` 通过语法校验后仍判 `UNKNOWN_LABEL`。
统一口径（是否收敛为单一分隔符）**待拍板**，本版不减低接受面、不改写已登记键。

## 7. 读路径可观测契约（`GET /api/v1/patient-profile/metrics`）

report 顶层键（3 个，顺序即契约）：

| # | 键 | 说明 |
| --- | --- | --- |
| 1 | `available` | 是否有可信样本；false 时 window=null，调用方必须降级展示 |
| 2 | `reason` | 不可用原因（当前仅 no-reads-yet） |
| 3 | `window` | 近窗聚合；available=false 时为 null（不返回假零） |

window 键（8 个，顺序即契约；近窗容量 50 次读）：

| # | 键 | 说明 |
| --- | --- | --- |
| 1 | `windowSize` | 近窗容量（按读次数滚动） |
| 2 | `reads` | 窗口内读次数（≤ windowSize） |
| 3 | `successes` | 成功读次数 |
| 4 | `failures` | 失败读次数（reads - successes） |
| 5 | `byReason` | 六类失败原因码逐一计数（键恒含 6 项，真实 0 不等于缺数） |
| 6 | `successRate` | successes / reads；reads=0 时为 null，不编造百分比 |
| 7 | `lastReadAt` | 最近一次读取值时刻 |
| 8 | `lastOutcome` | 最近一次读的结局（OK 或六类原因码之一） |

读结局字典（7 个：OK + 六类失败原因码）：

| 结局 | 含义 |
| --- | --- |
| `OK` | 读取成功（返回快照） |
| `TIMEOUT` | 超时失败 |
| `CONNECTION` | 连接失败 |
| `QUERY` | 查询失败 |
| `TRUNCATED` | 超限失败（拒绝返回截断结果） |
| `CLOSE` | 关闭异常失败 |
| `SOURCE_CLOSED` | 数据源已关闭后快速失败 |

无样本时 `available=false` + `reason='no-reads-yet'` + `window=null`，端点仍 200 但不返回假零；`successRate` 在 reads=0 时为 null。

## 8. 单次读取运行解剖面（`PatientProfileResponse.read`，3 键）

`GET /api/v1/patient-profile/{patientRef}` 的响应体 `read` 段由服务端计算后下发（前端零重算）；键顺序即契约：

| # | 键 | 说明 |
| --- | --- | --- |
| 1 | `rows` | 本次读取中单条查询返回的最大行数（服务端实测行数） |
| 2 | `maxRows` | 本次读取生效的行数上限（PROFILE_READ_MAX_ROWS 或默认值） |
| 3 | `nearLimit` | rows ≥ maxRows × 接近阈值时为 true（阈值固定 0.8，服务端整数比较判定，前端不重算） |

接近上限阈值：`PROFILE_NEAR_LIMIT_RATIO=0.8`（判定为整数比较 `rows*10 >= maxRows*8`，无浮点误差；`maxRows<=0` 时恒 false）。上限与超时默认值：`PROFILE_READ_MAX_ROWS=500`、`PROFILE_READ_TIMEOUT_MS=3000`（非法取值一律回落默认；超时另有硬上限 `30000`ms，超过同样回落默认）。

`read` 段**不含** `truncated` 布尔：超限一律以 `TRUNCATED` 失败码表达（HTTP 500、不返回任何快照），因此不存在「截断但标记为完整」的数据形态；`read` 段为 `null` 时表示数据源无行概念（内存源），前端不得推断接近上限。

读结局字典（7 个：OK + 六类失败原因码；与上文 §4/§7 同一份常量）：

| 结局 | 含义 |
| --- | --- |
| `OK` | 读取成功（返回快照） |
| `TIMEOUT` | 超时失败 |
| `CONNECTION` | 连接失败 |
| `QUERY` | 查询失败 |
| `TRUNCATED` | 超限失败（拒绝返回截断结果） |
| `CLOSE` | 关闭异常失败 |
| `SOURCE_CLOSED` | 数据源已关闭后快速失败 |

本节为运行解剖面增补，**不改变**快照顶层键（仍 12 键）与信封键（仍 9 键）：`read` 段与 `snapshot` **同级**（同在响应信封 `data` 内），不侵入快照本体，属运行期附带面，r43 冻结基线逐字成立。

## 9. 数据源 descriptor 端点（`GET /api/v1/patient-profile/source`，S36-C3 追加）

本节为**追加章节**：上方 §1–§8 一字未改，前 177 行的逐字指纹由 `tests/unit/healthProfileContractDoc.test.ts` 以 SHA-256 冻结（改一字即失败）。

响应键（12 个，顺序即响应键序）：

| # | 键 | 口径 |
| --- | --- | --- |
| 1 | `kind` | 数据源类别（memory / test-db-readonly / fhir-gateway / unknown） |
| 2 | `transport` | 传输方式（none / pg-readonly / http-fhir） |
| 3 | `authMode` | 鉴权方式（none / bearer-token） |
| 4 | `configured` | 配置是否可用（false 时 read 必失败，装配期 fail-closed） |
| 5 | `servingReads` | 是否正在接真实读流量（fhir-gateway 仅真实装配后为 true） |
| 6 | `timeoutMs` | 单次读取超时（生效值，落在 (0, 硬上限] 内） |
| 7 | `maxRows` | 单条查询行数上限（生效值） |
| 8 | `limitsEnforced` | 该源是否真的应用 PROFILE_READ_* 护栏（memory 零 IO 不落护栏） |
| 9 | `writePolicy` | 只读承诺（恒 read-only） |
| 10 | `baseOrigin` | 基址只回 protocol//host:port（去 userinfo / 路径 / 查询串 / 片段） |
| 11 | `tokenPresent` | 令牌「有没有」布尔（绝不回显内容与长度） |
| 12 | `reasonCode` | 配置不可用时的稳定机器码（码表见下） |

脱敏与口径红线：

- `baseOrigin` 只回 `protocol//host:port`：userinfo、路径、查询串、片段一律丢弃，**绝不成为凭据出口**；
- `tokenPresent` 只报「有没有」，不报长度、不报内容、不报前缀；
- `servingReads` 如实标注：`memory` / `test-db-readonly` 恒 `true`；`fhir-gateway` 仅在端口真实装配成功后为 `true`（配置合法但未装配仍为 `false`）；
- `reasonCode` 只回机器码，不回任何配置原文；配置不可用时 `configured=false` 且 `baseOrigin=null`。

reasonCode 码表（13 个，与 runbook 值班处置节同口径）：

| 机器码 | 含义 / 处置 |
| --- | --- |
| `TEST_DATABASE_URL_MISSING` | 只读库源缺 TEST_DATABASE_URL（不回落到 .env 的 DATABASE_URL） |
| `FORBIDDEN_DATABASE` | 连接串指向院内主库或其他禁用库（只允许 jl_s10_it） |
| `INVALID_CONNECTION_STRING` | 连接串不可解析 / host 非 loopback / 与 .env 逐字相同 |
| `SOURCE_NOT_CONFIGURED` | 网关未配置（网关装配期 fail-closed，零请求） |
| `base-url-missing` | FHIR_GATEWAY_BASE_URL 缺失或空白 |
| `base-url-unparsable` | 基址无法解析为 URL |
| `base-url-scheme-not-https-or-loopback` | 协议既非 https，也不是 loopback 的 http |
| `base-url-has-userinfo` | 基址带 user:pass@（凭据不进基址） |
| `base-url-has-query` | 基址带查询串（令牌/参数不得写进基址） |
| `base-url-has-fragment` | 基址带片段 |
| `base-url-has-double-slash` | 归一后路径仍含 //（拼接会出现双斜杠） |
| `token-missing` | FHIR_GATEWAY_TOKEN 缺失或空白 |
| `token-too-short-min-16` | 令牌长度 < 16（只判长度，不判内容、不落明文） |

三态与补零口径：该端点恒定 200（鉴权与权限码在同栈内先判），`configured=false` 不等于 HTTP 失败；任何字段都不以「0 / 空串」冒充真实值。

## 10. 传输层可观测端点（`GET /api/v1/patient-profile/transport`，S36-C3 追加）

report 顶层键（9 个，顺序即契约）：

| # | 键 | 说明 |
| --- | --- | --- |
| 1 | `available` | 是否有可信的传输样本；false 时 window=null |
| 2 | `reason` | 不可用原因（transport-not-assembled / no-transport-samples；可用时为 null） |
| 3 | `window` | 近窗传输计数；不可用时为 null（绝不补零） |
| 4 | `breakerOpen` | 读路径熔断是否打开（含半开探测期）；与 window 三态**解耦**，无样本时也可读 |
| 5 | `breakerOpenedAt` | 熔断打开时刻（ISO-8601）；未打开/已闭合/未启用为 null |
| 6 | `breakerOpenCount` | S38-C2 追加：熔断累计打开次数（closed→open、half-open→open 各 +1；off 时恒 0，进程重启清零） |
| 7 | `breakerHalfOpenSuccess` | S38-C2 追加：半开探测成功并闭合的累计次数（off 时恒 0；与 breakerOpenCount 分开计数，不互相推算） |
| 8 | `lastOperationOutcomeCode` | S39-C1 追加：最近一次失败响应里 OperationOutcome 的结构化证据——只取 FHIR issue-type 白名单 code（如 `not-found`），读不懂/未知 code 记 `UNPARSEABLE`/`UNKNOWN_ISSUE_CODE`；**绝不**取 `diagnostic`/`details.text`/`expression` 原文；无失败体为 null；**不改 `lastErrorCode`**（错误码仍由 `FHIR_HTTP_STATUS_TO_CODE` 唯一决定） |
| 9 | `evidenceBuckets` | S40-C2 追加：证据码有界分桶（`{ codes, keyCount, otherCount }`）——只含**真实观测过**的码（OperationOutcome 证据码 + 分页拒绝的两个稳定码），键数上限 32、超出并入 `OTHER`；**无任何样本时为 null**（不返回 `{}`、不补零）；进程内存态、重启清零 |

window 键（10 个，顺序即契约）：

| # | 键 | 说明 |
| --- | --- | --- |
| 1 | `requests` | 实际发出的 HTTP 请求数（含分页后续页） |
| 2 | `hops` | 分页后续页数（hopIndex>0；与 requests 各记各的，不互相推算） |
| 3 | `status429` | 上游限流响应数 |
| 4 | `status5xx` | 上游 5xx 响应数 |
| 5 | `timeouts` | AbortController 超时数 |
| 6 | `redirectRejected` | 3xx 被判错的次数（禁重定向） |
| 7 | `bodyTooLarge` | 声明或流式累计超过 8MiB 上限的次数 |
| 8 | `responseBytes` | 成功响应体累计字节 |
| 9 | `lastErrorCode` | 最近一次失败的后端错误码（无失败为 null） |
| 10 | `lastRequestAt` | 最近一次请求时刻（ISO-8601；无请求为 null） |

三态语义（**绝不补零**）：

1) 传输层未装配（默认 `memory`，或 FHIR 配置非法）→ `available=false` + `reason=transport-not-assembled` + `window=null`；
2) 已装配但还没发过请求 → `available=false` + `reason=no-transport-samples` + `window=null`；
3) 有样本 → `available=true` + `reason=null` + 真实计数（0 是实测 0，不是占位）。

计数口径（全部来自传输层真实路径，不接受调用方自报；不记录 URL / 主机 / 令牌 / 请求头）：

- `requests` 与 `hops` **各记各的**：单页请求 `requests+1 / hops+0`；翻页请求每页 `requests+1`、后续页另计 `hops+1`，两者不互相推算；
- `status429` / `status5xx` / `timeouts` / `redirectRejected` / `bodyTooLarge` 分别对应上游限流、5xx、超时、重定向判错、响应体超限，互不合并；
- `lastErrorCode` 只回后端错误码，不回原始异常文本；`lastRequestAt` 无请求时为 `null`；
- 并发闸拒绝（`[BUSY]`）**不计入**任何传输计数：请求根本没发出，`requests` 不得被 busy 污染。
- `breakerOpenCount` / `breakerHalfOpenSuccess` 与 `window` 三态**解耦**：它们是进程内累计值（off 时恒 0，这是实测 0），
  无样本时同样可读；进程重启归零，不持久化、不写 `audit.*`。
- `lastOperationOutcomeCode` 是**补充证据**而非错误码：同一个响应里 `lastErrorCode` 仍由 HTTP 状态映射唯一决定；
  体积判据与传输层同源（8MiB 上限），只允许 JSON 且 `resourceType=OperationOutcome`；只取 `issue[].code`（白名单）与
  `severity`，非白名单值一律不外传原文（未知 → `UNKNOWN_ISSUE_CODE`，非 JSON/超限/无 issue → `UNPARSEABLE`）；
  进程重启归零、不持久化、不写 `audit.*`。
- `evidenceBuckets`（S40-C2 追加）是同一批观测的**分布**视图：只含真实观测过的码（`OperationOutcome` 证据码 +
  分页拒绝的 `PAGINATION_MULTIPLE_NEXT` / `PAGINATION_BUNDLE_MULTIPLE_NEXT`），键数上限 32、超出并入 `OTHER`；
  **无样本时为 null**（不返回 `{}`、不补零），与 `lastOperationOutcomeCode` 单值互不推算。

## 11. 读路径有界并发闸（S36-C1，追加）

参数（钳制沿用既有范式：越界按非法值回落默认，不放大上限）：

| 参数 | 值 | 口径 |
| --- | --- | --- |
| `PROFILE_READ_MAX_CONCURRENCY` | 默认 `2` | 只接受 1..硬上限的整数；0 / 负数 / 小数 / 非数字 / 越界一律回落默认 |
| 并发硬上限 | `8` | 任何配置都不得超过；超过同样回落默认（不夹到上限） |
| 等待队列容量 | `0` | 固定常量，不随请求数增长；0 = 不做排队，达到上限立即快失败 |

三条不变量（`tests/unit/healthProfileReadConcurrency.test.ts` 逐条断言）：

1) **槽位必归还**：成功 / 异常 / 超时三条路径都走 `finally` 归还；连续 20 次超时后仍能正常读，`active` 归零、无幽灵计数；
2) **有界背压**：队列上限是固定常量，队列长度不随请求数增长；达到上限立即拒绝，不做无界排队；
3) **计数解耦**：闸只在自己的快照里记 `active / peakActive / queued / rejected / completed`，**不写**传输层计数，**不写**读指标。

拒绝语义：固定原因码 `BUSY`，HTTP 503 + 业务码 `SERVICE_NOT_READY`（响应文案带 `[BUSY]` 标记）。该拒绝是**独立错误类型**（`ProfileReadBusyError`），不并入上文 §4 的六类读取原因码：被闸拒的请求根本没走到数据源，因此 `byReason` 六类计数（§7）不会被 busy 污染。

## 12. 读路径熔断（S37-C2，追加；默认 off）

本节同样为**追加章节**：§1–§11 一字未改；`/transport` 的 report 键在 §10 表末尾**只追加** `breakerOpen` / `breakerOpenedAt` 两键，既有 3 键与 window 10 键口径不变。

| 参数 | 值 | 口径 |
| --- | --- | --- |
| `PROFILE_READ_BREAKER` | 默认 `off` | 逐字 `on` 才启用；其余取值（含拼写错误 / 空串）一律 off，off 时每次读行为与接入前逐字一致 |
| `PROFILE_READ_BREAKER_FAILURES` | 默认 `3` | 连续可用性失败阈值；只接受 1..`20` 的整数，越界回落默认（不放大） |
| `PROFILE_READ_BREAKER_COOLDOWN_MS` | 默认 `60000`（60s） | 冷却期；只接受 1..`3600000` 的整数毫秒，越界回落默认（不放大） |

状态机与三条不变量（时钟可注入，单测逐条断言）：

1) **默认 off，零行为变化**：未启用时熔断器只是直通壳，`/transport` 的 `breakerOpen` 恒 `false`、`breakerOpenedAt` 恒 `null`；
2) **只计可用性失败**：`PROFILE_READ_TIMEOUT` / `PROFILE_READ_CONNECTION` / `PROFILE_READ_CLOSE` / `PROFILE_READ_SOURCE_CLOSED` 累加连续失败；`PROFILE_READ_QUERY` / `PROFILE_READ_LIMIT_EXCEEDED`（读到了但结果不合规）既不累加也不清零——数据问题不得伪装成网关故障；
3) **打开即零请求**：连续失败达阈值 → 打开；冷却期内 `tryAcquire()` 一律拒绝、数据源与传输层零调用；
4) **半开恰好 1 次**：冷却结束放行**一个**探测（`probesInFlight` 恒 ≤ 1，其余请求立即拒绝、不排队）；探测成功即闭合、失败重新打开并重新计时；
5) **内存态、重启清零**：不持久化、不写库、不写 `audit.*`（与既有告警出口熔断语义一致）。

拒绝语义：固定原因码 `BREAKER_OPEN`，HTTP 503 + 业务码 `SERVICE_NOT_READY`（响应文案带 `[BREAKER_OPEN]` 标记）；独立错误类型 `ProfileReadBreakerOpenError`，**不并入** §4 六类读取原因码，`byReason`（§7）零污染、读指标不计次。

装配顺序：熔断在**外层**、并发闸在内层——熔断打开时连闸都不进（槽位不虚占）；真正放行的读才占用槽位。

## 13. 读路由可选查询参数（`GET /api/v1/patient-profile/{patientRef}`，S40-C1 追加）

本节为**追加章节**：§1–§11 与 §12 一字未改，信封本体仍为 9 键（`buildProfileContractEnvelope()` 未动），
`asOf` / `lookbackDays` 的契约面以 `/contract` 响应的**追加段** `readQuery` 下发（信封键序不受影响）。

| 参数 | 口径 | 不给时的行为 |
| --- | --- | --- |
| `asOf` | 带时区的 ISO-8601 时刻（`YYYY-MM-DDTHH:mm:ss[.sss](Z|±HH:MM)`）；**不得晚于当前时刻**；归一化为 UTC 后作为快照口径 | 快照 `asOf` 仍取请求时刻（与接入前逐字一致） |
| `lookbackDays` | 十进制整数 `1..3650`；<br>必须与 `asOf` 同时给出；窗口 = `asOf - lookbackDays × 86400s` | **完全不启用**回溯：不新增任何响应段、不引入任何默认窗口 |

查询参数名清单（2 个）：`asOf`、`lookbackDays`；其它未知查询参数一律忽略（不因此 400）。

400 原因码字典（7 个，与 `badRequestReasons` 同源；HTTP 400 + 业务码 `BAD_REQUEST`）：

| 原因码 | 响应文案（`PROFILE_READ_QUERY_BAD_REQUEST_TEXT`，每码固定、不回显入参原文） | 口径补充 |
| --- | --- | --- |
| `ASOF_DUPLICATE` | asOf 只允许出现一次（重复参数无法在多个值之间裁决） | asOf 重复出现（不在多个值之间裁决） |
| `ASOF_INVALID` | asOf 必须是带时区的 ISO-8601 时刻，例如 2026-12-13T10:00:00Z 或 2026-12-13T18:00:00+08:00 | asOf 不是带时区的 ISO-8601 时刻（日期-only / 无时区 / 空格分隔一律拒绝） |
| `ASOF_IN_FUTURE` | asOf 不得晚于当前时刻（回溯快照不允许穿越到未来） | asOf 晚于当前时刻（回溯快照不允许穿越到未来） |
| `LOOKBACK_DAYS_DUPLICATE` | lookbackDays 只允许出现一次 | lookbackDays 重复出现 |
| `LOOKBACK_DAYS_NOT_INTEGER` | lookbackDays 必须是十进制整数（不接受小数、指数、正负号或空值） | lookbackDays 不是十进制整数（小数 / 指数 / 正负号 / 空值一律拒绝） |
| `LOOKBACK_DAYS_OUT_OF_RANGE` | lookbackDays 必须落在 1..3650（路由层不静默回落，回落只存在于纯函数层） | lookbackDays 不在 1..3650（路由层不静默回落，回落只存在于纯函数层） |
| `LOOKBACK_DAYS_WITHOUT_ASOF` | lookbackDays 必须与 asOf 同时提供（窗口基准时点不得由服务端时钟顶替） | lookbackDays 未与 asOf 同时给出（窗口基准时点不得由服务端时钟顶替） |

三条硬口径：

1) **默认零变化**：两参数都不给时走原路径，响应体不新增任何键（`lookback` 段只在窗口开启时出现），r43 冻结快照逐字相等；
2) **非法入参零请求**：校验发生在**触碰数据源之前**，400 时数据源读次数为 0（loopback 请求计数可反证）；
3) **降级不静默**：路由层对越界/非整数一律 400；「回落默认 365 并记 `adjusted`」只保留在纯函数层（`healthProfileLookback.ts`），两者不混用。

窗口段的计数口径（**不让前端重算**）：窗口开启时响应体追加 `lookback` 段，含
`enabled/asOf/lookbackDays/windowStart/adjusted/totalEntries/retainedEntries/droppedFuture/droppedOlder/retainedUndated`；
`totalEntries = retainedEntries + droppedFuture + droppedOlder`，无时间戳的条目保留并计 `retainedUndated`（不因缺时间丢数据）。

## 14. 证据码有界分桶（`/transport.evidenceBuckets`，S40-C2 追加）

落点决策（书面固定）：**追加 `/transport` 第 9 键**，不开独立端点。理由：证据码本就是传输层属性；另开端点需再注册静态路由于
`:patientRef` 之前并复刻 `patient_profile:read` 权限面，收益为负；§10 冻结的是「既有键的类型与顺序」，末尾追加单键不动任何既有键。

| 项 | 口径 |
| --- | --- |
| 桶键上限 | `32`（**含 `OTHER` 占的一席**：真实码键至多 31 个，按首次观测顺序保留，其余并入 `OTHER`） |
| 未登记码 | 不在码表内的任意字符串**不原样入库**，直接计入 `OTHER` |
| 零样本 | `evidenceBuckets=null`（不返回 `{}`、不补任何 0） |
| 清零时机 | 进程重启 / `resetFhirTransportMetrics()`（与熔断计数同一时机） |

可入桶码全集（35 个 = OperationOutcome 证据码 + 分页拒绝码 2 个）；因全集大于上限 32，`OTHER` 归并是可达路径而非摆设。

