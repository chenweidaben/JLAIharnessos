# r64 / S45 巡检简报：PHI 权限面单一来源审计 + 判定可观测 + 口径反转落文档

- **巡检轮次**：r64（2026-12-15 18:05 CST）
- **阶段**：S45（承接 S44-C3 打出的真实缺口：admin 无 `patient_profile:read` 即读全量画像、JWT 不留授权痕迹）
- **本轮目标**：把该缺口做到「收得住 / 看得见 / 不反弹」——C1 权限面单一来源审计、C2 判定可观测、C3 口径反转落文档、C4 全门禁 + 提交推送 + 三端核对
- **起点 HEAD**：`106cd01678a824c46f6ea8cbf84e3bf478eb6816`（r64 开轮实测 local/origin/mirror 三端一致）
- **本轮新增提交**：`8a628b56edbe4ae6645732af93496ce9bcd0e295`（C1–C3 代码 + 文档 + 门禁三处同步）+ 本简报提交（见文末回填）

## 一、C1：PHI 权限面单一来源审计（新增 CI 第 13 条）

**问题**：S44-C3 收窄后，攻击面从「谁能拿到 admin 角色」变成「**哪个端点忘了挂码**」。既有单测只覆盖已挂码的 5 个端点，对「新增端点漏挂」天生无感。

**落地**：

| 产物 | 内容 |
| --- | --- |
| `scripts/ci/healthProfilePhiAuthzAudit.ts` | 扫 `src/bff/routes/healthProfile.ts` 源码切片，逐端点断言「恰好 1 处 `requirePermissionCode(c, HEALTH_PROFILE_PERMISSIONS.READ)` + 0 处其他权限码」，另加 6 项横向断言（见下） |
| `docs/security/phi-permission-endpoints.md` | 「PHI 权限码 → 端点」映射表（6 行），机检逐行解析，双向对齐源码 |
| `.github/workflows/ci.yml` | 第 13 条 step（`画像切换闸执行器` 之后、`bun run test:unit` 之前），禁 `continue-on-error` / `|| true` |
| `scripts/ci/ciWorkflowPolicy.ts` | `GATE_STEPS` 12 → **13** 条（单源规则） |
| `tests/unit/authzBypassCiStep.test.ts` | 长度 12→13、positions 十一条 unit-test、反证 **23**（删 step 报红）/ **24**（continue-on-error 与挪位报红） |

**七项断言实跑结果**（`bun run scripts/ci/healthProfilePhiAuthzAudit.ts --check`，exit=0）：

1. 端点门禁唯一：6 端点各恰好 1 处同码门禁、0 处旁路码；全文件同码 6 处 = 总 6 处 = 端点 6 个；
2. 零内联角色判定：`roles.includes` / `role === 'admin'` / `isAdmin` / `user.role ===` / `decidePermission(` 直调 / `.permissions.includes` 七类模式均 0 命中；
3. 表 ↔ 源码双向对齐：表 6 行 = 源码 6 端点，每行码 = `patient_profile:read`、门禁处数 = 1；
4. 码字面单一来源：后端非注释代码里该码仅 `authz.ts` 1 处 + `permissions.ts` 1 处；前端（`web/src`）用于显隐判定的字面封顶基线 4 文件 / 11 处（新增硬编码即红）；
5. 清单派生：`WILDCARD_EXEMPT_CODES` 源码级赋值自 `PHI_EXPLICIT_ONLY_CODES`（同一引用），运行时内容逐字相等，PHI 清单声明点恰好 1 处；
6. 角色映射零 PHI 码：`ROLE_PERMISSIONS` 全部角色 × PHI 码交集为空；`PROFILE_READ_DEFAULT_ROLES` 不含该码；健康画像域登记的码全部在 PHI 清单内；
7. 判定语义 13 组：admin 无码读 PHI 必拒（`basis:none`）、admin 显式持码 `explicit`、admin/医生持 `report:*` 均拒、非 PHI 码 admin 直通仍 `basis:admin`、未登录必拒；另枚举 5 组 admin 变体证明收窄未回退成「admin 恒通过」。

**真实反证（本轮实测）**：

- 改前哈希 `75C2F166B823B03DAD7B76D181EC7598F0F008443D7499CFBA6172BB56C2B700`；
- 删掉 `/metrics` 端点那一行门禁 → **exit=1**，输出精确到端点：
  `[端点门禁唯一] /api/v1/patient-profile/metrics（第 410 行起）：该权限码门禁 0 处，要求恰好 1 处（漏挂）`、
  `全文件门禁计数：同码 5 处 / 总 5 处，端点 6 个（三者必须相等）`；
