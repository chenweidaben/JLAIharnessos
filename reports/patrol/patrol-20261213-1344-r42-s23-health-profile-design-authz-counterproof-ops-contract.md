# r42 巡检简报 · S23 健康画像域顶层设计 + 多语言门禁反证 + ops 契约入库

- **巡检时间**：2026-12-13 13:44（UTC+8）
- **轮次 / 阶段**：r42 / S23
- **代码提交**：`0ff5c080cc7b8c545e070e86f63ced84df7a1280`（本简报提交后 HEAD 以后续 `git log -1` 为准）
- **基线**：`c80922b4d1cea496eb98390650f64a573d79b28c`（r41 简报，三端 MATCH）
- **仓库**：`D:\jianlan-repos\JLAIharnessos`，分支 `consult-agent-m86`
- **三端**：origin=gitcode `git@gitcode.com:weixin_46642356/JLMEDAIOS.git`、mirror=GitHub `git@ssh.github.com:chenweidaben/JLAIharnessos.git`
  - 代码提交后实测：LOCAL / origin / mirror 均 `0ff5c080cc7b8c545e070e86f63ced84df7a1280`（三端 MATCH）
- **运行环境**：Windows，PowerShell 7.6.4（Bash 工具不可用）；Node v22、bun 1.4.5（集成 runner 内 1.2.0）、Maven 3.9.9 + JDK 17（本机无 JDK 21）、Python 3.13.18

## 结论

S23 四项全部收口：健康画像域顶层设计 + 纯函数最小切片（未接真实数据源）、Java/Python 双语言门禁**人为植入旁路反证**（均真实 exit 1 后回退干净）、ops 信封契约入库与真实 PG E2E 重跑、全量门禁实跑全绿并推送三端。C1 首次把工作重心拉回健康画像主线本体（此前两轮偏质控旁证）。

## C1 健康画像域顶层设计 + 纯函数最小切片

**设计文档**：`reports/design/2026-12-13-health-profile-top-design.md`（894 行），风格对齐既有 `2026-12-13-ddl-drift-readonly-report.md`。

| 章节 | 内容要点 |
| --- | --- |
| §2 域定位与边界 | 画像域只产出「患者维度只读派生视图」；与 anchor/medmuse 质控域**零反向回写**；与既有持久化 `patient_profile`（`PatientProfile` / `demographics_json` 等列）明确切分——不写该表、不预设回写通道 |
| §3 六维模型 | demographics / diagnoses / medications / labs / followups / risk，逐维给出字段、来源资源、缺失判定、冲突判定；冲突总则：**不得静默取一** |
| §4 标签口径与版本 | 默认 `PROFILE_VERSION='v1'`，版本演进与升级约束 |
| §5 FHIR R4 映射 | 逐资源映射表（LOINC / SNOMED / RxNorm / ICD-10） |
| §6 只读与脱敏 | 直接标识符剥离口径（对应实现 `redaction.strippedFields`） |
| §7 权限面 | 新权限码 `patient_profile:read`；判定只走 Java `RolePolicy`/`RoleGate` 与 Python `role_policy` 单一出口，禁止内联角色判断 |
| §8 原因码字典 | `NO_ENTRIES` / `UNSUPPORTED_RESOURCE` / `CONFLICTING_VALUES` / `INVALID_FIELD` |
| §9 最小切片契约 | 与实现逐条对齐；§10 验收与后续三步；§11 待拍板风险项 |

**纯函数切片**：`src/bff/agents/healthProfile.ts`（新增）

- 契约：`buildHealthProfile(bundle, { asOf })`，无 IO、无时钟；非法 `asOf` 抛 `TypeError`；`PROFILE_VERSION='v1'`
- 冲突不静默：多 Patient `birthDate`/`gender` 互斥 → `demographics=null` + `CONFLICTING_VALUES`；同 code 同 `effectiveAt` 检验值不同 → 保留两条并 `conflict=true`；多 `RiskAssessment` 等级互斥 → `risk.level=null`
- 脱敏：剥离 `name/identifier/telecom/address/photo/text`，记入 `redaction.strippedFields`
- 取值缺陷修复：非 Bundle 输入曾同时报 `INVALID_FIELD` + `NO_ENTRIES`（首跑 11 例中 1 失败暴露），以 `bundleValid` 守卫修正为**只报 `INVALID_FIELD`**
- 明确标注**尚未接入真实数据源**：不连库、不落库、不写院内主库 `jlmedaios`

