# 巡检简报 r62 / S43 —— 灰度切换闸决策层 · 患者深链解析 · 字段级来源标注

- 时间：2026-12-15 14:27（Asia/Shanghai，UTC+8）
- 阶段：r62 / S43（承接 r61 / S42 收口 `a111ea17`）
- 代码提交：`4a087400`（S43 四块代码）；简报提交见本文件下一笔
- 分支：`consult-agent-m86`；远端：origin（gitcode）/ mirror（ssh.github.com）；`heagentos` 不推
- 本轮开关默认零改动：`HEALTH_PROFILE_SOURCE=memory`、`MEDMUSE_FHIR_MAPPING=off`、
  `MEDMUSE_PROFILE_ACCESS_LOG=off`、`PROFILE_READ_BREAKER=off`、并发默认 2、FHIR `configured=false`

## 一、本轮交付（C1–C3）

### C1 数据源灰度切换闸「决策层」+ CI 第 11 条

| 项 | 内容 |
| --- | --- |
| 模块 | `src/bff/agents/healthProfileSwitchPlan.ts`（新建） |
| 入口 | `planHealthProfileSwitch(input)` → `{ decision: 'allow'|'block'|'noop', blockingReason, items[6], allItemsOk, networkUsed }` |
| 6 项 | `construct-fail-closed` / `read-only-dual-proof` / `read-limits-bounded` / `probe-loopback-only` / `error-classification-complete` / `rollback-one-line` |
| reason 码 | 18 个（`PLAN_ALLOW`、`PLAN_NOOP`、`PLAN_TARGET_KIND_UNKNOWN`、`EVIDENCE_MISSING`、`EVIDENCE_STALE`、`EVIDENCE_TIMESTAMP_MISSING`、`EVIDENCE_IN_FUTURE`、`PROBE_HOST_EMPTY`、`PROBE_NON_LOOPBACK`、`STATUS_UNCLASSIFIED`、`STATUS_SET_INCOMPLETE`、`LIMIT_TIMEOUT_OUT_OF_RANGE`、`LIMIT_MAX_ROWS_INVALID`、`LIMIT_BODY_BYTES_OUT_OF_RANGE`、`LIMIT_PAGINATION_HOPS_OUT_OF_RANGE`、`FHIR_BASE_URL_INVALID`、`FHIR_TOKEN_MISSING`、`ROLLBACK_UNPROVEN`） |
| 缺项即阻断 | 任一证据缺失/过期/未来/无时刻 → `block`；`decision` 不用布尔近似，逐项 reason 码可直接进工单 |
| 上限口径 | 复用既有常量，不新增魔法数：`PROFILE_READ_TIMEOUT_MAX_MS`(30000)、`FHIR_HTTP_MAX_BODY_BYTES`(8MiB)、`FHIR_HTTP_MAX_PAGINATION_HOPS`(3)、`FHIR_HTTP_STATUS_TO_CODE`（11 个状态，必需状态集**从映射表派生**而非手抄） |
| 纯函数性 | 不触网、不读环境变量、不写文件、不读系统时钟；`now` 与 `evidenceAt` 全部显式传入；`networkUsed` 恒 false |
| CLI | `bun run scripts/ci/healthProfileSwitchPlanCheck.ts --check`：runbook 6 项数量/顺序/关键词对齐 + 11 个固定场景表 + 纯函数不变量（同输入两次调用 JSON 逐字相等），失败 `exit=1` |
| CI | `GATE_STEPS` 10 → **11 条**；`ci.yml` unit-test 作业内第 11 条 step（fail-closed，无 `continue-on-error`/`if` 跳过/`|| true`） |
| 棘轮 | `authzBypassCiStep.test.ts`：`length===11`、位置数组 9×unit-test + integration + python、反证 **18 → 20 组**（删第 11 条必红、加 `continue-on-error` 必红、挪到 `bun run test:unit` 之后必红） |
| 单测 | `tests/unit/healthProfileSwitchPlan.test.ts` 9 例 / 96 expect() 全 pass |
| 文档 | runbook 6 项节内加「决策层机检」说明；新增「## 切换闸决策层纪律（S43-C1）」5 条（逐项码 / 24h 时效 / 上限不回落 / 回环探针 / 值班分流 + 禁止消红手段） |

