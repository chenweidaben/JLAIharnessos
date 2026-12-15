# 健康画像域顶层设计文档（Health Profile Domain）

> **红线声明：本文档只做顶层设计与纯函数最小切片契约定义。本阶段不写代码入库、不建表、不连库、不落库、不写任何业务库、不写 `audit.*`，不写院内主库 `jlmedaios`；画像切片以纯函数形式存在，无 IO、无时钟依赖。**
>
> **边界声明：健康画像域只产出「患者维度的只读派生视图」，不做队列处置，不反向回写既有质控 / 证据缺口域；本文档不含任何已接入真实数据源的表述，凡涉及真实数据源、权限门禁、二次授权的内容均为后续路线与待拍板项。**
>
> **契约对齐声明：本文档第 3 / 5 / 9 / 10 章契约口径与最小切片实现 `src/bff/agents/healthProfile.ts` 及其单测 `tests/unit/healthProfile.test.ts` 逐条对齐；字段名、原因码枚举、快照结构不得漂移。**

## 1. 元信息

| 项 | 值 |
| --- | --- |
| 仓库根目录 | `D:\jianlan-repos\JLAIharnessos` |
| 分支 | `consult-agent-m86` |
| HEAD | `c80922b4d1cea496eb98390650f64a573d79b28c` |
| 取数时间 | 2026-12-13 13:06（UTC+8），文档撰写时刻 |
| 所属产品 | 健澜AI原生医院操作系统OS（健澜科技） |
| 文档性质 | 域顶层设计（Design），非实现报告、非验收报告 |
| 数据源状态 | **尚未接入真实数据源**：不连库、不落库、不写院内主库 `jlmedaios`；输入仅为调用方显式传入的内存对象（FHIR Bundle 等价结构） |
| 切片实现 | `src/bff/agents/healthProfile.ts`（纯函数最小切片）；单测 `tests/unit/healthProfile.test.ts` |
| 门禁状态 | 本次未跑 tsc / lint / 单测 / 集成测试；未 `git add` / `commit` / `push` |
| 关联既有出口 | Java `RolePolicy` / `RoleGate`；Python `role_policy`；BFF `src/bff/authz.ts`；静态棘轮 `scripts/ci/authz-bypass-scan.ts` |

## 2. 域定位与边界（任务点 1）

### 2.1 域定位

健康画像平台是「健澜AI原生医院操作系统OS」临床数据主线之一，职责是把分散在临床记录中的患者信息，按统一口径派生为**患者维度的只读派生视图**，供后续临床辅助、随访跟进、风险提示等上层能力消费。本域在数据链路中的位置如下：

| 链路环节 | 归属 | 与画像域的关系 |
| --- | --- | --- |
| 原始临床记录采集 / 院内业务库 | 既有业务系统与院内主库 `jlmedaios` | 画像域只读潜在来源，本阶段不接入 |
| 质控 / 证据缺口复核队列、事件、缺口指标、告警台账 | 既有 anchor / medmuse 域 | 画像域不回写、不处置；其输出可作为后续消费对象 |
| 患者维度派生视图（六维画像） | **健康画像域（本文档范围）** | 纯派生、只读、可脱敏 |
| 上层临床辅助 / 随访 / 风险提示 | 后续业务模块 | 消费画像快照，不反向修改画像口径 |

### 2.2 职责边界：本域做什么 / 不做什么

| 类别 | 条目 | 口径 |
| --- | --- | --- |
| **做** | 六维派生视图组装 | 按人口学 / 诊断 / 用药 / 检验 / 随访 / 风险分层六维，从输入对象派生结构化快照 |
| **做** | 缺失与冲突判定 | 对无记录、不支持资源、字段非法、多来源互斥四类情形产出结构化原因码 |
| **做** | 脱敏派生 | 直接标识符在出域前剥离，仅保留声明的派生值 |
| **做** | 标签口径定义 | 定义标签命名规范、默认版本 `v1` 与版本演进规则 |
| **做** | 契约固化 | 定义最小切片函数签名、快照结构、缺失项结构与行为口径 |
| **不做** | 队列处置 / 复核流转 | 不维护待办队列、不改变任何记录状态、不产生处置动作 |
| **不做** | 业务库写入 | 不建表、不 insert / update / delete，不写院内主库 `jlmedaios`，不写任何业务库 |
| **不做** | 审计链写入 | 不写 `audit.*`；访问留痕仅走后续业务日志口径（见第 7.5 节） |
| **不做** | 模型写回 / 训练样本落库 | 不把画像结果回写为模型特征库，不落缓存快照表 |
| **不做** | 跨患者聚合统计 | 画像粒度为单一患者；不输出全院 / 科室聚合指标（那是运营分析域职责） |

### 2.3 与既有质控 / 证据缺口域（anchor / medmuse）的边界

| 对比项 | anchor / medmuse 域 | 健康画像域 |
| --- | --- | --- |
| 核心对象 | 复核队列、复核事件、缺口指标、告警台账 | 患者维度派生视图 |
| 数据方向 | 面向质控闭环，产生处置记录与状态流转 | 只读派生，不产生处置记录 |
| 写入面 | 队列 / 事件 / 台账表（其自身域内） | **零写入**：不写业务库、不写 `audit.*` |
| 粒度 | 任务 / 证据缺口 / 告警 | 单患者 |
| 交互规则 | 画像域可在后续阶段只读消费其输出；**anchor / medmuse 的状态与台账不由画像域改动** | 两域之间不设反向回写通道 |

### 2.4 与既有持久化患者画像实体的边界

仓库 Java 侧存在既有持久化患者画像实体 `patient_profile`（`PatientProfile`，表 `patient_profile`，含 `demographics_json / diagnoses_json / medications_json / lab_trends_json / allergies_json / risk_score` 等列），属既有持久化产物。本设计与该实体的切分口径如下：

| 对比项 | 既有持久化实体 `patient_profile` | 本设计健康画像域 |
| --- | --- | --- |
| 形态 | 库表实体 + 仓储 / 服务 / 控制器 | 内存纯函数切片 + 派生快照契约 |
| 生命周期 | 由既有服务按其既有口径落库维护 | 本阶段不落库；快照仅随函数返回值存在 |
| 写入关系 | 既有服务负责其自身表的读写 | 本域**不写** `patient_profile` 表 / 实体，不回写其 JSON 列 |
| 字段口径 | 既有列（含过敏史、检验趋势等） | 本版六维字段以第 3 章为准 |
| 衔接方式 | 后续若需把派生快照沉淀到既有实体，须经单独方案与审批；不在本阶段范围 | 不预设回写通道 |

### 2.5 上下游依赖关系

| 方向 | 对象 | 本阶段状态 | 说明 |
| --- | --- | --- | --- |
| 上游（数据来源） | FHIR R4 Bundle（内存传入） | 本阶段唯一输入形态 | 后续只读数据源接入后，由读取层把资源归一为 Bundle 等价结构 |
| 上游（潜在） | 既有业务库 / 数据中台 / FHIR 网关 | 未接入 | 接入方式与选型见第 11 章未决项 |
| 下游（消费方） | 临床辅助、随访跟进、风险提示等后续模块 | 未对接 | 消费快照只读结果，不反向修改口径 |
| 旁路（可消费） | anchor / medmuse 质控输出 | 未对接 | 只读消费，不回写 |

### 2.6 本阶段交付范围与现状声明

| 项 | 现状口径 |
| --- | --- |
| 本阶段交付 | 顶层设计文档 + 纯函数最小切片（实现 `src/bff/agents/healthProfile.ts`，契约见第 9 章） |
| 数据源 | **尚未接入真实数据源**：不连库、不落库、不写院内主库 `jlmedaios`；切片输入为调用方内存传入的 Bundle 等价对象 |
| 落库形态 | 快照仅在内存中由函数返回；不持久化、不建表、不缓存到库表 |
| 后续阶段 | 只读数据源接入、契约固化、权限门禁接入，分别见第 10 章路线与第 11 章未决项 |

## 3. 画像维度模型（六维）（任务点 2）

### 3.1 通用口径

- 六维固定为：`demographics`（人口学）、`diagnoses`（诊断）、`medications`（用药）、`labs`（检验）、`followups`（随访）、`risk`（风险分层）。
- 每维条目字段、来源资源、缺失判定、冲突判定分别在 3.2–3.7 给出；维度级完整性判定统一口径见 3.8。
- **冲突总则**：同一维度内多个来源对同一事实给出互斥结论时，**不得静默选取其一**；对应字段 / 条目置 `null` 或打冲突标记，并在 `missing[]` 中追加 `CONFLICTING_VALUES` 原因码，`detail` 记录冲突来源标识与脱敏后的摘要。
- **缺失总则**：资源类别 0 条记录记 `NO_ENTRIES`；资源类型或编码系统不被识别记 `UNSUPPORTED_RESOURCE`；字段存在但格式 / 值非法记 `INVALID_FIELD`。
- 所有日期字段统一 ISO 口径；时间精度与时区换算规则在契约固化阶段细化（见 11.5 R-2）。

### 3.2 demographics（人口学）

| 字段 | 类型 | 口径说明 | 来源 FHIR 资源 |
| --- | --- | --- | --- |
| `birthDate` | string | 出生日期，`yyyy-MM-dd` 原始精度；由 `birthDate` 与 `options.asOf` 计算整年年龄 | Patient.birthDate |
| `gender` | `male \| female \| other \| unknown` | 出生性别；未识别取值归一为 `unknown` | Patient.gender |
| `ageYears` | number | 整年年龄（UTC 口径）：生日前一天仍算上一岁，生日当天进位；未来日期 / 非法日期计算结果为 `null` | Patient.birthDate + `asOf` |

| 判定项 | 口径 |
| --- | --- |
| 缺失判定 | 输入中无 Patient 资源 → 整维 `absent`，记 `NO_ENTRIES`；`birthDate` 缺失或不可解析 → `demographics = null`，记 `INVALID_FIELD`；`gender` 缺失时归一为 `unknown` |
| 冲突判定 | 出现多个 Patient 资源，`birthDate` 或 `gender` 取值互斥无法归一 → `demographics = null`，记 `CONFLICTING_VALUES`，`completeness = partial`，`detail` 列出 Patient 数量与取值种数 |
| 非法值 | `birthDate` 不可解析、晚于 `asOf`、年份越界 → `ageYears = null`，记 `INVALID_FIELD`；不抛未捕获异常 |

### 3.3 diagnoses（诊断）

| 字段 | 类型 | 口径说明 | 来源 FHIR 资源 |
| --- | --- | --- | --- |
| `code` | string | 诊断编码（取首个可用 coding） | Condition.code |
| `system` | string \| null | 命中编码系统标识；缺失为 `null` | Condition.code.coding.system |
| `display` | string \| null | 编码展示名；无展示名则回退 concept.text；仍无则 `null` | Condition.code.coding.display |
| `onsetDate` | string \| null | 起病日期；取 `onsetDateTime`，缺失回退 `recordedDate` | Condition.onsetDateTime / recordedDate |
| `clinicalStatus` | string \| null | 临床状态编码（取 clinicalStatus.coding.code） | Condition.clinicalStatus |

