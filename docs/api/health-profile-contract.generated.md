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