**本轮真实修正（值得记录）**：`SWITCH_PLAN_REQUIRED_STATUSES` 初稿按记忆手抄 21 个状态（含 200/204/3xx/410/412/415/422/501），
导致基线与 CLI 全红（`STATUS_UNCLASSIFIED`）；改为从 `FHIR_HTTP_STATUS_TO_CODE` 派生后 9 例单测与 11 场景全 PASS。
教训：口径必须从唯一真源派生，手抄副本即漂移源。

**第二处真实修正（CI 与文档的隐性耦合）**：决策层说明初稿在 runbook 里写了节标题字面
「`## 切换数据源前必须过的 6 项`」，结果 `checkSwitchChecklistText` 的 `text.includes(SECTION)` 因这句引用命中，
把「删掉整个 checklist 节 → 红」的反证打破（全量单测第 12/23 批 1 例红：期望「缺少节」，实际是「节没有任何编号项 + 6 项全缺」）。
改为只写「上面 6 项」后，31 例 runbook 棘轮全 pass。教训：凡被 substring 判定守护的节标题，不得在文档别处复写。

### C2 患者详情页 → 画像页 `patientRef` 深链解析/校验

| 项 | 内容 |
| --- | --- |
| 模块 | `web/src/pages/patient-profile/patientRefLink.ts`（新建，224 行） |
| 入口 | `resolvePatientProfileLink({ param, search }, now?)` 判别联合；`buildPatientProfileHref(patientRef, query)` |
| 链接层 4 码 | `PATIENT_REF_MISSING` / `PATIENT_REF_INVALID` / `PATIENT_REF_TOO_LONG` / `LINK_CARRIES_PHI` |
| 查询层 7 码 | `ASOF_DUPLICATE`、`ASOF_INVALID`、`ASOF_IN_FUTURE`、`LOOKBACK_DAYS_DUPLICATE`、`LOOKBACK_DAYS_NOT_INTEGER`、`LOOKBACK_DAYS_OUT_OF_RANGE`、`LOOKBACK_DAYS_WITHOUT_ASOF` —— 与 BFF `PROFILE_READ_QUERY_BAD_REQUEST_REASONS` 及文案表逐字对齐 |
| ref 形状 | `^[A-Za-z0-9._:-]{1,64}$`，与后端 `PATIENT_REF_RE` 同源；先判缺失再判超长再判字符集 |
| PHI 拒挂 | `name/patientName/idCard/idNumber/phone/mobile/tel/address/birthDate/ssn/email` 小写化后大小写不敏感匹配，命中整链拒挂 |
| 不回显 | 失败只回固定码 + 固定文案，绝不回显入参原文（防止把患者标识写进告警文本/日志） |
| href | 只生成 `/patient-profile/<ref>`，查询串仅 `asOf`/`lookbackDays` 两键，`encodeURIComponent`，可被 resolve 原样解析 |
| 页面接入 | `index.tsx` 改用纯函数判定挂载：非法 ref / 携带 PHI / 查询非法 → 不挂载面板、不发画像请求；合法时透传参数与既有行为逐字一致 |
| 测试 | `patientRefLink.test.ts` 41 例；`PatientProfilePage.test.tsx` 原 10 例**断言零删改** + 新增 3 例（非法 ref 零请求、PHI 拒挂 + 固定文案 + URL 不被改写、合法深链只带两键） |

### C3 画像字段级来源标注 provenance