| 判定项 | 口径 |
| --- | --- |
| 缺失判定 | 无 Condition 资源 → 整维 `absent`，记 `NO_ENTRIES`；单条无任何可用编码 → 该条目不进入集合，累计为 `UNSUPPORTED_RESOURCE` |
| 冲突判定 | 本版切片不对诊断条目做跨来源状态合并；状态互斥在后续口径迭代中定义（见 11.5 R-3） |
| 非法值 | 编码为空 → 条目不进入集合；日期不可解析 → `onsetDate = null`，不丢弃整条记录 |

### 3.4 medications（用药）

| 字段 | 类型 | 口径说明 | 来源 FHIR 资源 |
| --- | --- | --- | --- |
| `code` | string | 药品编码（取首个可用 coding） | medicationCodeableConcept.coding |
| `system` | string \| null | 命中编码系统；缺失为 `null` | 同上 |
| `display` | string \| null | 药品名称展示 | medicationCodeableConcept.text |
| `status` | string \| null | 用药状态原值；枚举归一在后续版本细化 | MedicationStatement.status / MedicationRequest.status |
| `authoredOn` | string \| null | 用药时间；取 `effectiveDateTime`，缺失回退 `authoredOn` | MedicationStatement.effectiveDateTime / MedicationRequest.authoredOn |

| 判定项 | 口径 |
| --- | --- |
| 缺失判定 | 两类用药资源均为 0 条 → 整维 `absent`，记 `NO_ENTRIES`；单条无药品编码 → 不进入集合，累计为 `UNSUPPORTED_RESOURCE` |
| 冲突判定 | 本版切片对 Statement 与 Request 不做跨来源状态合并；互斥终态仲裁规则待细化（见 11.5 R-3） |
| 非法值 | 编码为空 → 条目不进入集合；时间不可解析 → `authoredOn = null` |

### 3.5 labs（检验）

| 字段 | 类型 | 口径说明 | 来源 FHIR 资源 |
| --- | --- | --- | --- |
| `code` | string | 检验项编码（取首个可用 coding，优先 LOINC） | Observation.code.coding |
| `display` | string \| null | 检验项展示名 | Observation.code.coding.display |
| `value` | number \| null | 结果数值；本版切片仅支持 `valueQuantity.value` 数值型 | Observation.valueQuantity.value |
| `unit` | string \| null | 单位；取 `valueQuantity.unit`，缺失回退 `valueQuantity.code` | Observation.valueQuantity.unit |
| `effectiveAt` | string \| null | 检验时间；取 `effectiveDateTime`，缺失回退 `issued` | Observation.effectiveDateTime / issued |
| `conflict` | boolean | 同一 `code + effectiveAt` 出现不同值时置 `true`；两条记录均保留，不静默取一 | 切片判定 |

| 判定项 | 口径 |
| --- | --- |
| 缺失判定 | 无 laboratory 类别 Observation → 整维 `absent`，记 `NO_ENTRIES`；非 laboratory 类别或无编码 → 跳过，累计 `UNSUPPORTED_RESOURCE` |
| 冲突判定 | 同一 LOINC / 编码 + 同一 `effectiveAt` 出现两条不同数值 → 两条均保留、`conflict = true`，`missing[]` 追加 `CONFLICTING_VALUES`，维度 `partial` |
| 非法值 | 数值非有限数 → `value = null`；单位缺失 → `unit = null`；编码系统非 LOINC 且无本地映射 → `UNSUPPORTED_RESOURCE` |

### 3.6 followups（随访）

| 字段 | 类型 | 口径说明 | 来源 FHIR 资源 |
| --- | --- | --- | --- |
| `plannedAt` | string \| null | 计划 / 预约时间；Encounter 取 `period.start` 回退 `period.end`；Appointment 取 `start` 回退 `requestedPeriod[0].start` | Encounter.period / Appointment.start |
| `status` | string \| null | 状态原值；枚举归一在后续版本细化 | Encounter.status / Appointment.status |
| `kind` | `encounter \| appointment` | 条目来源类型标识 | 资源本体 |

| 判定项 | 口径 |
| --- | --- |
| 缺失判定 | Encounter 与 Appointment 均无随访相关记录 → 整维 `absent`，记 `NO_ENTRIES` |
| 冲突判定 | 本版切片不对预约与就诊状态做跨来源互斥合并；仲裁规则待细化（见 11.5 R-3） |
| 非法值 | 时间不可解析 → `plannedAt = null` |

### 3.7 risk（风险分层）

| 字段 | 类型 | 口径说明 | 来源 FHIR 资源 |
| --- | --- | --- | --- |
| `level` | `low \| medium \| high \| null` | 定性分级；`high` 直出，`moderate / medium` 归一 `medium`，`low` 直出；未识别分级置 `null` | RiskAssessment.prediction[0].qualitativeRisk |
| `score` | number \| null | 定量分值；取 `prediction[0].probabilityDecimal`；无定量结果为 `null`，不按分级反推 | RiskAssessment.prediction[0].probabilityDecimal |
| `basis` | string[] | 依据来源列表，条目格式 `RiskAssessment:{qualitativeRiskCode}`；空数组表示无依据 | RiskAssessment.basis 语义追溯 |

| 判定项 | 口径 |
| --- | --- |
| 缺失判定 | 无 RiskAssessment 资源 → 整维 `absent`，记 `NO_ENTRIES`；仅有定量分值无分级 → `score` 保留，记 `UNSUPPORTED_RESOURCE`，维度 `partial` |
| 冲突判定 | 多个 RiskAssessment 给出互斥分级或互斥分值（去重后取值 > 1 种）→ `level = null`、`score = null`，记 `CONFLICTING_VALUES`，维度 `partial`；`basis` 仍保留各来源依据 |
| 敏感口径 | 风险分层属敏感维度：是否需要二次授权访问，**待拍板**（见第 7.1 节、第 11.2 节）；在拍板前快照结构预留该维，不开放读取通道 |

### 3.8 维度完整性（completeness）判定口径

| 取值 | 判定条件 |
| --- | --- |
| `present` | 该维至少 1 条有效记录，且无整维缺失 / 整维冲突 / 字段无效 |
| `partial` | 该维有记录，但部分条目冲突 / 无效 / 被剔除；或整维因冲突置空但仍留有冲突原因码；或存在未识别分级 / 编码条目 |
| `absent` | 资源类别 0 条有效记录（`NO_ENTRIES`），或全部条目被剔除后无有效记录（`UNSUPPORTED_RESOURCE` 且集合为空） |

### 3.9 维度 × 字段总览矩阵

| 维度 | 字段 | 类型 | 可空 | 来源资源 | 编码系统 | 脱敏处置 |
| --- | --- | --- | --- | --- | --- | --- |
| demographics | `birthDate` | string | 否 | Patient.birthDate | — | 直出策略见 6.2 / R-4 |
| demographics | `gender` | enum | 否 | Patient.gender | — | 不剥离 |
| demographics | `ageYears` | number | 否 | birthDate + asOf | — | 派生 |
| diagnoses | `code` | string | 否 | Condition.code | ICD-10 / SNOMED CT | 不剥离 |
| diagnoses | `system` | string | 是 | Condition.code.coding.system | 同上 | 不剥离 |
| diagnoses | `display` | string | 是 | Condition.code.coding.display | — | 不剥离 |
| diagnoses | `onsetDate` | string | 是 | onsetDateTime / recordedDate | — | 不剥离 |
| diagnoses | `clinicalStatus` | string | 是 | clinicalStatus.coding | — | 不剥离 |
| medications | `code` | string | 否 | medicationCodeableConcept.coding | RxNorm / SNOMED CT / 本地 | 不剥离 |
| medications | `system` | string | 是 | 同上 | 同上 | 不剥离 |
| medications | `display` | string | 是 | medicationCodeableConcept.text | — | 不剥离 |
| medications | `status` | string | 是 | Statement / Request.status | — | 不剥离 |
| medications | `authoredOn` | string | 是 | effectiveDateTime / authoredOn | — | 不剥离 |
| labs | `code` | string | 否 | Observation.code.coding | LOINC | 不剥离 |
| labs | `display` | string | 是 | Observation.code.coding.display | — | 不剥离 |
| labs | `value` | number | 是 | valueQuantity.value | — | 不剥离 |
| labs | `unit` | string | 是 | valueQuantity.unit | UCUM | 不剥离 |
| labs | `effectiveAt` | string | 是 | effectiveDateTime / issued | — | 不剥离 |
| labs | `conflict` | boolean | 否 | 切片判定 | — | 不剥离 |
| followups | `plannedAt` | string | 是 | period / start / requestedPeriod | — | 不剥离 |
| followups | `status` | string | 是 | Encounter / Appointment.status | — | 不剥离 |
| followups | `kind` | enum | 否 | 资源本体 | — | 不剥离 |
| risk | `level` | enum | 是 | prediction[0].qualitativeRisk | — | 不剥离 |
| risk | `score` | number | 是 | prediction[0].probabilityDecimal | — | 不剥离 |
| risk | `basis` | string[] | 否 | 资源追溯 | — | 引用归一 |

### 3.10 条目基数与去重 / 取值口径

| 维度 | 条目基数口径 | 去重 / 取值规则 |
| --- | --- | --- |
| demographics | 至多 1 条人口学记录 | 多 Patient 互斥时按 3.2 冲突口径置空，不做合并 |
| diagnoses | 按诊断编码 + 就诊去重（后续版本细化） | 本版按 Condition 条目逐条入快照；无编码条目剔除 |
| medications | 按药品编码去重（后续版本细化） | Statement 与 Request 合并入同一集合；跨来源状态仲裁待细化 |
| labs | 按 `code + effectiveAt` 分组 | 同编码同时点多条：值不同则两条均保留并打 `conflict`；不自动跨日期取最新 |
| followups | 按来源条目入集合 | Encounter / Appointment 各自一条；`kind` 标识来源 |
| risk | 按风险项编码 + 方法去重（后续版本细化） | 多来源分级 / 分值互斥即冲突置空；`basis` 保留全部来源 |

## 4. 标签口径与版本（任务点 3）

### 4.1 命名规范

- 标签（tag）用于在画像快照之上表达可复用的派生结论；命名格式：`{dimension}:{slug}:{version}`。
- 规则：
  - 全部小写；三段之间用 `:` 分隔（`{dimension}:{slug}:{version}`），段内不再使用 `:`；
  - slug 段允许小写字母、数字与分隔符 `-` / `_`：实现**同时接受** `-` 和 `_`（解析正则 `^[a-z0-9_-]+$`），registry canonical 一律用 `_`（如 `chronic_condition` / `active_medication` / `abnormal_lab` / `high_risk`）；命中判定按登记键逐字比对，未登记的 `-` 变体（如 `diagnoses:chronic-condition`）虽通过语法校验仍判 `UNKNOWN_LABEL`；统一口径（是否收敛为单一分隔符）**待拍板**，本版不减低接受面、不改写已登记键；
  - 维度段必须属于六维之一；
  - 版本段固定为语义化版本串，本阶段默认 `v1`；
  - 标签不直接携带患者标识；患者关联通过 `patientRef` 在快照内完成。
