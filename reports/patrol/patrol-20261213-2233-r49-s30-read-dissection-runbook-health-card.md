# 巡检简报 · r49 / S30 —— read 解剖面入契约文档 + 画像域运维手册 + 读健康度上屏

- 时间：2026-12-13 22:33（Asia/Shanghai，UTC+8）
- 仓库：`D:\jianlan-repos\JLAIharnessos`，分支 `consult-agent-m86`
- 起点 HEAD：`05cae6be3b7e86e0ce6e93132a508b5756d8fdf4`（r48 收口）
- 范围：S30 正文 C1–C4（末条「鹅鹅鹅…」为输入残留噪声，已忽略，未纳入）

## C1 契约文档补 `read` 运行解剖面（文档口径，不改行为）

- `healthProfileSource.ts` 新增导出 `PROFILE_READ_STATS_KEYS = ['rows','maxRows','nearLimit']` + `ProfileReadStatsKey`，并用两个编译期守护（`_PROFILE_READ_STATS_KEY_GUARD` / `_PROFILE_READ_STATS_KEY_REVERSE`）做**双向**穷举：接口加键而清单不加、或清单多写一个非接口键，都会 tsc 报错。
- 生成器新增 §8「单次读取运行解剖面（`PatientProfileResponse.read`，3 键）」：3 键逐字表 + 接近上限阈值 `PROFILE_NEAR_LIMIT_RATIO=0.8`（整数比较）+ 默认值 `PROFILE_READ_MAX_ROWS=500` / `PROFILE_READ_TIMEOUT_MS=3000` + 「`read` 段**不含** `truncated` 布尔，超限一律 `TRUNCATED` 失败码、不返回任何快照」+ 7 结局码字典（与 §4/§7 同一份常量）+ 「`read` 与 `snapshot` 同级、快照 12 键与信封 9 键不变」。
- 关于用户口径里的 `truncated`：代码实际响应里没有该布尔（截断以失败码表达、不返回快照），按「逐字对齐代码常量」写成显式否定句，**没有**为迎合文档去新增 payload 键（那会改行为，超出 C1 的「不改行为」）。
- 棘轮：`healthProfileContractDoc.test.ts` 带序号行总数改为 12+9+3+8+3；新增「3 键逐字入文档 + 7 结局码 + `不含 truncated` + 三处阈值/默认值」用例。文档重生成 **174 行**，`--check` PASS，**13 pass / 0 fail**；快照 12 键、信封 9 键断言原样保留并全绿。

## C2 画像域运维手册 + 开关登记双向棘轮（本轮最有价值项）

- 新增 `docs/ops/health-profile-runbook.md`：开关与环境变量矩阵（6 项全列默认值与生效条件）、六类读失败原因码处置动作表（原因码 / HTTP+业务码 / 谁看 / 看什么 / 做什么）、503/500/200+available=false 客户可见语义与「禁止」清单、回滚步骤（`merge --ff-only` 快进 + `revert --no-edit` 追加撤销 + 仅本地 `reset --hard`，含不可回退项）、值班 5 分钟检查清单。
- 新增 `scripts/ci/healthProfileRunbookPolicy.ts`：**环境变量集合从代码扫描得出**（扫描 `PROFILE_ENV_SOURCES` 五个画像域文件的 `env.NAME` / `process.env.NAME`），不手抄；`parseRunbookEnvNames` 只解析矩阵节，避免正文里的业务码（`OK`/`UNKNOWN_LABEL` 等）被误判成开关。
- 双向断言实测：代码侧扫描出 `["HEALTH_PROFILE_SOURCE","MEDMUSE_FHIR_MAPPING","MEDMUSE_PROFILE_ACCESS_LOG","PROFILE_READ_MAX_ROWS","PROFILE_READ_TIMEOUT_MS","TEST_DATABASE_URL"]`，与矩阵 6 项集合相等；`tests/unit/healthProfileRunbook.test.ts` **9 pass / 0 fail**，含三条反证：矩阵写代码里不存在的开关（`..._TYPO`）→ 红、矩阵漏登 `MEDMUSE_PROFILE_ACCESS_LOG` → 红「代码里的开关未登记到 runbook」、删矩阵节 → 红。
- 语义校验：六类原因码按 503（TIMEOUT/CONNECTION/CLOSE/SOURCE_CLOSED）与 500（QUERY/TRUNCATED）分组逐行核对；矩阵里默认值 `3000`/`500`/`off`/`memory` 逐字断言。

## C3 画像读取健康度上屏（沿用 delivery 卡范式）