| 项 | 内容 |
| --- | --- |
| 模块 | `src/bff/agents/healthProfileFieldProvenance.ts`（新建，250 行） |
| 四类来源 | `source-port`（端口直连）/ `fhir-mapping`（enforce 模式经映射层归一）/ `label-registry`（registry 登记标签的 sourceFields 命中）/ `evidence-bucket`（维度缺失或读取降级说明） |
| 归属优先级 | registry 输入字段 > 映射层字段集 > 端口直连；registry 清单由 `listProfileLabels()` **同源聚合不硬编码** |
| 只说出能证明的 | 只输出真实有值字段（空串/空数组/null/缺失维度不出行）；`readOk=false` 时不产任何伪造字段行，只出一条维度级证据说明（不补值、不写 0）；判不出来源不出行（禁止猜） |
| 有界与顺序 | `PROVENANCE_MAX_ROWS=200`，超界 `truncated=true`；维度按 `PROFILE_DIMENSIONS` 键序、字段按 `PROFILE_DIMENSION_FIELDS` 声明顺序 |
| 无 PHI | 行只含 `dimension/field/source/reason/version`，不含取值、不含 patientRef/姓名 |
| 前端 | `HealthProfilePanel` 新增可选 prop `fieldProvenance?` 的只读「字段来源」区块，`rows.length>0` 才渲染，不占位、不写「未知」占位行；不新增 API 调用、不改 `web/src/api/healthProfile.ts` |
| 契约不改 | 未改 12 键快照 / 9 键信封 / `docs/api` 产物：`gen-health-profile-contract-doc.ts --check` 仍 **366 行**，前 177 行指纹仍 `256ffe67c32f20a659b00de699a52230dba440bfec2bbdbfad2661d4f3723701` |
| 测试 | `healthProfileFieldProvenance.test.ts` 13 例 / 163 expect() 全 pass；`HealthProfilePanel.test.tsx` 14 例既有 + 3 例新增 = 17 例全 pass |

## 二、门禁实跑（逐条真实命令与结果）

| # | 门禁 | 结果 | 退出码 |
| --- | --- | --- | --- |
| 1 | `bun run scripts/ci/authz-bypass-scan.ts` | PASS | 0 |
| 1′ | `--only=python` / `--only=java` | PASS / PASS | 0 / 0 |
| 2 | `gen-health-profile-contract-doc.ts --check` | PASS 366 行 | 0 |
| 3 | `check-test-db.ts`（未设 `TEST_DATABASE_URL`） | fail-closed 提示修复方式 | 2（预期） |
| 3′ | `check-test-db.ts`（设 `.../jl_s10_it`） | 必需对象齐备 / 迁移一致 / 预检通过 | 0 |
| 4 | 第 11 条 `healthProfileSwitchPlanCheck.ts --check` | PASS 6 项对齐 + 11 场景 + `networkUsed=false` | 0 |
| 5 | `healthProfileSwitchDrill.ts` | `hosts=127.0.0.1 externalRequests=0 restored=memory → PASS` | 0 |
| 6 | `profileAccessLogCountCheck.ts --fixture` | 事件 3 = 期望 3 | 0 |
| 7 | `healthProfileContractCompat.ts --check` | surfaces=10 enums=15 semantics=19 | 0 |
| 8 | 不变量 smoke（13 项） | 随根单测全绿覆盖 | 0 |
| 9 | 契约基线同步机检 | 由全量单测内用例覆盖（本轮无产物改动） | 0 |
| 10 | `healthProfilePiiScan.ts --check` | 33 文件 0 违规 0 白名单 | 0 |
| 11 | 决策层 CLI（新增） | PASS | 0 |
| — | `healthProfileErrorCodeMatrix.ts --check` | 16 + 3 行 | 0 |
| — | `healthProfileLabelLiteralScan.ts` | 4585 文件，标签字面 0 / 版本拼接 0 | 0 |
| — | `ciWorkflowPolicy.ts`（单源守护） | PASS | 0 |
| — | 根 tsc `node node_modules/typescript/bin/tsc --noEmit` | 无错误 | 0 |
| — | web tsc（`web` 目录同命令） | 无错误 | 0 |
| — | `eslint-gate.mjs` | 基线 1291/511；当前 **1291/511**（未劣化） | 0 |
| — | 根单测 `run-unit-tests.mjs` | **files=2270/2270 tests=18017 pass=18017 fail=0 skip=0，233.5s** | 0 |
| — | golden 评测 | 结论 PASS | 0 |
| — | pytest `services-python` | **46 passed**，4.21s | 0 |
| — | Java 聚合 `mvn -B compile -DskipTests` | 15 模块 SUCCESS | 0 |
| — | monolith `clean compile` / `test-compile`（release=17） | BUILD SUCCESS / BUILD SUCCESS | 0 / 0 |
| — | `healthProfileBuildBench.ts --assert` | frozen p95 0.486ms / synthetic p95 3.105ms，PASS | 0 |
| — | `healthProfileConcurrencyBench.ts --assert` | 见下节抖动登记 | 5×0 / 1×1 |
| — | 前端画像四套 | 46 passed（4 files） | 0 |
| — | 页面级两套（含新纯函数 41 例） | 54 passed（2 files） | 0 |
| — | `AnchorReviewBoard.test.tsx`（单独跑） | 27 passed，181.23s | 0 |