- 示例：`diagnoses:chronic_condition:v1`、`medications:active_medication:v1`、`labs:abnormal_lab:v1`、`followups:upcoming:v1`、`risk:high_risk:v1`。
- 分隔符口径（S28-C3 消除 §4.1/§4.3 表述矛盾）：**实现同时接受 `-`/`_`，registry canonical 用 `_`，统一口径待拍板**。本节的规则文字、§4.3 的对应表与 registry 代码三者同源；契约文档片段由 `scripts/ci/gen-health-profile-contract-doc.ts` 自动生成到 `docs/api/health-profile-contract.generated.md`（禁止手改，漂移由单测棘轮拦截）。

### 4.2 版本号与演进规则

| 规则 | 口径 |
| --- | --- |
| 默认版本 | 所有标签与快照顶层 `version` 默认为 `v1`；快照 `version` 字段在最小切片内固定为 `v1` |
| 口径变更 | 标签判定口径（纳入条件、阈值、分级规则、字段映射）发生任何实质变更，**必须升版本**（`v1 → v2`），不得在同版本内静默改口径 |
| 不可原地改写 | 旧版本结果不可原地改写；历史快照按其生成时的版本口径留存；新版本与旧版本在标签空间内并存，互不覆盖 |
| 废弃方式 | 标签废弃走 `deprecated` 标记 + 下线排期，不直接删除；被废弃版本保留可追溯口径说明 |
| 变更记录 | 每次升版本需记录：版本号、变更点、生效口径、影响维度、对应契约版本；归属团队见第 11.3 节 |
| 快照携带 | 快照顶层 `version` 标识快照契约版本；标签自带版本段，二者分别独立演进，不得互相替代 |

### 4.3 标签 ↔ 维度字段对应表

| 标签 | 所属维度 | 派生字段（输入） | 口径摘要 | 默认版本 |
| --- | --- | --- | --- | --- |
| `demographics:sex:v1` | demographics | `gender` | 直接取出生性别枚举值 | `v1` |
| `diagnoses:chronic_condition:v1` | diagnoses | `code / clinicalStatus` | `clinicalStatus` 为 `active / recurrence` 的诊断纳入；慢病人群判定口径后续细化 | `v1` |
| `medications:active_medication:v1` | medications | `code / status` | `status = active` 的在用药品条目；状态枚举归一待后续版本 | `v1` |
| `labs:abnormal_lab:v1` | labs | `code / value / unit` | 异常阈值判定口径待后续数据源接入后细化；本版本仅定义结构 | `v1` |
| `followups:upcoming:v1` | followups | `plannedAt / status` | `booked / pending` 且 `plannedAt` 不早于 `asOf` 的条目；状态枚举归一待后续版本 | `v1` |
| `risk:high_risk:v1` | risk | `level` | `level ∈ {high}`（`medium` 不并入高危）；敏感维度，读取授权待拍板 | `v1` |

> 注：本表全部键的 slug 段使用 `_` 作为词内分隔符，与 §4.1 的 canonical 口径一致；`-` 写法只属兼容接受面，未登记即 `UNKNOWN_LABEL`（字典见 §4.1 与自动生成片段）。

### 4.4 预留标签目录与状态

| 标签 | 状态 | 说明 |
| --- | --- | --- |
| `demographics:sex:v1` | 已定义 | 结构与口径见 4.3 |
| `diagnoses:chronic_condition:v1` | 已定义（口径待细化） | 慢性病纳入清单与阈值待数据源接入后确认 |
| `medications:active_medication:v1` | 已定义（口径待细化） | 在用药品条目；状态枚举归一待后续版本 |
| `labs:abnormal_lab:v1` | 预留 | 异常阈值与参考区间口径待细化 |
| `followups:upcoming:v1` | 已定义（口径待细化） | 即将到来的随访条目 |
| `risk:high_risk:v1` | 预留（敏感） | 授权口径待拍板后开放 |
| `diagnoses:acute_condition:v1` | 预留 | 急性发作诊断标签，口径待定义 |
| `labs:trend_worsening:v1` | 预留 | 检验趋势恶化标签，依赖跨日期数据，本版不实现 |
| `followups:overdue:v1` | 预留 | 逾期随访标签，阈值口径待定义 |

## 5. FHIR R4 资源映射表（任务点 4）

### 5.1 编码系统约定

| 编码系统 | 用途 | 使用位置 |
| --- | --- | --- |
| LOINC | 检验观察项编码 | `Observation.code`（laboratory 类别） |
| SNOMED CT | 跨系统通用临床概念：诊断补充编码、用药概念补充、就诊类别、随访事由、风险项 | Condition.code、medicationCodeableConcept、Encounter.class、Appointment.reasonCode、RiskAssessment.code |
| RxNorm | 药品标准编码 | MedicationStatement / MedicationRequest 的 `medicationCodeableConcept`（与本地药品目录互为映射补充） |
| ICD-10 | 诊断主编码 | Condition.code（门诊 / 出院诊断优先） |

> 编码系统不在白名单内时：原样保留原始编码串并标记 `UNSUPPORTED_RESOURCE`，不做本地翻译、不映射到画像枚举；本地目录编码以 `LOCAL` 标识。

### 5.2 资源映射总表

| 画像字段 | FHIR 资源 | FHIR 取值路径 | 编码系统 | 单位 / 取值约束 | 无效或缺失降级 |
| --- | --- | --- | --- | --- | --- |
| `patientRef` | Patient | `id`，归一为 `Patient/{id}` | 本地系统 | 引用字符串 | 资源缺失 → `patientRef = null` |
| `birthDate` | Patient | `birthDate` | — | ISO date | 缺失 / 不可解析 → 整维 `null`，`INVALID_FIELD` |
| `gender` | Patient | `gender` | — | `male / female / other / unknown` | 未识别 → `unknown` |
| `ageYears` | 切片计算 | `birthDate` 与 `options.asOf` 计算整年 | — | 整数年，UTC 口径 | 未来 / 非法日期 → `null`，`INVALID_FIELD` |
| `diagnoses[].code` | Condition | `code.coding`（首个可用） | ICD-10 / SNOMED CT | 编码串 | 无编码 → 条目不进入集合，`UNSUPPORTED_RESOURCE` |
| `diagnoses[].system` | Condition | `code.coding.system` | 同上 | 系统标识 | 缺失 → `null` |
| `diagnoses[].display` | Condition | `code.coding.display`，回退 `concept.text` | — | 展示名 | 缺失 → `null`，不翻译 |
| `diagnoses[].onsetDate` | Condition | `onsetDateTime ?? recordedDate` | — | ISO date | 缺失 / 不可解析 → `null` |
| `diagnoses[].clinicalStatus` | Condition | `clinicalStatus.coding.code` | — | 状态编码 | 非法 → `null` |
| `medications[].code` | MedicationStatement / MedicationRequest | `medicationCodeableConcept.coding` | RxNorm / SNOMED CT / 本地 | 编码串 | 无编码 → 条目不进入集合，`UNSUPPORTED_RESOURCE` |
| `medications[].system` | 同上 | `coding.system` | 同上 | 系统标识 | 缺失 → `null` |
| `medications[].display` | 同上 | `medicationCodeableConcept.text` | — | 药品名称 | 缺失 → `null` |
| `medications[].status` | 同上 | `status` | — | 状态原值 | 非法 → `null` |
| `medications[].authoredOn` | 同上 | `effectiveDateTime ?? authoredOn` | — | ISO dateTime | 缺失 → `null` |
| `labs[].code` | Observation（laboratory） | `code.coding` | LOINC | LOINC 编码 | 非 LOINC 且无本地映射 → `UNSUPPORTED_RESOURCE` |
| `labs[].display` | Observation | `code.coding.display` | — | 展示名 | 缺失 → `null` |
| `labs[].value` | Observation | `valueQuantity.value` | — | 有限数值 | 非有限数 / 无值 → `null`，`INVALID_FIELD` |
| `labs[].unit` | Observation | `valueQuantity.unit`，回退 `valueQuantity.code` | UCUM | 单位串 | 无量纲 → `null` |
| `labs[].effectiveAt` | Observation | `effectiveDateTime ?? issued` | — | ISO dateTime | 缺失 → `null` |
| `labs[].conflict` | 切片判定 | 同 `code + effectiveAt` 不同值 | — | 布尔 | 冲突置 `true` |
| `followups[].plannedAt` | Encounter | `period.start ?? period.end` | — | ISO dateTime | 缺失 → `null` |
| `followups[].plannedAt` | Appointment | `start ?? requestedPeriod[0].start` | — | ISO dateTime | 缺失 / 不可解析 → `null` |
| `followups[].status` | Encounter / Appointment | `status` | — | 状态原值 | 非法 → `null` |
| `followups[].kind` | 资源本体 | `resourceType` | — | `encounter / appointment` | — |
| `risk[].level` | RiskAssessment | `prediction[0].qualitativeRisk.coding.code` | SNOMED CT / 本地 | `low / medium / high` | 未识别 → `null`，`UNSUPPORTED_RESOURCE` |
| `risk[].score` | RiskAssessment | `prediction[0].probabilityDecimal` | — | 数值 | 无定量结果 → `null`，不按分级反推 |
| `risk[].basis` | RiskAssessment | `prediction[0].qualitativeRisk` 追溯 | — | `RiskAssessment:{code}` | 缺失 → 空数组 |

### 5.3 逐资源详细映射

#### 5.3.1 Patient

| 画像字段 | FHIR 路径 | 类型 | 基数 | 映射规则 | 编码系统 | 降级 |
| --- | --- | --- | --- | --- | --- | --- |
| `patientRef`（顶层） | `id` | string | 0..1 | 归一为 `Patient/{id}`；证件 / 医保标识不入快照 | 本地系统 | 缺失 → `null` |
| `birthDate` | `birthDate` | date | 0..1 | 原始精度保留；与 `asOf` 算整年 | — | 缺失 / 非法 → 整维 `null`，`INVALID_FIELD` |
| `gender` | `gender` | code | 0..1 | 枚举归一，未识别 → `unknown` | — | 缺失 → `unknown` |
| （剥离） | `name` | HumanName | 0..* | 姓名直接标识符，剥离 | — | 入 `strippedFields[]` |
| （剥离） | `identifier` | Identifier | 0..* | 证件 / 医保号剥离 | — | 入 `strippedFields[]` |
| （剥离） | `address` | Address | 0..* | 住址直接标识符，剥离 | — | 入 `strippedFields[]` |
| （剥离） | `telecom` | ContactPoint | 0..* | 电话 / 邮箱剥离 | — | 入 `strippedFields[]` |
| （剥离） | `photo` | Attachment | 0..* | 照片剥离 | — | 入 `strippedFields[]` |
| （剥离） | `text` | Narrative | 0..1 | 自由文本备注剥离 | — | 入 `strippedFields[]` |

#### 5.3.2 Condition

