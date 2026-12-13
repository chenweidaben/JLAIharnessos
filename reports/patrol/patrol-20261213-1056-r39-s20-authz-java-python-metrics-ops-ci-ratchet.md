# 巡检简报 r39 / S20 —— 权限判定外扩 Java/Python + 值班单页 /metrics/ops 统一口径 + CI 结构棘轮

- 生成时间：2026-12-13 10:56:15 +08:00（UTC+8）
- 仓库：`D:\jianlan-repos\JLAIharnessos`，分支 `consult-agent-m86`
- 代码提交：`e1852097072e9ecf54264da5069a938db2afbb02`（`S20: 权限判定外扩 Java/Python + 值班单页 /metrics/ops 统一口径 + CI 结构棘轮`）
- 上一提交：`71fc047a156848a19738c3951e8e36f5d5e9adff`（r38 简报），本次为追加提交，foreground fast-forward `71fc047a..e1852097`
- 三端 SHA（ls-remote 实测逐字）：origin=gitcode=`e1852097072e9ecf54264da5069a938db2afbb02`；mirror=GitHub=`e1852097072e9ecf54264da5069a938db2afbb02`；本地 HEAD=`e1852097072e9ecf54264da5069a938db2afbb02` → **三端 MATCH**

## 一、S20-C1 权限判定外扩（角色门禁零 admin 豁免，admin 豁免只在权限码判定）

### Java 侧
- 盘点结论：全仓唯一内联角色判定在 `services-java/jlmedaios-monolith/src/main/java/com/jlmedaios/monolith/common/SecurityConfig.java`，4 条 `hasAnyRole/hasRole`，且把 `ADMIN` 写进临床角色清单（即角色级 admin 豁免）。
- 新增 `RolePolicy.java`（同目录，纯函数、无 Spring 依赖）：`ROLE_PREFIX='ROLE_'`、`ADMIN`、`SUPERADMIN`；`PATIENT_PHI_ROLES`/`ORDER_ROLES`/`RESULT_ROLES` 临床清单**均不含 admin**，`ADMIN_ROLES=[admin]`；`normalize()`（去空白、去 `ROLE_` 前缀、小写、保序去重）、`hasRole`/`hasAnyRole`、`decideRoleAccess`（**零 admin 豁免**）、`decidePermission`（admin 豁免唯一落点，`basis='admin'`）、`RoleDecision`/`PermissionDecision`。
- 新增 `RoleGate.java`（`AuthorizationManager<RequestAuthorizationContext>`）：取 authorities 委托 `RolePolicy.decideRoleAccess`，未认证/未通过 → `AuthorizationDecision(false)`。
- `SecurityConfig.java` 4 条角色门禁改为 `.access(new RoleGate(RolePolicy.PATIENT_PHI_ROLES / ORDER_ROLES / RESULT_ROLES / ADMIN_ROLES))`，admin 从临床清单移除。
- 新增 `src/test/java/.../common/RolePolicyTest.java`（JUnit 5，5 例），含「**admin 访问 superadmin 等价入口必须被拒绝**」「admin 豁免只在权限码判定（basis='admin'）」。
- **取证口径（必须如实读）**：`services-java` 聚合 `mvn -B compile -DskipTests` BUILD SUCCESS（15 模块，**不含 jlmedaios-monolith**）。monolith 整模块在本机**不可编译**：`Fatal error compiling: 不支持发行版本 21`（本机仅 JDK17，`java.version=21`），改用 `-Dmaven.compiler.release=17` 又撞**存量**错误（`ClinicWorkflowService.java:[122,34]` 有损转换 double→int、`MedicalQualityService.java:[71,43]` 找不到符号 BigDecimal），与本轮改动无关。
  故 Java 侧本轮**仅做逐文件 javac 编译与 JUnit console 单测覆盖**：`javac -source 17 -target 17` 编译 `RolePolicy/RoleGate/TenantContext/JwtAuthenticationFilter/SecurityConfig` → exit 0（RoleGate 有 deprecation note）；`junit-platform-console-standalone 1.12.2 --select-class com.jlmedaios.monolith.common.RolePolicyTest` → **5 tests successful / 0 failed**。**monolith 整模块编译与集成测试未跑**（JDK21 缺失为外部阻塞）。

