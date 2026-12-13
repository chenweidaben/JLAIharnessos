# r43 / S24 巡检简报 · 画像域只读数据源适配 + `patient_profile:read` 三侧落地 + 快照契约入库

- **巡检时间**：2026-12-13 15:02（UTC+8）
- **轮次 / 阶段**：r43 / S24（承接 r42 / S23 收口 `b909804b`，三端 MATCH）
- **代码提交**：`7167e632d02cb71c7b7e634f7043de6b08eba2ee`（提交时点实测）
- **分支**：`consult-agent-m86`；远端 origin=gitcode、mirror=GitHub
- **本轮定位**：健康画像域从「纯函数最小切片」推进到「可授权访问的只读快照端点 + 数据源安全边界」，**不接院内真实临床库**

---

## 一、交付内容

### C1 只读数据源适配器（未接真实数据源）

| 项 | 内容 |
| --- | --- |
| 接口 | `HealthProfileSource.read(patientRef) → {kind, bundle, statements, realDataSourceConnected:false}` |
| 默认实现 | `MemoryHealthProfileSource`：零 IO，未登记 ref 返回空 Bundle（缺数不补零） |
| 测试库实现 | `TestDbReadOnlyHealthProfileSource`：仅 `jl_s10_it`、仅 SELECT、独立连接、只读事务 |
| 构造期铁律 | `TEST_DATABASE_URL` 缺失 → `TEST_DATABASE_URL_MISSING`；库名非 `jl_s10_it` → `TEST_DATABASE_MUST_BE_JL_S10_IT`；`jlmedaios` / 空库名 → `FORBIDDEN_DATABASE`；非 loopback → `NON_LOOPBACK_HOST`；与 `.env` 的 `DATABASE_URL` 逐字相同 → `ENV_IDENTICAL_TO_TEST_URL` |
| 双重只读 | ① 语句前缀白名单 `select/with/show/explain`，写入语句在**发出前**抛错；② `postgres.js` 独立连接内 `sql.begin('read only', …)`，服务端兜底；零写入断言 `assertNoWriteStatements()` |
| 读取流程 | `select to_regclass('public.health_profile_bundles')` → 存在才 `select bundle … where patient_ref = $1 limit 1` |
| 路由 | `GET /api/v1/patient-profile/:patientRef` + `GET /api/v1/patient-profile/contract`（均 `auth:true` + `patient_profile:read`） |
| 响应 | `{source, realDataSourceConnected:false, contract, snapshot}`，返回前过 `assertSnapshotMatchesContract()` |

**边界声明（明确口径）**：本轮**未接真实临床数据源**。`realDataSourceConnected` 恒为 `false`；院内主库 `jlmedaios` 本轮**既不写也不读**（构造期直接拒绝连接串，且全轮未对其发起任何 SQL）。真实数据源接入方式（FHIR 网关 vs 直连只读库）等拍板后另行立项。

### C2 `patient_profile:read` 三侧同口径

| 侧 | 落地 |
| --- | --- |
| TS | `src/bff/permissions.ts`：`HEALTH_PROFILE_PERMISSIONS.READ='patient_profile:read'`、`PROFILE_READ_DEFAULT_ROLES=[]`（临床角色默认不含） |
| TS 收口 | `src/bff/authz.ts` 新增 `WILDCARD_EXEMPT_CODES=['patient_profile:read']`，该码**不接受 report 分组通配（含 `report:*`）** |
| Java | `RolePolicy.PATIENT_PROFILE_READ` + `PROFILE_READ_DEFAULT_ROLES=List.of()`；新增 `PermissionGate`（`AuthorizationManager`，空码构造抛 `IllegalArgumentException`）；`SecurityConfig` 对 `/api/patient-profile/**` 挂 `new PermissionGate(...)` |
| Python | `role_policy.py`：`PATIENT_PROFILE_READ`、`PROFILE_READ_DEFAULT_ROLES=()`、`enforce_permission()`、`make_permission_dependency()`（未登录 401、无码 403） |
| 豁免口径 | admin 豁免**只发生在权限码判定**内；角色门禁（`/api/patient/**` 等）仍零豁免 |