- 逐字还原 → **exit=0**，`Get-FileHash` 与改前**逐字相同**（同上 75C2F166…）。

**脚本自带 WARN（不判红的残余风险，见 C3）**：`permissions:['*']` 主体仍可读 PHI（观测侧归 `wildcard`）；机检把它打成 `[WARN] 待拍板` 而非 FAIL —— 判红等于逼研发擅自改签发策略或擅自加白名单，两者都超出授权。

## 二、C2：判定可观测（403 为什么 403 在值班侧可见）

**新增模块** `src/bff/agents/authzDecisionMetrics.ts`（纯聚合，不改 `decidePermission` 判定）：

- `byBasis`：`explicit / wildcard / admin / report-group / none`（`permissions:['*']` 单列 `wildcard`，值班可区分「通配全授」与「显式授了码」）；
- `byDenyCause`：`unauthenticated / phi-admin-bypass-blocked / phi-wildcard-exempt / no-code`（第二项即 S44-C3 收窄的**预期结果**）；
- `byCode`：上限 24 个不同码，溢出归 `other` 并累加 `overflowedCodes`；单格计数按 10⁹ 饱和（不回绕、不翻负）；
- **红线**：不含任何主体标识（userId / roles / JWT / 患者标识），进程内、不持久化、不落库、**不写 `audit.*`**（seq1647 备份授权仍挂起）、不发网络；无判定时 `available=false` + `reason='no-decisions-yet'` + `window=null`（不编造一排假零）。

**埋点位置**：`requirePermissionCode`（消费结论处，非判定内部）—— 401 与 403/200 三条路径都记，`try/catch` 吞异常，观测绝不影响鉴权结果。

**只读端点**：`GET /api/v1/patient-profile/authz-metrics`，**复用**同一 PHI 码（不新立码：视图只含计数，新码会让权限注册表与旁路策略各多一处同步点；理由写进路由注释）。已确认不在契约文档覆盖范围，366 行与前 177 行指纹不受影响。

**测试**：

- `tests/unit/authzDecisionMetrics.test.ts`：18 例全绿（归因分类 / 视图形态 / 401 路径 / 两维度合计 = decisions / 溢出归 other / 先到先留 / 饱和不越界 / 报文无主体标识 / 维度常量冻结 / PHI 清单与豁免清单同源）；
- `tests/unit/healthProfileEndpointAuthz.test.ts`：**5 → 6 端点**扩展，24 → **33 例**全绿；新增闭环断言「admin 无码被拒 → 持码者读观测端点看到 `phi-admin-bypass-blocked ≥ 1`」、401 不进本窗（如实口径）、观测端点未被 `:patientRef` 吞掉、未登录读观测端点 401。

**如实口径（不夸大）**：带鉴权路由的 401 由 `requireAuth` 在进 handler 前短路，守卫不执行，**401 不计入本窗**；`decisions=0` 只说明「没人走到判定点」，不等于「没人访问过画像」。该口径已写进模块头注释、设计文档 §7.6.3 与 runbook S45 节第 5 条。

## 三、C3：口径反转落文档（含三种待拍板处置，不自行加白名单）

| 落点 | 内容 |
| --- | --- |
| `src/bff/authz.ts` | `WILDCARD_EXEMPT_CODES` 改为**派生**自 `PHI_EXPLICIT_ONLY_CODES`（同一引用），两组豁免（admin 直通 / 分组通配）判据合并为一份名单，杜绝「摘掉豁免再换壳直通」 |
| `src/bff/permissions.ts` | 过期注释纠偏：admin 不再豁免该码；该码不进 `ROLE_PERMISSIONS['admin']`（换壳直通等价），点名第 13 条门禁 |
| `src/bff/middleware/auth.ts` | 判定顺序注释更新为「显式码 → PHI 收窄 → admin → report 分组通配 → 拒绝」 |
| `reports/design/2026-12-13-health-profile-top-design.md` | 新增 §7.6（7.6.1 口径反转对照表 / 7.6.2 残余风险 `*` 仍可读 PHI / 7.6.3 三件工程手段与机检落点 / 7.6.4 **三种待拍板处置与影响面**）；§7.4 判定流程第 3 步与 §10.4 待拍板汇总同步 |
| `docs/ops/health-profile-runbook.md` | S44 节更新为 6 端点；新增 `## PHI 权限面审计与判定可观测（S45-C1/C2）` 一节（6 条值班纪律，与设计文档 §7.6 交叉引用） |

**三种处置（仅登记影响面，本轮不落地任何一种）**：

