# r61 / S42 巡检简报：契约产物随生成器同批 + 敏感字面扫描 + smoke 窗口边界

- 时间：2026-12-15 12:33（CST，UTC+8）
- 仓库：`D:\jianlan-repos\JLAIharnessos`，分支 `consult-agent-m86`
- 起点 HEAD（本轮开工，掉线前后均核验）：`828601f9fbcb13e2155939148cebdb2a89f8189d`
- 产品：健澜AI原生医院操作系统OS（健康画像域 · 只读）

## 0. 事故与恢复记录（如实）

1. 本轮 r61 第一段执行到「旁路/标签扫描 + lint」时主机掉线：两台桌面环境均报 `offline`，`switch` 直接返回 `DEVICE_OFFLINE`；等待约 20 分钟仍未恢复后按阻塞上报。
2. **掉线期间零提交**：HEAD 保持 `828601f9…`，origin/mirror 也仍是 `828601f9…`；工作区没有半途产物、没有损坏。
3. 12:0x 主机重新上线后，开工三连核验（`rev-parse HEAD` / `status --porcelain` / `ls-remote`）与掉线前记录逐字一致，随后**整批门禁重跑**，下表的数字全部来自恢复之后的实跑。

## 1. S42-C1 契约产物随生成器同批（CI 第 9 条）

- 脚本：`scripts/ci/healthProfileContractBaselineSync.ts`
  - 产物集合 `ARTIFACT_PATHS` = `docs/api/health-profile-contract.generated.md`、`docs/api/health-profile-contract.baseline.json`
  - 生成器集合 = 两个生成器入口（`gen-health-profile-contract-doc.ts`、`healthProfileContractCompat.ts`）∪ 由静态 import 解析出的契约导出源（如 `src/bff/agents/healthProfileContract.ts`）
  - 判定：产物有变更 ⇒ 同批必须有生成器变更；`same-commit`（同提交，最强）/`batch-pair`（同一 range 跨提交）/「只有产物」=exit 1/「只有生成器」=PASS 带提示/都无=`skip`
  - 模式：`--range=A..B`（`...` 走 merge-base）、默认 `BASE_SHA..HEAD`、`--staged`；**缺范围或非 git 仓库一律 exit 1（fail-closed）**
- CI 接线：`.github/workflows/ci.yml` 第 9 条真实 step（`env: BASE_SHA: ${{ github.event.pull_request.base.sha || github.event.before }}`），无 `continue-on-error`/`if`/`|| true`；规则单源登记在 `scripts/ci/ciWorkflowPolicy.ts` 的 `GATE_STEPS` 第 9 条。
- 真实退出码（本轮实测）：
  - `--staged`（干净工作区）：`[baseline-sync] PASS staged：提交 1 个；产物变更 0；生成器变更 0；配对=none（skip 无产物变更）` → **exit 0**
  - `--range=f5f84174..HEAD`（3 提交）：`PASS …产物变更 1；生成器变更 1；配对=same-commit` → **exit 0**
  - 反证（真实仓库）：把 `baseline.json` 的 `"baselineVersion": 1` 临时改成 2 并 `git add` → `[baseline-sync] FAIL 产物变更但缺生成器同批：docs/api/health-profile-contract.baseline.json（由 staged@82860 引入）` → **exit 1**；`git restore --staged` + 备份复原后基线 SHA256 仍为 `3015FDE7C10457DB66C35F390B6C3C13CFBA30ED5348905B3965E1CC9B5E03EC`，`--staged` **exit 0**，`contract-compat --check` **PASS**
- 夹具单测：`tests/unit/healthProfileContractBaselineSync.test.ts` 9 例（集合口径 / 纯判定 / A 只改产物红 / B 同提交绿 / C 分两提交同 range 绿且产物那笔单独当范围必红 / D 非产物 skip / E 无范围 fail-closed 红 / F `--staged` 两态 / G 非 git 红）。
  - 修正记录（如实）：首轮全量单测里 E/F 各 **5093ms/5109ms 超时**——上游默认单测超时 5s，Windows 上每个夹具要 `init`+多次 `commit`+`diff-tree`，默认 5s 不够。修法是**只给本案夹具**加显式第三参 `GIT_FIXTURE_TIMEOUT_MS = 30000`（`it(name, fn, 30000)`），未改仓库级门禁口径、未删用例、未改被测代码。

## 2. S42-C2 不变量 smoke 扩 lookbackDays 窗口边界（CI 第 8 条，8→13 项）

