# r65 巡检简报 · S46 本地合成 FHIR 源（全链路真跑 + 对拍 + 页面级端到端 + 全门禁）

- 巡检时间：2026-12-15 19:25（UTC+8）
- 轮次 / 阶段：r65 / S46（C1–C4）
- 仓库：`D:\jianlan-repos\JLAIharnessos`，分支 `consult-agent-m86`
- 起点 HEAD：`c5773d70127b43f5190b86419ec29509a81ca4cb`（r64 收口三端一致）
- 产品：健澜AI原生医院操作系统OS · 健康画像只读域

## 1. 本轮结论（先说结果）

真实数据源选型仍等拍板，但「接入前必须具备的能力」本轮已**用本地合成 FHIR 源把全链路真跑通**：合成源不是演示假数据，
而是走生产判定链（配置自检 → 分页裁决 → 同源校验 → 跳数上限 → 循环检测 → 形状校验 → 状态码→错误码 → OperationOutcome
证据码 → 分页拒绝分桶）的契约级替身，只把最后一跳 HTTP 换成进程内函数。

四条硬结论：

1. **换传输不变视图**：同一批临床事实经 3 页分页的合成源读出，快照与 memory 源 golden **逐字相等**（字段级差异列表为空）。
2. **零真实出网已被断言**：`networkUsed=false` 恒真，页请求 URL 全部以 `127.0.0.1:9` 回环前缀开头；把 `globalThis.fetch`
   换成抛错桩仍能读出 8 条目（`fetchCalled=0`）。
3. **合成源进不了现网装配**：`resolveHealthProfileSourcePort({kind:'fixture'})` 抛 `INVALID_CONNECTION_STRING`，
   `descriptor.kind` 如实为 `fhir-gateway`；未新增任何 kind、未新增信封键、开关默认全关。
4. **CI 第 8 条由 13 项扩到 14 项**，第 14 项即本源全链路对拍；step 名称三处同步（`ci.yml` / `ciWorkflowPolicy` / `authzBypassCiStep`）。

### 本轮顺手修掉的两个真问题（不是「已通过」的空话）

- **前端 PHI 码字面棘轮被新用例顶破**（13 处 / 5 文件 vs 冻结上限 11 处 / 4 文件）：没有改基线，而是把前端该码收敛成
  **单一常量** `PROFILE_READ_PERMISSION`（`web/src/api/healthProfile.ts`），菜单/守卫/页面测试一律引用常量；
  复跑第 13 条门禁后为 **4 文件 / 6 处**（低于冻结上限）。
- **新模块 3 处 `@typescript-eslint/array-type`**：`Array<T>` 改 `T[]`，lint 回到基线 **1291 error / 511 文件**持平。

## 2. 交付物（逐项可点验）

| 子项 | 交付 | 文件 |
| --- | --- | --- |
| C1 | 合成 FHIR 源（合成传输 + 工厂 + 本地 JSON 装载） | `src/bff/agents/healthProfileFixtureSource.ts`（约 380 行） |
| C1 | 10 条目合成包（内含姓名/证件/电话用于脱敏反证） | `tests/fixtures/health-profile-fixture-source-bundle.json` |
| C1 | 24 例单测 | `tests/unit/healthProfileFixtureSource.test.ts` |
| C2 | 9 例对拍 + 边界真实驱动 | `tests/unit/healthProfileFixtureParity.test.ts` |
| C2 | smoke 第 14 项 | `scripts/ci/healthProfileInvariantSmoke.ts` |
| C2 | step 名称三处同步 | `.github/workflows/ci.yml`、`scripts/ci/ciWorkflowPolicy.ts`、`tests/unit/authzBypassCiStep.test.ts` |
| C3 | 前端 provenance 派生适配器 | `web/src/components/healthProfile/profileEvidenceProvenanceView.ts` |
| C3 | 面板缺省回退派生（既有显式 prop 透传路径不变） | `web/src/components/healthProfile/HealthProfilePanel.tsx` |
| C3 | 页面级端到端 7 例 | `web/src/pages/patient-profile/__tests__/PatientProfilePageFixtureSource.test.tsx` |
| 收口 | 前端 PHI 码单一常量 | `web/src/api/healthProfile.ts`、`.../PatientProfileEntry.test.tsx` |
| 文档 | 设计文档 §10.5 | `reports/design/2026-12-13-health-profile-top-design.md` |
| 文档 | runbook 新节「本地合成 FHIR 源（S46-C1/C2）」 | `docs/ops/health-profile-runbook.md` |