**本轮修正的安全缺口**：`authz.matchReportGroupWildcard` 原有实现中 `report:*` 会放行全部 `:read` 码，等价于「持报表通配码即可读 PHI 画像」。已用 `WILDCARD_EXEMPT_CODES` 显式封闭，并在单测中固化（`report:*` → `patient_profile:read` 判定为 false）。

### C3 画像快照契约入库 + E2E 批次登记

- `src/bff/agents/healthProfileContract.ts`：`PROFILE_CONTRACT_VERSION='v1'`、12 个顶层键（version / patientRef / asOf / demographics / diagnoses / medications / labs / followups / risk / missing / completeness / redaction）、六维字段集（labs 含 `conflict`）、缺失原因码字典、`redaction.strippedFields`、`completeness` 取值域；`assertSnapshotMatchesContract()` 做顶层键集 / 版本 / 缺失结构 / redaction / 六维抽样条目字段全校验。
- **契约棘轮**：`tests/unit/healthProfileContract.test.ts` 要求每个顶层键与维度字段都在契约用例或 E2E 文本中以 `\b<key>\b` 出现 —— 新增字段不补用例即失败。
- **批次登记**：`scripts/ci/integrationBatches.ts` 新增 `REGISTRY_FILE_PREFIXES=['anchor-','profile-']` 与独占批次 `profile-a`（`tests/integration/profile-e2e.test.ts`），沿用 S22 的「每个用例文件恰好登记一次」完整性单测。
- **扫描棘轮**：`PROFILE_PERMISSION_GATES`（三条：TS 路由两处门禁、Java SecurityConfig 权限码门禁、Python 常量+工厂），`checkRequiredGates()` 在**任何 `--only` 模式下都生效**，缺失即 `exit 1`。

---

## 二、门禁实跑结果（本机实测）

| 门禁 | 结果 |
| --- | --- |
| 根 `tsc --noEmit` | **exit 0** |
| web `tsc --noEmit` | **exit 0** |
| lint 棘轮 | **1291 error / 511 文件**，与基线逐字持平（新增文件零错误） |
| 根单测 | **files=2233/2233，tests=17553，pass=17553，fail=0**（耗时 280.9s；基线 17508 → +45） |
| golden | **PASS**，exit=0 |
| pytest | **46 passed**（基线 40 → +6） |
| Java 聚合编译 | **15 模块 SUCCESS** |
| monolith release17 主源 | **655 源 SUCCESS**（基线 654，+`PermissionGate.java`） |
| monolith release17 测试源 | **119 源 SUCCESS**（基线 118，+`PatientProfilePermissionTest.java`） |
| PG 集成批次 | anchor-a **42** / anchor-b **6** / anchor-cd **45** / anchor-e **4** / profile-a **4**，全部 0 fail |
| 前端定向（单独跑） | `AnchorReviewBoard` **27/27 passed**，191.27s |
| 旁路扫描全量 | **PASS**：画像门禁 3/3；TS 内联 0、authz 自身 1/1、helper 78/78（42 文件）、导出面 0；Java 内联 0、门禁调用点 5/5；Python 内联 0、配置/路由规则各 1 |

**lint 首跑 FAIL 与处置**：新增文件 5 处 eslint 错误（`healthProfileContract.ts` 2 处 `restrict-template-expressions`；`healthProfileSource.ts` `no-unsafe-assignment` / `no-unsafe-call` / `no-unsafe-member-access` / `no-unnecessary-type-assertion` 各 1）。修法：版本比较改为 `const actualVersion: string = snapshot.version`；`tx.unsafe` 改用结构化类型 `{ unsafe: (text, params?) => Promise<unknown[]> }` 接收，去掉 `any`。复跑后回到基线 1291/511。

**根单测首跑 FAIL 与处置**：`集成测试基座覆盖率` 要求每个集成用例必须 `import './_entry'`，`profile-e2e.test.ts` 缺失 → 补首行 import，复跑全绿。

---

## 三、三侧「移除门禁」植入反证（真实 exit 1，取证后回退）