- 脚本 `scripts/ci/healthProfileInvariantSmoke.ts`（+405/−3）：新增进程内路由 dispatcher（`newCtx → attachUser → matchRoute → requireAuth/requireRole` + JWT 探针带 `patient_profile:read`）、回环 mock 只读 `requests()` 计数、纯函数 `filterBundleByLookback` 与自构边界/受控 Bundle。
- 新增 5 项（编号 9–13）实测证据：
  - 9：两参数皆不给 → 响应顶层键恰好 5 个 `["source","realDataSourceConnected","contract","read","snapshot"]`，`identical=true`
  - 10：`kept=["p-bound","o-start"]`；当日纳入=true、提前一日剔除=true；`asOf` 归一后 Z 与 `+08:00` 同一时刻结论一致
  - 11：total=8 retained=6 future=0 older=2 undated=3；retained+dropped=8 自洽
  - 12：`statuses=[400,400,400]`（未来 asOf / lookbackDays=0 / 3651），回环 mock 请求数 `mockRequests=0`
  - 13：redaction=`[identifier,name]`、六维 completeness 全 present、`missingTags=[]`、无窗口/有窗口逐字一致
- 失败反证：把第 10 项判据改成「次日纳入」→ 仅第 10 行 FAIL，结尾 `[invariant-smoke] FAIL`，**exit 1**；还原后 13 项全 PASS，**exit 0**。
- **两条受控口径（原文保留，未美化）**：
  1. 第 9 项基线比较沿用仓库既有单测口径 —— 无参请求的 `asOf` 取请求时刻，比较时按 `{ ...baseline, asOf: 实际快照 asOf }` 逐字序列化比对（既有 `healthProfileReadQueryWindow.test.ts` 同一做法）；证据 `identical=true`，除 `asOf` 外快照字段与 r43 基线逐字一致。
  2. 第 13 项受控 Bundle —— 窗口若把某维度条目清空，其 `completeness` 会由 `present→absent`（既有实现语义，未为迁就断言改 `src/**`）。因此不变量在自构的受控 Bundle 上验证：每个维度窗口内保留 ≥1 条，被剔除的仅是各维度内更旧的冗余条目；redaction 字段集合、六维 completeness、缺失标签在无窗口/有窗口两次间逐字一致。

## 3. S42-C3 敏感字面扫描（CI 第 10 条）

- 脚本 `scripts/ci/healthProfilePiiScan.ts`：扫 5 条 glob（`src/bff/agents/healthProfile*`、`src/bff/routes/healthProfile*`、`web/src/api/healthProfile*`、`web/src/pages/patient-profile*`、`web/src/components/healthProfile*`），本次实扫 **29 个文件**；目标缺失即 `missing-target` 违规（不静默跳过）。
- 六类禁止字面：① `diagnostic`（OperationOutcome 原文直出）② `details.text` ③ `Authorization` ④ `` `Bearer ` ``（含尾随空格）⑤ `patientRef` 明文拼进 message ⑥ `token` 直出；注释块由状态机剥离，整行注释不参与代码命中。
- 白名单三类：`type` / `outbound-header` / `test`；行内 `// pii-scan-allow: [category] <reason>`，`reason` ≥8 字且禁占位词；`ALLOW_BASELINE` 总数+分类**双向棘轮**（新增未同步、删除未下调都红）。
- 实测：`--check` → `PASS 扫描 29 个文件：敏感字面违规 0，白名单 0 条（基线 0）`，**exit 0**；`--list` **exit 0**，命中 7 处明细（`healthProfileSourcePort.ts:201/230/385/395`、`ProfileSourceTransportCard.test.tsx:188/357×2`）；单测 `tests/unit/healthProfilePiiScan.test.ts` **10 pass**。
- 五次真实反证（真实源码，逐条退出码）：
  1. 路由 `healthProfile.ts:207` 注入 `` throw new Error(`profile read failed for ${patientRef}`) `` → `[violation] … [patientRef-leak]`，**exit 1**
  2. 还原 → **exit 0**
  3. 加无 reason 的 `// pii-scan-allow` → `[invalid-allow] … reason 为空`，**exit 1**
  4. 还原 → **exit 0**
  5. 加合法 allow 但不改 `ALLOW_BASELINE` → `[baseline]` 总数与类别双条，**exit 1**；还原后 **exit 0**
- 边界说明：`healthProfileSourcePort.ts:83` 把非法入参包在 `JSON.stringify` 中（编码后非明文），按规则不判违规；这是当前代码唯一一处边界用法。

## 4. 门禁实跑数字（全部本轮实跑）

