# r55 / S36 巡检简报 · 读路径有界并发 + 路由级 FHIR 装配 + 契约文档只追加 + 全门禁

- 时间：2026-12-14 08:05（Asia/Shanghai）
- 阶段：S36（C1 读路径有界并发与背压 / C2 路由级 FHIR 装配演练 / C3 契约文档只追加两新端点 / C4 门禁实跑与交付）
- 仓库：`D:\jianlan-repos\JLAIharnessos`，分支 `consult-agent-m86`
- 起点 HEAD：`4db843f0c243f9f3ef9367a62ea9f8952c72a441`（r54 合并提交）
- 产品：健澜AI原生医院操作系统OS（健澜科技）

## 1. 本轮结论

S36 四块全部落地并实测通过：读路径有界并发闸（默认 2 / 硬上限 8 / 队列容量 0 即超限即拒）、路由级 FHIR 真实装配演练（进程内 HTTP 全栈 + loopback mock，六维与 12/9 键不变）、契约文档只追加 §9/§10/§11（既有 177 行 SHA-256 逐字冻结）、全门禁实跑全绿。未新增后端错误码、未动 12 键/9 键契约与 `profile-a` golden、未触院内主库、未真实出网。

## 2. C1 读路径有界并发与背压（已提交代码）

- 新模块 `src/bff/agents/healthProfileReadConcurrency.ts`
  - 常量：`PROFILE_READ_CONCURRENCY_DEFAULT=2`、`PROFILE_READ_CONCURRENCY_HARD_MAX=8`、`PROFILE_READ_QUEUE_CAPACITY=0`、`PROFILE_READ_QUEUE_HARD_MAX=8`、`PROFILE_READ_BUSY_REASON='BUSY'`
  - `resolveProfileReadConcurrency(env)`：非整数 / ≤0 / >8 一律回落默认 2（不夹到上限）
  - `ProfileReadConcurrencyGate`：槽位 `finally` 必归还；`drain()` FIFO 推进；`snapshot()` 暴露 `maxConcurrent/queueCapacity/active/peakActive/queued/peakQueued/rejected/completed`；达上限返回 **rejected Promise**（不混同步 throw）
  - 进程级单例 `getDefaultProfileReadGate()` + `_resetDefaultProfileReadGateForTest()`
  - 装饰器 `gateHealthProfileSource()` / `gateHealthProfileSourcePort()`（descriptor 原样透传）
- 拒绝语义：独立错误类型 `ProfileReadBusyError`（`PROFILE_READ_BUSY` / `reason=BUSY` / HTTP 503 / `SERVICE_NOT_READY`），**不并入** `HealthProfileSourceError` 六类原因码 —— 被拒请求没走到数据源，不污染 `byReason` 计数；错误码矩阵仍 16+3 行
- 路由 `src/bff/routes/healthProfile.ts`：catch 分支先判 `isProfileReadBusyError` → 503 + `[BUSY]`，不写读指标；审计 outcome 如实记 `INTERNAL_ERROR`
- 证据：`tests/unit/healthProfileReadConcurrency.test.ts` 11 例全 PASS（配置钳制 9 种非法值、5 并发峰值 2 + 3 BUSY、40 并发 `peakQueued=0/rejected=38` 源仅被调 2 次、显式容量 2 队列有界、串行 20 次超时槽位归零、20 并发超时全 reject 后同闸仍可读、端口装饰器 20 次超时后 descriptor 逐字相同、busy 不计传输计数 `requests=1/hops=0`）
- HTTP 层证据：`tests/unit/healthProfileHttp.test.ts` 追加 2 例（并发 1 时第二个 503+50300+`[BUSY]`、`/metrics` 只记放行 1 次读且 `byReason.CONNECTION/TIMEOUT=0`；连续 20 次超时每次 503 且 `active=0`，换健康源后 200、`completed=21`）

## 3. C2 路由级 FHIR 装配演练

- 端口层：`ProfileSourceKind` 增 `'fhir-gateway'`；`ADAPTER_DESCRIPTOR` 补条目（`http-fhir`/`bearer-token`/`configured:true`/`read-only`）；`PortReadSource` + `asReadSource(port, clock?)`（两参端口 → 一参路由源，asOf 由调用方时钟给）
- 路由：`HEALTH_PROFILE_SOURCE=fhir-gateway` 走 `resolveHealthProfileSourcePort(...)` → `asReadSource` → 套闸；非法配置装配期抛 `SOURCE_NOT_CONFIGURED`，`cachedSource` 保持 null（不缓存半成品）
- `/source` 的 `servingReads` 如实口径：
  - 判据取**本路由实际持有的读源**（`cachedSource.kind==='fhir-gateway'`）且当前配置合法（`configured`），不依赖传输层全局标记
  - 原因：全局装配标记是进程级计数状态，别的测试/别的配置路径置位后会把「当前配置」误报成在服务（r55 全量单测首跑即由该缺陷在跨文件批次中暴露 2 例，已根因修复，见 §6.1）