| 画像字段 | FHIR 路径 | 类型 | 基数 | 映射规则 | 编码系统 | 降级 |
| --- | --- | --- | --- | --- | --- | --- |
| `code` | `code.coding` | CodeableConcept | 1 | 首个可用编码 | ICD-10 / SNOMED CT | 无编码 → 条目剔除，`UNSUPPORTED_RESOURCE` |
| `system` | `code.coding.system` | uri | 0..1 | 记录命中系统 | 同上 | 缺失 → `null` |
| `display` | `code.coding.display` / `concept.text` | string | 0..1 | 展示名回退 text | — | 缺失 → `null` |
| `onsetDate` | `onsetDateTime ?? recordedDate` | dateTime | 0..1 | 截到日期 | — | 缺失 / 不可解析 → `null` |
| `clinicalStatus` | `clinicalStatus.coding.code` | code | 0..1 | 状态编码 | — | 非法 → `null` |

#### 5.3.3 MedicationStatement

| 画像字段 | FHIR 路径 | 类型 | 基数 | 映射规则 | 编码系统 | 降级 |
| --- | --- | --- | --- | --- | --- | --- |
| `code` | `medicationCodeableConcept.coding` | CodeableConcept | 1 | 首个可用编码 | RxNorm / SNOMED CT / `LOCAL` | 无编码 → 条目剔除，`UNSUPPORTED_RESOURCE` |
| `system` | `coding.system` | uri | 0..1 | 命中系统 | 同上 | 缺失 → `null` |
| `display` | `medicationCodeableConcept.text` | string | 0..1 | 药品名称 | — | 缺失 → `null` |
| `status` | `status` | code | 1 | 状态原值 | — | 非法 → `null` |
| `authoredOn` | `effectiveDateTime` | dateTime | 0..1 | 取起始时间 | — | 缺失 → `null` |

#### 5.3.4 MedicationRequest

| 画像字段 | FHIR 路径 | 类型 | 基数 | 映射规则 | 编码系统 | 降级 |
| --- | --- | --- | --- | --- | --- | --- |
| `code` | `medicationCodeableConcept.coding` | CodeableConcept | 1 | 首个可用编码 | RxNorm / SNOMED CT / `LOCAL` | 无编码 → 条目剔除，`UNSUPPORTED_RESOURCE` |
| `system` | `coding.system` | uri | 0..1 | 命中系统 | 同上 | 缺失 → `null` |
| `display` | `medicationCodeableConcept.text` | string | 0..1 | 药品名称 | — | 缺失 → `null` |
| `status` | `status` | code | 1 | 状态原值 | — | 非法 → `null` |
| `authoredOn` | `authoredOn` | dateTime | 0..1 | 取起始时间 | — | 缺失 → `null` |

#### 5.3.5 Observation（laboratory）

| 画像字段 | FHIR 路径 | 类型 | 基数 | 映射规则 | 编码系统 | 降级 |
| --- | --- | --- | --- | --- | --- | --- |
| 类别过滤 | `category.coding.code` | CodeableConcept | 0..* | 仅 `laboratory` 类别进入检验维 | — | 非 laboratory 跳过，`UNSUPPORTED_RESOURCE` |
| `code` | `code.coding` | CodeableConcept | 1 | 首个可用编码 | LOINC | 非 LOINC 无本地映射 → `UNSUPPORTED_RESOURCE` |
| `display` | `code.coding.display` | string | 0..1 | 展示名 | — | 缺失 → `null` |
| `value` | `valueQuantity.value` | Quantity | 0..1 | 有限数值 | — | 非有限数 / 无值 → `null` |
| `unit` | `valueQuantity.unit`，回退 `valueQuantity.code` | string | 0..1 | UCUM 单位 | UCUM | 无量纲 → `null` |
| `effectiveAt` | `effectiveDateTime ?? issued` | dateTime | 0..1 | 取时间 | — | 缺失 → `null` |
| `conflict` | 切片判定 | boolean | 1 | 同 `code + effectiveAt` 不同值置 `true` | — | — |

#### 5.3.6 Encounter

| 画像字段 | FHIR 路径 | 类型 | 基数 | 映射规则 | 编码系统 | 降级 |
| --- | --- | --- | --- | --- | --- | --- |
| `plannedAt` | `period.start ?? period.end` | Period | 0..1 | 就诊起止 | — | 缺失 → `null` |
| `status` | `status` | code | 1 | 状态原值 | — | 非法 → `null` |
| `kind` | 资源本体 | string | 1 | 固定 `encounter` | — | — |

#### 5.3.7 Appointment

| 画像字段 | FHIR 路径 | 类型 | 基数 | 映射规则 | 编码系统 | 降级 |
| --- | --- | --- | --- | --- | --- | --- |
| `plannedAt` | `start ?? requestedPeriod[0].start` | dateTime / Period | 0..1 | 预约时间 | — | 缺失 / 不可解析 → `null`，`INVALID_FIELD` |
| `status` | `status` | code | 1 | 状态原值 | — | 非法 → `null` |
| `kind` | 资源本体 | string | 1 | 固定 `appointment` | — | — |

#### 5.3.8 RiskAssessment

| 画像字段 | FHIR 路径 | 类型 | 基数 | 映射规则 | 编码系统 | 降级 |
| --- | --- | --- | --- | --- | --- | --- |
| `level` | `prediction[0].qualitativeRisk.coding.code` | CodeableConcept | 0..1 | 分级归一：`high` / `moderate|medium`→`medium` / `low` | SNOMED CT / 本地 | 未识别 → `null`，`UNSUPPORTED_RESOURCE` |
| `score` | `prediction[0].probabilityDecimal` | decimal | 0..1 | 定量分值 | — | 无定量结果 → `null`，不按分级反推 |
| `basis` | `prediction[0].qualitativeRisk` | Reference | 0..* | 条目 `RiskAssessment:{code}` | — | 缺失 → 空数组 |

### 5.4 无效 / 缺失降级规则

| 情形 | 降级动作 | 原因码 |
| --- | --- | --- |
| 资源类别 0 条 | 维度置 `absent`，不出域条目 | `NO_ENTRIES` |
| 资源类型不在 R4 白名单（Patient / Condition / MedicationStatement / MedicationRequest / Observation / Encounter / Appointment / RiskAssessment） | 跳过该资源，不映射任何字段 | `UNSUPPORTED_RESOURCE` |
| 编码系统不在白名单且无本地映射 | 保留原始串但不进入画像枚举字段 | `UNSUPPORTED_RESOURCE` |
| 字段存在但日期不可解析、数量缺单位、编码为空 | 对应字段 `null`，条目视情况保留或剔除 | `INVALID_FIELD` |
| 多来源互斥 | 字段 / 条目置 `null` 或打冲突标记，不静默取一 | `CONFLICTING_VALUES` |
| Bundle 非 `resourceType === 'Bundle'` | 六维统一记 `INVALID_FIELD`，不出域有效条目 | `INVALID_FIELD` |
| `entered-in-error` 状态记录 | 本版切片未单独过滤；后续版本纳入剔除口径 | 预留 `NO_ENTRIES` 语义 |

## 6. 只读与脱敏边界（任务点 5）

### 6.1 只读边界

| 边界项 | 口径 |
| --- | --- |
| 数据访问 | 最小切片为纯函数：输入为内存 Bundle 等价对象，函数内不发起网络请求、不读文件、不查库、不连消息队列 |
| 写入禁止 | 不建表、不 insert / update / delete，不写院内主库 `jlmedaios`，不写任何业务库 / 缓存库表 |
| 审计链 | 不写 `audit.*`；访问留痕边界见 7.5 |
| 事务 | 纯函数切片不开启事务、不持有连接；后续接入数据源时，读取侧连接必须以只读方式建立 |
| 快照留存 | 本阶段快照仅随函数返回值存在，不落盘、不持久化到库表；后续留存策略另案审批 |

### 6.2 标识符脱敏规则

| 标识符类别 | 处置 | 出域形态 |
| --- | --- | --- |
| 姓名（Patient.name） | 剥离，不进入快照 | 记入 `redaction.strippedFields[]` |
| 身份证号 / 证件号（identifier 证件类） | 剥离，不进入快照 | 记入 `strippedFields[]` |
| 住址（Patient.address） | 剥离，不进入快照 | 记入 `strippedFields[]` |
| 联系电话（telecom 电话） | 剥离，不进入快照 | 记入 `strippedFields[]` |
| 邮箱（telecom email） | 剥离，不进入快照 | 记入 `strippedFields[]` |
| 照片（Patient.photo） | 剥离，不进入快照 | 记入 `strippedFields[]` |
| 自由文本备注（Patient.text） | 剥离，不进入快照 | 记入 `strippedFields[]` |
| 医保号 / 银行卡号 / 其他账号标识 | 剥离，不进入快照 | 记入 `strippedFields[]` |
| 出生日期（birthDate） | **当前实现保留于 `demographics.birthDate`**，同时派生 `ageYears`；是否进一步收口为仅输出整年年龄，列入未决项 R-4 | 直出策略待复评 |

### 6.3 脱敏字段机器清单

| 字段路径 | 标识符类别 | 处置动作 | 快照落点 |
| --- | --- | --- | --- |
| `Patient.name` | 直接标识符（姓名） | 剥离，不派生替代值 | `strippedFields[]` |
| `Patient.identifier`（证件类） | 直接标识符（证件号） | 剥离 | `strippedFields[]` |
| `Patient.identifier`（医保 / 账号类） | 直接标识符（账号） | 剥离 | `strippedFields[]` |
| `Patient.address` | 直接标识符（住址） | 剥离 | `strippedFields[]` |
| `Patient.telecom[phone]` | 直接标识符（电话） | 剥离 | `strippedFields[]` |
| `Patient.telecom[email]` | 直接标识符（邮箱） | 剥离 | `strippedFields[]` |
| `Patient.photo` | 直接标识符（照片） | 剥离 | `strippedFields[]` |
| `Patient.text` | 间接标识符风险（自由文本） | 剥离 | `strippedFields[]` |
| `Patient.birthDate` | 准标识符（出生日期） | 当前保留于 demographics；收口策略待复评（R-4） | 见 6.2 |

### 6.4 最小必要与再识别风险

| 项 | 口径 |
| --- | --- |
| 最小必要 | 快照仅输出第 3 章声明的字段；不回显原始 Bundle、不附带未声明的原始记录片段；不输出跨患者聚合 |
| 准标识符控制 | 不输出住址、联系方式、证件号、照片；年龄只到整年；区域 / 单位信息不纳入本版快照 |
| 再识别风险评估 | 准标识符组合（整年年龄 + 出生性别 + 后续可能接入的区域 / 科室）存在低-中再识别风险；风险随维度增加而上升，新增准标识符前需复评 |
| 缓解措施 | 读取权限按 7.1 权限码收口；敏感维度（risk）授权待拍板；出域字段清单纳入契约测试；后续如引入聚合输出，需单独做脱敏与最小必要评审 |
| 数据留存 | 本阶段不持久化；后续留存期限、访问范围、销毁方式须在数据源接入方案中一并审批 |

## 7. 权限面（任务点 6）

### 7.1 权限码