## 3. C1 合成源设计（关键取舍，供后续复用）

- **不新增 `HEALTH_PROFILE_SOURCE=fixture`**：新增 kind 要牵动 `ProfileSourceKind` 联合、`SWITCH_DISPATCH_TARGETS`、
  前端 `ProfileSourceKindView`、切换闸计划器与契约文档；为「只在测试/演练启用」的能力付契约代价不划算。
- 复用 `FhirGatewayHealthProfileSource` + 注入进程内合成传输：`kind='fhir-gateway'`、`transport='http-fhir'`、
  `authMode='bearer-token'`、`writePolicy='read-only'`、`configured=true`。
- **fail-closed**：空 `bundles` / `pageSize` 非正整数 / 非 `Bundle` 形状 → 构造期 `PROFILE_READ_QUERY`；
  **未知 `patientRef` 显式拒绝**（不返回空 Bundle，避免「没配」被读成「没数据」）；超时 > 30000ms 仍由
  `assertTimeoutBound` 抛 `PROFILE_READ_TIMEOUT`。
- **超时模拟语义**：`fault.delayMs >= timeoutMs` 时不 sleep、直接抛 `PROFILE_READ_TIMEOUT`（声明越限即按中止处理，
  避免 CI 计时抖动把断言变成 flaky）；`0 < delayMs < timeoutMs` 才真 sleep。
- **观测口径**：合成传输不写 `healthProfileFhirTransportMetrics` 的 requests/bytes（那只能由真实 fetch 传输写），
  但非 2xx 分支、OperationOutcome 证据码、分页拒绝分桶是真实副作用，测试按需 `resetFhirTransportMetrics()` /
  `resetProfileEvidenceBuckets()`。
- **并发闸与熔断同源**：复用既有 `withReadGuards()`；实测 limit=1 两并发 → 1 成功 1 `BUSY`（peakActive ≤ 1）；
  threshold=2 连续两次 429 → `open`、第三个读零页请求、推进 60s 后 `tryAcquire()` 返回 `probe=true`。

C1 单测实跑：`bun test tests/unit/healthProfileFixtureSource.test.ts` → **24 pass / 0 fail / 79 expect()**（`_log_test_fixture_s46d.txt`）。

## 4. C2 对拍结论（字段级，差异逐项解释）

| 对拍项 | 结果 | 解释 |
| --- | --- | --- |
| RICH 包（8 条目 / pageSize 3 → 3 页）快照 vs r43 golden | **逐字相等**（`JSON.stringify` 全等） | 派生视图只取决于临床事实，与传输实现无关 |
| memory 源快照字段级差异列表 | **空** | 同上 |
| 顶层响应键 / 快照键 | 5 键 / 12 键，恰为契约集合 | 合成源未新增信封键 |
| 信封层（允许且必须变的部分） | `source: memory → fhir-gateway`；`realDataSourceConnected` 两者皆 false；`read` 两者皆 null | memory 源无「行」概念、网关 `stats:null` |
| enforce 模式差异 | 新增恰 3 条 `INVALID_FIELD`：`effective-at-after-as-of`、`unit-not-declared:IU/L`、`unit-not-declared:mmol/L`；`labs` 由 `present` → `partial`；**六维取值零变化** | 映射层只补「缺失原因」不回写展示值；`enforce.labs` 与 `off.labs` 逐字相等 |
| `UNMAPPED_UNIT` 白名单语义 | `1742-6` 的 `value=55`、`unit='IU/L'` 原样保留 + 明说没映射 | 白名单不是「放行错值」，而是「不猜换算、原串带回」 |
| lookback 实测口径 | RICH 包 asOf+30d：`droppedOlder=2`、`droppedFuture=0`、`retainedUndated=3`、`retainedEntries=6` | `entryEventTime` 候选不含 `Appointment.start`/`requestedPeriod`，未来随访落 `retainedUndated`；`undated` 是 `retained` 的子集 |
| fieldProvenance（合成源快照上） | `evidence-bucket` 行数 = `snapshot.missing` 条数（一一相等）、`fhir-mapping`/`source-port`+`label-registry` 计数 > 0、`truncated=false`、`rows ≤ 200` | 序列化后不含姓名/证件/电话 |