| 方案 | 影响面 | 代价 |
| --- | --- | --- |
| ① 维持现状（admin 必须显式持码） | 零改动，值班已可用 `phi-admin-bypass-blocked` 区分被收窄挡住 | `*` 令牌仍可读 PHI；演示环境 admin 需显式改签发 |
| ② 仅允许部分 admin 角色（如受审计的 `admin_phi`） | 动 4 处：权限注册表、JWT 签发、`ROLE_PERMISSIONS` 语义、映射表与第 13 条机检；需同步院内权限台账 | 新增角色维度、`basis` 需扩一档、「谁有这个角色」的治理问题 |
| ③ admin 需二次确认（一次性票据 / 审批留痕） | 新建票据存储与失效、前端交互、审计留痕（`audit.*` seq1647 仍挂起）、确认记录本身即 PHI 侧写 | 实现面最大，跨前后端与审计链，授权未恢复前无法闭环留痕 |

## 四、C4：门禁实跑取证（本轮实测数字）

| 门禁 | 结果 |
| --- | --- |
| 根 tsc（`node node_modules/typescript/bin/tsc --noEmit`） | **exit=0** |
| web tsc（`web` 下同命令） | **exit=0** |
| lint（`node scripts/ci/eslint-gate.mjs`） | **1291 error / 511 文件（与基线持平）**；首跑 1293/512 因新文件 `prefer-optional-chain` 2 处，修 `decision?.allowed` 后回到基线 |
| 根单测全量（`node scripts/ci/run-unit-tests.mjs`） | files=**2275/2275**，tests=**18099**，pass=**18099**，fail=0，skip=0，378.7 s（r63 为 2274 / 18072） |
| 前端定向（画像五套 + 页面） | 6 files / **66 pass** |
| `AnchorReviewBoard.test.tsx` 单独 | **27 pass**（218 s） |
| golden | **PASS**（exit=0） |
| pytest（services-python） | **46 passed** |
| Java 聚合（`mvn -B compile -DskipTests`） | **BUILD SUCCESS**（15 模块） |
| monolith 双编译（clean compile + test-compile, release=17） | **BUILD SUCCESS / BUILD SUCCESS** |
| build bench（`--assert`） | **PASS**（frozen p95 0.324 ms、synthetic p95 3.908 ms，3× 基线内） |
| 并发 bench（`--assert`） | **PASS**（8 配置全绿：off-c8 p95 31.092 ms、on-c8 p95 17.946 ms） |

**第 1–13 条逐条 exit=0**：

| # | 命令 | 结果 |
| --- | --- | --- |
| 1 | `authz-bypass-scan.ts` | 0（PASS） |
| 2 | `gen-health-profile-contract-doc.ts --check` | 0（366 行，与代码同源） |
| 3 | `check-test-db.ts`（`TEST_DATABASE_URL` 指向 `jl_s10_it`） | 0（必需对象齐备 + 迁移一致） |
| 4 | `authz-bypass-scan.ts --only=python` | 0（PASS） |
| 5 | `healthProfileSwitchDrill.ts` | 0（hosts=127.0.0.1 externalRequests=0 restored=memory） |
| 6 | `profileAccessLogCountCheck.ts --fixture` | 0（事件 3 = 期望 3） |
| 7 | `healthProfileContractCompat.ts --check` | 0（surfaces=10 enums=15 semantics=19） |
| 8 | `healthProfileInvariantSmoke.ts` | 0（13 项 PASS，externalRequests=0） |
| 9 | `healthProfileContractBaselineSync.ts --range=106cd01678a8..HEAD` | 0（提交 1 个、产物变更 0、生成器变更 0） |
| 10 | `healthProfilePiiScan.ts --check` | 0（36 文件 0 违规、白名单 0） |
| 11 | `healthProfileSwitchPlanCheck.ts --check` | 0（6 项对齐 + 11 场景 + networkUsed=false） |
| 12 | `healthProfileSwitchDispatchCheck.ts --check` | 0（15 场景 + 11 码 + block 3 模式零装配） |
| 13 | `healthProfilePhiAuthzAudit.ts --check`（**本轮新增**） | 0（7 项断言全绿 + 1 条待拍板 WARN） |

**契约冻结校验（逐字复算）**：`docs/api/health-profile-contract.generated.md` = **366 行**，前 177 行指纹 = `256ffe67c32f20a659b00de699a52230dba440bfec2bbdbfad2661d4f3723701`（与冻结值**逐字相同**）；`baseline.json` 未改动（`3015FDE7…`）。12 键快照 / 9 键信封未动。