- `/transport` 真实计数：单页读 `requests=1/hops=0`；再读两页 `requests=3/hops=1`，其余计数 0
- 证据：`tests/unit/healthProfileFhirRouteAssembly.test.ts` 6 例全 PASS
  - 200 + `source=fhir-gateway` + `realDataSourceConnected=false` + `Object.keys(snapshot)` 逐字等于 `PROFILE_SNAPSHOT_KEYS`（12）、信封键 9、响应 `data` 五键 `source/realDataSourceConnected/contract/read/snapshot`、六维全 present、`risk.level='high'`、脱敏（无 `S36-0001`/无「不应进快照」）、mock 只收 1 次 `/Patient/p-s36/$everything`、host 探针全 127.0.0.1
  - `/source`：装配前 `servingReads=false` → 读一次后 `configured=true/servingReads=true/tokenPresent=true/reasonCode=null`，`baseOrigin` 匹配 `^http://127\.0\.0\.1:\d+$` 且等于 mock origin，无令牌、无 `/$everything`；响应键集逐字等于 §9 清单（12）
  - `/transport`：初始 `transport-not-assembled`+`window=null` → 样本后计数如上；响应键集逐字等于 §10 清单（report 3 / window 10）
  - 非法配置（`http://fhir.example.internal`，**必须 http+非 loopback**，https 任意主机在配置层合法）→ 503 `[CONNECTION]`、mock 0 请求、`hosts=[]`、不含令牌/主机名、`reasonCode=base-url-scheme-not-https-or-loopback`；令牌过短 → 503、0 请求、`token-too-short-min-16`，不回显令牌
  - 真实装配 + 上限 1 的闸 → 2 并发 1 fulfilled / 1 BUSY、`peakActive=1`、mock 仅 1 请求
- 既有画像相关单测文件回归全 PASS（source/sourcePort/sourceDescriptor/route/gate/readIsolation/contract/fhirTransport/fhirTransportMetrics/profileAccessLog/profileReadMetrics + 新增 3 个）

## 4. C3 契约文档只追加两新端点

- 代码常量化 + 编译期双向键守护：
  - `PROFILE_SOURCE_DESCRIPTOR_KEYS`（12 键，顺序即响应键序）
  - `PROFILE_SOURCE_DESCRIPTOR_REASON_CODES`（13 码：4 既有 + 9 `FHIR_GATEWAY_CONFIG_PROBLEMS`，`satisfies` 守护）
  - `FHIR_TRANSPORT_REPORT_KEYS`（3 键）/ `FHIR_TRANSPORT_WINDOW_KEYS`（10 键）
- 生成器 `scripts/ci/gen-health-profile-contract-doc.ts`：4 张穷举 `Record` 注释表 + 在既有 §8 末尾之后**追加** §9（descriptor 12 键表 / 脱敏红线 4 条 / 13 码表 / 三态口径）、§10（report 3 键 + window 10 键 / 三态语义 / 计数口径含「busy 不计入 requests」）、§11（闸 3 行参数表 / 三不变量 / `[BUSY]` 503 与「不并入六类原因码」）
- 实测：`docs/api/health-profile-contract.generated.md` 177 行 → **281 行**；前 177 行 SHA-256 = `256ffe67c32f20a659b00de699a52230dba440bfec2bbdbfad2661d4f3723701`（重生成前后同名常量比对一致）；`--check` PASS（281 行，与代码同源）
- 冻结棘轮：`tests/unit/healthProfileContractDoc.test.ts` 新增 5 例
  - 前 177 行指纹等于冻结常量，§1–§8 标题仍在；改旧段任一字符 → 指纹变化（反证）
  - §9/§10/§11 逐键入文档；`/source` 运行时键集（memory / fhir-gateway / unknown 三态）逐字等于 12 键常量；`/transport` 运行时 report 3 键 / window 10 键逐字相等，并断言 `requests=2 / hops=1`（各记各的）
  - 文件内 18 例全 PASS
- 既有「带序号表格行数」断言随追加同步扩为 12+9+3+8+3+12+3+10（不是放宽，是如实跟随文档增长）

## 5. 门禁实跑（本轮逐条记录）

