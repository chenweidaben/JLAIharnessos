# r56 / S37 巡检简报：故障注入组合矩阵 · 读路径熔断（默认 off）· 灰度前事件条数比对 · 全门禁交付

- 时间：2026-12-14 10:36（Asia/Shanghai）
- 仓库：`D:\jianlan-repos\JLAIharnessos`，分支 `consult-agent-m86`
- 起点：`7657c53e8ee451ff89010ff687ce964442859e38`（r55 简报提交）
- 本轮代码提交：`919d2f6e1cce42058e13bca0ec53e543d88229c3`
- 三端核对（`git rev-parse HEAD` + `git ls-remote` 逐字）：local = origin = mirror = `919d2f6e1cce42058e13bca0ec53e543d88229c3` → **MATCH**

## 1. 结论

S37 四块全部落地并实跑取证：C1 故障注入组合矩阵（7 例 HTTP 全栈交叉用例）、C2 读路径熔断（默认 off，独立错误类型 + `/transport` 两键追加 + 契约 §12）、C3 灰度前事件条数比对工具（只读 `jl_s10_it`、零写入、未登记差异 exit=1）、C4 全门禁 + 追加提交 + fast-forward 双远端 + 三端 SHA 核对。全部门禁零失败，无阈值放宽、无用例删减、无门禁基线劣化。

## 2. C1 故障注入组合矩阵（`tests/unit/healthProfileFaultMatrix.test.ts`，7 例全过）

loopback mock（`Bun.serve` 绑 127.0.0.1:0）+ 真实 `FhirGatewayHealthProfileSource` + 真实路由栈（`newCtx`/`attachUser`/`matchRoute`/`decideAccess`/`withErrorHandler`/`withIdempotency`/`withSecurityHeaders`），零真实出网（host 探针逐次断言仅 `127.0.0.1`）：

| 组合 | 注入 | 断言（实测） |
| --- | --- | --- |
| 分页 × 超时 | 第 1 页带 next、第 2 页延迟 400ms、超时 200ms | 503 `[TIMEOUT]`（非 TRUNCATED）、`requests=2/hops=1/timeouts=1`、闸 `active=0/completed=1`、`byReason.TIMEOUT=1/TRUNCATED=0`、`data=null` 无半截数据；随后换新 mock 同闸再读 200（槽位已归还） |
| 闸满 × 429 | 闸上限 1 + 慢 429（延迟 300ms） | 第二请求 503 `[BUSY]`（文案不含 429/不含 CONNECTION）、mock 只收到 1 次请求；首个收 503 `[CONNECTION]`；`rejected=1/completed=1`、`requests=1/hops=0/status429=1`、`byReason.CONNECTION=1`、busy 不计次 |
| 分页循环 | 第 2 页 next 指回首页 | 500 含「循环」、`requests=3/hops=2`（重复 URL 立即判错，不无限翻页） |
| 跳数封顶 | 5 页链式 next | 500 含「跳上限」、`requests=4/hops=3`（≤3 不越界） |
| 超时停止 | 同上第 2 页超时 | mock 收到的 page 序列恰为 `[null, 2]`，超时后不再跟 next |
| 5xx × 3 → 回滚 memory | 连打 `p-5xx` 三次 + 切 `HEALTH_PROFILE_SOURCE=memory` | 三次均 503 `[CONNECTION]`、`requests=3/status5xx=3`、`/source` `servingReads=true`；回滚后 `kind=memory/servingReads=true`、transport `requests` 仍 3 不清零 |

## 3. C2 读路径熔断（默认 off）

- 模块 `src/bff/agents/healthProfileReadBreaker.ts`（309 行）：`PROFILE_READ_BREAKER` 逐字 `on` 才启用；阈值默认 `3`（硬上限 `20`）、冷却默认 `60000`ms（硬上限 `3600000`ms），越界一律回落默认；
- 只计可用性失败（TIMEOUT/CONNECTION/CLOSE/SOURCE_CLOSED）；QUERY/TRUNCATED 既不累加也不清零；
- 状态机 `disabled/closed/open/half-open`，时钟可注入；打开冷却期零请求；冷却到点半开探测恰好 1 次（`probesInFlight ≤ 1`，其余立即拒绝不排队）；探测成功闭合、失败重开并重新计时；
- 独立错误类型 `ProfileReadBreakerOpenError`（`BREAKER_OPEN` / 503 / `SERVICE_NOT_READY`），不并入六类 `byReason`、不计读指标；
- 装配顺序：`withReadGuards()` = 熔断**外层** + 并发闸**内层**（打开时连闸都不进，槽位不虚占）；
- `/transport` report 键 3 → 5，仅末尾追加 `breakerOpen` / `breakerOpenedAt`，`window` 10 键与三态语义一字未改；
- 单测 `tests/unit/healthProfileReadBreaker.test.ts` 17 例（配置钳制 / 状态机 9 例 / 包装器 5 例）；
- HTTP 级 3 例并入矩阵文件：默认 off 4 连 503 不打开；开启后 3 次打开 → 第 4 次零请求 503 `[BREAKER_OPEN]`（`/transport` breakerOpen=true、openedAt 非空、requests 仍 3）；冷却 50ms 后半开并发两读只放行 1 个探测 → 200 + 503，探测成功闭合（`breakerOpen=false/openedAt=null/requests=4`）。

