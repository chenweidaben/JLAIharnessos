# r57 / S38 巡检简报：闸+熔断联合压测 / 熔断计数上屏 / 事件条数夹具进 CI / 门禁交付

- 轮次：r57（S38）
- 时间：2026-12-14 12:13（Asia/Shanghai）
- 分支：`consult-agent-m86`
- 起点 HEAD：`4fbd5555f7d923141fdc91f471f0e7251318f35e`（r56 简报提交）
- 本轮代码提交：`ab54010fe8d4ce22d59f5b0d1939c48f12f2ac4a`
- 三端 SHA：本地 HEAD / origin(GitCode) / mirror(GitHub) = `ab54010fe8d4ce22d59f5b0d1939c48f12f2ac4a`（逐字实测，MATCH）
- 范围说明：上一条消息末尾「鹅鹅鹅…」为输入残留噪声，已忽略；S38 范围以正文 C1–C4 为准

## 1. C1 闸 + 熔断联合 loopback 压测（脚本化）

产物：`scripts/perf/healthProfileConcurrencyBench.ts`、`reports/perf/health-profile-concurrency-baseline.json`、
`reports/perf/health-profile-concurrency-baseline.md`、`tests/unit/healthProfileConcurrencyBench.test.ts`（15 例）。

设计：`Bun.serve` 起 mock FHIR 网关绑 `127.0.0.1:0`（`/Patient/p-ok` 约 2ms、`/Patient/p-fail` 返回 503），
零出网、用完即停；每组新建 `ProfileReadConcurrencyGate` + `ProfileReadBreaker`（时钟注入）+ `FhirGatewayHealthProfileSource`，
按「熔断外层 / 闸内层」装配（与路由 `withReadGuards()` 同序），跑并发阶梯 1/2/4/8 × 熔断 off/on，共 8 组。

**现场断言（任一失败即抛错，不写基线）**
- 闸：`peakActive === limit` 且不越 `maxConcurrent`；`queued === 0`、`peakQueued === 0`、`queueCapacity === 0`；
- 过载突发（同步发起 `limit×2`）：容量 0 的闸**恰好**拒掉 `limit` 个 `[BUSY]`，拒绝率逐字 0.5；
- 熔断组：3 次 503 打开 → `breakerOpenCount=1`；冷却期再发 `limit` 次读，**mock 请求数增量 = 0** 且全部 `[BREAKER_OPEN]`；
  跳时钟越过 60s 冷却 → 半开**恰好 1 次**探测成功闭合 → `halfOpenSuccessCount=1`；
- off 组两个计数恒 0。

**本轮实测（win32/x64，capturedAt=2026-12-14T03:15:09.349Z）**

| 组 | P50 | P95 | 吞吐 | 过载 BUSY | 峰值在途 |
| --- | --- | --- | --- | --- | --- |
| off-c1 | 15.326ms | 16.245ms | 64.3/s | 1/2 | 1 |
| off-c2 | 14.729ms | 16.434ms | 130.14/s | 2/4 | 2 |
| off-c4 | 15.208ms | 16.083ms | 257.77/s | 4/8 | 4 |
| off-c8 | 14.651ms | 16.299ms | 522.88/s | 8/16 | 8 |
| on-c1 | 15.67ms | 16.319ms | 63.67/s | 1/2 | 1 |
| on-c2 | 15.389ms | 16.016ms | 128.21/s | 2/4 | 2 |
| on-c4 | 15.498ms | 16.052ms | 258.26/s | 4/8 | 4 |
| on-c8 | 15.653ms | 16.494ms | 510.5/s | 8/16 | 8 |

吞吐随上限近线性放大（64→130→258→522/s），证明闸在真并行放行而非串行化；P50 ≈15ms 是本机 loopback HTTP 往返开销，
不是画像构建耗时。阈值：延迟 `max(基线×3, 基线+1ms)`；吞吐下限 `基线÷3`；拒绝率（比例量不适用 ×3）`基线+5pp`；
`CI=1` 只跳过计时比对，schema/平台/三条不变量断言照常执行。

**实跑取证**：`--write` WROTE（8 组）；`--assert` PASS（倍数 3×，基线 s38-v1）；`CI=1 --assert` PASS（仅打印「跳过计时比对」）。

