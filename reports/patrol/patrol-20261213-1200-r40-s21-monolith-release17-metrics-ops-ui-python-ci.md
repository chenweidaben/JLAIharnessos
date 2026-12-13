# 巡检简报 r40 / S21 —— Java monolith 编译债清零 + /metrics/ops 上屏 + Python 权限面进 CI

- 生成时间：2026-12-13 12:00:17 +08:00（UTC+8）
- 仓库：`D:\jianlan-repos\JLAIharnessos`，分支 `consult-agent-m86`
- 代码提交：`a0ccd2a5c220ece58c719f33fafa8219b89ed937`（`S21: Java monolith release17 编译债清零 + /metrics/ops 上屏 + Python 权限面进 CI`）
- 上一提交：`41365925d711bc1f84ce6629cb84a03904e2fe71`（r39 简报），fast-forward `41365925..a0ccd2a5`，无 amend / 无强推
- 三端 SHA（`git ls-remote` 逐字 + `rev-parse HEAD`）：origin=gitcode=`a0ccd2a5c220ece58c719f33fafa8219b89ed937`；mirror=GitHub=`a0ccd2a5c220ece58c719f33fafa8219b89ed937`；HEAD=`a0ccd2a5c220ece58c719f33fafa8219b89ed937` → **三端 MATCH**

## 一、S21-C1 Java monolith 存量编译债（实跑输出为准）

### 修的两处（真实缺陷，非环境问题）
| 文件:行 | 编译错误 | 修法 | 语义是否变化 |
|---|---|---|---|
| `clinic_workflow/service/ClinicWorkflowService.java:122` | 有损转换 double→int | `average()` 返回 double，改为 `(int) Math.round(...)` 后再窄化，删掉原 `(int) avgDuration` 冗余强转 | 无变化：门诊平均时长仍为四舍五入的整分钟 |
| `medical_quality/service/MedicalQualityService.java:71` | 找不到符号 `BigDecimal` | 补 `import java.math.BigDecimal` | 无变化 |

### 实跑取证（命令 · 模块 · 退出码 · warning）
1. 清债前复现：`services-java/jlmedaios-monolith` → `mvn -B compile -DskipTests -Dmaven.compiler.release=17` → **exit 1**，`2 errors`（上述两条）。
2. 清债后 clean 编译：同目录 → `mvn -B clean compile -DskipTests -Dmaven.compiler.release=17`
   → `Compiling 652 source files with javac [debug parameters release 17]` → **BUILD SUCCESS，exit 0**
   → warning 仅 4 条 Lombok：`LisRequest:21` / `Order:23` / `Patient:24` / `EncounterRecord:23`
   `Generating equals/hashCode implementation but without a call to superclass`（存量，建议后续加 `@EqualsAndHashCode(callSuper=false)`）。
3. 结论：**monolith 主源码不含 JDK21-only 语言特性**，JDK17 + `release=17` 可完整编译；此前「不支持发行版本 21」是 pom 的 `java.version=21` 与之冲突所致，不是源码特性依赖。

### 顺带清的 test 源编译债（`mvn -B test-compile -DskipTests -Dmaven.compiler.release=17`）
- 首次运行：`118 source files` → **3 errors → BUILD FAILURE**（`MultiTenantServiceTest` 缺 `multi_tenant.entity/service` 包、`EncounterServiceTest:43`、`PharmacyServiceTest:39`、`RegServiceTest:29/31/36/37/44`）。
- 逐项处置（不删用例、不改写路径）：
  - `multi_tenant` 包此前**只有空目录**，测试引用的类型从未落地 → 新增 `entity/TenantInfo.java`（明确**不映射 JPA 表**，院内真实租户在 `iam.tenants`，由 BFF 侧承担）与 `service/MultiTenantService.java`（内存演示实现，tenantList / createTenant / enableTenant，**不落库、不写院内主库**）。
  - `RegServiceTest` 引用不存在的 `register(patientId, deptCode, doctorName)` 与 `getRegisterNo`（实体字段实为 `patientName/deptCode/doctorName/status`）→ 断言对齐真实 API `create(Register)`，列表能力用新增只读派生查询 `RegisterRepository.findByDeptCodeOrderByIdDesc` + `RegisterService.listByDept` 承载；用例数仍 3 条，断言强度不降。
  - `EncounterServiceTest:43` `getMainDiagnosis()` → `getDiagnosis()`（实体字段名 `diagnosis`）。
  - `PharmacyServiceTest:39` 缺 `assertEquals` 静态导入 → 补齐。