| 权限码 | 类型 | 口径 |
| --- | --- | --- |
| `patient_profile:read` | 只读 | 读取健康画像快照所需权限码；命名遵循 `{resource}:{action}` 规范，与既有 `patient_profile:report:view` 前缀口径一致；由 JWT `permissions` claim 逗号分隔携带 |
| `patient_profile:risk:read`（预留） | 只读 | 敏感维度（risk 风险分层）读取的可选附加权限码；**是否启用、是否二次授权待拍板**，拍板前不开放 risk 维度读取 |

### 7.2 角色映射单一出口

| 侧 | 单一出口位置 | 口径 |
| --- | --- | --- |
| Java | `services-java/.../common/RolePolicy.java`、`RoleGate.java` | 角色 / 权限判定只允许经 `RolePolicy`（`decideRoleAccess` / `decidePermission`）与 `RoleGate` 进入；禁止在业务模块内联角色判断 |
| Python | `services-python/app/core/role_policy.py` | 只允许经 `has_role` / `has_any_role` / `decide_role_access` / `decide_permission` / `enforce_role` 判定；禁止内联角色判断 |
| BFF / 前端 | 既有 `src/bff/authz.ts` 对齐口径 | 三侧同一组不变量：角色门禁零 admin 豁免；admin 豁免只发生在权限码判定；空 required 集合 = 不限制 |
| 静态约束 | `scripts/ci/authz-bypass-scan.ts` | 内联角色判定由静态棘轮扫描拦截；画像域新增代码必须遵守同一约束 |

### 7.3 角色 / 维度映射建议（待拍板）

| 角色（建议） | 可访问维度 | 说明 |
| --- | --- | --- |
| doctor | 全六维 | 主管医生视角；risk 维度是否需附加授权待拍板 |
| nurse | demographics / diagnoses / medications / labs / followups | 护理视角；risk 默认不开放 |
| pharmacist | medications / demographics | 用药审核视角 |
| patient | 自身 demographics / followups（其余维度待拍板） | 患者本人视角；范围需单独评审 |

> 上表为建议基线，最终角色 → 维度映射、敏感维度二次授权方式（附加权限码 / 二次确认 / 审批留痕）**待用户拍板**；拍板前不新增端点、不开放读取通道。

### 7.4 权限判定流程

| 步骤 | 动作 | 出口 / 约束 |
| --- | --- | --- |
| 1 | 从认证上下文提取角色集合与权限码集合 | JWT `permissions` claim 逗号分隔；角色经 `ROLE_` 前缀归一 |
| 2 | 角色门禁判定 | 经 `RolePolicy.decideRoleAccess` / `role_policy.decide_role_access`；纯成员判定，无 admin 豁免 |
| 3 | 权限码判定 | 经 `decidePermission` / `decide_permission`；顺序为「显式码（含 `permissions:['*']` 视为显式全授）→ **PHI 收窄（admin 不直通）** → admin 直通 → `report:*` 分组通配 → 拒绝」，basis 标识 `admin / explicit / report-group / none`；PHI 码见 §7.6 |
| 4 | 维度级收口（敏感维度） | risk 维度在拍板后叠加附加权限码或二次确认；未授权则该维不出域 |
| 5 | 判定结果 | 允许 → 返回快照；拒绝 → 按既有错误口径返回；判定过程不内联到业务模块 |

### 7.5 审计与留痕边界

| 项 | 口径 |
| --- | --- |
| 禁止项 | 不写 `audit.*` 审计链；审计链挂钩在未获授权前保持断开 |
| 业务日志（后续） | 仅记录访问发生、访问者角色 / 权限依据、访问维度、时间戳、`patientRef` 摘要；不记录快照正文、不记录原始标识符 |
| 留痕归属 | 业务日志口径与采样范围在权限门禁接入阶段（路线第 3 步）一并定义 |

### 7.6 PHI 权限码收窄：口径反转、单一来源与可观测（S44-C3 / S45-C1/C2）

> 本节是 §7.1–§7.5 的**口径修正**：早期版本写「admin 豁免只发生在权限码判定」，暗示 admin 恒可通过权限码判定；
> 自 S44-C3 起该说法对**敏感（PHI）码**不再成立。本节同时登记「收得住 / 看得见 / 不反弹」三条工程手段，
> 以及仍需用户拍板的三种细化路线。

#### 7.6.1 口径反转：PHI 码不接受 admin 直通

| 项 | 反转前（S24 起至 S44 前） | 反转后（S44-C3 起，现行） |
| --- | --- | --- |
| PHI 码判定 | admin 角色即放行（`basis: 'admin'`） | 必须**显式持有**该码才放行（`basis: 'explicit'`）；否则一律拒（`basis: 'none'` → 403） |
| 分组通配 | `patient_profile` 不在任何分组域，故 `report:*` 无效 | 同前，且该「无效」与 admin 豁免的判据合并为**同一份清单** `PHI_EXPLICIT_ONLY_CODES` |
| 非 PHI 码 | admin 直通 | **不变**（`basis: 'admin'`）—— 收窄只作用于 PHI 清单，不外溢 |
| 理由 | — | PHI 读取适用最小必要原则：管理员是运维身份，不是数据使用权；admin 恒通过意味着任何一次 admin 账号被借出即可读全量画像，且 JWT 不留授权痕迹 |

清单实现：`src/bff/authz.ts` 的 `PHI_EXPLICIT_ONLY_CODES = ['patient_profile:read']`；
`WILDCARD_EXEMPT_CODES` **派生**自该清单（同一引用，非第二份名单），因此「把码从豁免名单摘掉、换壳走 admin 直通」不存在可分开改动的两个开关。
该码也**不进** `ROLE_PERMISSIONS['admin']`，`PROFILE_READ_DEFAULT_ROLES` 保持为空。

#### 7.6.2 残余风险：`permissions: ['*']` 仍可读 PHI（**待拍板**）

判定层把 `permissions: ['*']` 视为「显式全授」（与 `hasPermission` 的通配语义同源），而演示登录路由
`src/bff/routes/auth.ts` 对 `admin` 直接签发 `['*']`。因此：

- 收窄真正生效的对象是**没有** `*` 的 admin 令牌（例如按细粒度码签发的运维账号）；
- 带 `*` 的 admin 令牌走 `basis: 'explicit'`，在观测侧被**单独归类为 `wildcard`**（见 §7.6.3），值班可直接看到「这是通配全授，不是显式授了 PHI 码」。

这不是「收窄失效」，但确实是收窄未覆盖的面。机检脚本 `scripts/ci/healthProfilePhiAuthzAudit.ts` 把此情形登记为
`[WARN] 残余风险（待拍板）`（不判红：判红等于逼研发擅自改签发策略或擅自加白名单，两者都超出授权）。

#### 7.6.3 三件工程手段（收得住 / 看得见 / 不反弹）

| 目标 | 手段 | 落点 | 机检 |
| --- | --- | --- | --- |
| **收得住** | 「PHI 码 → 端点」映射表固化为可断言数据 | `docs/security/phi-permission-endpoints.md` | 第 13 条 CI step：每个 PHI 端点**恰好 1 处**同码门禁 + 0 处旁路码、零内联角色判定、表↔源码双向对齐、角色映射零 PHI 码、码字面仅两处声明、判定语义 13 组 |
| **看得见** | 判定依据按**有界计数**露出（无主体标识 / 无患者标识 / 进程内 / 不持久化 / 不写 `audit.*`） | `GET /api/v1/patient-profile/authz-metrics`（复用同一 PHI 码，不新立码） | 单测 18 例（含溢出归 `other`、计数饱和、报文无主体标识）+ 端点级 33 例（含 401/403/200 与闭环） |
| **不反弹** | 上述两项都是 CI/单测棘轮，不是一次性人工检查 | `ci.yml` / `ciWorkflowPolicy.ts GATE_STEPS` / `authzBypassCiStep.test.ts` | 反证：删站（去注释）→ 报出具体端点并 exit 1；还原后 exit 0 且文件哈希与改前一致 |

**可观测口径（如实登记，不夸大）**：`/authz-metrics` 只统计「走到权限码判定的请求」。
带鉴权路由的 401 由 `requireAuth` 在进 handler 之前短路，守卫不执行，因此 401 **不计入本窗**
（`unauthenticated` 档只在 handler 级守卫遇到无主体时命中）。不把「401 也进了权限面」写成已覆盖。
可观测窗口的三类维度：`byBasis`（`explicit / wildcard / admin / report-group / none`）、
`byDenyCause`（`unauthenticated / phi-admin-bypass-blocked / phi-wildcard-exempt / no-code`）、`byCode`（上限 24，溢出归 `other`）。

#### 7.6.4 细化路线：三种处置（**待用户拍板，不自行加白名单**）

| 方案 | 内容 | 影响面 | 不选它的代价 |
| --- | --- | --- | --- |
| ① 维持现状 | 只有显式持有该码（或 `*`）才可读；admin 无码一律 403 | 零改动；值班已可用 `byDenyCause.phi-admin-bypass-blocked` 区分「被收窄挡住」 | `*` 令牌仍可读 PHI（§7.6.2）；演示环境 admin 需显式改签发 |
| ② 仅允许部分 admin 角色 | 新增受审计的「PHI 运维」子角色（如 `admin_phi`），仅该角色在持有码时可读 | 需动 4 处：权限注册表、JWT 签发、`ROLE_PERMISSIONS` 语义、映射表与第 13 条机检；角色治理须同步院内权限台账 | 引入第二角色维度，`basis` 需再扩一档；角色膨胀带来新的「谁有这个角色」治理问题 |
| ③ admin 需二次确认 | 保留 admin 直通入口，但读 PHI 需当次二次确认（一次性票据 / 审批留痕） | 需新建票据存储与失效机制、前端交互、审计留痕（而 `audit.*` 授权 seq1647 仍挂起）；确认记录本身即新的 PHI 侧写 | 实现面最大、跨前后端与审计链，且在审计链未授权前无法闭环留痕 |

> 三种方案的影响面已列全，**本轮不落地任何一种**；在拍板前不加白名单、不改签发策略、不放宽门禁。
> 若选 ② 或 ③，须先解决「谁来批 `admin_phi` 角色」「二次确认记录写哪里」（后者依赖 `audit.*` 授权恢复）。

## 8. 缺失原因码字典（任务点 7）

### 8.1 原因码总表

| 原因码 | 触发条件 | 含义 | 快照落点 |
| --- | --- | --- | --- |
| `NO_ENTRIES` | 输入 Bundle 中该资源类别 0 条有效记录 | 该维度当前无可用记录 | `missing[]` 追加 `{ dimension, code: 'NO_ENTRIES', detail }`；维度 `completeness = absent` |
| `UNSUPPORTED_RESOURCE` | 资源类型不在 R4 白名单；或编码系统不在白名单且无本地映射；或分级 / 编码无法映射到画像枚举 | 记录类型 / 编码不被画像域识别 | `missing[]` 追加对应条目；被跳过资源不计入有效记录 |
| `CONFLICTING_VALUES` | 同一事实多来源互斥（状态互斥、数值互斥、分级互斥），且无法按日期 / 状态判定新旧 | 数据冲突，不可静默取一 | 字段 / 条目置 `null` 或打冲突标记；`missing[]` 追加 `{ dimension, code: 'CONFLICTING_VALUES', detail }`，`detail` 列冲突来源与脱敏摘要 |
| `INVALID_FIELD` | Bundle 结构非法；或字段存在但格式 / 值非法：日期不可解析、数量缺单位、编码为空、状态不在枚举内、年龄晚于 `asOf` | 字段无效，不可出域原值 | 对应字段 `null`；`missing[]` 追加 `{ dimension, code: 'INVALID_FIELD', detail }` |