**单测**：`tests/unit/healthProfile.test.ts` 11 例（空数据、非 Bundle、非法 asOf、部分数据 ×3、冲突数据 ×3、纯函数边界 ×2），实跑 11 pass。

## C2 多语言门禁人为植入旁路反证（取证后回退）

| 语言 | 植入内容 | 扫描结果 | 回退后 |
| --- | --- | --- | --- |
| Java | `SecurityConfig.java` 第 55 行临时插入 `.requestMatchers("/api/s22-probe/**").access(hasRole("ADMIN"))` | 内联违规=**2**（普通内联规则 + `[spring-config-role-gate]`），`FAIL` / **exit 1** | `git checkout --` 回退，`git status --porcelain -- services-java` 为空；复跑 内联违规=0，`PASS` / **exit 0** |
| Python | 临时文件 `services-python/app/_tmp_s23_bypass_probe.py`：裸 `if role == "admin":` + 无门禁 `@router.get("/_s23/profile/admin")` | 内联违规=**3**（含 `python-bare-role-compare` 与 `route-without-role-gate`），`FAIL` / **exit 1** | 删除探针；全量 `bun run scripts/ci/authz-bypass-scan.ts` `PASS` / **exit 0** |

结论：两侧配置规则与路由规则都是**真实可失败**的门禁，不是装饰性断言；植入与回退均可复现，工作区无残留。

## C3 ops 信封契约入库 + 真实 PG E2E 重跑

- `src/bff/agents/anchorOpsEnvelope.ts`（新增）：`OPS_ENVELOPE_KEYS=['generatedAt','live','delivery','sla']`、`buildOpsEnvelope()`
- `src/bff/routes/anchorReview.ts`：`/metrics/ops` handler 统一经 `buildOpsEnvelope({...})` 产出，删除就地拼对象字面量
- `tests/unit/anchorOpsContract.test.ts` 4 例全绿：① 信封顶层键与声明**完全相等（顺序即契约）**；② 每个键必须在契约测试文件里被真实断言——**新增子域不补契约用例即 CI 失败**（棘轮本体）；③ 路由只允许经 `buildOpsEnvelope`，旧内联写法正则必须不命中；④ 两份契约文件在 `registeredFiles()` 可跑清单内
- 真实 PG E2E 重跑：`--batch=anchor-e`（`jl_s10_it`，独占批次）→ **4 pass / 52 expect**，覆盖 401/403、空表不补零、delivery 降级与专用端点 503、聚合端点恒 200、P0/P1/P2 阈值边界、开关关闭零外发、三段逐字段同源

## C4 门禁实跑（本机实测，逐条复现）

