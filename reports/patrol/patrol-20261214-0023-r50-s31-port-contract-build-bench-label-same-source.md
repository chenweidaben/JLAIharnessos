# 巡检简报 r50 · S31：画像域接真实数据源前的无决策工程准备

- 时间：2026-12-14 00:23（Asia/Shanghai）｜轮次：r50 ｜ 阶段：S31（C1–C4）
- 上一基线：`a2122576463e4929087798b9dc4d996949afc855`（r49 简报追加提交），代码提交 `337ba5fb`
- 本轮代码提交：**`e2fda39a6f3750c1cf799cab3ac8ea74fcd5dd38`**（父 `a2122576`）
- 范围口径：用户已三次纠正「鹅鹅鹅…」为输入残留噪声，本轮范围以正文 C1–C4 为准

## 一、轮前基线

| 项 | 实测 |
| --- | --- |
| 本地 HEAD | `a2122576`（与 r49 三端一致） |
| 工作区 | S31-C1 此前落盘未提交：`src/bff/agents/healthProfileSource.ts`、`src/bff/agents/healthProfileSourcePort.ts`（新建） |
| 未跟踪 | `_s10_it_setup.sql`（不入库，保持原状） |
| PG | 127.0.0.1:5433 accepting connections（`jl_s10_it`；`jlmedaios` 零读写） |
| JDK | 仅 17（JDK21 仍未安装，monolith `mvn -B test` / `java-monolith-it` 继续不跑、不算通过） |

## 二、C1 数据源路径可插拔（不选型、不改现网行为）

**做了什么**

1. `healthProfileSource.ts`：新增超时硬上限 `PROFILE_READ_TIMEOUT_MAX_MS = 30_000`，`resolveProfileReadLimits` 的 `parsePositive(..., max)` 让「超过 30000ms」按非法取值回落默认；新增错误码 `SOURCE_NOT_CONFIGURED` / `SOURCE_NOT_IMPLEMENTED`；`classifyProfileReadFailure` 增两条 case（未配置 → `CONNECTION`/503/`SERVICE_NOT_READY`；未实现 → `QUERY`/500/`INTERNAL_ERROR`），**不新增第七条原因码**；导出 `isHealthProfileSourceError`（供端口层共用同一判定）。
2. 新建 `healthProfileSourcePort.ts`：端口契约 `read(patientRef, asOf)` + `descriptor`（`writePolicy='read-only'`、`transport` none/pg-readonly/http-fhir、`authMode`、`timeoutMs`、`maxRows`、`configured`）；既有 memory / test-db-readonly 只加适配外壳不改类；FHIR 网关**桩**（HTTP 契约 `GET /Patient/{patientRef}/$everything?asOf=`、`Accept: application/fhir+json`、`Authorization: Bearer ***` 占位、`allowedMethods:['GET']`、状态码映射表、`buildRequestPlan` 纯函数），未配置抛 `SOURCE_NOT_CONFIGURED`、已配置抛 `SOURCE_NOT_IMPLEMENTED`，**零网络调用**；装配工厂 `resolveHealthProfileSourcePort`（未知 kind 抛 `INVALID_CONNECTION_STRING`，memory/test-db 必须显式注入实例，不隐式兜底）。默认 kind 仍是 `memory`，现网行为不变、路由未改。
3. 契约测试 `tests/unit/healthProfileSourcePort.test.ts`（**13 pass**）：三实现共同不变量逐条断言 —— descriptor 只读承诺与超时上限、transport/authMode 与实现身份一致、`max(基线)` 上限回落、零写入（`assertNoWriteStatements` + 写动词正则 + HTTP 仅 GET）、`realDataSourceConnected` 恒 false、主库 URL 构造期抛 `FORBIDDEN_DATABASE`、未配置/已配置两种错误的分类与状态码、状态映射表逐项归入六类、脏参数显式抛错、工厂不兜底；`fetch` 探针证明两种情形**均零网络**，且请求计划消息里不含令牌。
4. 连带同步：runbook 矩阵补 `FHIR_GATEWAY_BASE_URL` / `FHIR_GATEWAY_TOKEN` 两行（默认「空=未配置」，写明桩阶段零网络与 `Bearer ***` 呈现），`PROFILE_READ_TIMEOUT_MS` 行补「≤30000 才生效、超过即回落」；`PROFILE_ENV_SOURCES` 增 `healthProfileSourcePort.ts`；`tests/unit/healthProfileRunbook.test.ts` 由 6 项改为 8 项（全集数组、`names.length`、默认值断言同步），**10 pass**。
5. 契约文档 §4/§8 补「超时 > 30000ms 亦回落默认」；重生成 **177 行**，`--check` PASS。