### Python 侧
- 盘点结论：`services-python/app` 内联角色判定 **0 命中**（`llm_client.py` 的 message role 为 LLM 角色字段，非授权判定）。
- 新增 `services-python/app/core/role_policy.py`：常量/角色组与 TS、Java 同口径；`normalize`/`has_role`/`has_any_role`/`decide_role_access`/`decide_permission`；`enforce_role(roles, required, *, code=403)`（FastAPI 守卫，默认 403）与 `make_role_dependency(required)` 依赖工厂；文件内注明「本轮只建唯一出口与依赖工厂，未改任何业务端点鉴权契约」。
- 新增 `services-python/tests/test_role_policy.py`（7 例，实跑 7 passed）：归一化、纯成员判定、**admin 访问 superadmin 等价门禁被拒绝**、null/空 required 语义、admin 豁免只在权限码、`enforce_role` 403、依赖工厂可调用。
- 踩坑记录：`role_policy.py` 文档注释里若写出 `"admin" in roles` / `role == "admin"` 字面模式会被自身扫描正则命中，已改写措辞；出口文件内部调用需由 `gateExitFiles` 排除，否则被误计为业务门禁调用。

### 多语言静态扫描（与 TS 共用同一份白名单语义，不各写一套）
- `scripts/ci/authzBypassPolicy.ts` 新增 `LanguageScanTarget` / `LanguageScanResult` / `scanLanguageTarget()`：
  - `JAVA_ROLE_SCAN`：root `services-java/jlmedaios-monolith/src/main/java`，`bypassRe` 覆盖 `hasAnyRole/hasRole/hasAuthority("...")` 与 `.contains("ROLE_*"/ADMIN/RolePolicy.ADMIN)`；whitelist `[]`；`gateNames=['new RoleGate(']`；`gateBaseline={callSites:4, callFiles:1}`。
  - `PYTHON_ROLE_SCAN`：root `services-python/app`；`bypassRe` 覆盖 `"admin" in roles` / `__contains__("admin")` / `role == "admin"`；whitelist `[]`；`gateNames=['enforce_role(', 'decide_role_access(', 'decide_permission(']`；`gateExitFiles=['services-python/app/core/role_policy.py']`；`gateBaseline={0,0}`。
  - `scanAuthzBypass()` 结果并入 `languages`，`ok`/`summary` 同步纳入；CLI 逐条打印两侧违规，任一侧违规 exit 1。
- 实测 `bun run scripts/ci/authz-bypass-scan.ts`：`内联旁路违规=0（文件 0），authz 自身=1/1，helper 调用点=78/78（文件 42/42），导出面违规=0，java: 内联违规=0，出口自身=0/0，门禁调用点=4/4（文件 1/1），python: 内联违规=0，出口自身=0/0，门禁调用点=0/0（文件 0/0）` → `CI 结构棘轮：PASS（前置门禁 step 2 条）` → PASS，exit 0。

## 二、S20-C2 值班单页统一口径 `GET /api/v1/anchor-review/metrics/ops`

- 在 `src/bff/routes/anchorReview.ts` 抽出三个共用构造器（禁止聚合端点另算一套）：
  - `buildLiveView(scope, department, limit)` → `{scope, rows, priorities?|departments?, delivery}`
  - `buildDeliveryHealth()` → `getDeliveryHealthReport(getAnchorDeliveryBreaker())`
  - `buildSlaSnapshot()` → `{snapshot, truncated}`（`listAnchorQueueForAlerts()` + `buildAnchorAlertSnapshot(items, new Date())`）
  - `/metrics/live`、`/metrics/delivery`、`/alerts` 三个既有 handler 改为调用它们。