| 门禁 | 命令要点 | 结果 |
| --- | --- | --- |
| 根 tsc | `node node_modules/typescript/bin/tsc --noEmit` | exit 0 |
| web tsc | `web` 目录同命令 | exit 0 |
| lint | `scripts/ci/eslint-gate.mjs` | 1291 error / 511 文件 = 基线，exit 0（首跑曾因新文件 3 处报 1294/512，已根因修复） |
| 根单测 | `scripts/ci/run-unit-tests.mjs` | files=2255/2255，tests=17833 pass=17833 fail=0 skip=0，331.2s |
| golden | `eval:golden clinic-gate-v1` | p0 4/4、p1 4/4、p2 2/2，PASS |
| 旁路扫描 | `scripts/ci/authz-bypass-scan.ts` | PASS（CI 结构棘轮 5 条 / 画像门禁 3/3 / java 内联 0·调用点 5/5 / python 内联 0） |
| 标签扫描 | `scripts/ci/healthProfileLabelLiteralScan.ts` | PASS（4578 文件，标签字面量 0、版本拼接 0） |
| 契约文档 | `gen-health-profile-contract-doc.ts --check` | PASS（281 行） |
| 错误码矩阵 | `healthProfileErrorCodeMatrix.ts --check` | PASS（16 + 3 行，未新增码） |
| 性能 | `scripts/perf/healthProfileBuildBench.ts --assert` | PASS（frozen p50=0.04/p95=0.073ms；synthetic 1.477/3.674ms；3×，基线 s31-v1） |
| 切换演练 | `scripts/ci/healthProfileSwitchDrill.ts` | 6 项 PASS，`hosts=127.0.0.1 externalRequests=0 restored=memory` |
| pytest | `services-python` venv pytest | 46 passed |
| Java 聚合 | `mvn -B compile -DskipTests` | 15 模块 BUILD SUCCESS |
| monolith | `clean compile` + `test-compile`（release=17） | 均 BUILD SUCCESS |
| PG 就绪 | `pg_isready -h 127.0.0.1 -p 5433` | accepting connections |
| PG 集成 | anchor-a 42 / anchor-b 6 / anchor-cd 45 / anchor-e 4 | 全 exit=0 |
| PG 集成 | profile-a ×3（每次 4 tests） | 3 次全 exit=0，33 expect ×3 |
| 前端 | AnchorReviewBoard 单独跑 | 27 passed，247.51s |
| 前端 | 画像四套（Entry/Panel/ReadHealthCard/SourceTransportCard） | 4 files / 34 tests passed |

未执行（如实标注）：
- `java-monolith-it` 与 monolith `mvn -B test`：本机仅 JDK17，JDK21 未装，**未跑**（历轮同一阻塞，非本轮引入）。

## 6. 本轮修复记录（根因级，无放宽）

1. **`servingReads` 判据错误（跨文件测试污染）**：曾以 `isFhirTransportAssembled()` 全局标记覆盖 descriptor，导致全量单测批次 12/23 中 S34-C1 两例失败（合法/非法 fhir 配置被报 `servingReads=true`）。修复：改为「本路由实际持有 `cachedSource.kind==='fhir-gateway'` 且 `configured`」，`/source` 不触发装配；三文件复跑 55 passed，全量单测 17833/0。
2. **lint 新文件 3 处劣化**：`no-unnecessary-type-assertion` ×2（`task as () => Promise<unknown>`、`waiter.task as ...`）+ `prefer-nullish-coalescing` ×1（`if (defaultGate === null)` → `??=`）。全部按建议根因修复，lint 回到 1291/511。

## 7. 关键事实与口径（供下一轮直接引用）

- `/source` 12 键：`kind/transport/authMode/configured/servingReads/timeoutMs/maxRows/limitsEnforced/writePolicy/baseOrigin/tokenPresent/reasonCode`；memory 默认 `configured=true/servingReads=true/baseOrigin=null`；fhir-gateway 装配成功才 `servingReads=true`
- `/transport` 三态：`transport-not-assembled` / `no-transport-samples`（均 `window=null`）/ 有样本 10 计数；绝不补零
- `/:patientRef` 响应 `data` 五键；快照 12 键、信封 9 键不动
- BUSY：503 + `SERVICE_UNAVAILABLE`(50300) + `画像快照生成失败[BUSY]：画像读取并发已达上限 N（等待队列上限 0，超限即拒）：请稍后重试`
- 契约文档前 177 行指纹 `256ffe67…f3723701` 已冻结进单测，改一字即红
- 测试只打 loopback mock，`hosts=127.0.0.1`、外部请求 0；未触主库 `jlmedaios`

## 8. 仍待拍板 / 未决（不代劳）

数据源接入方式与 FHIR 网关选型；`MEDMUSE_FHIR_MAPPING` 切 enforce / `MEDMUSE_PROFILE_ACCESS_LOG` 灰度时点；`PROFILE_READ_MAX_CONCURRENCY` 灰度取值（默认 2 以外需接网关后压测数据）；闸 busy/rejected 是否需新的 HTTP 可见面（本轮仅进程内 `snapshot()`）；`risk` 二次授权、标签版本治理、`birthDate` 直出、slug 分隔符、患者详情页入口参数、JDK21 安装、审计链 seq1647 备份授权、Bun 升级、GitCode token 轮换、pagefile 迁 D 盘、`pgcrypto.dll`、`.env` DATABASE_URL、漂移 DDL 256/339/349/350/369 选型、`MultiTenantService` 立项、web TS6 试点等。
