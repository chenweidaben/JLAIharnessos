# r44 / S25 巡检简报 · 画像前端只读视图 + FHIR R4 映射层 + 标签版本治理

- **巡检时间**：2026-12-13 16:19（UTC+8）
- **轮次 / 阶段**：r44 / S25（承接 r43 / S24 收口 `dc3630de`，三端 MATCH）
- **代码提交**：`1cb8869bacd72da4c84b70e5028af3b201232580`（提交时点实测）
- **分支**：`consult-agent-m86`；origin=gitcode、mirror=GitHub
- **本轮定位**：在**不依赖任何拍板**的前提下，把画像域补齐「可上屏、可映射、可治理」三块纯增量：前端只读视图、FHIR R4 映射工具层、标签版本 registry

---

## 一、交付内容

### C1 画像前端只读视图（web）

| 项 | 内容 |
| --- | --- |
| API 层 | `web/src/api/healthProfile.ts`：与 BFF 契约对齐的 12 键快照类型 + `getPatientProfile` / `getProfileContract`（只读，无写接口） |
| 组件 | `web/src/components/healthProfile/HealthProfilePanel.tsx`：六维卡片（人口学/诊断/用药/检验/随访/风险分层）+ `completeness` 标签 + 缺失原因码明细 + `redaction.strippedFields` |
| 零重算 | 年龄直接消费服务端 `ageYears`（测试用 `birthDate=1980-02-29` 且 `ageYears=46` 验证前端不会自行推算）；完整性、缺失码、风险分级全部服务端值 |
| 未接数据源 | `realDataSourceConnected=false` 时页头常驻 `Alert`：「未接真实数据源」+ 明确写出 `realDataSourceConnected=false`、当前 `source`、不代表院内真实数据 |
| 冲突态不留白 | `demographics=null` → 「多条 Patient 来源互斥，按契约整维置空，不合并、不取其一」；`lab.conflict=true` → 「冲突值」标签 + 两值均展示 + 「不自动取舍」；`risk.level=null` → 「风险分层未识别（level=null），不按分值反推分级」 |
| 组件测试 | 5 例：正常态（六维齐全 + all present）/ 部分缺失（空态文案 + NO_ENTRIES + partial/absent）/ 冲突态（人口学置空 + 2 条冲突检验 + 风险 level=null）/ 未接数据源（false 显示横幅）/ 反向断言（`realDataSourceConnected=true` 时横幅必须消失，防止横幅写死成假绿） |
| mock 方式 | 复用既有 `vi.mock('@/api/…')` 模块工厂 + `makeSnapshot/makePayload` 覆写工厂，未新造第二套测试基座 |

### C2 FHIR R4 映射层（`src/bff/agents/fhirMapping.ts`，纯函数、零 IO、不连库）

| 能力 | 口径 |
| --- | --- |
| 编码体系白名单 | LOINC `http://loinc.org`、SNOMED CT `http://snomed.info/sct`、RxNorm `http://www.nlm.nih.gov/research/umls/rxnorm`、ICD-10 `http://hl7.org/fhir/sid/icd-10`、本地 `LOCAL`；另按维度限定允许集（labs 仅 LOINC/LOCAL 等） |
| 未知体系 | `UNSUPPORTED_CODE_SYSTEM`，**原始 system 与 code 原样带回**，不静默丢弃、不本地翻译 |
| 体系不允许 | `CODE_SYSTEM_NOT_ALLOWED`（如 ICD-10 编码出现在 labs） |
| 单位归一 | 仅已声明确定性换算：质量 g/kg/mg/ug/ng、体积 L/dL/mL/uL、长度 m/cm/mm、时间 h/min/s、计数 `{count}`，以及同族复合单位（`mg/dL → g/L`）；溢出型单位（mmol/L、IU/L、mmHg、%、10^9/L）→ `UNMAPPED_UNIT`，不借摩尔质量等外部常量 |
| 时间归一 | `before / after / missing` 三态（**instant 比较**而非字符串比较，`+08:00`/`-05:00`/`Z` 同一瞬间判 before 且相等判 before）；非法格式单列 `invalid` → `INVALID_FIELD` |
| 单测 | 7 例覆盖四类必测（未知体系、未映射单位、缺失 `effectiveAt`、时区边界）+ 精确换算（5 mg/dL → 0.05 g/L、175 cm → 1.75 m、2 kg → 2000 g）+ `asOf` 非法抛 `TypeError` |

> 本层为**下游可复用工具**，不改变 `buildHealthProfile` 既有输出；真实数据源接入与「映射放在哪一层」仍待拍板。

### C3 标签版本治理（`src/bff/agents/healthProfileLabels.ts`，纯函数 + 只读 registry）

| 项 | 内容 |
| --- | --- |
| registry | `PROFILE_LABELS_V1` 9 条（与设计 §4.4 一致）：`demographics:sex:v1`、`diagnoses:chronic_condition:v1`、`medications:active_medication:v1`、`labs:abnormal_lab:v1`、`followups:upcoming:v1`、`risk:high_risk:v1`、`diagnoses:acute_condition:v1`、`labs:trend_worsening:v1`、`followups:overdue:v1`；每条含键 / 显示名 / 口径 / 来源字段 / 敏感 / `requiresSecondaryAuth` / 状态；`Object.freeze` 双重冻结 |
| 迁移 | `migrateLabelsToV1`：v0（`dimension:slug`、或显式 `:v0`）补齐 `:v1` 并标 `migratedFrom='v0'`；**未登记标签整批失败**（`UNKNOWN_LABEL`，带回 failures 明细与仅作诊断的 accepted）；`v2+` → `NEWER_VERSION`；结构非法 → `MALFORMED_LABEL` |
| 敏感维度 | `risk:high_risk:v1` 标 `sensitive=true` + `requiresSecondaryAuth=true`；单测断言 `ALL_HEALTH_PROFILE_PERMISSION_CODES` 仍只有 `patient_profile:read`、`PROFILE_READ_DEFAULT_ROLES` 仍为空 —— **仅元数据，不改任何权限行为**，等拍板后再启用 |
| 单测 | 6 例：registry 完整性/只读、敏感标签唯一性、v0→v1 填充、未知标签拒绝、v2 拒绝、未登记键 `getProfileLabel` 返回 null（不模糊匹配） |