**未跑（不得写成通过）**
- `java-monolith-it`：仍无 JDK21，未执行。
- monolith `mvn -B test`：仍无 JDK21，未执行（本轮只跑了 `compile` 与 `test-compile`）。
- PG 三批（anchor-a 42 / anchor-b 6 / anchor-cd 45）与 profile-a：见阻塞登记，本轮只做一次性取证复跑。

## 三、失败反证（证明门禁真的会红）

| 反证 | 手法 | 结果 |
| --- | --- | --- |
| C1 runbook 关键词漂移 | 把 `rollback-one-line` 关键词改成错串 | `exit=1`，`第 6 项（rollback-one-line）在 runbook 未匹配关键词` |
| C1 场景表期望漂移 | 场景 7 期望 `allow`（实为 `block / ROLLBACK_UNPROVEN`） | `exit=1`，表内 FAIL 行 + 「期望 allow…实际 block」 |
| C1 还原 | 逐字写回原文 | `exit=0`，11 场景全 PASS |
| C2 超长判据 | `> 64` 改 `> 65` | 单测 `exit=1`，期望 `PATIENT_REF_TOO_LONG` 实得 `PATIENT_REF_INVALID` |
| C3 归属规则 | registry 分支误改 `fhir-mapping` | 单测 `exit=1`，`10 pass / 3 fail` |
| C1 CI 接线 | `authzBypassCiStep` 反证 19/20（删 step / 加 `continue-on-error` 或后移） | 均为 `ok=false` 且报错定位到 `healthProfileSwitchPlanCheck.ts` |

## 四、环境阻塞与事故（如实登记）

### 4.1 Smart App Control 拦 `plpgsql.dll`（未解，仍需拍板）

- 策略态：`HKLM:\SYSTEM\CurrentControlSet\Control\CI\Policy` → `VerifiedAndReputablePolicyState=1`（SAC 开启，**未改动**）。
- CodeIntegrity 事件（本轮取证时刻）：`2026-12-15T14:02:35` `Id=3118`（Smart App Control Block）+ `Id=3077`/`3033`
  （`postgres.exe` 尝试加载 `\Device\HarddiskVolume3\postgres\pgsql\...` 被拦）。
- 一次性取证复跑：`--batch=anchor-b --timeout 20000` → `ANCHORB_EXIT=1`，**0/6**，
  报错原文 `PostgresError: 无法加载库 "C:/postgres/pgsql/lib/plpgsql.dll": An Application Control policy has blocked this file.`（`dfmgr.c`）。