## 2. C2 熔断观测补键 + 上屏

后端：`ProfileReadBreakerSnapshot` 增 `openCount`/`halfOpenSuccessCount`（closed→open、half-open→open 各 +1；
半开成功闭合 +1；off 恒 0）；`/transport` 由 5 键扩到 **7 键**，只在末尾追加 `breakerOpenCount`/`breakerHalfOpenSuccess`，
前 3 键与 §10 冻结内容一字未动；四个 `withBreaker` 分支都带计数，无样本时也可读，与 window 三态解耦。
契约文档由生成器重生成：305 → **309 行**；前 177 行 SHA-256 = `256ffe67c32f20a659b00de699a52230dba440bfec2bbdbfad2661d4f3723701`（与 r56 一致，冻结区未动）。

前端：`web/src/api/healthProfile.ts` 类型补两计数键；`ProfileSourceTransportCard` 在有样本段追加两行，
**仅当计数 >0 时渲染**（未启用/未发生整行不渲染，不出「0 次」假值；`window=null` 的三态段完全不渲染计数块）；
口径文案补「熔断累计两项仅在真实发生后追加展示」。

断言取证（实跑）：
- `healthProfileReadBreaker.test.ts` 58 例中含新增 5 例：off 恒 0 / closed→open 计 1 / 打开期再失败不重复计 / 半开成功 +1 / 半开失败重开 +1 / 视图四键；
- `healthProfileFaultMatrix.test.ts` HTTP 真栈：off 连打 4 次 5xx 计数仍 0；on 3 次 5xx 后 `breakerOpenCount=1`；半开成功闭合后 `1/1`；
- `healthProfileContractDoc.test.ts` §10 由 5 键改 7 键（含前 5 键顺序与末尾两键断言）；`healthProfileFhirTransportMetrics.test.ts` 三处 `toEqual` 补齐；
- 前端 `ProfileSourceTransportCard.test.tsx` 11 例：off 两行不渲染 / 1+1 各展示一行 / 只打开未半开时半开行不出现 / `window=null` 不渲染。

## 3. C3 事件条数比对进 CI 固定夹具（第 6 条硬门禁）

`scripts/ci/profileAccessLogCountCheck.ts`：
- 新增 `--fixture`：进程内合成 5 条事件（患者 OK×2、患者 INTERNAL_ERROR×1、端点 OK×1、PERMISSION_DENIED×1），
  期望 `reads=3/successes=2/failures=1`，走**同一个** `compareProfileAccessCounts`，**不读文件、不连任何库**；
- 新增 `--real`：真实文件模式（`--events`/`--metrics`/可选 `--app-log`/可选 `--database-url` 只读取证），
  `--database-url` 在夹具模式出现即用法错误（exit 2）；两种模式互斥且必须显式声明。

CI 接入（真实 step，无 `continue-on-error`/`if`）：`.github/workflows/ci.yml` 在 `unit-test` job 的切换演练之后、
`bun run test:unit` 之前插入第 6 条 step，run 行整行 `bun run scripts/ci/profileAccessLogCountCheck.ts --fixture`；
`scripts/ci/ciWorkflowPolicy.ts` 的 `GATE_STEPS` 追加第 6 条（job=unit-test，mustPrecede=`['bun run test:unit']`）；
`tests/unit/authzBypassCiStep.test.ts` 长度断言 5→6 并补新 gate 的 job/mustPrecede 断言。

**真实失败反证（实跑）**：把 `FIXTURE_EXPECTED.reads` 由 3 改成 4 → 实测 **exit=1**（`METRICS_INTERNALLY_INCONSISTENT/METRICS_EXCEED_EVENTS`）；
还原 → **exit=0**（「夹具对齐通过：事件 3 条 = 期望 3 条」）。参数拒绝亦实测：无模式 exit=2、`--fixture --database-url` exit=2。
夹具单测新增 4 例（自身对齐 + 期望改错反证 + 模式互斥 + `--real` 参数语义）。

## 4. C4 全门禁实跑