- 新增 `GET /api/v1/anchor-review/metrics/ops`（`auth:true` + `anchor_gap:metrics`）：`{generatedAt, live:{available,reason,view}, delivery:<report>, sla:{available,reason,snapshot}}`。
- 降级语义：聚合端点**恒 200**，任一子域缺数据就地降级（`available=false` + `reason` + payload/null，**不补零不推算**），不因单域不可用整页 503、绝不 501；delivery 段缺数走既有 B 态语义（`available=false/window=null`），而专用 `/metrics/delivery` 仍保持 C 态 503/50300 —— 两套语义并存且各自成立。
- 新增 `tests/integration/anchor-metrics-ops.test.ts`（真实 PG，4 例 / 25 expect，实跑 4 pass / 0 fail）：401 / 403；未扫描时 ops 仍 200 且 delivery `available=false, reason='no-scans-yet', window=null`（同场景 `/metrics/delivery` 返回 503/50300）；`ops.live.view` 与 `/metrics/live` 数据段 `toEqual`、`ops.delivery` 与 live 的 delivery 段 `toEqual`；`ops.sla.snapshot` 与 `/alerts` 的 `slaOverdue/slaOverdueByPriority/p0Backlog/backlog/truncated` 逐字段一致。
- lint 债修复：C2 初版把 `rows: OpsLiveRows | OpsDeptRows` 写成联合，而 `readAnchorGapMetricsLive` 与 `readAnchorDeptMetricsLive` 返回同一 `AnchorGapMetricsRow[]`，触发 `@typescript-eslint/no-duplicate-type-constituents`（基线 0→1）。已合并为单一行类型并注释成因，**未动 `eslint-gate` 基线**。

## 三、S20-C3 CI 结构棘轮补齐

- 新增 `scripts/ci/ciWorkflowPolicy.ts`（单一真相）：`GATE_STEPS` 登记两条前置门禁
  - `unit-test` / `权限旁路扫描（authz 单一出口棘轮）` / `bun run scripts/ci/authz-bypass-scan.ts`，mustPrecede `bun run test:unit`
  - `integration-test` / `测试库预检（对象存在性 + 迁移文件一致性，只读）` / `bun run scripts/ci/check-test-db.ts`，mustPrecede `bun run test:integration`
  - `GATE_PREREQUISITES`（`actions/checkout@`、`oven-sh/setup-bun@`、`bun install`）；`checkCiGateSteps(repoRoot)`/`checkCiGateText(text)` 校验：run 命令在 yml 文本恰好出现 1 次、step 名含登记名、位于 mustPrecede 之前、无 `continue-on-error`/`if:`/`|| true|echo`、同作业依赖链、作业 `needs` 含 `typecheck`。
- `scripts/ci/authz-bypass-scan.ts` 追加调用该棘轮并纳入退出码（PASS 打印 step 条数）。
- `tests/unit/authzBypassCiStep.test.ts` 整体重写为消费同一策略模块（4 例，含 3 条真实反证：把扫描 step 移到最后 → 报「之前」；加 `continue-on-error: true` → 报 `continue-on-error`；删掉预检 step → 报 `check-test-db.ts`）。
- `tests/unit/ciIntegrationGate.test.ts` +1 例（共 7 例）：预检失败即中止的显式断言。
- `tests/unit/rolePolicyNoBypass.test.ts` +4 例多语言外扩（共 16 例 / 171 expect）：Java 0 违规 + 门禁 4/1 且 SecurityConfig 无内联 `hasAnyRole("`、Python 0 违规 + 业务 0 门禁 + 出口文件在位、两侧不变量文本断言、`scanLanguageTarget` 复算一致、`SCAN.languages.length===2`。

## 四、门禁实跑（全部本轮实测，无编造）