- `web/src/api/healthProfile.ts` 新增 `ProfileReadOutcome`（7 码）、`ProfileReadMetricsWindow`（8 键）、`ProfileReadMetricsReport`（3 键）、`getProfileReadMetrics`、`loadProfileReadMetrics`（失败按同一套 `profileFailureFromError` 归类，503 → `SERVICE_NOT_READY`）。
- 新增 `web/src/components/healthProfile/ProfileReadHealthCard.tsx`：Card 标题「画像读取健康度（服务端返回 · 前端不重算）」+ extra 窗口摘要，三分支——`available=true` 展示窗口/成功失败/成功率/结局码分布/最近读取与最近结局；`available=false` 显示「尚无读取样本」；失败（503）显示「画像服务未就绪」并附服务端原始信息。版式与文案沿用 `AnchorReviewBoard` 的值班健康度卡（Alert + Space + 口径尾注），未另造版式。
- 接入 `web/src/pages/patient-profile/index.tsx`（薄壳页，两个分支都渲染卡片；只加载一次，无轮询、无重算）。
- 测试 `ProfileReadHealthCard.test.tsx` **6 pass**：三分支 + 反向断言（`available=false` 时 `container.textContent` 不含 `0.0%`/`100.0%` 且无计数区块；`reads>0 但 successRate=null` 时整段不含 `%`；满窗全失败 `0/50` 时按服务端值显示 `0.0%`，与「无样本」区分；加载态不提前出数字）。

## C4 门禁实跑取证

| 门禁 | 结果 |
| --- | --- |
| 根 tsc | exit=0 |
| web tsc | exit=0（新增组件/页面/API 类型全过） |
| lint 棘轮 | 基线 1291/511，当前 1291/511，exit=0（**零新增债**，未改基线） |
| 根单测 | files=2243/2243，tests=17670 pass，0 fail（214.6s；r48 为 2242/17660，+1 文件 +10 例） |
| golden | PASS，exit=0 |
| pytest | 46 passed |
| Java 聚合 | 15 模块 BUILD SUCCESS |
| monolith 主源/测试源 | 655 / 119 源，`-Dmaven.compiler.release=17`，均 BUILD SUCCESS |
| PG 集成全批次（`jl_s10_it`） | anchor-a 42、anchor-b 6、anchor-cd 45、anchor-e 4 全 exit=0 |
| `profile-a` 连跑 3 次 | 3 次全 exit=0（各 4 tests 0 fail、33 expect） |
| 前端定向（单独跑） | AnchorReviewBoard 27 passed（254.30s） |
| 画像前端四套合跑 | 33 passed（6+14+7+6） |
| 三语言旁路扫描 | PASS：内联 0、authz 1/1、helper 78/78（42 文件）、导出面 0、画像门禁 3/3、java 5/5、python 0/0、CI 结构棘轮 4 step |
| 契约文档 `--check` | PASS（174 行，与代码同源） |

未跑（如实）：`java-monolith-it` 与 monolith `mvn -B test` 需 JDK21，本机仅 JDK17，**未跑、不写成通过**。`gateBaseline` 本轮无变动；`minHits` 本轮无变动（画像门禁仍 3/3，属调用点未变）。

## 提交与三端核对（实测）

- 代码 + 简报本次同批提交：`337ba5fb207701ea5a75992a68cb412351582ab7`（父提交 `05cae6be3b7e86e0ce6e93132a508b5756d8fdf4`）。
- 推送后实测：`git rev-parse HEAD` = `337ba5fb…82ab7`；`git ls-remote origin refs/heads/consult-agent-m86` = `337ba5fb…82ab7`；`git ls-remote mirror refs/heads/consult-agent-m86` = `337ba5fb…82ab7` —— 三端逐字一致（均为 fast-forward：`05cae6be..337ba5fb`）。
- 追加本段后以最终 `git rev-parse HEAD` + 三端 `git ls-remote` 二次核对为准（追加提交为快进，无 `--amend`、无强推）。
- 工作区仅剩未跟踪 `_s10_it_setup.sql`（不入库）。

## 事实边界

- 院内主库 `jlmedaios`：零写入、零读取；未建新表；未写 `audit.*`（等 seq1647 备份授权）；开关全部默认 off；无外发 webhook（仅 loopback mock 存量用例）；漂移 DDL 只读，未执行任何 DDL。

## 未决事项（等拍板，不代劳）

JDK21 安装；画像域七项（数据源接入方式、`risk` 二次授权口径、标签版本治理归属、FHIR 网关选型、`birthDate` 是否直出、标签 slug 分隔符统一、`MEDMUSE_FHIR_MAPPING` 切 enforce 时点）；「患者详情页→画像页」入口参数来源；审计链 seq1647 备份授权；Bun 升级；GitCode token 轮换；pagefile 迁 D 盘；`pgcrypto.dll`（58P01）；`.env` 的 `DATABASE_URL` 是否改 `jl_s10_it`；漂移 DDL（256/339/349/350/369）A/B/C 选型；`MultiTenantService` 立项；4 条 Lombok `callSuper` 警告；web TS6 试点 D1–D6；`role_permissions` 全量镜像语义；medical-qc 契约与权限口径；限流选项 B；`formatMoney` 抽共享；Switch 文案 UX。