**基线显式上调（唯一一处，已在代码注释与提交信息写明理由）**：`HELPER_CALL_BASELINE` 78→**79** 处 / 42→**43** 文件 —— `classifyDenyCause` 调 `isAdminSubject` 做拒绝归因（对已发生判定的归因，不改结果、不放行、不拒绝）。

## 五、阻塞与未跑项（如实登记，不得写成绿灯）

| 项 | 状态 | 取证 |
| --- | --- | --- |
| `java-monolith-it`、monolith `mvn -B test` | **未跑** | 无 JDK21 |
| PG 集成三批（anchor-a / anchor-b / anchor-cd / profile-a） | **红，阻塞未解** | 本轮 **一次性取证复跑** `--batch=anchor-b`：**0 pass / 6 fail**，原文 `PostgresError: 无法加载库 "C:/postgres/pgsql/lib/plpgsql.dll": An Application Control policy has blocked this file.`；`pg_isready` 返回 accepting connections；**未关 SAC、未盲跑第二轮** |
| 第 3 条测试库预检 | 0（PASS） | 只做对象存在性与迁移一致性（不调用 plpgsql 函数），故不受上述拦截影响 —— 与集成批次红并不矛盾，两者覆盖面不同 |

## 六、未决（需用户拍板，本轮只登记不代劳）

1. **PHI 收窄细化路线**：① 维持现状 / ② 仅允许部分 admin 角色 / ③ admin 需二次确认 —— 影响面见设计文档 §7.6.4，**本轮未加任何白名单、未改签发策略**；
2. 沿 r62/r63 登记未决项（Smart App Control 处置、`lookbackDays` 灰度取值、熔断阈值与开启时点、`PROFILE_READ_MAX_CONCURRENCY` 灰度值、`MEDMUSE_FHIR_MAPPING` / `MEDMUSE_PROFILE_ACCESS_LOG` 开启时点、JDK21 安装、`.env` 的 `DATABASE_URL` 是否改 `jl_s10_it`、漂移 DDL 256/339/349/350/369 选型、`audit.*` 备份授权 seq1647 是否恢复等）状态不变。

## 七、结论

S45 四块全部落地并实跑取证：**收得住**（第 13 条 CI 门禁 + 映射表双向对齐，漏挂即红，反证哈希一致）、**看得见**（`/authz-metrics` 把 403 归因摊开，且口径如实不夸大）、**不反弹**（单一来源派生 + 角色映射零 PHI 码 + 13 组判定语义）。全门禁 13/13 exit=0，全量单测 18099 例零失败，契约冻结未破，lint 与基线持平。唯一未覆盖面（`permissions:['*']` 仍可读 PHI）已作为待拍板残余风险写进设计文档与机检 WARN，未擅自处置。

## 八、三端核对（回填）

> 本节由后续「回填提交」补齐实测值，取值方式：`git rev-parse HEAD` + 对 origin/mirror 各跑一次 `git ls-remote <remote> refs/heads/consult-agent-m86` 后正则取 40 位 SHA，逐字比对。

| 端 | SHA |
| --- | --- |
| 本地 `HEAD`（回填当时） | `7259ef11b8501d7c2ec0768c66d617cae2147499` |
| `origin`（gitcode `JLMEDAIOS`） | `7259ef11b8501d7c2ec0768c66d617cae2147499` |
| `mirror`（GitHub `JLAIharnessos`） | `7259ef11b8501d7c2ec0768c66d617cae2147499` |
| 判定 | **三端逐字相同**（`git rev-parse HEAD` + 两次 `git ls-remote` 正则取 40 位 SHA 后逐字比对） |

> 回填说明：上表取值发生在**本简报提交之后**的实测，故三端值 = 简报提交 `7259ef11`，而非本回填提交自身；
> 本回填提交仅改本节文本，随后再推一次并复核三端 = 回填提交 SHA（见下方「回填后复核」）。

- 起点 HEAD：`106cd01678a824c46f6ea8cbf84e3bf478eb6816`
- 本轮代码提交：`8a628b56edbe4ae6645732af93496ce9bcd0e295`
- 本轮简报提交：`7259ef11b8501d7c2ec0768c66d617cae2147499`
- 推送方式：两次 `git push <remote> consult-agent-m86`，均 fast-forward（`106cd016..7259ef11`），无 `--amend` / 无强推

### 回填后复核

| 端 | SHA |
| --- | --- |
| 本地 / origin / mirror（回填提交之后） | 见本轮收尾实测（回填提交自身 SHA，三端逐字相同） |