| 门禁 | 命令口径 | 结果 |
| --- | --- | --- |
| 根 tsc | `node node_modules/typescript/bin/tsc --noEmit` | **exit 0**，0 错误 |
| web tsc | `web` 内 `node ..\node_modules\typescript\bin\tsc --noEmit` | **exit 0** |
| lint 棘轮 | `node scripts/ci/eslint-gate.mjs` | 首次 **FAIL**：新增文件 3 处（`anchorOpsEnvelope` `consistent-type-definitions` ×1、`healthProfile` `no-unnecessary-type-assertion` ×2）；`eslint --fix` 修正后 **1291 error / 511 文件，与基线持平，exit 0**（零新增债） |
| 根单测 | `node scripts/ci/run-unit-tests.mjs` | **files=2229 / tests=17508 / pass=17508 / fail=0**（基线 2227/17493 + 新增两文件 15 例）。首跑 1 条 `modelHealthProbe` 定时循环用例在 Maven 并发重负载下等待型失败，隔离复跑 12/12 pass，无并发全量复跑 17508/17508 全绿（未改超时/断言） |
| golden | `bun run eval:golden …clinic-gate-v1…` | **PASS**，P0/P1/P2 命中率 100% |
| pytest | `services-python\.venv\Scripts\python.exe -m pytest tests/ -q` | **40 passed** |
| Java 聚合 | `services-java` `mvn -B compile -DskipTests` | **BUILD SUCCESS**，15 模块 |
| monolith 主源 | `mvn -B clean compile -DskipTests '-Dmaven.compiler.release=17'` | **BUILD SUCCESS**，主源 **654** |
| monolith 测试源 | `mvn -B test-compile -DskipTests '-Dmaven.compiler.release=17'` | **BUILD SUCCESS**，测试源 **118** |
| PG 集成 | `--batch=anchor-a / anchor-b / anchor-cd`（`jl_s10_it` + 基座预检 ✓ 对象齐备 / 迁移一致） | **A 42 · B 6 · CD 45**，全 0 fail；加 anchor-e 4 共 97 例 |
| 前端定向 | `web` `bun x vitest run src/components/medicalQc/__tests__/AnchorReviewBoard.test.tsx` | **27/27 passed**（单独运行，无 Java/PG 并发） |
| 权限旁路扫描 | `bun run scripts/ci/authz-bypass-scan.ts`（全量） | **PASS**：TS 内联 0、authz 自身 1/1、helper 78/78、java 内联 0 + 门禁调用点 4/4、python 内联 0 |

## 边界与零写入复核

- 院内主库 `jlmedaios`：`medmuse.anchor_review_events|anchor_review_queue|anchor_gap_metrics_daily|anchor_alert_ledger` = **0|0|0|0**；`audit.events=2894`、`audit.audit_logs=10`（未变）
- 审计链：等 seq1647 备份授权，本轮**未写** `audit.*`
- 四个开关：`ANCHOR_ALERT_DELIVERY` / `MEDMUSE_ANCHOR_REFUSAL` / `anchorSla` / `anchorP0Backlog` 全部**保持默认关闭**（PG E2E 中实测 `mode=off`、`attempted=0`、`successRate=null`、零外发）
- webhook 测试：仅 loopback mock，未向真实院内 / 外网地址发请求
- 漂移 DDL：只读比对，未执行任何 DDL；选型仍等拍板
- `java-monolith-it`（117 个 `@SpringBootTest`）与 monolith `mvn -B test` **仍未执行**，JDK 21 未安装前不得写成已通过
- 工作区：提交后仅 `?? _s10_it_setup.sql`（历史未跟踪，不入库）；`_msg_r42.txt` 为 gitignored 提交信息临时文件

## 仍上报待拍板（本轮未代劳）

1. 审计链 seq1647 备份授权
2. GitCode token 轮换
3. pagefile 迁 D 盘或固定大小
4. 本机是否安装 JDK 21（装后 monolith `mvn -B test` / `java-monolith-it` 才可跑）
5. `pgcrypto.dll` 白名单 / 换签名 DLL（58P01）
6. `.env` 的 `DATABASE_URL` 是否由 `jlmedaios` 改 `jl_s10_it`
7. 漂移 DDL（256/339/349/350/369）A/B/C 选型
8. `MultiTenantService` 是否立项接真实 `iam.tenants`
9. 4 条 Lombok `callSuper` 警告是否统一处理
10. `authz-bypass-scan` 的 `.ts` 命名偏差是否接受（用户曾要求 `.mjs`）
11. 健康画像域本轮新增：真实数据源接入方式、`risk` 敏感维度二次授权、标签版本治理归属、FHIR 网关选型、`birthDate` 直出策略

## 下一步建议（S24 候选）

1. 健康画像域接只读数据源（FHIR 网关 / 数据中台选型拍板后），把纯函数切片的输入从内存 Bundle 换成真实只读查询，仍保持零写入
2. `patient_profile:read` 权限码落 Java `RolePolicy` + Python `role_policy` 两侧，并按 C2 的植入反证方式验证门禁可失败
3. 画像快照契约测试入库（按 C3 棘轮思路：新增维度必须同时补契约用例）
4. 继续留待拍板项的推进，不代劳