- 复跑：`Compiling 654 source files`（main）+ `Compiling 118 source files`（test）→ **BUILD SUCCESS，exit 0**。

### 口径（必须如实）
本轮对 monolith **只做编译与测试源编译覆盖**；`mvn -B test`（@SpringBootTest，含 MultiTenantServiceTest 等 118 个测试源）**未跑**：本机仅 JDK17、且这些测试需要真实数据源；CI `java-monolith-it` 作业同样未在本机执行。**不得写成「monolith 集成测试已通过」**。

## 二、S21-C2 `/metrics/ops` 上屏（前端消费聚合端点）

- `web/src/api/anchorReview.ts`：新增 `AnchorOpsMetrics` / `AnchorOpsLiveSection` / `AnchorOpsSlaSection` / `AnchorOpsLiveView` 与 `getAnchorMetricsOps()`；保留专用端点函数，并在注释里区分 **C 态（`/metrics/delivery` 503/50300）** 与 **B 态（聚合端点 `available=false` + `window=null`）**。
- `web/src/hooks/useAnchorReviewBoard.ts`：三路取数（live / alerts / delivery）改为**单次** `getAnchorMetricsOps()`；`metrics = live.view?.rows ?? []`、`deliveryHealth = ops.delivery`、`alerts = ops.sla.snapshot`；**前端零求和、零求比、零推算**。
- `web/src/components/medicalQc/AnchorReviewBoard.tsx`：三段分块，各自可降级——
  | 区块 | 触发字段 | 文案 / 行为 |
  |---|---|---|
  | 实时指标 | `live.available===false` / `view=null` | 「实时指标暂不可用」+ 服务端 reason，不展示任何计数，不补 0 |
  | 值班健康度（B 态） | `delivery.available===false` 且 `window===null` | 「进程启动后尚未执行 /alerts/scan，暂无可信近窗数据」，不补 0%/100% |
  | 值班健康度（成功率） | `window.successRate===null` | 「本轮无投放尝试（服务端返回 null，不补百分比）」 |
  | SLA 快照（新增区块） | `sla.available===false` / `snapshot=null` | 「SLA 快照暂不可用」+ 服务端 reason，不展示任何计数 |
  单段 / 两段 / 三段缺数时其余区块照常渲染，整页不空白、不抛整页错误。
- 组件测试：**25 passed / 0 fail**（180.2s）。原 20 条全部保留（其中 2 条仅把打桩从旧三端点接到聚合端点、措辞按 B 态对齐），新增 5 条：
  1. live 段缺数（SLA 与值班健康度照常）
  2. sla 段缺数（队列与实时指标照常）
  3. 两段缺数（live + delivery 降级时 SLA 仍正常）
  4. 三段全缺（各自降级、整页不空白）
  5. 正向基线（三段齐全、数值取自服务端返回）
- 契约同源断言：仍由 `tests/integration/anchor-metrics-ops.test.ts`（真实 PG，4 例）承担——`ops.live.view` 与 `/metrics/live` 数据段 `toEqual`、`ops.delivery` 与 live 的 delivery 段 `toEqual`、`ops.sla.snapshot` 与 `/alerts` 的 `slaOverdue/slaOverdueByPriority/p0Backlog/backlog/truncated` 逐字段一致；本轮 A 批实跑 42 pass 覆盖。