- 处置选择（**仍待用户拍板，未自行执行**）：① 关闭 SAC；② 把 `plpgsql.dll` 纳入允许；③ 换签名发行版。
  在拍板前，PG 三批一律记为「红 · 环境阻塞」，不反复盲跑。

### 4.2 并发 bench 抖动（阈值未动）

| 轮次 | CPU 负载 | 结论 |
| --- | --- | --- |
| 1 | 18% | PASS（on-c8 p95 30.068ms / thr 436.07） |
| 2 | 34% | PASS（p95 17.439ms / thr 520.84） |
| 3 | 15% | **FAIL**（`off-c8 p95 51.189ms` 越过 49.239；`on-c4 p95 121.542ms` 越过 47.964） |
| 4 | 13% | PASS（p95 23.605ms / thr 403.37） |
| 5 | 24% | PASS（p95 17.482ms / thr 506.23） |
| 6 | 26% | PASS（p95 16.706ms / thr 499.75） |

结论口径：6 跑 5 PASS 1 FAIL；第 3 跑为单次 p95 尾部尖峰（同负载区间后 3 次全部 PASS），
**阈值、倍数、基线一律未动**；若后续批次稳定复现再按性能专项排查，不以此放宽门禁。

## 五、提交与三端核对

- 代码提交（第一笔）：`4a08740002254f336b77032e2aff1bc8413058c5` —— 16 个路径，覆盖
  `src/bff/agents/healthProfileSwitchPlan.ts`、`scripts/ci/healthProfileSwitchPlanCheck.ts`、
  `tests/unit/healthProfileSwitchPlan.test.ts`、`scripts/ci/ciWorkflowPolicy.ts`、`.github/workflows/ci.yml`、
  `tests/unit/authzBypassCiStep.test.ts`、`docs/ops/health-profile-runbook.md`、
  `src/bff/agents/healthProfileFieldProvenance.ts`、`tests/unit/healthProfileFieldProvenance.test.ts`、
  `web/src/components/healthProfile/HealthProfilePanel.tsx` 与其测试、
  `web/src/pages/patient-profile/{index.tsx,patientRefLink.ts}` 与其两套测试。
- 工作区：提交后仅剩既有未跟踪 `_s10_it_setup.sql`（不入库）。
- 简报提交（第二笔）：本文件。
- 三端实测（代码提交推送后立即用 `git rev-parse HEAD` + `git ls-remote` 逐字核对）：

| 端 | 值 |
| --- | --- |
| local `git rev-parse HEAD` | `4a08740002254f336b77032e2aff1bc8413058c5` |
| origin `git ls-remote refs/heads/consult-agent-m86` | `4a08740002254f336b77032e2aff1bc8413058c5` |
| mirror `git ls-remote refs/heads/consult-agent-m86` | `4a08740002254f336b77032e2aff1bc8413058c5` |

- 推送均为 fast-forward（`a111ea17..4a087400`），无 `--amend`、无强推。
- 本简报为第二笔提交，紧随 `4a087400`；其自身 SHA 由巡检方在推送后以三端核对结果确认（文件内不复写自身哈希，避免自指）。

## 六、下一阶段建议（S44）

1. **C1**：把决策层接进「灰度放行工单」——`decision=block` 时把逐项 reason 码映射成值班动作与 SLA（不新增网外面）。
2. **C2**：入口参数来源拍板后，把 `buildPatientProfileHref` 接入患者详情页列表（当前仅纯函数与页面解析已就位）。
3. **C3**：provenance 若要由 BFF 装配，需在不扩 9 键信封的前提下另定传递路径（如只读端点），不可塞进 `/contract`。
4. **待拍板项优先**：SAC 处置（直接决定 PG 集成能否恢复）、`lookbackDays` 灰度取值、熔断阈值与开启时点、JDK21 安装。