| 门禁 | 结果 | 退出码 |
|---|---|---|
| 根 tsc（`node node_modules/typescript/bin/tsc --noEmit`） | 0 error | 0 |
| web tsc（`web` 下同命令） | 0 error | 0 |
| lint `eslint-gate.mjs` | 基线 1291 error/511 文件；当前 **1291/511**（未劣化，新文件零错误） | 0 |
| 根单测全量 `run-unit-tests.mjs` | **files=2268/2268 tests=17995 pass=17995 fail=0**，耗时 281.9s（r60 17976 → +19：新增 9 夹具 + 10 PII） | 0 |
| golden P0/P1/P2 | `[golden-gate] 结论 PASS`（P0 任一失败即阻断口径不变） | 0 |
| 契约文档 `--check` | PASS 366 行；**前 177 行指纹 `256ffe67c32f20a659b00de699a52230dba440bfec2bbdbfad2661d4f3723701` 未变** | 0 |
| 契约兼容 `--check` | PASS（surfaces=10 enums=15 semantics=19） | 0 |
| 第 9 条 baseline-sync | `--staged` PASS / `--range=f5f84174..HEAD` PASS（same-commit）/ 真实 staged 反证 exit 1 | 0 / 0 / 1 |
| 第 10 条 pii-scan | PASS 29 文件 0 违规 0 白名单 | 0 |
| 错误码矩阵 `--check` | PASS（16 + 3 行） | 0 |
| runbook 棘轮 | PASS | 0 |
| CI 结构棘轮单测 | **10 条 GATE_STEPS + 18 组反证**，5 pass / 87 expect() | 0 |
| build bench `--assert` | `PASS 与基线比对（倍数 3×，基线 s31-v1）` frozen p50=0.121ms p95=0.678ms | 0 |
| 并发 bench `--assert` | 见 §5「抖动记录」：最终连续 3 次 PASS（on-c2/c4/c8 全部达标） | 0（3 连） |
| 切换演练 | 6 项 PASS，`hosts=127.0.0.1 externalRequests=0 restored=memory` | 0 |
| 条数比对 `--fixture` | 夹具对齐通过：事件 3 条 = 期望 3 条 | 0 |
| 旁路扫描 TS | PASS（画像门禁 3/3 齐全） | 0 |
| 旁路扫描 `--only=python` | PASS（内联违规 0） | 0 |
| 旁路扫描 `--only=java` | PASS（门禁调用点 5/5） | 0 |
| 标签字面量扫描 | PASS 4583 文件：标签字面量 0、版本拼接 0 | 0 |
| pytest | **46 passed**，1 warning，13.91s | 0 |
| Java 聚合 15 模块 `mvn -B compile -DskipTests` | **BUILD SUCCESS** | 0 |
| monolith `clean compile` | **BUILD SUCCESS**（`-Dmaven.compiler.release=17`） | 0 |
| monolith `test-compile` | **BUILD SUCCESS** | 0 |
| 前端画像四套 | 4 files / **43 tests passed** | 0 |
| 前端页面级 `PatientProfilePage` | 1 file / **10 tests passed** | 0 |
| `AnchorReviewBoard`（单独跑） | 1 file / **27 tests passed**，324.05s | 0 |

### PG 集成（跑前 `pg_isready`：`no response` → `pg_ctl start -D C:\postgres\data2 -w` → `accepting connections`）

| 批次 | 结果 | 退出码 | 归因 |
|---|---|---|---|
| anchor-a | 30 pass / **12 fail** / 2 errors（42 例） | **1** | 全部为 `PostgresError: 无法加载库 "C:/postgres/pgsql/lib/plpgsql.dll": An Application Control policy has blocked this file`（`dfmgr.c`），涉及迁移幂等 / 触发器 / 视图用例 |
| anchor-b | 0 pass / **6 fail** / 1 error | **1** | 同一 plpgsql.dll 被 Application Control 拦截（S13-C2 六步全链路的迁移建函数失败） |
| anchor-cd | 34 pass / **11 fail** / 1 error（45 例） | **1** | 同一 plpgsql.dll 拦截（日志内 4 处命中） |
| anchor-e | **4 pass / 0 fail** | **0** | 不依赖 plpgsql |
| profile-a ×3 | 首轮 3 pass/1 fail（冷启动 63s），随后**连跑 3 次全 4 pass / 0 fail**（10.36s / 11.10s / 11.31s） | 0（3 连） | 首个失败为冷启动超时，非代码 |