### 8.2 原因码 × 维度交叉表

| 原因码 | demographics | diagnoses | medications | labs | followups | risk |
| --- | --- | --- | --- | --- | --- | --- |
| `NO_ENTRIES` | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| `UNSUPPORTED_RESOURCE` | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| `CONFLICTING_VALUES` | ✓（多 Patient） | 预留 | 预留 | ✓ | 预留 | ✓ |
| `INVALID_FIELD` | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |

### 8.3 前端展示规则

| 原因码 | 前端展示语义（中文） | 禁止动作 |
| --- | --- | --- |
| `NO_ENTRIES` | “暂无记录” | 不得补零、不得用 `0` / 空字符串冒充有效值、不得推算历史值 |
| `UNSUPPORTED_RESOURCE` | “存在未识别的记录类型，已跳过” | 不得猜测编码含义、不得本地补翻译 |
| `CONFLICTING_VALUES` | “数据存在冲突，待核实” | 不得静默展示其中任一来源值、不得按时间就近取一 |
| `INVALID_FIELD` | “字段信息无效” | 不得用默认值 / 均值 / 推算值填充 |

> 通用约束：缺数时前端不得补零、不得推算；所有展示以快照 `missing[]` 与字段 `null` 状态为准；原因码原始值与中文语义一并随快照返回，展示层只做映射，不改判口径。

## 9. 最小切片契约（任务点 8）

### 9.1 函数签名与纯函数约束

```text
buildHealthProfile(bundle: unknown, options: { asOf: string }): HealthProfileSnapshot
```

| 约束 | 口径 |
| --- | --- |
| 纯函数 | 相同输入必须产出相同输出；函数体内不发起 IO（无网络、无文件、无库表、无消息队列） |
| 无时钟依赖 | 不读取系统当前时间；时间基准由 `options.asOf` 显式传入 |
| 入参约束 | `asOf` 必须为 `Date.parse` 可解析的合法 ISO 时间戳；非法格式抛 `TypeError`（契约错误早暴露，不回退系统时间） |
| 无副作用 | 不修改入参 Bundle、不写入外部状态、不产生日志 / 审计写入（业务日志由后续接入层负责） |
| 输入形态 | `bundle` 为 FHIR R4 Bundle 等价内存对象；非 Bundle 结构按 5.4 降级口径处理 |

### 9.2 快照结构（HealthProfileSnapshot）

| 字段 | 类型 | 口径 |
| --- | --- | --- |
| `version` | string | 固定 `'v1'` |
| `patientRef` | string \| null | 归一后的内部患者引用，格式 `Patient/{id}` |
| `asOf` | string | 回显传入的 `options.asOf` 时间戳 |
| `demographics` | object \| null | 人口学维度，结构见 3.2 |
| `diagnoses` | object[] | 诊断维度条目集合 |
| `medications` | object[] | 用药维度条目集合 |
| `labs` | object[] | 检验维度条目集合 |
| `followups` | object[] | 随访维度条目集合 |
| `risk` | object | 风险分层维度（空结论时 `{ level: null, score: null, basis: [] }`） |
| `missing[]` | array | 缺失 / 冲突 / 无效项集合，结构见 9.3 |
| `completeness` | object | 六维各自完整性：`present / partial / absent` |
| `redaction.strippedFields[]` | string[] | 被剥离的直接标识符字段清单 |

### 9.3 缺失项结构

```text
{
  dimension: string,   // 六维之一：demographics / diagnoses / medications / labs / followups / risk
  code: string,        // NO_ENTRIES / UNSUPPORTED_RESOURCE / CONFLICTING_VALUES / INVALID_FIELD
  detail: string       // 脱敏后的人读说明；冲突时列出来源标识与摘要
}
```

### 9.4 行为口径矩阵

| 输入情形 | 快照行为 | completeness |
| --- | --- | --- |
| 空 Bundle（`entry` 为空数组） | 六维均无条目；`missing[]` 每维一条 `NO_ENTRIES`；`demographics = null`；`risk` 为空结论；`strippedFields[]` 为空 | 六维 `absent` |
| 非 Bundle 输入 | 六维统一记 `INVALID_FIELD`，不出域有效条目 | 六维 `absent` |
| 部分数据（仅人口学 + 诊断） | 有数据维度按口径组装；其余维度 `NO_ENTRIES`；缺失维度不补零 | 有数据维 `present`，缺数据维 `absent` |
| 冲突数据（同维多来源互斥） | 冲突条目 / 字段置 `null` 或打 `conflict` 标记；`missing[]` 追加 `CONFLICTING_VALUES`；其余有效条目保留 | 该维 `partial` |
| 非法字段（日期 / 编码 / 状态非法） | 非法字段 `null`；`missing[]` 追加 `INVALID_FIELD`；条目视情况保留 | 该维 `partial` |
| 含直接标识符 | 标识符剥离入 `strippedFields[]`；不出域原值 | 不影响维度完整性判定 |
| 非法 `asOf` | 抛 `TypeError`，不产出“看起来正常”的空画像 | — |

### 9.5 快照字段字典

| 路径 | 类型 | 可空 | 说明 | 来源资源 | 脱敏 |
| --- | --- | --- | --- | --- | --- |
| `version` | string | 否 | 快照契约版本，固定 `v1` | 切片常量 | — |
| `patientRef` | string | 是 | 内部患者引用 `Patient/{id}` | Patient | 归一 |
| `asOf` | string | 否 | 回显时间戳 | 入参 | — |
| `demographics` | object \| null | 是 | 人口学维度容器 | Patient | 见 3.2 / 6.2 |
| `demographics.birthDate` | string | 否 | 出生日期原始精度 | Patient.birthDate | 直出策略见 R-4 |
| `demographics.gender` | enum | 否 | 出生性别 | Patient.gender | — |
| `demographics.ageYears` | number | 否 | 整年年龄 | birthDate + asOf | 派生 |
| `diagnoses[]` | array | 否 | 诊断条目 | Condition | — |
| `diagnoses[].code` | string | 否 | 诊断编码 | Condition.code | — |
| `diagnoses[].system` | string | 是 | 编码系统 | Condition.code.coding.system | — |
| `diagnoses[].display` | string | 是 | 展示名 | Condition.code.coding.display | — |
| `diagnoses[].onsetDate` | string | 是 | 起病日期 | onsetDateTime / recordedDate | — |
| `diagnoses[].clinicalStatus` | string | 是 | 临床状态 | clinicalStatus.coding | — |
| `medications[]` | array | 否 | 用药条目 | Statement / Request | — |
| `medications[].code` | string | 否 | 药品编码 | medicationCodeableConcept.coding | — |
| `medications[].system` | string | 是 | 编码系统 | 同上 | — |
| `medications[].display` | string | 是 | 药品名称 | medicationCodeableConcept.text | — |
| `medications[].status` | string | 是 | 用药状态 | Statement / Request.status | — |
| `medications[].authoredOn` | string | 是 | 用药时间 | effectiveDateTime / authoredOn | — |
| `labs[]` | array | 否 | 检验观察项 | Observation | — |
| `labs[].code` | string | 否 | 检验项编码 | Observation.code.coding | — |
| `labs[].display` | string | 是 | 展示名 | Observation.code.coding.display | — |
| `labs[].value` | number | 是 | 结果数值 | valueQuantity.value | — |
| `labs[].unit` | string | 是 | 单位 | valueQuantity.unit | — |
| `labs[].effectiveAt` | string | 是 | 检验时间 | effectiveDateTime / issued | — |
| `labs[].conflict` | boolean | 否 | 同编码同时点冲突标记 | 切片判定 | — |
| `followups[]` | array | 否 | 随访条目 | Encounter / Appointment | — |
| `followups[].plannedAt` | string | 是 | 计划 / 预约时间 | period / start / requestedPeriod | — |
| `followups[].status` | string | 是 | 状态 | Encounter / Appointment.status | — |
| `followups[].kind` | enum | 否 | 来源类型 | 资源本体 | — |
| `risk` | object | 否 | 风险维度容器 | RiskAssessment | 敏感 |
| `risk.level` | enum | 是 | 分级 `low / medium / high` | prediction[0].qualitativeRisk | 敏感 |
| `risk.score` | number | 是 | 定量分值 | prediction[0].probabilityDecimal | 敏感 |
| `risk.basis` | string[] | 否 | 依据来源列表 | 资源追溯 | 引用归一 |
| `missing[]` | array | 否 | 缺失 / 冲突 / 无效项 | 切片判定 | detail 脱敏 |
| `missing[].dimension` | string | 否 | 所属维度 | 切片判定 | — |
| `missing[].code` | string | 否 | 原因码枚举 | 切片判定 | — |
| `missing[].detail` | string | 否 | 人读说明（脱敏） | 切片判定 | 脱敏 |
| `completeness` | object | 否 | 六维完整性 | 切片判定 | — |
| `completeness.{dimension}` | string | 否 | `present / partial / absent` | 切片判定 | — |
| `redaction` | object | 否 | 脱敏容器 | 切片判定 | — |
| `redaction.strippedFields[]` | string[] | 否 | 剥离字段清单 | 切片判定 | — |

### 9.6 纯函数不变量清单

| 编号 | 不变量 |
| --- | --- |
| I-1 | 同一 `bundle` + 同一 `options.asOf` 两次调用，快照深相等 |
| I-2 | 函数内不读取系统时钟、不读取环境变量、不访问文件 / 网络 / 数据库 |
| I-3 | 不修改入参 Bundle；入参不可变假设被违反时，切片只读取不回写 |
| I-4 | 快照 `version` 恒为 `v1`；原因码取值仅限第 8.1 节枚举 |
| I-5 | 任何被剥离的直接标识符不得出现在快照正文、`detail` 或展示名中 |
| I-6 | 缺数字段为 `null` 或空集合，永不出域补零值 / 推算值 |
| I-7 | 冲突条目不静默取一；`CONFLICTING_VALUES` 必须伴随置空字段 / 条目或 `conflict` 标记 |
| I-8 | `asOf` 非法时抛 `TypeError`，不允许用系统时钟兜底产出空画像 |

### 9.7 类型定义（契约参考）

> 以下类型与实现 `src/bff/agents/healthProfile.ts` 对齐；后续实现以本节结构为准，字段名 / 原因码枚举不得漂移。