**设计文档口径冲突（本轮按示例键实现，已登记待拍板）**：设计 §4.1 文字要求 slug 用连字符，但 §4.3/§4.4 示例键实际使用下划线（`chronic_condition` / `active_medication` / `abnormal_lab` / `high_risk`）。本轮以**已登记示例键**为准，slug 正则同时接受 `-` 与 `_`；是否需要统一为单一分隔符请拍板。

---

## 二、门禁实跑结果（本机实测）

| 门禁 | 结果 |
| --- | --- |
| 根 `tsc --noEmit` | **exit 0** |
| web `tsc --noEmit` | **exit 0**（首跑 1 处错误：测试里 `CONTRACT` 缺 `ProfileContractEnvelope` 标注导致 `string[]` 不能赋给 `ProfileMissingCode[]`，已修） |
| lint 棘轮 | **1291 error / 511 文件**，与基线逐字持平（`fhirMapping.ts` 首跑 3 处：`array-type` ×1、`prefer-nullish-coalescing` ×2，已改为 `T[]` 与 `??=`） |
| 根单测 | **files=2235/2235，tests=17566，pass=17566，fail=0**（耗时 214.2s；基线 2233/17553 → +2 文件 / +13 例） |
| golden | **PASS**，exit=0 |
| pytest | **46 passed** |
| Java 聚合编译 | **15 模块 SUCCESS** |
| monolith release17 主源 | **655 源 SUCCESS** |
| monolith release17 测试源 | **119 源 SUCCESS** |
| PG 集成批次 | anchor-a **42** / anchor-b **6** / anchor-cd **45** / anchor-e **4** / profile-a **4**，全部 0 fail |
| 前端定向（单独跑） | `AnchorReviewBoard` **27/27**（195.07s）；`HealthProfilePanel` **5/5**（17.53s） |
| 旁路扫描全量 | **PASS**：画像门禁 3/3；Java 门禁调用点 5/5；Python 配置/路由规则各 1；TS 内联 0 |

本轮无 Java/Python 权限面改动，故未重复植入反证（r43 已取证的 TS/Java/Python 三侧反证结论仍有效，扫描棘轮每轮照跑）。

---

## 三、边界与不变项

- 院内主库 `jlmedaios`：**零写入且零读取**（本轮未对其执行任何 SQL；PG 集成仅用 `jl_s10_it`）。
- **未建任何新表**：`health_profile_bundles` 仍不存在于测试库，等数据源方案拍板后随迁移落地。
- 审计链：等 `seq1647` 备份授权，**未写 `audit.*`**。
- 四开关保持默认关闭；webhook 仅 loopback mock；漂移 DDL 只读，未选型。
- `java-monolith-it` 与 monolith `mvn -B test` **仍未执行**（JDK21 未装），不计入通过项；monolith 编译仍报 4 条 Lombok `callSuper` 警告（未处理，照旧登记）。
- 提交方式：追加提交 + fast-forward 推送，无 `--amend`、无强推。
- 本轮无 `JAVA_ROLE_SCAN.gateBaseline` 变更（保持 r43 的 `{5,1}`，性质仍是「门禁调用点增加」而非放宽）。

---

## 四、三端 SHA 逐字核对

```
HEAD    = 1cb8869bacd72da4c84b70e5028af3b201232580
origin  = 1cb8869bacd72da4c84b70e5028af3b201232580
mirror  = 1cb8869bacd72da4c84b70e5028af3b201232580
```

`git ls-remote <remote> refs/heads/consult-agent-m86` 正则提取，三端 **MATCH**。（简报提交后二次核对，最终 HEAD 以 `git log -1` 为准。）

---

## 五、需拍板

**画像域**
1. 真实数据源接入方式：FHIR 网关 or 直连只读库？（直接决定 C2 映射层放在 BFF 还是网关侧）
2. `risk` 敏感维度是否启用二次授权？（registry 已标 `requiresSecondaryAuth=true`，当前**不生效**）
3. 标签版本治理归属（画像域 / 数据平台 / 独立服务）？
4. FHIR 网关选型（自建 / 商用 / 开源）？
5. `birthDate` 是否直出（当前只出 `ageYears` 派生值）？
6. **新增**：标签 slug 分隔符统一为 `-` 还是 `_`（设计文档 §4.1 与 §4.3 自相矛盾，本轮兼容两种）？

**既有**
- 审计链 `seq1647` 备份授权；GitCode token 轮换；pagefile 迁 D 盘或固定大小；本机是否装 JDK21；`pgcrypto.dll` 白名单/换 DLL；`.env` 的 `DATABASE_URL` 是否改 `jl_s10_it`；漂移 DDL（256/339/349/350/369）A/B/C 选型；`MultiTenantService` 是否立项；Lombok `callSuper` 警告；`authz-bypass-scan` 的 `.ts` 命名偏差。

---

## 六、新增阻塞

- **无新增硬阻塞**。两项环境性遗留照旧：monolith 测试执行依赖 JDK21（仅编译通过）；`health_profile_bundles` 建表随数据源方案拍板。
- 提醒：C2 目前是**独立工具层**，尚未接入 `buildHealthProfile`（接入即在改变既有快照输出，需与数据源方案一起决策）；本轮不擅自接入。