边界各留 1 例真实驱动（fixture 源下）：多个 next → `PROFILE_READ_QUERY` + `[PAGINATION_BUNDLE_MULTIPLE_NEXT]` + 分桶恰 1 次（calls=2）；
429 → `503 / SERVICE_NOT_READY / CONNECTION` 且计入熔断；超时 → `503 / TIMEOUT`（与 429 可区分）。

C2 单测实跑：`bun test tests/unit/healthProfileFixtureParity.test.ts` → **9 pass / 0 fail / 52 expect()**（`_log_test_parity_s46c.txt`）。

## 5. C3 前端页面级端到端（实跑）

- 合成源响应下六维逐条渲染（年龄 `46 岁`、诊断、用药、检验 `值 5.4 mmol/L`、随访、风险 `高危（high）`），
  数据源卡显示 `FHIR 网关` + `fhir-gateway`；`getPatientProfile` 实测只调 1 次且不带额外查询参数。
- provenance 区块行数 = `snapshot.missing` 条数，原因码逐条出现。
- **PHI 脱敏反证**：payload 混入姓名 / 证件号 / 手机号原值，页面 `textContent` 逐字不含。
- **403 两分支（实测计数，不是推断）**：守卫层缺码 → 跳 `/403`，`getPatientProfile` **0** 次、`loadPatientProfile` **0** 次，
  快照标题/六维/错误态均不挂载；读端点返回 403 → `profile-load-error[data-reason=PERMISSION_DENIED]` 上屏，
  六维与 `profile-source-banner` 均不挂载，端点调用实测 **1** 次。
- 非法入参（`p rich!`、`lookbackDays=30` 缺 `asOf`）：本地拦截，两处调用计数实测 **0**。
- 实跑：4 套测试文件 `43 passed (43)`（新文件 7 + 既有页面 13 + 面板 17 + 入口 6）（`_gate_web_vitest_s46.txt`）。

**如实登记的残余点**：① provenance 在面板内由适配器从已加载快照派生（`index.tsx` 未改，未把读路径上提到页面，
属范围外行为级重构）；② 适配器只产出 `evidence-bucket` 行，`source-port`/`fhir-mapping`/`label-registry` 刻意不在
web 侧下判（前端不宣称未证明的归属，计数为 0）；③ 403 在 mock 端点层验证，`client.ts` 真实清令牌路径未直接覆盖。

## 6. 门禁实跑取证（全部逐条 exit 码，非「已通过」口述）