## 三、S21-C3 Python 权限面进 CI

- `services-python/app/core/role_policy.py`：`make_role_dependency(required, roles_provider=None)`
  - 不传 provider：原行为（手动守卫）；
  - 传 provider：返回以 `Depends(roles_provider)` 注入角色的守卫，可直接挂到 `dependencies=[Depends(gate)]`。
  修的是端点级测试暴露的真实问题：不注入时 FastAPI 会把 `roles` 当查询参数，导致管理入口对 admin **误判 403**（或对任何角色都 403）。
- 新增 `services-python/tests/test_role_policy_endpoint.py`（5 例，真 FastAPI 依赖链 + TestClient）：
  admin→superadmin 入口 **403**、`ROLE_ADMIN` 同样 403、superadmin 200、缺角色头 403（不是 500）、admin 入口「要求持有」语义（admin 200 / doctor 403）。
- 静态扫描：`scripts/ci/authz-bypass-scan.ts` 新增 `--only=<lang>`；`python-test` 作业用 `--only=python`，规则/白名单/出口文件仍来自同一份 `authzBypassPolicy.ts`（不另写一套）。实测：
  `bun run scripts/ci/authz-bypass-scan.ts` → 全量 PASS（java 内联 0 / 门禁 4-1、python 内联 0 / 业务门禁 0，CI 结构 step 3 条）；`--only=python` → PASS。
- `ci.yml` `python-test`：加 `needs: typecheck` + `oven-sh/setup-bun@v2` + `bun install` + 前置 step「权限旁路扫描（Python 侧，与 TS 同源策略）」（`bun run scripts/ci/authz-bypass-scan.ts --only=python`），失败即中止，随后才是 `pip install` 与 `pytest tests/ -v`。
- `scripts/ci/ciWorkflowPolicy.ts`：登记第 3 条 `GATE_STEPS`（job `python-test`，mustPrecede `cd services-python && pytest tests/ -v`）；**唯一性判定改为「run 行整行相等」计数**——此前用子串计数会把 `…authz-bypass-scan.ts --only=python` 误算成 `…authz-bypass-scan.ts` 的第 2 次出现。
- 单测：`authzBypassCiStep` 4 例（新增 Python 门禁登记断言、整行唯一性断言、删 step / 加 `continue-on-error` 两条新反证）+ `ciIntegrationGate` 7 例 → **12 pass / 0 fail**。

## 四、门禁实跑（本轮全部实测）

| 门禁 | 命令口径 | 结果 |
|---|---|---|
| 根 tsc | `node node_modules/typescript/bin/tsc --noEmit` | exit 0 |
| web tsc | `web` 目录同命令 | exit 0 |
| lint 棘轮 | `node scripts/ci/eslint-gate.mjs` | **1291 error / 511 文件（= 基线，零新增债）**，exit 0 |
| 根单测 | `node scripts/ci/run-unit-tests.mjs` | **files=2225/2225 tests=17483 pass=17483 fail=0**（+1：CI 结构棘轮新增用例） |
| golden | `bun run eval:golden ...` | PASS，exit 0 |
| pytest | `services-python\.venv\Scripts\python.exe -m pytest tests/ -q` | **40 passed**（基线 35 + 端点级 5） |
| Java 聚合 | `services-java` → `mvn -B compile -DskipTests`（JDK17） | **BUILD SUCCESS**，15 模块 |
| monolith 主源 | `jlmedaios-monolith` → `mvn -B clean compile -DskipTests -Dmaven.compiler.release=17` | **652 源 BUILD SUCCESS**（4 条 Lombok warning） |
| monolith 测试源 | 同目录 → `mvn -B test-compile -DskipTests -Dmaven.compiler.release=17` | **118 源 BUILD SUCCESS** |
| PG 基座预检 | `bun run scripts/ci/check-test-db.ts`（`jl_s10_it`） | 对象齐备 / 迁移一致 / 预检通过 |
| PG 集成 A 批 | 8 文件（含 `anchor-metrics-ops`）`--timeout 20000` | **42 pass / 0 fail / 354 expect** |
| PG 集成 B | `anchor-e2e-acceptance` `--timeout 30000` | **6 pass / 0 fail** |
| PG 集成 C+D | 5 文件权限面 | **45 pass / 0 fail / 291 expect** |
| 前端定向 | `bun x vitest run …/AnchorReviewBoard.test.tsx` | **25 passed** |
| 旁路扫描 CLI | 全量 + `--only=python` | 两者均 PASS，exit 0 |