**没做什么（有意）**：端口**未接到路由**（路由仍走 `resolveHealthProfileSource`），FHIR 网关**未实现传输层**——两条路径都只做到「同一契约下可替换」，选型仍待拍板。

## 三、C2 画像构建微基准（本地可复现，CI 可跳过）

| 项 | 内容 |
| --- | --- |
| 脚本 | `scripts/perf/healthProfileBuildBench.ts`（`--write` 写基线，`--assert` 比对，默认只打印） |
| 输入 | `frozen`：r43 冻结富 Bundle（8 entries）；`synthetic`：500 Observation + 100 Condition + 50 MedicationStatement + 1 Patient = 651 entries（固定循环、无随机） |
| 方法 | 预热 8 轮 + 计时 60 轮（固定轮数，跨机器可比）；最近秩百分位（不插值）；只计 `buildHealthProfile` 调用本身 |
| 基线 | `reports/perf/health-profile-build-baseline.json`：frozen **P50 0.044ms / P95 0.109ms**，synthetic **P50 3.863ms / P95 8.178ms**（i5-13400 / Windows 10.0.26300 / bun 1.2.0） |
| 依据 | `reports/perf/health-profile-build-baseline.md`：阈值 `max(基线×3, 基线+1ms)`；3× 依据「同输入无 IO 的机器差异实测 ≤2×，算法级回退 ≥5–10×」；1ms 宽限依据「0.04–0.11ms 基线上 3× 只有 0.2ms，GC 尖峰实测到 3.07ms」；写明「不得为过测试放宽」 |
| 回归 | `tests/unit/healthProfileBuildPerf.test.ts`（**7 pass**；`CI=1` 时计时用例 skip → 实测 6 pass / 1 skip）：规模 500/100/50 逐字、合成包与构建结果双向确定性、基线形态、阈值依据落盘、百分位边界、P50/P95 未越上限且 entries 与基线一致 |

同机复测（`--assert`）：frozen 0.040 / 0.281ms、synthetic 2.423 / 5.502ms，PASS。

## 四、C3 后端标签渲染同源

- `healthProfileLabels.ts` 新增派生出口 `buildProfileLabelRegistryExport(labels = listProfileLabels())`：逐行元信息 + 逐维度/逐状态计数，全部由入参派生；fail-closed（键与 `{dimension}:{slug}:{version}` 不一致 / 非当前版本 / 重复登记 一律抛错）。
- 契约文档 §5 改为**只吃**该出口（`renderLabelRegistrySection`），并输出派生计数行（9 行、按维度计数）——服务端文档产物不再有第二份标签清单。
- 新增 `scripts/ci/healthProfileLabelLiteralScan.ts`：`src/bff` 全量（registry 除外）反向扫描，标签键字面量 0、手工拼 `:vN` 0、文档生成器必须引用派生出口；**实测扫 4574 个后端文件 PASS**。
- `tests/unit/healthProfileLabelSameSource.test.ts`（**11 pass**）：与 registry 逐条一致（键序/计数）、注入式反证（多一个标签出口与文档段自动带上、只给一个就只输出一个）、畸形登记 fail-closed（键自相矛盾 / v2 混入 / 重复登记）、扫描反证（字面量与版本拼接都能检出、普通字符串不误报）、registry 为唯一豁免位、registry/前端映射/契约文档三侧键序一致 + 文档计数行与出口一致。

与前端棘轮（`tests/unit/profileLabelContract.test.ts`：面板零字面量 + 映射表键序全等）构成对称守护。

## 五、门禁实跑取证（逐条，命令见下）