| 侧 | 植入方式 | 实测 | 回退 |
| --- | --- | --- | --- |
| TS | `src/bff/routes/healthProfile.ts` 首条路由 `requirePermissionCode` 替换为 `const denied: Response \| null = null` | 全量扫描 **exit 1**，`画像门禁缺失=1/3`，`✗ profile-gate-ts-route 至少 2 处` | Edit 反向恢复，复扫 **PASS 3/3** |
| Java | `SecurityConfig` 的 `.access(new PermissionGate(...))` 改为 `.authenticated()` | `--only=java` **exit 1**，`门禁调用点=4/5` | Edit 反向恢复，`5/5` |
| Python | `PATIENT_PROFILE_READ` 常量为 `PATIENT_PROFILE_READ_DEPRECATED` | `--only=python` **exit 1**，`✗ profile-gate-python-dep 至少 2 处` | 反向替换恢复，全量 **PASS**，`画像门禁 3/3` |

反证后 `git status --porcelain` 复核：仅剩本轮应有改动，无残留植入。

---

## 四、边界与不变项

- 审计链：等 `seq1647` 备份授权，**未写任何 `audit.*` 表**。
- 四个开关（`ANCHOR_ALERT_DELIVERY` / `MEDMUSE_ANCHOR_REFUSAL` / `anchorSla` / `anchorP0Backlog`）**保持默认关闭**。
- webhook 测试仅 loopback mock，未对外发请求、未向院内发通知。
- 院内主库 `jlmedaios`：**本轮零写入且零读取**（未连接、未执行任何 SQL；连接串在适配器构造期即被拒绝，用单测与集成用例固化）。
- 集成库 `jl_s10_it`：唯一访问方式为只读事务 + SELECT；E2E 中故意尝试 `create temp table` 被**发出前拦截**（`HealthProfileSourceError`），未在库中留下任何对象。
- 漂移 DDL 未动（只读比对报告沿用既有结论），选型等拍板。
- `java-monolith-it` 与 monolith `mvn -B test` **仍未执行**（JDK21 未装），不计入通过项。
- 提交方式：追加提交 + fast-forward 推送，无 `--amend`、无强推。

---

## 五、三端 SHA 逐字核对

```
HEAD    = 7167e632d02cb71c7b7e634f7043de6b08eba2ee
origin  = 7167e632d02cb71c7b7e634f7043de6b08eba2ee
mirror  = 7167e632d02cb71c7b7e634f7043de6b08eba2ee
```

`git ls-remote <remote> refs/heads/consult-agent-m86` 正则提取，三端 **MATCH**。（简报提交后按惯例二次核对，最终 HEAD 以 `git log -1` 为准。）

---

## 六、需拍板（画像域新增五项 + 既有项）

**画像域新增**
1. 真实数据源接入方式：走 FHIR 网关，还是直连只读库？
2. `risk` 敏感维度是否要二次授权（单独权限码 / 二次确认）？
3. 标签版本治理归属（画像域 / 数据平台 / 独立服务）？
4. FHIR 网关选型（自建 / 商用 / 开源）？
5. `birthDate` 是否直出（当前只出 `ageYears` 派生值）？

**既有**
- 审计链 `seq1647` 备份授权；GitCode token 轮换；pagefile 迁 D 盘或固定大小；本机是否装 JDK21；`pgcrypto.dll` 白名单/换 DLL；`.env` 的 `DATABASE_URL` 是否改 `jl_s10_it`；漂移 DDL（256/339/349/350/369）A/B/C 选型；`MultiTenantService` 是否立项；Lombok `callSuper` 警告（本轮 monolith 编译仍报 4 条，未处理）；`authz-bypass-scan` 的 `.ts` 命名偏差。

---

## 七、新增阻塞

- **无新增硬阻塞**。两项环境性遗留照旧：monolith 测试执行依赖 JDK21（仅编译通过）；`health_profile_bundles` 表在 `jl_s10_it` 中不存在（E2E 按「上游尚无该表 → 空 Bundle」口径通过，建表 DDL 待数据源方案拍板后随迁移落地）。
- 说明一处**基线显式变更**：`JAVA_ROLE_SCAN.gateBaseline` 由 `{4,1}` 升为 `{5,1}`（新增 `/api/patient-profile/**` 权限码门禁调用点），已在 `authzBypassPolicy.ts` 内注明，非阈值放宽。