| # | 门禁 | 命令 | 结果 |
| --- | --- | --- | --- |
| tsc(根) | `node node_modules/typescript/bin/tsc --noEmit` | **exit 0**，无输出 |
| tsc(web) | `web` 内同上 | **exit 0**（两轮均 0，第二轮在 api 改动后） |
| lint | `node scripts/ci/eslint-gate.mjs` | **exit 0**，当前 1291 error / 511 文件 = 基线持平 |
| 单测(全量) | `node scripts/ci/run-unit-tests.mjs` | **exit 0**：files=2277/2277 tests=18132 pass=18132 fail=0（476.9s）；r64 为 2275/18099，增量 +2 文件 +33 例（24+9） |
| 前端定向 | `bun x vitest run <4 套>` | **exit 0**：4 files / 43 tests pass |
| 1 | `bun run scripts/ci/authz-bypass-scan.ts` | **exit 0** PASS（java 内联违规 0，画像门禁 3/3 齐） |
| 2 | `bun run scripts/ci/gen-health-profile-contract-doc.ts --check` | **exit 0** 366 行与代码同源 |
| 3 | `bun run scripts/ci/check-test-db.ts` | **exit 0** 预检通过（必需对象齐备、迁移一致） |
| 4 | `bun run scripts/ci/authz-bypass-scan.ts --only=python` | **exit 0** PASS |
| 5 | `bun run scripts/ci/healthProfileSwitchDrill.ts` | **exit 0** hosts=127.0.0.1 externalRequests=0 restored=memory |
| 6 | `bun run scripts/ci/profileAccessLogCountCheck.ts --fixture` | **exit 0** 事件 3 条 = 期望 3 条 |
| 7 | `bun run scripts/ci/healthProfileContractCompat.ts --check` | **exit 0** 兼容（surfaces=10 enums=15 semantics=19） |
| 8 | `bun run scripts/ci/healthProfileInvariantSmoke.ts` | **exit 0**，**14 项全 PASS**，externalRequests=0，耗时 0.19s |
| 9 | `bun run scripts/ci/healthProfileContractBaselineSync.ts --range=c5773d70..3eb63b8c` | **exit 0**（提交 2 个、产物变更 0、生成器变更 0，配对 skip） |
| 10 | `bun run scripts/ci/healthProfilePiiScan.ts --check` | **exit 0** 扫描 39 文件、违规 0、白名单 0 |
| 11 | `bun run scripts/ci/healthProfileSwitchPlanCheck.ts --check` | **exit 0** 场景 11 个全部符合、networkUsed=false |
| 12 | `bun run scripts/ci/healthProfileSwitchDispatchCheck.ts --check` | **exit 0** 场景 15 个全绿、结果码 11 个全覆盖 |
| 13 | `bun run scripts/ci/healthProfilePhiAuthzAudit.ts --check` | **exit 0** 6 端点各恰 1 处同码门禁、码字面单一来源、判定语义 13 组全绿 |
| golden | `bun run eval:golden ...` | **exit 0** 结论 PASS（P0/P1/P2 全 100%） |
| pytest | `services-python` `.venv\Scripts\python.exe -m pytest tests/ -q` | **exit 0** 46 passed |
| mvn | `services-java` `mvn -B compile -DskipTests` | **exit 0** BUILD SUCCESS（15 模块） |
| monolith | `jlmedaios-monolith` `clean compile` + `test-compile` | **exit 0 / exit 0** 两条 BUILD SUCCESS |
| bench(build) | `bun run scripts/perf/healthProfileBuildBench.ts --assert` | **exit 0** frozen p95=0.278ms / synthetic p95=8.983ms（3× 基线内） |
| bench(conc) | `bun run scripts/perf/healthProfileConcurrencyBench.ts --assert` | **exit 0**（8 配置全 PASS；off-c4 256.35/s、on-c8 513.28/s） |
| 契约冻结 | 366 行 + 前 177 行 SHA256 | LINES=366、PREFIX_SHA=`256ffe67c32f20a659b00de699a52230dba440bfec2bbdbfad2661d4f3723701`（与冻结值逐字一致）；`tests/fixtures/health-profile-r43-baseline.json` 未改动（`git status` 无该文件） |

**如实披露的两次非首次通过**（不写成一次全绿）：

1. **lint 首跑 FAIL**：新增文件 3 处 `@typescript-eslint/array-type`（`Array<T>` → `T[]`），修后复跑 1291/511 持平。
2. **并发 bench 首跑 FAIL**：`off-c4 throughput 81.93/s` 越过 3× 容差下限 86.27/s（同一配置基线 258.81/s），
   逐项排查后二次复跑转绿（`off-c4 256.35/s`，8 配置全 PASS）。判断为**残余负载下的计时抖动**（当时后台仍有门禁在跑），
   非代码回归；未改阈值、未删断言。
3. **第 13 条门禁首跑 FAIL**：前端 PHI 码字面 13 处 / 5 文件越限 → 收敛为单一常量后复跑 4 文件 / 6 处 PASS。
   未上调基线（`WEB_LITERAL_BASELINE` 仍为 4/11）。

## 7. 未跑项（不许写成通过）