| 门禁 | 命令（逐字） | 结果 |
| --- | --- | --- |
| 根 tsc | `node node_modules/typescript/bin/tsc --noEmit` | exit 0 |
| web tsc | `web` 下同命令 | exit 0 |
| lint | `node scripts/ci/eslint-gate.mjs` | 1291 error / 511 文件（与基线持平），exit 0（新文件零错误） |
| 根单测 | `node scripts/ci/run-unit-tests.mjs` | files=2259/2259 tests=17898 pass=17898 fail=0，405.1s |
| golden | `eval:golden …clinic-gate-v1…` | PASS，p0 4/4 p1 4/4 p2 2/2 |
| pytest | `services-python` venv `-m pytest tests/ -q` | 46 passed |
| Java 聚合 | `mvn -B compile -DskipTests` | 15 模块 BUILD SUCCESS |
| monolith | `clean compile` + `test-compile`（release 17） | 均 BUILD SUCCESS |
| PG 批次 | `run-integration-tests.ts --batch=…`（jl_s10_it） | anchor-a 42 / anchor-b 6 / anchor-cd 45 / anchor-e 4；profile-a ×3 (4/4/4)，全 exit 0 |
| 前端定向 | `AnchorReviewBoard` 单独跑 | 27 passed（337.63s） |
| 画像四套 | 4 个 healthProfile 测试文件 | 4 files / 37 passed |
| 旁路扫描 | `authz-bypass-scan.ts` | PASS（CI 结构棘轮 6 条 / 画像门禁 3/3 / helper 78/78 / java 5/5 / python 0 违规） |
| 标签扫描 | `healthProfileLabelLiteralScan.ts` | PASS（4579 文件） |
| 契约文档 | `gen-health-profile-contract-doc.ts --check` | PASS（309 行，前 177 行哈希不变） |
| 错误码矩阵 | `healthProfileErrorCodeMatrix.ts --check` | PASS（16 + 3 行） |
| 构建性能 | `healthProfileBuildBench.ts --assert` | PASS（frozen 0.037/0.135ms；synthetic 0.725/1.38ms） |
| 并发性能 | `healthProfileConcurrencyBench.ts --assert` / `CI=1` | PASS / PASS |
| 切换演练 | `healthProfileSwitchDrill.ts` | 6 项 PASS，`hosts=127.0.0.1 externalRequests=0 restored=memory` |

**环境说明（如实标注）**
- 本机 PostgreSQL 5433 集群开跑前为停止态（`pg_isready: no response`，启动过程有一次自动崩溃恢复 redo），
  已 `pg_ctl start -D C:\postgres\data2` 拉起后再跑批次，全部 exit 0；未对院内主库 `jlmedaios` 做任何读写。
- `java-monolith-it` 与 monolith `mvn -B test` 因 JDK21 未装仍未执行，**本轮不写成通过**。
- GitHub mirror 推送与 `ls-remote` 本轮均一次成功（无 r57 前序的 443 抖动复现）。

## 5. 提交与推送

- 代码 + 基线：`4fbd5555..ab54010f` 推 origin(GitCode) 与 mirror(GitHub) 均成功（fast-forward，无 `--amend`/强推）；
- 三端逐字核对：`git rev-parse HEAD` = origin = mirror = `ab54010fe8d4ce22d59f5b0d1939c48f12f2ac4a`；
- 未入库：`_s10_it_setup.sql`、`_msg_r57.txt`（按既有约定排除）。

## 6. 仍未决（需用户拍板，不代劳）

`PROFILE_READ_BREAKER` 阈值/冷却的灰度取值与开启时点（本轮只新增两计数口径，默认仍 off/3/60s）、`PROFILE_READ_MAX_CONCURRENCY` 灰度取值、
数据源接入方式与 FHIR 网关选型、`MEDMUSE_FHIR_MAPPING`/`MEDMUSE_PROFILE_ACCESS_LOG` 开启时点、`risk` 二次授权、`birthDate` 是否直出、
JDK21 安装、审计链 seq1647 备份授权、pagefile 迁 D 盘、漂移 DDL 选型、web TS6 试点、lint 存量 1291 error 清理排期。

Copyright (c) 2026 杭州健澜科技有限公司