```typescript
type ProfileDimension = 'demographics' | 'diagnoses' | 'medications' | 'labs' | 'followups' | 'risk';
type ProfileMissingCode = 'NO_ENTRIES' | 'UNSUPPORTED_RESOURCE' | 'CONFLICTING_VALUES' | 'INVALID_FIELD';
type DimensionCompleteness = 'present' | 'partial' | 'absent';

interface ProfileMissing {
  dimension: ProfileDimension;
  code: ProfileMissingCode;
  detail: string;
}

interface ProfileDemographics {
  birthDate: string;
  gender: 'male' | 'female' | 'other' | 'unknown';
  ageYears: number;
}

interface ProfileDiagnosis {
  code: string;
  system: string | null;
  display: string | null;
  onsetDate: string | null;
  clinicalStatus: string | null;
}

interface ProfileMedication {
  code: string;
  system: string | null;
  display: string | null;
  status: string | null;
  authoredOn: string | null;
}

interface ProfileLab {
  code: string;
  display: string | null;
  value: number | null;
  unit: string | null;
  effectiveAt: string | null;
  conflict: boolean;
}

interface ProfileFollowup {
  plannedAt: string | null;
  status: string | null;
  kind: 'encounter' | 'appointment';
}

interface ProfileRisk {
  level: 'low' | 'medium' | 'high' | null;
  score: number | null;
  basis: string[];
}

interface HealthProfileSnapshot {
  version: 'v1';
  patientRef: string | null;
  asOf: string;
  demographics: ProfileDemographics | null;
  diagnoses: ProfileDiagnosis[];
  medications: ProfileMedication[];
  labs: ProfileLab[];
  followups: ProfileFollowup[];
  risk: ProfileRisk;
  missing: ProfileMissing[];
  completeness: Record<ProfileDimension, DimensionCompleteness>;
  redaction: { strippedFields: string[] };
}

declare function buildHealthProfile(
  bundle: unknown,
  options: { asOf: string },
): HealthProfileSnapshot;
```

> 配套辅助函数 `missingCodesFor(snapshot, dimension)`：返回某维命中的原因码集合，供前端按码渲染文案；不改变快照内容。

## 10. 验收与后续路线（任务点 9）

### 10.1 本切片验收标准

| 验收项 | 标准 |
| --- | --- |
| 纯函数性 | 单测覆盖：函数体无 IO 调用、无系统时钟读取；相同输入两次调用结果深相等 |
| 空数据用例 | 空 Bundle → 六维 `absent`，每维一条 `NO_ENTRIES`；无补零、无推算值 |
| 部分数据用例 | 仅部分维度有记录 → 有数据维 `present / partial`，其余 `absent`；缺失维度字段为 `null` 或空集合 |
| 冲突数据用例 | 构造互斥多来源 → 冲突条目 `null` / `conflict` 标记，`missing[]` 出现 `CONFLICTING_VALUES`，且未静默选取任一来源 |
| 脱敏用例 | 含姓名 / 证件号 / 住址 / 电话 / 照片 → 原值不出域，`strippedFields[]` 列明剥离字段 |
| 契约一致性 | 快照字段名、`version = 'v1'`、原因码枚举、缺失项结构与第 9 章一致；契约测试拦截漂移 |
| 门禁 | 本阶段不跑仓库门禁；后续实现切片时按主仓口径跑 tsc / 单测（见元信息门禁状态） |

### 10.2 测试用例目录（与 `tests/unit/healthProfile.test.ts` 对齐）

| 用例号 | 夹具描述 | 输入要点 | 预期断言 | completeness | 原因码 |
| --- | --- | --- | --- | --- | --- |
| T-01 | 空 Bundle | `entry` 为空数组；`asOf` 合法 | 六维空集合；`missing[]` 六条 `NO_ENTRIES`；`demographics = null`；`risk = { level: null, score: null, basis: [] }`；`strippedFields[]` 为空 | 六维 `absent` | `NO_ENTRIES` |
| T-02 | 非 Bundle 输入 | `resourceType` 非 `Bundle` | 六维统一 `INVALID_FIELD`；不出域有效条目 | 六维 `absent` | `INVALID_FIELD` |
| T-03 | 非法 asOf | `asOf` 不可解析 | 抛 `TypeError`；不用系统时钟兜底 | — | 参数错误 |
| T-04 | 人口学 + 一条诊断 | Patient + Condition（ICD-10 编码） | `patientRef = Patient/{id}`；`demographics` 含 `birthDate / gender / ageYears`；诊断条目字段对齐 3.3；其余维 `absent` | demographics / diagnoses `present`，其余 `absent` | `NO_ENTRIES` |
| T-05 | 非 laboratory 检验观察项 | Observation 类别 `vital-signs` | labs 集合为空；不编造数值 | labs `absent` | `UNSUPPORTED_RESOURCE` |
| T-06 | birthDate 缺失 | 仅 Patient.gender，无 birthDate | `demographics = null`；不用年龄 0 兜底 | demographics `absent` | `INVALID_FIELD` |
| T-07 | 多 Patient 出生日期冲突 | 两个 Patient，`birthDate` 不一致 | `demographics = null`；不取第一条；`patientRef` 仍指向首个 id（引用不是结论） | demographics `partial` | `CONFLICTING_VALUES` |
| T-08 | 检验同编码同时点冲突 | 同 LOINC + 同 `effectiveAt` 两条不同数值 | 两条均保留并标 `conflict = true`；数值不被覆盖 | labs `partial` | `CONFLICTING_VALUES` |
| T-09 | 风险分级互斥 | 两个 RiskAssessment：`high` 与 `low` | `level = null`、`score = null`；`basis` 保留两条依据 | risk `partial` | `CONFLICTING_VALUES` |
| T-10 | 纯函数确定性 | T-04 夹具连续调用两次 | 两次快照深相等；无 IO / 时钟读取 | 同 T-04 | — |
| T-11 | 整年年龄边界 | 生日前一天 / 生日当天 / 未来日期 / 非法日期 | 生日前一天仍算上一岁；生日当天进位；未来 / 非法 → `null` | — | `INVALID_FIELD` |
| T-12 | 标识符脱敏 | Patient 含姓名 / 证件号 / 电话 | 序列化快照不含原值；`strippedFields[]` 列明 `identifier / name / telecom` | 不影响完整性 | — |
| T-13 | 无分级仅有定量分值 | RiskAssessment 有 `probabilityDecimal` 无分级 | `score` 保留；记 `UNSUPPORTED_RESOURCE` | risk `partial` | `UNSUPPORTED_RESOURCE` |
| T-14 | 未识别风险分级 | qualitativeRisk 编码不在 `low / medium / high` 映射 | `level = null`；记 `UNSUPPORTED_RESOURCE` | risk `partial` | `UNSUPPORTED_RESOURCE` |
| T-15 | 无任何 RiskAssessment | 无风险评估资源 | `risk` 为空结论；维度 `absent` | risk `absent` | `NO_ENTRIES` |

### 10.3 后续三步路线

| 步骤 | 内容 | 前置条件 | 是否需拍板 |
| --- | --- | --- | --- |
| 第 1 步：接只读数据源 | 经只读通道接入 FHIR 资源（FHIR 网关 / 只读视图 / 只读库连接），输入对象由内存 Bundle 替换为只读拉取结果；读取连接保持只读，不写业务库 | 数据源接入方式与网关选型拍板（11.1、11.4） | **是** |
| 第 2 步：契约固化 | 冻结快照结构、原因码字典、标签版本口径；补契约测试与类型校验；口径变更走版本升级 | 第 1 步完成或并行推进 | 否（治理归属需确认，11.3） |
| 第 3 步：权限门禁接入 | 接入 `patient_profile:read` 权限码；角色映射经 `RolePolicy` / `role_policy` 单一出口；定义业务日志留痕；敏感维度按拍板结果开放或二次授权 | 第 2 步契约冻结；二次授权口径拍板 | **是**（敏感维度授权） |

### 10.4 待拍板节点汇总

| 节点 | 所属步骤 | 待决内容 |
| --- | --- | --- |
| 数据源接入方式 | 第 1 步 | FHIR 网关 / 只读视图 / 库直连只读，三选一或组合 |
| 敏感维度二次授权 | 第 3 步 | risk 维度是否需附加权限码、二次确认或审批留痕 |
| **PHI 码收窄的细化路线** | 第 3 步（S45 新增） | ① 维持现状（admin 必须显式持码）/ ② 仅允许部分 admin 角色 / ③ admin 需二次确认；三方案影响面见 §7.6.4，拍板前不落地 |
| 标签版本治理归属 | 第 2 步 | 标签口径与版本升级由哪个服务 / 团队维护 |
| FHIR 网关选型 | 第 1 步 | 标准 FHIR 服务器 vs 既有 BFF 适配层 |

### 10.5 接入前能力：本地合成 FHIR 源（S46-C1/C2）

真实数据源（网关 / 只读视图 / 库直连）仍待拍板（10.4、11.1），但「接入之后必须成立的能力」可以先做实并留证：
用**纯本地合成 FHIR 源**把 `healthProfileSourcePort` → `fhirMapping` → 分页/next 解析 → lookback 过滤 →
`evidenceBuckets` → `fieldProvenance` 全链路真跑起来。合成源不是「假数据演示」，而是**契约级替身**：
它走生产判定链（配置自检 → 分页裁决 → 同源校验 → 跳数上限 → 循环检测 → content-type/JSON/Bundle 形状校验 →
状态码→错误码映射 → OperationOutcome 证据码 → 分页拒绝分桶），只把最后一跳 HTTP 换成进程内函数。

| 设计点 | 取舍 | 理由 |
| --- | --- | --- |
| 是否新增 `HEALTH_PROFILE_SOURCE=fixture` | **不新增** | 新增 kind 要牵动 `ProfileSourceKind` 联合、`SWITCH_DISPATCH_TARGETS`、前端 `ProfileSourceKindView`、切换闸计划器与契约文档；为「只在测试/演练启用」的能力付契约代价不划算 |
| 复用哪条装配 | 复用 `FhirGatewayHealthProfileSource` + 注入进程内合成传输 | `descriptor.kind` 如实为 `fhir-gateway`、`transport='http-fhir'`、`authMode='bearer-token'`、`writePolicy='read-only'`；`resolveHealthProfileSourcePort({kind:'fixture'})` 抛 `INVALID_CONNECTION_STRING`，证明合成源**进不了现网装配** |
| 网络 | `FIXTURE_BASE_URL='http://127.0.0.1:9/fhir-fixture'`（loopback、端口占位、从不连接） | `networkUsed` 恒 `false` 且有断言；把 `globalThis.fetch` 换成抛错桩后仍能读出条目（`fetchCalled=0`） |
| 令牌 | `FIXTURE_LOCAL_TOKEN`（≥16 字符）只存在于模块内 | 不写 `.env`、不进错误日志、不发生成错误消息 |
| fail-closed | 空 `bundles` / `pageSize` 非正整数 / 非 `Bundle` 形状 → 构造期抛 `PROFILE_READ_QUERY`；**未知 `patientRef` 显式拒绝** | 不返回空 Bundle —— 否则「没配」会被误读成「没数据」，与 memory 源的语义差必须显式化 |
| 超时 | `fault.delayMs >= request.timeoutMs` **不 sleep、直接抛 `PROFILE_READ_TIMEOUT`** | 声明耗时越限即按中止处理，避免 CI 计时抖动把断言变成 flaky |
| 观测口径 | 合成传输不写 `healthProfileFhirTransportMetrics` 的 requests/bytes（那只能由真实 fetch 传输写） | 但非 2xx 分支、OperationOutcome 证据码、分页拒绝分桶是**真实副作用**，仍会被计入 |