| 门禁 | 命令口径 | 结果 |
|---|---|---|
| 根 tsc | `node node_modules/typescript/bin/tsc --noEmit` | exit 0 |
| web tsc | `web` 目录同命令 | exit 0 |
| lint 棘轮 | `node scripts/ci/eslint-gate.mjs` | **1291 error / 511 文件（= 基线，零新增债）**，exit 0 |
| 根单测 | `node scripts/ci/run-unit-tests.mjs` | **files=2225/2225 tests=17482 pass=17482 fail=0 skip=0**（基线 17477，+5：rolePolicy +4、ciIntegrationGate +1） |
| golden | `bun run eval:golden ...` | `[golden-gate] 结论 PASS，exit=0` |
| pytest | `services-python\.venv\Scripts\python.exe -m pytest tests/ -q` | **35 passed**（基线 28，+7 test_role_policy） |
| Java 聚合 | `mvn -B compile -DskipTests`（JDK17） | **BUILD SUCCESS**，15 模块（不含 monolith） |
| PG 基座预检 | `bun run scripts/ci/check-test-db.ts`（`TEST_DATABASE_URL=...jl_s10_it`） | 对象齐备 / 迁移一致 / 预检通过 |
| PG 集成 A 批 | 8 文件（原 7 + `anchor-metrics-ops`），`--timeout 20000` | **42 pass / 0 fail / 354 expect** |
| PG 集成 B | `anchor-e2e-acceptance`，`--timeout 30000` | **6 pass / 0 fail** |
| PG 集成 C+D | 5 文件权限面 | **45 pass / 0 fail / 291 expect** |
| 前端定向 | `bun x vitest run src/components/medicalQc/__tests__/AnchorReviewBoard.test.tsx` | **20 passed**（151.5s） |
| 权限旁路扫描 CLI | `bun run scripts/ci/authz-bypass-scan.ts` | PASS，exit 0（含 CI 结构棘轮 PASS） |

## 五、边界与冻结项核对

- 院内主库 `jlmedaios`（端口 5433）本轮**零写入**实测：`medmuse.anchor_review_queue|anchor_review_events|anchor_alert_ledger|anchor_gap_metrics_daily = 0|0|0|0`；`audit.events=2894`；`audit.audit_logs=10`（与 r38 末态一致）。
- 未写任何 `audit.*`（审计链 seq1647 备份仍待授权）。
- 开关未动：`ANCHOR_ALERT_DELIVERY` 默认 off，`anchorSla`/`anchorP0Backlog`/`MEDMUSE_ANCHOR_REFUSAL` 保持默认关闭；webhook 测试仅 loopback mock，零外发。
- 漂移 DDL 只读；`.env` 未改；`java-monolith-it` CI 作业未在本机执行；`pgcrypto.dll`/`createdb.exe` 拦截状态未变。
- 临时取证文件（`_cp.txt`、`_javac-out/`、`_javac-test-out/`）已删除；工作区仅剩未跟踪历史文件 `_s10_it_setup.sql`（不入库）。

## 六、新增阻塞与待拍板（不代劳）

1. **Java monolith 整模块编译/集成未跑**：本机仅 JDK17，模块要求 21；`-Dmaven.compiler.release=17` 会撞存量错误（ClinicWorkflowService 有损转换、MedicalQualityService 缺 BigDecimal）。需拍板是否本机装 JDK21，或仅依赖 CI `java-monolith-it`。
2. 审计链 **seq1647 备份授权**（未授权前不写 `audit.*`）。
3. GitCode token 轮换（历史明文 token 曾落 `.git/config`，现走 SSH）。
4. pagefile 迁 D 盘或固定大小（C 盘曾 ENOSPC）。
5. `pgcrypto.dll` 拦截（58P01）：加白名单 / 换签名 DLL。
6. `.env` 的 `DATABASE_URL` 是否从 `jlmedaios` 改为 `jl_s10_it`（多轮明确不擅改）。
7. 漂移 DDL（256/339/349/350/369）+ 339 的 A/B/C 选型。
8. 既有清单：web TS6 试点 D1–D6、`role_permissions` 全量镜像语义、medical-qc 契约与权限口径、限流选项 B、`formatMoney` 抽共享、Switch 文案 UX、Bun 升级版本与隔离模型、`authz-bypass-scan` 扩展名 `.ts` 与用户要求 `.mjs` 的命名偏差（同源优先，已在 r38 登记）。

## 七、下一步（S21 候选）

- 把 `/metrics/ops` 接入前端值班单页只读卡片（消费同源字段，前端只展示不重算），并补组件级契约测试。
- Python 侧把 `make_role_dependency` 真正挂到至少一个只读端点（保持既有鉴权契约不变的前提下做灰度），补 endpoint 级 403 用例。
- CI 棘轮扩展：把 `java-aggregate`/`python-test` 也纳入同一份结构策略（位置、needs、禁止 continue-on-error）。