**PG 阻塞的环境证据（逐条）**：
- `HKLM:\SYSTEM\CurrentControlSet\Control\CI\Policy` → `VerifiedAndReputablePolicyState = 1`（**Smart App Control 处于开启态**）
- 事件日志 `Microsoft-Windows-CodeIntegrity/Operational`：`2026/12/15 12:13:21` 事件 **3077 / 3033**，进程 `\Device\HarddiskVolume3\postgres\pgsql\bin\postgres.exe` 试图加载 `\Device\HarddiskVolume3\postgres\pgsql\lib\plpgsql.dll` 被拦；同时刻事件 **3118**「Smart App Control Block」
- `plpgsql.dll` 文件仍在（177,152 字节，2026/9/30 时间戳），即**不是文件缺失，是策略拦截**；该能力 r60 之前可用（主机重启后策略生效）

## 5. 并发 bench 抖动记录（如实）

- 第 1 次：`[perf-c] FAIL on-c8.p95ms=182.023 越过 49.911`、`throughputPerSec=143.27 越过 169.94` → **exit 1**（当时宿主 CPU 60%、可用内存 3.2GB，WorkBuddy/Doubao/360 多进程高占用）
- 第 2 轮：PASS（on-c2/c4/c8 全达标，exit 0）
- 第 3 轮：`FAIL off-c8.p50 49.374 / p95 64.073 / thr 137.46 / on-c2.p95 99.558` → **exit 1**
- 随后按 40s 间隔连跑 3 次（CPU 12% / 22% / 1%）：**三次全 PASS**（on-c4 p95 30.6/32.4/31.6ms，on-c8 p95 42.4/39.0/31.8ms）→ exit 0 / 0 / 0
- 结论：**阈值与基线一字未放宽**；抖动随宿主 CPU 占用起落，属主机侧噪声，本轮 `src/**` 零改动，判定非代码回归。此项不作为「稳定通过」，以「3 连 PASS + 2 次超阈记录」如实登记。

## 6. 未通过 / 未执行（不得写成通过）

1. PG 批次 `anchor-a` / `anchor-b` / `anchor-cd`：**未通过 exit 1**，原因 = Smart App Control 拦截 `plpgsql.dll`（见 §4 证据）。需要输入：关闭 Smart App Control（Windows 安全中心 → 应用和浏览器控制 → 智能应用控制；该开关关闭后不可再开启，需用户决定）**或**把 `C:\postgres\pgsql\lib\plpgsql.dll` 纳入允许（签名/信誉策略）**或**改用受信任签名的 PG 发行版。
2. `java-monolith-it` 与 monolith `mvn -B test`：**未执行**，本机 JDK21 未安装（上述 monolith 只做了 compile / test-compile）。
3. 并发 bench：见 §5，2 次超阈、3 连 PASS，按「抖动」记录，未做阈值放宽。

## 7. 边界遵守

- 开关默认全部未改：`HEALTH_PROFILE_SOURCE=memory`、`configured=false`、`MEDMUSE_FHIR_MAPPING=off`、`MEDMUSE_PROFILE_ACCESS_LOG=off`、`PROFILE_READ_BREAKER=off`、并发 2。
- 院内主库 `jlmedaios` 零读写、不建表、不写 `audit.*`；集成只打 `127.0.0.1:5433/jl_s10_it`；测试全程 loopback，零真实出网（smoke 报 `externalRequests=0`，演练报 `hosts=127.0.0.1`）。
- 12 键快照 / 9 键信封 / `/transport` 9 键 / `profile-a` golden / 契约前 177 行（`256ffe67…3701`）/ §10 冻结内容一字未动；契约基线字节级复原（SHA256 `3015FDE7…B5E03EC`）。
- 阈值 / 基线 / 用例零放宽；PII 白名单新增条目须带 reason 且计入基线（本轮 0 条）。
- 只用追加提交，未 amend、未强推。

## 8. 待拍板项（沿用）

`lookbackDays` 灰度取值与是否改路由默认行为；证据码/分桶是否值班页常显；分页多 `next` 是否改「取首个」；熔断阈值/冷却取值与开启时点；`PROFILE_READ_MAX_CONCURRENCY` 灰度取值；数据源接入方式（FHIR 网关 vs 直连只读库）与网关选型；`MEDMUSE_FHIR_MAPPING` / `MEDMUSE_PROFILE_ACCESS_LOG` 开启时点；JDK21 安装；`.env` 的 `DATABASE_URL` 是否改 `jl_s10_it`；漂移 DDL（256/339/349/350/369）选型 A/B/C；Smart App Control 处置方式（关乎 PG 集成能否恢复）。