**对拍结论（字段级）**：RICH 包（8 条目 / 3 页）经合成源读出后 `buildHealthProfile(off, RICH_AS_OF)` 与内存源 golden
**逐字相等**（差异列表为空），快照键恰 12、信封顶层恰 5；唯一允许不同的是信封层 `source`（`memory` → `fhir-gateway`）
与 `read` 段（两者皆 `null`）。enforce 模式差异仅三处，且全部可解释：新增 3 条 `INVALID_FIELD`
（`effective-at-after-as-of`、`unit-not-declared:IU/L`、`unit-not-declared:mmol/L`）+ `labs` 由 `present` 降 `partial`，
**六维取值本身零变化**（映射层不回写展示值）。`UNMAPPED_UNIT` 白名单语义据此定死：原值原串带回 + 明说「没映射、不猜换算」，
不是「放行错值」。

**同批揭示的既有口径（只登记，未改）**：`entryEventTime` 的事件时间候选不含 `Appointment.start` / `requestedPeriod`，
故未来随访条目落在 `retainedUndated` 而非 `droppedFuture`；因此 `retained + droppedFuture + droppedOlder = totalEntries`
仍成立，`undated` 是 `retained` 的子集而非第四桶。是否把随访时间纳入候选，随 lookback 灰度取值一并拍板（11.x）。

## 11. 风险与未决项（任务点 10）

### 11.1 真实数据源接入方式（待拍板）

| 项 | 说明 |
| --- | --- |
| 待决问题 | 画像数据从哪里只读获取：标准 FHIR 服务器、既有 BFF 适配层输出的只读视图，还是院内库只读连接 |
| 风险 | 不同接入方式对编码系统覆盖、日期口径、资源完整度影响不同；未拍板前不落地读取通道 |
| 约束 | 无论哪种方式，读取侧必须只读；不写业务库、不写 `audit.*`；院内主库 `jlmedaios` 写入须单独审批 |

### 11.2 敏感维度二次授权（待拍板）

| 项 | 说明 |
| --- | --- |
| 待决问题 | risk 风险分层是否在 `patient_profile:read` 之外要求附加授权码（`patient_profile:risk:read`）、二次确认或审批留痕 |
| 风险 | 风险分级属高敏感结论；授权过宽违反最小必要，过严影响临床使用 |
| 当前状态 | 拍板前 risk 维度在快照结构中保留，但读取通道不开放 |

### 11.3 标签版本治理归属（待拍板）

| 项 | 说明 |
| --- | --- |
| 待决问题 | 标签口径定义、版本升级、废弃下线的归属服务 / 团队；变更记录与生效评审流程 |
| 风险 | 无归属则口径易被静默修改，违反“旧版本结果不可原地改写”规则 |
| 约束 | 任何实质口径变更必须升版本，旧版本快照按原口径留存 |

### 11.4 FHIR 网关选型（待拍板）

| 项 | 说明 |
| --- | --- |
| 待决问题 | 独立标准 FHIR 服务器，还是复用既有 BFF 适配层做资源归一；编码系统（LOINC / SNOMED CT / RxNorm / ICD-10）映射在哪一层完成 |
| 风险 | 选型决定后续接入成本、编码映射维护位置与只读边界能否守住 |
| 约束 | 选型结论落地前，第 1 步不启动 |

### 11.5 其他风险与待细化口径

| 编号 | 风险 / 待细化项 | 处置口径 |
| --- | --- | --- |
| R-1 | 编码系统覆盖不全（本地目录编码无法映射到 RxNorm / SNOMED CT） | 本地编码以 `LOCAL` 标识保留；映射表在数据源接入阶段补齐 |
| R-2 | 时区与日期口径（检验 / 随访时间跨时区） | `asOf` 与日期字段统一按 ISO 口径；当前年龄按 UTC 计算；时区换算规则在契约固化阶段明确 |
| R-3 | 多来源冲突仲裁规则需进一步细化（诊断 / 用药 / 随访的跨来源状态合并、方法优先级） | 当前口径：不可判定即置 `null` + `CONFLICTING_VALUES`；细化规则随标签版本迭代 |
| R-4 | `birthDate` 直出策略 | 当前实现保留 `demographics.birthDate`；是否收口为仅输出整年年龄、是否在特定授权下返回出生日期，列入脱敏策略复评 |
| R-5 | 后续若引入跨患者聚合输出 | 不属于本域当前范围；引入前单独做最小必要与再识别风险评审 |
| R-6 | 文本型检验结果（`valueString`）未纳入 | 本版切片 `value` 仅支持数值型；文本结果支持列入后续版本 |

### 11.6 未决项追溯表

| 编号 | 未决项 | 影响章节 | 需要拍板方 | 阻塞步骤 |
| --- | --- | --- | --- | --- |
| D-1 | 真实数据源接入方式 | 2.5、10.3、11.1 | 用户 / 架构 | 第 1 步 |
| D-2 | 敏感维度二次授权 | 3.7、7.1、7.3、11.2 | 用户 / 安全合规 | 第 3 步 |
| D-3 | 标签版本治理归属 | 4.2、11.3 | 用户 / 产品 / 研发管理 | 第 2 步 |
| D-4 | FHIR 网关选型 | 5.1、11.4 | 用户 / 架构 | 第 1 步 |
| D-5 | `birthDate` 直出策略 | 6.2、11.5 R-4 | 安全合规 | 第 2 步 |

### 11.7 画像访问审计口径预留（S27-C3，默认关闭）

**为什么现在做口径、不现在接库**：画像属 PHI 派生视图，`patient_profile:read` 的每次读取都应可回答「谁、何时、凭哪个码、看了谁的画像、结果如何」；但审计链写入需等 seq1647 备份授权，因此本轮只冻结**口径**与**调用点**，不写 `audit.*`、不建表。

**口径（`src/bff/agents/profileAccessLog.ts`，纯函数，零 IO）**：

| 项 | 口径 |
| --- | --- |
| 事件名 | `profile_access` |
| 字段集（顺序即输出键序） | `event / patientRefHash / hashAlgorithm / actorId / permissionCode / outcome / occurredAt / asOf / source / mappingMode / labelRegistryVersion` |
| 患者引用 | 仅 `sha256:<64 hex>` 哈希（同人可关联、不可反查）；**不落原文**，也不落姓名 / 证件号 / 电话 / 生日 |
| 操作者 | `actorId` = 认证主体 id；未登录为 `null` |
| 结果码字典 | `OK / PERMISSION_DENIED / BAD_REQUEST / INTERNAL_ERROR`（新增码必须同步数组与本节） |
| 输出 | 单行结构化 JSON（无换行），sink 只做 append |
| 开关 | `MEDMUSE_PROFILE_ACCESS_LOG`，**默认 off**；只认 `on`（大小写/空白不敏感），未知取值一律 off（fail-safe） |

**接入点（已落地，但 off 时整链路短路）**：`GET /api/v1/patient-profile/:patientRef` 的四个出口——权限拒绝、`patientRef` 非法、读取成功、内部错误——均调用同一 `recordProfileAccess()`；信封同源字段（`mappingMode` / `labelRegistryVersion`）一并入事件，保证日志与响应口径可对齐。

**seq1647 备份授权到位后的上线步骤**：

1. 先备份 `audit.*` 并留存校验和（授权前置条件，不跳过）；
2. 把 `DEFAULT_PROFILE_ACCESS_SINK` 从 `console.info` 换成审计链 sink（只改 sink，不改字段集与调用点）；
3. 灰度：先在 `jl_s10_it` 以 `MEDMUSE_PROFILE_ACCESS_LOG=on` 跑 profile-a 批次，比对「事件条数 = 200 次数 + 403 次数 + 400 次数 + 500 次数」；
4. 院内开通前复核三项：无直接标识符、哈希不加盐的再识别风险评估、日志保留期与访问权限（谁能读这份日志）；
5. 保留期与检索口径入运维手册后，才允许默认 on。

**本轮明确未做**：未写 `audit.*`、未建表、未改既有审计中间件、未向院内发通知；`MEDMUSE_PROFILE_ACCESS_LOG` 保持默认 off。

## 12. 附：合规留痕与参考

### 12.1 本次未做事项（合规留痕）

- 未编写或修改任何实现代码，未改动仓库除本设计文档外的其它文件；
- 未连库、未落库、未写院内主库 `jlmedaios`，未写任何业务库与 `audit.*`；
- 未运行 tsc / lint / 单测 / 集成测试门禁（由主流程统一执行）；
- 未 `git add` / `commit` / `push`；
- 本文档未声称已接入真实数据源；所有数据源、权限、授权相关结论均为后续路线或待拍板项。

### 12.2 既有代码出口引用

| 出口 | 仓库路径 | 用途 |
| --- | --- | --- |
| 切片实现 | `src/bff/agents/healthProfile.ts` | 纯函数最小切片；契约与第 9 章对齐 |
| 切片单测 | `tests/unit/healthProfile.test.ts` | 空数据 / 部分数据 / 冲突数据 / 纯函数边界用例 |
| Java 角色 / 权限策略 | `services-java/jlmedaios-monolith/src/main/java/com/jlmedaios/monolith/common/RolePolicy.java` | 角色门禁 / 权限码判定单一出口 |
| Java 角色门禁 | `services-java/jlmedaios-monolith/src/main/java/com/jlmedaios/monolith/common/RoleGate.java` | 门禁封装 |
| Python 角色策略 | `services-python/app/core/role_policy.py` | Python 侧判定单一出口 |
| BFF 鉴权口径 | `src/bff/authz.ts` | 三侧对齐不变量 |
| 静态棘轮 | `scripts/ci/authz-bypass-scan.ts` | 拦截内联角色判断 |
| 既有持久化实体（只读参照） | `services-java/.../patient_profile/entity/PatientProfile.java` | 既有 `patient_profile` 表实体；本域不回写 |

### 12.3 术语表

| 术语 | 含义 |
| --- | --- |
| 健康画像快照（HealthProfileSnapshot） | 由最小切片函数返回的结构化派生结果，含六维视图、缺失项、完整性与脱敏清单 |
| 维度（Dimension） | 画像的六个固定分组之一：demographics / diagnoses / medications / labs / followups / risk |
| 标签（Tag） | 在快照之上表达的可复用派生结论，命名 `{dimension}:{slug}:{version}` |
| 原因码（Missing Code） | 描述记录缺失 / 冲突 / 无效的结构化枚举，见第 8.1 节 |
| 完整性（Completeness） | 维度数据充实度：`present / partial / absent` |
| 脱敏（Redaction） | 出域前剥离直接标识符的处置；剥离字段记录于 `strippedFields[]` |
| 只读派生视图 | 不写入业务库、不改变源数据，仅由输入对象计算得出的视图 |
| FHIR R4 | 医疗健康信息交换标准第四版（R4）；本文档资源映射基于 R4 资源类型 |
| 编码系统（Code System） | 术语编码的标准体系：LOINC / SNOMED CT / RxNorm / ICD-10 / UCUM |