## 五、边界与冻结项

- 院内主库 `jlmedaios` 本轮**零写入**：`medmuse.anchor_review_queue|anchor_review_events|anchor_alert_ledger|anchor_gap_metrics_daily = 0|0|0|0`；`audit.events=2894`；`audit.audit_logs=10`。
- 未写任何 `audit.*`（seq1647 备份仍未授权）。
- 开关未动：`ANCHOR_ALERT_DELIVERY` 默认 off、`anchorSla`/`anchorP0Backlog`/`MEDMUSE_ANCHOR_REFUSAL` 默认关闭；webhook 测试仅 loopback mock，零外发。
- 漂移 DDL 只读；`.env` 未改；`java-monolith-it` 未执行；`pgcrypto.dll` / `createdb.exe` 拦截状态未变。
- 临时日志（`_mvn_r17.log` / `_mvn_clean_r17.log` / `_mvn_testc_r17.log`）已删除；工作区仅剩未跟踪历史文件 `_s10_it_setup.sql`。

## 六、新增阻塞与待拍板（不代劳）

1. **JDK21 仍是 monolith 集成测试的前置**：编译已不再需要 JDK21（release 17 全绿），但 `mvn -B test`（118 个 `@SpringBootTest`）需要 JDK21 环境 + 测试数据源；是否本机 `winget install --id Microsoft.OpenJDK.21 -e` 请拍板，否则继续只依赖 CI `java-monolith-it`。
2. `MultiTenantService` 目前是内存演示实现（不落库）；若要接真实租户需新建 Repository 并复用 BFF 的 `iam.tenants` 口径 —— 需要明确是否立项。
3. 4 条 Lombok `callSuper` 警告是否统一加 `@EqualsAndHashCode(callSuper=false)`（建议下一轮，纯注释级改动）。
4. 审计链 seq1647 备份授权；GitCode token 轮换；pagefile 迁 D 盘/固定大小；`pgcrypto.dll` 白名单/换 DLL；`.env` 的 `DATABASE_URL` 是否改 `jl_s10_it`；漂移 DDL（256/339/349/350/369）+ 339 的 A/B/C 选型。
5. 既有清单：web TS6 试点 D1–D6、`role_permissions` 全量镜像语义、medical-qc 契约与权限口径、限流选项 B、`formatMoney` 抽共享、Switch 文案 UX、Bun 升级版本与隔离模型、`authz-bypass-scan` 扩展名 `.ts` 与要求 `.mjs` 的命名偏差。

## 七、下一步（S22 候选）

- 把 `TenantInfo/MultiTenantService` 从内存演示升级为 Repository 实现（先只读：`tenantList` 走 `iam.tenants` 只读查询），并补只读集成用例（仍不写院内主库）。
- 统一 4 条 Lombok `callSuper` 警告；把 `mvn -B test-compile -Dmaven.compiler.release=17` 纳入 CI `java-aggregate` 旁的独立 step（不需要 JDK21 即可拦住测试源编译债）。
- `/metrics/ops` 前端三段加「最近一次扫描时间 / 数据生成时间（generatedAt）」统一展示，并给 delivery 段补「B 态 vs C 态」显式提示。
- Python 侧把 `make_role_dependency(…, roles_provider)` 真正挂到一个只读端点（灰度，不改既有鉴权契约），补 endpoint 级 403 用例。