## 4. C3 灰度前事件条数比对工具

`scripts/ci/profileAccessLogCountCheck.ts`（366 行）+ 单测 16 例：

- 输入：事件 JSONL（`profile_access` 行）、`/metrics` 响应（report 或裸 window）、可选应用日志、可选 `--database-url`；
- 口径：`OK`↔`successes`、`OK+INTERNAL_ERROR`↔`reads`；
- 差异登记表五类，仅 `ENDPOINT_SCOPE` / `NOT_A_READ` / `REJECTION_NOT_COUNTED` 可扣除；`UNAUTHENTICATED_NOT_AUDITED`、`LOG_OFF_WINDOW` 恒不产生差异；未登记差异 **exit=1**，输入非法 **exit=2**；
- 只读取证：`jlmedaios` 连接前 fail-closed、实际 `current_database()` 核对、前后 `audit.audit_logs` 行数相等 → 零写入证据（只发 select，不建表/不 TRUNCATE/不造数）。

实跑取证（真实 PG `127.0.0.1:5433/jl_s10_it`）：

| 场景 | 结果 |
| --- | --- |
| 正例（3 患者事件 + 1 端点事件 vs reads=3） | exit=0，`audit.audit_logs 1922 = 1922`，`zeroWrite=true` |
| 未登记差异（4 读事件 vs reads=3） | exit=1，code=`EVENTS_EXCEED_METRICS` |
| 拒绝证据可解释（BUSY 1 条） | exit=0，登记 `REJECTION_NOT_COUNTED=1` |
| 主库 `jlmedaios` | exit=2，连接前即拒 |

## 5. 门禁实跑（全部按最终代码）

| 门禁 | 结果 |
| --- | --- |
| 根 tsc | exit 0 |
| web tsc | exit 0 |
| lint | 1291 error / 511 文件（= r55 基线，零新增债；首轮曾因空函数体 + 残留常量引用亮 1 处劣化，按根因修复后回基线） |
| 根单测 | files=2258/2258、tests=17874 pass=17874 fail=0、357.6s（+3 文件 / +41 例：熔断 17 + 矩阵 7 + C3 16 + doc §12 1） |
| golden | p0 4/4、p1 4/4、p2 2/2 → PASS |
| 契约文档 `--check` | PASS（305 行） |
| 错误码矩阵 `--check` | PASS（16 + 3 行，未新增码） |
| 旁路扫描 | PASS（CI 结构棘轮 5 条 / 画像门禁 3/3 / java 内联 0、调用点 5/5 / python 内联 0） |
| 标签字面扫描 | PASS（4579 文件） |
| 性能 `--assert` | PASS（frozen p50=0.037 / p95=0.135ms；synthetic 1.326 / 2.712ms，3× 基线 s31-v1） |
| 切换演练 | 6 项 PASS（hosts=127.0.0.1、externalRequests=0、restored=memory） |
| pytest | 46 passed |
| Java 聚合 `mvn -B compile` | 15 模块 SUCCESS |
| monolith `clean compile` + `test-compile` | 均 BUILD SUCCESS（`-Dmaven.compiler.release=17`） |
| PG 集成 | anchor-a 42 / anchor-b 6 / anchor-cd 45 / anchor-e 4 / profile-a 4×3 连续三次，全 exit=0 |
| 前端定向 | AnchorReviewBoard 27 passed（单独跑 298.5s）；画像四套 34 passed |

契约指纹：文档 177 → 305 行；前 177 行 SHA-256 = `256ffe67c32f20a659b00de699a52230dba440bfec2bbdbfad2661d4f3723701`（与冻结值逐字一致，§1–§8 一字未改）。

## 6. 提交与同步

- 代码 + 简报分两笔（沿用 r55 起的口径）：代码 `919d2f6e`，简报随后单笔；
- `origin`（gitcode）与 `mirror`（github）均 fast-forward `7657c53e..919d2f6e`，`heagentos` 未推；
- 三端 SHA 逐字 MATCH；`--amend`/强推未使用；
- 临时件 `_s10_it_setup.sql`、`_msg_r56.txt` 不入库。

## 7. 未做 / 阻塞（如实标注）

- `java-monolith-it` 与 monolith `mvn -B test` 仍未执行：本机仅 JDK17，缺 JDK21；不写成通过。
- 熔断灰度开启时点、阈值/冷却的生产取值仍待拍板（本轮只冻结「默认 off / 3 / 60s」与钳制边界）。
- `MEDMUSE_PROFILE_ACCESS_LOG` 灰度开启时点待拍板（C3 工具即为其取证手段，工具本身不启动开关）。

## 8. 下轮建议（S38 候选）

1. 把 C3 工具接入 CI（以「事件流 + metrics 快照」夹具作为固定输入，保证口径用例长期不失守），并补一份 `docs/ops` 灰度比对作业单；
2. 熔断的观测面补「打开次数/半开成功数」（内存态，不改 `/transport` 既有键），用于灰度期判定；
3. 并发闸与熔断的联合压测脚本化（复用矩阵 mock 范式，压测仅打 loopback），给出灰度建议取值区间供拍板。