| # | 门禁 | 结果 |
| --- | --- | --- |
| 1 | 根 tsc（`node node_modules/typescript/bin/tsc --noEmit`） | **exit 0** |
| 2 | web tsc（`web` 目录同命令） | **exit 0** |
| 3 | lint 棘轮（`eslint-gate.mjs`） | **1291 error / 511 文件**，与基线持平（期间曾因 `restrict-template-expressions`（`never` 收窄）劣化到 1292/512，按根因改写法（取宽类型局部变量）修复，**未动基线**） |
| 4 | 根单测（`run-unit-tests.mjs`） | **files=2246 / tests=17702 / pass=17702 / fail=0 / skip=0**，307.1s（基线 r49：2243 / 17670；净增 3 个文件 32 例 = 13 + 7 + 11 + 1） |
| 5 | golden | **PASS**（p0 4/4、p1 4/4、p2 2/2） |
| 6 | pytest（`services-python`，venv） | **46 passed** |
| 7 | Java 聚合（`services-java`，`mvn -B compile -DskipTests`） | **BUILD SUCCESS**，15 模块 55.1s |
| 8 | monolith 双编译 | `clean compile -DskipTests -Dmaven.compiler.release=17` **SUCCESS**（655 源）；`test-compile` **SUCCESS**（119 源） |
| 9 | PG 全批次（`TEST_DATABASE_URL=…/jl_s10_it`） | anchor-a **42 pass**、anchor-b **6 pass**、anchor-cd **45 pass**、anchor-e **4 pass**；**profile-a 连跑 3 次均 exit=0（4 pass/次）** |
| 10 | 前端定向 | `AnchorReviewBoard.test.tsx` **27 pass**（单独跑，337.6s）；画像四套 **33 pass** = ProfileReadHealthCard 6 + HealthProfilePanel 14 + loadError 7 + PatientProfileEntry 6（后两套路径修正后分别独跑佐证） |
| 11 | 三语言旁路扫描 | **PASS**：内联 0、authz 1/1、helper 78/78（42 文件）、导出面 0、画像门禁 3/3、java 5/5、python 0/0、CI 结构棘轮 4 step |
| 12 | 契约文档 | 重生成 **177 行**，`--check` PASS |

未跑且**不算通过**：`java-monolith-it`、monolith `mvn -B test`（JDK21 未装，环境阻塞）。

## 六、提交与三端核对

- 提交消息：`_msg_r50.txt` → `git commit -q -F`（追加提交，未 `--amend`、未强推）
- `git rev-parse HEAD` = `e2fda39a6f3750c1cf799cab3ac8ea74fcd5dd38`
- `git ls-remote origin refs/heads/consult-agent-m86` = `e2fda39a…fcd5dd38`
- `git ls-remote mirror refs/heads/consult-agent-m86` = `e2fda39a…fcd5dd38`
- 结论：**local / origin(gitcode) / mirror(GitHub) 三端 MATCH**
- 提交后工作区仅剩 `?? _s10_it_setup.sql`（不入库）

## 七、风险 / 待拍板（不代劳）

1. 画像域七项未决：数据源接入方式（FHIR 网关 vs 直连只读库）、`risk` 二次授权生效口径、标签版本治理归属、FHIR 网关选型、`birthDate` 是否直出、标签 slug 分隔符统一、`MEDMUSE_FHIR_MAPPING` 切 enforce 时点。
   本轮只做到「同一契约下两条候选路径可替换 + 桩零网络」，**没有替任何一项做决定**。
2. FHIR 网关桩新增两个开关默认空（未配置即 `SOURCE_NOT_CONFIGURED`），生产口径不变；传输层实现需选型后另起阶段。
3. 微基准基线机是开发机（Windows + bun 1.2.0）；若 Linux CI 要启用该用例，须重采基线替换，而不是沿用本机数值。
4. JDK21 未装 → monolith `mvn -B test` 与 `java-monolith-it` 继续登记为环境阻塞。
5. 其他既有未决项照旧：审计链 seq1647 备份授权、患者详情页→画像页入口参数、Bun 升级、GitCode token 轮换、pagefile 迁 D 盘、`pgcrypto.dll`（58P01）、`.env` 的 `DATABASE_URL`、漂移 DDL（256/339/349/350/369）选型、`MultiTenantService` 立项、4 条 Lombok `callSuper` 警告、`authz-bypass-scan` 的 `.ts` 命名偏差、web TS6 试点 D1–D6、`role_permissions` 全量镜像语义、medical-qc 契约与权限口径、限流选项 B、`formatMoney` 抽共享、Switch 文案 UX。