- `java-monolith-it`：**未跑**（本机无 JDK21）。
- monolith `mvn -B test`：**未跑**（同上）。仅跑 `clean compile` 与 `test-compile`（均 SUCCESS）。
- PG 集成三批：**未跑**，本轮额度未使用。原因不变：Smart App Control 拦 `C:/postgres/pgsql/lib/plpgsql.dll`
  （`check-test-db` 因不调 plpgsql 函数而 PASS，与集成批次红不矛盾）。
- 真实数据源出网验证：**不做**（用户未拍板；本轮只跑 loopback / 纯本地 fixture，`externalRequests=0` 有断言）。

## 8. 待用户拍板（不代劳）

- 真实数据源接入方式与网关选型（沿 r62–r64 登记）。
- PHI 收窄细化三选（设计文档 §7.6.4）；`permissions:['*']` 仍可读 PHI，第 13 条门禁只 `[WARN] 待拍板`。
- **本轮新增登记**：`entryEventTime` 不含 `Appointment.start` / `requestedPeriod` → 未来随访不按窗口剔除，
  落 `retainedUndated` 而非 `droppedFuture`。是否把随访时间纳入候选，与 `lookbackDays` 灰度取值一并定（本轮只登记未改）。
- 沿前轮未决：`lookbackDays` 取值、证据码是否值班常显、分页多 next 是否改「取首个」、熔断阈值与开启时点、
  `PROFILE_READ_MAX_CONCURRENCY` 取值、`MEDMUSE_FHIR_MAPPING` / `MEDMUSE_PROFILE_ACCESS_LOG` 开启时点、JDK21 安装、
  漂移 DDL 选型、Bun 升级、`authz-bypass-scan` 的 `.ts` 命名偏差、web TS6 试点、`birthDate` 是否直出等（未变）。

## 9. 提交与三端核对

- 提交策略：追加提交 + ff，**禁 `--amend` / 强推**；代码与简报分两笔；提交信息写 UTF-8 **无 BOM**（`[System.IO.File]::WriteAllText` +
  `UTF8Encoding($false)`），并已核对 `git log` 首字节无 `EF BB BF`。
- 三端核对：`git rev-parse HEAD` 与 `git ls-remote origin|mirror refs/heads/consult-agent-m86` 逐字比对，实测值见下节「三端实测回填」。
- 工作区残留：仅既有未跟踪 `_s10_it_setup.sql`（前轮即存在，未入库）。

### 三端实测回填

| 端 | ref | SHA | 取证方式 |
| --- | --- | --- | --- |
| 起点（r64 收口） | consult-agent-m86 | `c5773d70127b43f5190b86419ec29509a81ca4cb` | 开轮 `git rev-parse HEAD` |
| 代码+文档提交后 HEAD | consult-agent-m86 | `dd355037fd61b9f26c40fc8c58c7f637924527a7` | `git log -1 --format=%H` |
| 简报提交后 HEAD | consult-agent-m86 | `3eb63b8cc9a987356ecc50772a3d562229375427` | 同上 |
| origin（gitcode） | refs/heads/consult-agent-m86 | `3eb63b8cc9a987356ecc50772a3d562229375427` | `git ls-remote` |
| mirror（github） | refs/heads/consult-agent-m86 | `3eb63b8cc9a987356ecc50772a3d562229375427` | `git ls-remote` |

推送实测（ff，非强推）：`c5773d70..3eb63b8c consult-agent-m86 -> consult-agent-m86`（两个远端同一区间）；两笔后三端逐字一致。

第 3 笔（本表回填）自身 SHA 无法自指，按惯例由下一轮 r66 开轮用 `git rev-parse HEAD` + `git ls-remote` 复核；
本轮回填只提交本文件，不触碰代码。

### 提交链（本轮新增）

| 顺序 | 提交 | 内容 |
| --- | --- | --- |
| 1 | `dd355037` | S46-C1/C2/C3 代码 + 文档（合成源、对拍、smoke 14 项、页面级端到端、前端码常量、design §10.5、runbook 新节） |
| 2 | `3eb63b8c` | r65 简报（本文件） |
| 3 | 本文件回填提交 | 三端 SHA 回填（本表） |
