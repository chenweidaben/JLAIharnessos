# 健康画像域 · 运维手册（runbook）

> 适用范围：`GET /api/v1/patient-profile/{patientRef}`、`/api/v1/patient-profile/contract`、`/api/v1/patient-profile/metrics`、`/api/v1/patient-profile/source`、`/api/v1/patient-profile/transport` 五个端点，以及其只读数据源（`healthProfileSource.ts`）、读路径可观测（`profileReadMetrics.ts`）、传输可观测（`healthProfileFhirTransportMetrics.ts`）与访问审计口径（`profileAccessLog.ts`）。
> 权限口径：三者统一收在单一权限码 `patient_profile:read`（临床角色默认**不含**该码，`PROFILE_READ_DEFAULT_ROLES` 为空数组，必须显式授权）。
> 本手册的「开关与环境变量矩阵」由 `tests/unit/healthProfileRunbook.test.ts` 双向棘轮守护：手册写了代码里没有的开关会红，代码新增开关而手册未登记也会红。

## 开关与环境变量矩阵

| 开关 / 环境变量 | 默认值（生产口径） | 生效条件 | 影响 |
| --- | --- | --- | --- |
| `HEALTH_PROFILE_SOURCE` | `memory`（空串等同 memory） | 逐字 `test-db-readonly` 才切真实只读源；`memory`/空串用内存源；其它取值在构造期抛 `INVALID_CONNECTION_STRING`（**不静默降级**） | 决定画像数据来自内存演示包还是测试库只读源 |
| `TEST_DATABASE_URL` | 无默认（未设置即不可用） | 仅 `HEALTH_PROFILE_SOURCE=test-db-readonly` 时必需；库名必须是 `jl_s10_it`，且不得与仓库 `.env` 中同串（构造期 fail-closed） | 只读源连接串；指向其它库（尤其 `jlmedaios`）一律拒绝启动该数据源 |
| `PROFILE_READ_TIMEOUT_MS` | `3000` | 正整数且 ≤ `30000`（硬上限）才生效；空串 / 0 / 负数 / 小数 / 非数字 / **超过 30000** 一律回落默认（不放大上限） | 单次读取整体超时；超时即 `TIMEOUT`（HTTP 503）并主动释放执行器 |
| `PROFILE_READ_MAX_ROWS` | `500` | 正整数才生效；非法值回落默认 | 单条查询行数上限；超过即 `TRUNCATED`（HTTP 500，拒绝返回截断结果） |
| `MEDMUSE_FHIR_MAPPING` | `off` | 逐字 `enforce`（大小写不敏感）才开启强制映射校验；其余取值（含拼写错误、空串）一律 `off` | `enforce` 时按 FHIR R4 映射并产出 `UNSUPPORTED_RESOURCE`/`INVALID_FIELD` 等原因码；`off` 时为原样口径 |
| `MEDMUSE_PROFILE_ACCESS_LOG` | `off` | 逐字 `on`（大小写不敏感）才开启；其余取值一律 `off` | `on` 时每次访问向进程日志写一行 `profile_access` JSON（患者引用只以 `sha256:` 哈希出现，不含原文/姓名/证件号/电话/生日）；`/source` 与 `/transport` 等患者维度不适用的端点，三个患者字段写显式 `not-applicable`、`source` 写 `endpoint:<path>`，**不伪造 patientRef**；**不写 `audit.*`** |
| `FHIR_GATEWAY_BASE_URL` | 空（未配置） | 仅在 FHIR 网关端口（`kind=fhir-gateway`）被装配时才读取；只允许 `https://`，或 `http://` + loopback 主机（`127.0.0.1` / `localhost` / `[::1]`）；禁 userinfo、禁查询串、禁片段；路径尾斜杠归一且不得出现 `//`；与 `FHIR_GATEWAY_TOKEN` **同时**合法才算已配置（构造期自检 fail-closed） | **默认未装配、`configured=false`、路由仍走 `memory`**（S32-C1）。装配且已配置后走真实 HTTP 传输：只 `GET /Patient/{patientRef}/$everything?asOf=`，`redirect:'error'` 禁跟随、只接受 `application/fhir+json`、响应体上限 8MiB、`next` 分页跳数上限 3（同源 + 防循环）、单次请求超时同 `PROFILE_READ_TIMEOUT_MS`；配置非法一律抛 `SOURCE_NOT_CONFIGURED`（`CONNECTION`/503）且**不装配、不请求**；**任何情况下零真实外发**（测试只打 loopback） |
| `FHIR_GATEWAY_TOKEN` | 空（未配置） | 同上；非空且长度 ≥ 16 字符（只判长度，不校验内容，不落明文） | 只用于 `Authorization: Bearer` 请求头；启动 descriptor 日志里固定掩码为 `***`，日志与错误消息只呈现 `Bearer ***` 或 `GET <origin+path>`（**永不出现令牌原文或长度**）。不得写入日志/简报/工单；轮换按「改开关」流程，改后重启 BFF |

矩阵之外的编译期常量（改这些要发版，不是改环境变量）：
- `PROFILE_READ_METRICS_WINDOW_SIZE=50`（读路径近窗容量，按读次数滚动）
- `PROFILE_NEAR_LIMIT_RATIO=0.8`（`read.nearLimit` 阈值，服务端整数比较 `rows*10 >= maxRows*8`，前端不重算）
- `PROFILE_CONTRACT_VERSION=v1`、`PROFILE_LABEL_REGISTRY_VERSION=v1`
- `FHIR_HTTP_MAX_BODY_BYTES=8MiB`、`FHIR_HTTP_MAX_PAGINATION_HOPS=3`、`FHIR_HTTP_ALLOWED_METHODS=['GET']`（FHIR 传输层硬约束，S32-C1）
- `FHIR_GATEWAY_TOKEN_MIN_LENGTH=16`、`LOOPBACK_HOSTS=['127.0.0.1','localhost','::1','[::1]']`（FHIR 网关配置自检口径，S33-C2）
- 错误码三侧对应表：`docs/api/health-profile-error-codes.generated.md`（后端枚举 → 路由码 → 前端文案；生成/校验 `bun run scripts/ci/healthProfileErrorCodeMatrix.ts --write|--check`，禁止手改，S33-C3）

## 切换数据源前必须过的 6 项

> 只要动 `HEALTH_PROFILE_SOURCE`（或装配 `kind=fhir-gateway`），**六项逐项过，缺一项不得切**。每项都必须留下当轮可复跑的证据命令，口头确认不算。
> 本节由 `scripts/ci/healthProfileRunbookPolicy.ts` 的 `SWITCH_CHECKLIST_ITEMS` 与 `tests/unit/healthProfileRunbook.test.ts` 双向棘轮守护：删节、缺项、私自增项都会让门禁红。

1. **构造期 fail-closed 复核**：未知 `kind`、缺注入源、`TEST_DATABASE_URL` 指向 `jlmedaios`、`FHIR_GATEWAY_BASE_URL` 非法协议，都必须在**构造期**抛错而不是运行期静默降级。证据：`bun test tests/unit/healthProfileSourcePort.test.ts`（`INVALID_CONNECTION_STRING` / `FORBIDDEN_DATABASE` / `SOURCE_NOT_CONFIGURED` 三类正反例）。
2. **只读双重证明**：直连源必须同时满足「只读事务」与「语句白名单（`assertNoWriteStatements` 无 INSERT/UPDATE/DELETE/TRUNCATE/COPY/MERGE）」；FHIR 源方法必须是 `GET`（`FHIR_HTTP_ALLOWED_METHODS=['GET']`）。证据：端口契约测试「零写入」用例 + `bun run scripts/ci/authz-bypass-scan.ts` 的画像门禁 3/3。
3. **超时与行数上限**：`PROFILE_READ_TIMEOUT_MS` 必须 ≤ `30000`（超上限回落默认而不是放大），`PROFILE_READ_MAX_ROWS` 必须正整数；FHIR 传输层单次请求复用同一超时，并叠加 `FHIR_HTTP_MAX_BODY_BYTES=8MiB`、`FHIR_HTTP_MAX_PAGINATION_HOPS=3`。证据：本手册矩阵两行 + `healthProfileFhirTransport.test.ts` 的「分页跳数上限」「体积上限」「超时」三例。
4. **探针零外发**：所有验证只打 `127.0.0.1` loopback mock；全局 `fetch` 探针记录 host 并断言全部为 loopback，未配置路径必须**一次请求都不发**。证据：`bun test tests/unit/healthProfileFhirTransport.test.ts tests/unit/healthProfileSourcePort.test.ts`（含 302 不跟随、跨 origin `next` 拒绝、`jlmedaios` 零访问）+ `bun run scripts/ci/healthProfileSwitchDrill.ts`（6 项逐项 PASS 表，含 host 断言）。
5. **错误分类映射**：每个 HTTP 状态都必须落进既有六类原因码（400/404/409→`QUERY`、401/403→`SOURCE_NOT_CONFIGURED`、408→`TIMEOUT`、429/5xx→`CONNECTION`），429 必须解析 `Retry-After`；不得出现「未分类」通道。证据：`healthProfileFhirTransport.test.ts` 逐状态表 + 本手册「六类读失败原因码」处置表。
6. **回滚到 memory 一行装配**：回滚不需要改代码——`HEALTH_PROFILE_SOURCE` 置回 `memory`（或直接删除该项）并重启 BFF，`kind` 即回到内存源；FHIR 网关回滚等于「不设置 `FHIR_GATEWAY_BASE_URL`/`FHIR_GATEWAY_TOKEN`」且不装配端口。证据：回滚后 `GET /api/v1/patient-profile/contract` 的 `mappingMode=off`、`labelRegistryVersion=v1`，并跑 `bun run scripts/ci/gen-health-profile-contract-doc.ts --check`。

> **可执行演练（S34-C3）**：`bun run scripts/ci/healthProfileSwitchDrill.ts` 会在进程内起 loopback FHIR mock 网关，逐项跑上面 6 项并打印 PASS/FAIL 表；期间真实外网 0 次（探针断言 host 仅 `127.0.0.1`），演练结束恢复 memory 装配，不写库、不落 `.env`。任一项 FAIL 即 `exit=1`，可直接作为切换前的必过证据。
>
> **决策层机检（S43-C1）**：`bun run scripts/ci/healthProfileSwitchPlanCheck.ts --check`（CI 第 11 条）把上面 6 项算成可断言的计划对象 —— 逐项 reason 码、11 个固定场景、`networkUsed=false` 与纯函数性；本节的编号项与代码 `SWITCH_PLAN_ITEM_IDS` **逐项顺序绑定**，改项/删项/增项都会红。演练证明「跑得通」，本条证明「该不该切算得清」。

## 运维只读端点（S34）

> 以下端点均要求 `patient_profile:read`，全部只读；不可用时 `available=false` + 稳定原因码 + `window=null`，**绝不补零**。

| 端点 | 说明 | 不可用原因码 |
| --- | --- | --- |
| `GET /api/v1/patient-profile/source` | 当前数据源 descriptor：`kind/transport/authMode/configured/servingReads/timeoutMs/maxRows/limitsEnforced/writePolicy/baseOrigin/tokenPresent/reasonCode`；`baseOrigin` 只留 `protocol//host:port`，token 恒不出现 | 配置非法时 `configured=false` + `reasonCode`（`HealthProfileSourceErrorCode` 或 FHIR 配置问题码） |
| `GET /api/v1/patient-profile/transport` | FHIR 传输层计数：请求数/分页跳数/429/5xx/超时/重定向拒绝/体积超限/响应字节/最近错误码 | `transport-not-assembled` / `no-transport-samples` |
| `GET /api/v1/patient-profile/metrics` | 读路径近窗健康度（六类原因码计数） | `no-reads-yet` |
| `GET /api/v1/patient-profile/contract` | 契约信封（12 键/9 键与 `mappingMode`/`labelRegistryVersion`） | — |



## `/source` 与 `/transport` 值班处置

> 两个端点都只读、都只要 `patient_profile:read`；`MEDMUSE_PROFILE_ACCESS_LOG=on` 时每次访问写一行 `profile_access`
> （患者维度**不适用**：`patientRefHash` / `hashAlgorithm` / `asOf` 三个字段写显式 `not-applicable`，`source` 写 `endpoint:<path>`，
> 绝不伪造 patientRef；结果码仍复用既有 `OK` / `PERMISSION_DENIED` / `BAD_REQUEST` / `INTERNAL_ERROR`，不新增第五码）。
> 本节由 `scripts/ci/healthProfileRunbookPolicy.ts` 的 `OPS_ENDPOINT_TRIAGE_ITEMS` 双向棘轮守护：删节、缺项、私增项、重复项都失败。

1. **`/source` 先看 `kind` 与 `configured`**：`kind=memory` 是默认生产口径（内存演示源、零 IO）；`test-db-readonly` 才是测试库只读源；`fhir-gateway` 目前仍 `servingReads=false`（未装配）。`configured=false` 一定伴随 `reasonCode`，**先按下面的码表定位，不要先看 `baseOrigin`**。
2. **`/source` 的 reason 码表逐条对照**：

| `reasonCode` | 含义 | 谁看 | 做什么 |
| --- | --- | --- | --- |
| `null`（且 `configured=true`） | 配置齐全 | 值班 | 正常；继续看 `servingReads` 与 `limitsEnforced` |
| `TEST_DATABASE_URL_MISSING` | 直连只读源缺连接串 | 值班 + DBA | 按矩阵设 `TEST_DATABASE_URL`（库名只能是 `jl_s10_it`），改后重启 BFF |
| `FORBIDDEN_DATABASE` | 连接串指向 `jlmedaios` 或其它禁库 | 值班 | 改回 `jl_s10_it`；**禁止**为「让页面变绿」而绕过 fail-closed |
| `INVALID_CONNECTION_STRING` | 连接串非法或 `kind` 未登记 | 值班 + 后端 | 核对 `HEALTH_PROFILE_SOURCE` 拼写与连接串格式，改后重启 BFF |
| `base-url-missing` / `token-missing` | FHIR 网关两项未配齐 | 值班 | 两项必须**同时**合法才算配置齐全，缺一项即 `configured=false` |
| `base-url-scheme-not-https-or-loopback` | 基址不是 https，也不是 loopback 的 http | 值班 + 安全 | 改成 `https://…` 或 `http://127.0.0.1…`；禁止明文 http 出网 |
| `base-url-has-userinfo` / `base-url-has-query` / `base-url-has-fragment` / `base-url-has-double-slash` / `base-url-unparsable` | 基址形态非法 | 值班 + 安全 | 基址只允许 `协议//host:path`，不带凭据/查询/片段；改后重启 BFF |
| `token-too-short-min-16` | 令牌长度 < 16 | 值班 | 按轮换流程换新令牌（长度 ≥ 16），改后重启 BFF；**不要**把令牌贴进工单或群 |
| `SOURCE_NOT_CONFIGURED` | 装配期自检失败的等价结论 | 后端值班 | 按上面最贴近的一条处置；该码即「没装配、也没发请求」 |

3. **`/transport` 先分清三态**：`reason=transport-not-assembled`（未装配，`window=null`）属正常默认态，**不是故障**；`reason=no-transport-samples`（已装配但零请求）同样正常，等首个样本即可；只有 `available=true` 才有计数。三态都不允许被读成「0 次请求 = 一切正常」。
4. **`/transport` 有样本时看哪几个数**：先用 `requests`（真实请求数，含分页后续页）与 `hops`（后续页跳数）区分总量与翻页；异常集中看 `status429`（上游限流，核对 `Retry-After`）、`status5xx`（上游故障）、`timeouts`（超时，核对 `PROFILE_READ_TIMEOUT_MS`）、`redirectRejected`（3xx 被判错，查网关是否在重定向）、`bodyTooLarge`（越过 8MiB 上限）；`lastErrorCode` 与读失败原因码同源。
5. **禁止把 `baseOrigin` 或令牌状态发到外部群**：`baseOrigin` 只是排障用的 origin，`tokenPresent` 只是「有没有」布尔，两者都属内部运维信息，**不得**发到客户群、外部工单或截图里；令牌原文、长度、`Authorization` 头在任何场景都不得出现。

## 六类读失败原因码 · 处置动作表

> 「谁看」按值班分工写死，避免出现「都以为别人在看」。HTTP 与业务码逐字对齐代码（`classifyProfileReadFailure` + `READ_FAILURE_NOTES`）。

| 原因码 | HTTP / 业务码 | 谁看 | 看什么 | 做什么 |
| --- | --- | --- | --- | --- |
| `OK` | 200 / — | 值班（默认看板） | `/metrics` 的 `successRate`、`window.reads` | 正常；若 `successRate` 连续下滑，按下面失败码归类排查 |
| `TIMEOUT` | 503 / `SERVICE_NOT_READY` | 值班 + DBA | `/metrics.window.byReason.TIMEOUT` 计数、`read.rows` 与 `PROFILE_READ_TIMEOUT_MS` 比值 | 先确认是库慢还是上限过小：库慢找 DBA 看慢查询；确认上限过小时按「改开关」流程**上调超时并记录变更**，不改代码常量 |
| `CONNECTION` | 503 / `SERVICE_NOT_READY` | 值班 + 基础设施 | 数据库连通性、连接池是否打满、`pg_isready` | 恢复连通后复测一次读接口；连续 3 次仍失败按「服务未就绪」对外通告 |
| `QUERY` | 500 / `INTERNAL_ERROR` | 后端值班 | 服务端日志里的 SQL 片段与错误码（`PROFILE_READ_QUERY`）、库对象是否存在 | 只读源表 `health_profile_bundles` 不存在时属「上游尚无该表」应返回空包而非 500；真 500 说明 SQL/类型/权限问题，交后端修复，**不要在生产手改表** |
| `TRUNCATED` | 500 / `INTERNAL_ERROR` | 后端值班 + 业务方 | `/metrics.window.byReason.TRUNCATED`、前端 `profile-near-limit-banner` 是否已出现 | 属「结果过大」而非故障：缩小患者/时间范围重试，或按流程上调 `PROFILE_READ_MAX_ROWS`；**禁止**把该响应当完整画像使用（接口本身不返回任何快照） |
| `CLOSE` | 503 / `SERVICE_NOT_READY` | 后端值班 | 日志中的 `PROFILE_READ_CLOSE`、是否紧随 `TIMEOUT` 出现 | 关闭异常本身不致命（close 幂等）；关注是否成对出现（超时后释放失败），必要时重启 BFF 进程 |
| `SOURCE_CLOSED` | 503 / `SERVICE_NOT_READY` | 值班 | `byReason.SOURCE_CLOSED` 是否在超时后集中出现 | 数据源在超时/异常后已关闭，后续读取快速失败；确认上游恢复后需重启 BFF 重建数据源（缓存在进程内） |

补充口径：`400`（`patientRef` 非法）与 `401/403`（未认证/无 `patient_profile:read`）**不计入**读失败窗口，不污染 `successRate`。

## 客户可见语义（503 / 500）

| 状态 | 客户看到什么 | 前端表现 | 禁止 |
| --- | --- | --- | --- |
| `503` | 「服务未就绪」类语义（超时/连接/关闭） | 失败态面板：固定文案 + 可折叠的原始信息；健康度卡片显示「服务未就绪」 | 不得展示任何快照片段，不得显示 0% 成功率或「0 次读取」这类假数据 |
| `500` | 「内部错误」类语义（查询/超限） | `TRUNCATED` 显示「结果被截断（超出单次读取上限）…请缩小范围」且不渲染快照；其它 500 显示通用错误 | 不得把不完整数据当完整画像展示；不得重试轰炸（前端不做自动重试） |
| `200 + available=false` | 「尚无读取样本」 | 健康度卡片显示「尚无读取样本」，不显示任何百分比 | 不得把 `available=false` 渲染成 0/0 或 0% |

## 回滚步骤

1. **确认目标提交**：`git -C D:\jianlan-repos\JLAIharnessos log --oneline -n 5`，取上一个已知good提交（如本次 S30 之前的 `05cae6be`）。
2. **回滚路径（只允许 fast-forward / 追加提交语义，禁止 `--amend` / 强推改写远端历史）**：
   ```powershell
   # A. 本地分支追上远端（纯 fast-forward，不改写历史；日常同步用这条）
   git -C D:\jianlan-repos\JLAIharnessos merge --ff-only origin/consult-agent-m86
   # B. 撤销某个已推送的提交（追加反向提交，可审计，推荐的生产回滚）
   git -C D:\jianlan-repos\JLAIharnessos revert --no-edit <需要撤销的提交SHA>
   # C. 仅限本地且尚未推送时：把分支指针退回到旧提交（一旦已推送禁止使用，会与三端 SHA 核对冲突）
   git -C D:\jianlan-repos\JLAIharnessos reset --hard <旧提交SHA>
   ```
3. **验证**：`git rev-parse HEAD` 与三端 `git ls-remote origin/mirror refs/heads/consult-agent-m86` 逐字一致后，跑一次根 tsc + `bun run scripts/ci/gen-health-profile-contract-doc.ts --check` + `profile-a` 集成批次。
4. **开关回滚**（先于代码回滚，成本最低）：`MEDMUSE_FHIR_MAPPING` 置回 `off`、`MEDMUSE_PROFILE_ACCESS_LOG` 置回 `off`、`HEALTH_PROFILE_SOURCE` 置回 `memory`，重启 BFF。三者默认即为生产口径，回滚等于「不显式设置」。FHIR 网关（S32-C1 起传输层为真实 HTTP 实现，但仍**默认未装配**）回滚等于「不设置 `FHIR_GATEWAY_BASE_URL` / `FHIR_GATEWAY_TOKEN` 且不装配端口」，`kind` 仍为 `memory`，与切换前的行为逐字一致。
5. **不可回退项（改代码/改数据也无法撤回）**：
   - 已推送到 origin/mirror 的提交历史（只能 `revert` 追加，不得改写）；
   - 任何已在院内产生影响的对外通告（需人工二次通告更正）；
   - 若有人误对 `jlmedaios` 写入（本轮纪律为**零写入**，一旦发生属事故，按数据安全流程上报，不在本手册处置）；
   - `audit.*` 的写入（当前零写入，等 seq1647 备份授权；未授权前的任何写入都不可由本手册撤销）。

## 值班 5 分钟检查清单

1. `GET /api/v1/patient-profile/metrics`（带 `patient_profile:read` 令牌）→ 期望 200；`available=false` + `reason='no-reads-yet'` 属正常冷启动，**不是故障**。
2. 有样本时看 `window.successRate`、`window.reads`、`byReason` 六项：确认失败集中在哪一类，按上文处置表定位责任方。
3. `GET /api/v1/patient-profile/contract` → 期望 200，核对 `mappingMode` 是否为预期的 `off`/`enforce`、`labelRegistryVersion` 是否 `v1`。
4. 抽一次真实读取 `GET /api/v1/patient-profile/{patientRef}` → 成功时核对 `read.nearLimit`（true 表示接近上限，需关注 `rows/maxRows`）；失败时按 503/500 语义向业务方转述，不转述内部错误码细节。
5. 确认开关未被意外改动：`MEDMUSE_FHIR_MAPPING`、`MEDMUSE_PROFILE_ACCESS_LOG` 应均为 `off`；跑 `bun run scripts/ci/gen-health-profile-contract-doc.ts --check` 与 `bun test tests/unit/healthProfileRunbook.test.ts`，两者必须 PASS。
6. 再看一眼 `GET /api/v1/patient-profile/source` 与 `GET /api/v1/patient-profile/transport`：`kind` 是否仍为预期的 `memory`、`configured` 与 `reasonCode` 是否互斥成立、`/transport` 是否落在预期三态之一；处置动作按上文「`/source` 与 `/transport` 值班处置」节执行。


## 集成测试库前置检查（S39-C3）

> 集成批次的开跑前提。本机 5433 集群**开跑前可能处于停止态**（`postmaster.pid` 残留但进程未起），
> 此时批次失败属环境问题，不属代码问题 —— 先按本节确认就绪，再谈结果。

1. **`pg_isready` 判就绪**：`& 'C:\postgres\pgsql\bin\pg_isready.exe' -h 127.0.0.1 -p 5433 -U postgres -d jlmedaios` 必须回 `accepting connections`；回 `no response` 即停止态。
   **`-U` 必给**（r71 取证）：不带 `-U` 时 libpq 会回落 OS 用户名（本机 `lenovo`），PG 侧留一条 `致命错误: 角色 "lenovo" 不存在`，而 `pg_isready` **仍然**回 `accepting connections` 且 exit 0 —— 那个输出只证明 TCP 通，不证明身份可用；`psql` 连通性探测同理必须显式给账号。
2. **停止态先 `pg_ctl start -D C:\postgres\data2`**：`& 'C:\postgres\pgsql\bin\pg_ctl.exe' start -D C:\postgres\data2 -l C:\postgres\data2\startup.log -w`；`pg_ctl status` 报 `no server running` 才是权威（不看残留 pid 文件）。
3. **只对 `jl_s10_it` 跑集成**：`TEST_DATABASE_URL` 指向 `jl_s10_it`；院内主库 `jlmedaios` 零读写、不建表、不写 `audit.*`。
4. **环境阻塞不得写成通过**：库未就绪导致的 exit≠0 必须在简报里如实标注「未跑 / 环境阻塞」，不得记为通过、不得放宽断言迁就环境。

## 契约基线变更纪律（S41-C1）

> `docs/api/health-profile-contract.baseline.json` 是「已发布契约的冻结快照」，
> 由 `scripts/ci/healthProfileContractCompat.ts --write` **确定性渲染**（2 空格缩进、键按插入顺序、结尾换行）。
> `bun run scripts/ci/healthProfileContractCompat.ts --check` 是 CI 第 7 条硬门禁；手改基线一律视为破窗。

1. **只许加、不许破**：新增键 / 新增查询参数 / 扩枚举可以直接加；**删键、改键序、改类型、收窄枚举、改三态语义**一律被 `--check` 拒绝（退出码 1，并逐条打印 `path: 旧值 → 新值（规则 …）`）。
2. **基线变更只许随契约生成器同批提交**：先改代码/契约常量，再 `--write` 重生成基线，**同一笔提交**里带上「代码 + 基线 + 契约文档（`gen-health-profile-contract-doc.ts` 产物）」，不得单独提交基线、也不得手工编辑 JSON。
3. **`--write` 之后必须立刻 `--check`**：`--check` 通过分支会再做一次**字节级比对**（基线文本必须逐字等于渲染结果），任何「格式漂移/手工缩进/换行差异」都会失败 —— 这是防手改的第二道锁。
4. **真降级要走版本化**：确需删键/收窄枚举（例如下线某字段），必须先出 `baselineVersion` 升级与兼容窗口方案，再在同一批提交里同步基线版本号与契约文档，不允许「先删再补文档」。
5. **值班处置**：CI 报 `[contract-compat] FAIL 共 N 条不兼容变更` 时，按打印的 `path` 定位到具体 surface/键/枚举项；**不得**通过删基线键、放宽比对规则、加 `continue-on-error` 消红。若确认是「期望的破坏性变更」，按第 4 条走版本化，而不是改脚本规则。

## 契约产物随生成器同批纪律（S42-C1）

> `scripts/ci/healthProfileContractBaselineSync.ts` 是 CI 第 9 条硬门禁：它**只看提交图**，
> 不看当前工作树、也不看渲染是否漂移（那两条分别由第 2 条 `gen-health-profile-contract-doc.ts --check`
> 与第 7 条 `healthProfileContractCompat.ts --check` 负责）。本条堵的是「产物单独入库」的历史脱钩。
> 产物 = `docs/api/health-profile-contract.generated.md` + `docs/api/health-profile-contract.baseline.json`；
> 生成器集合 = 两个生成器入口 ∪ 其静态 import 解析出的契约导出源（`src/bff/agents/healthProfileContract.ts` 等）。

1. **判定口径**：本批内产物有变更 ⇒ 同批必须有生成器（或契约导出源）变更。同提交 = `same-commit`（最强）；
   跨提交但在同一 range 内 = `batch-pair`（PR 批次）；只有产物无生成器 = **exit 1**；只有生成器无产物 = PASS（带提示）；都无 = PASS（`skip 无产物变更`）。
2. **范围来源**：CI 传 `BASE_SHA`（PR 取 `github.event.pull_request.base.sha`，push 取 `github.event.before`），脚本按 `BASE_SHA..HEAD` 取提交；
   本地可用 `--range=A..B`（含 `A...B` 走 merge-base）或 `--staged`（把暂存区视作一笔待提交提交）。
3. **fail-closed**：范围缺失、非 git 仓库一律 **exit 1**（不得静默绿）；`git rev-list --no-merges` 跳合并提交，`diff-tree --root` 覆盖首提交。
4. **提交纪律**：改生成器 ⇒ 同一笔提交里带 `--write` 重生成的产物；改契约源 ⇒ 同批带产物重生成。**禁止**「先单独提交基线/文档，下一笔再提交生成器」。
5. **值班处置**：CI 报 `[baseline-sync] FAIL 产物变更与生成器脱钩（N 条）` 时，按打印的产物路径与 `sha12` 找到那一笔；
   处置方式是把生成器/契约源改动**与产物合成一笔**（`git reset --soft` 后重提，仅限未推送的本地提交），
   或按需补齐生成器改动后重跑 `--write`；**禁止**加 `continue-on-error`、改脚本规则或跳 step 消红。

## 敏感字面扫描纪律（S42-C3）

> `scripts/ci/healthProfilePiiScan.ts --check` 是 CI 第 10 条硬门禁：逐文件扫画像域代码，禁止六类字面进入
> 响应 / 日志 / 错误消息路径 —— ① `diagnostic`（OperationOutcome 原文直出）② `details.text`
> ③ `Authorization` ④ `` `Bearer ` ``（含尾随空格）⑤ `patientRef` 明文拼进 message ⑥ `token` 直出。
> 白名单只认三类：`type`（类型/字段/形参声明）、`outbound-header`（出站 FHIR 请求头构造）、`test`（测试断言与 mock）。

1. **白名单写法**：只在命中行行内注释 `// pii-scan-allow: [category] <reason>`；`reason` 必须 ≥8 字、不得为占位词
   （`ok`/`todo`/`later`/`allow`/`whitelist`/`-`），缺 reason 一律 `invalid-allow` = exit 1。
2. **双向棘轮**：脚本内 `ALLOW_BASELINE` 记录白名单总数与分类计数。**新增** allow 必须同步上调基线并给出理由；
   **删除** allow 必须同步下调基线。实际 ≠ 基线（上或下）都 exit 1 —— 白名单只许显式变动，不许漂移。
3. **编码包装不算直出**：经 `JSON.stringify` / `encodeURIComponent` 等编码处理的入参不判违规（见 `healthProfileSourcePort.ts` 的校验回显）；
   但**任何**把 `patientRef`/`token` 裸插值（`${patientRef}`）拼进 `throw`/`message:`/`reason:`/`detail:`/`console.*` 的写法都判违规。
4. **禁止替代手段**：不得用 `// eslint-disable`、字符串拼接、改变量名规避扫描；确有边界用法必须走第 1 条显式白名单 + 第 2 条基线。
5. **值班处置**：CI 报 `[pii-scan] FAIL N 个问题` 时，先看规则名（`patientRef-leak` / `diagnostic` / `authorization` / `bearer` / `details-text` / `token-leak`），
   改代码而不是改扫描；确认是误报则按第 1 条加带 reason 的白名单并同批上调基线（**同批**提交，不可分两笔）。

## 切换闸决策层纪律（S43-C1）

> `scripts/ci/healthProfileSwitchPlanCheck.ts --check` 是 CI 第 11 条硬门禁。它算的是「这一批证据够不够切」，
> 不碰网络、不碰库、不读环境变量：所有输入（含 `now` 与证据时刻）都显式传入，纯函数可复跑。

1. **六项逐项 reason 码**：`construct-fail-closed` / `read-only-dual-proof` / `read-limits-bounded` /
   `probe-loopback-only` / `error-classification-complete` / `rollback-one-line`，任一项缺证据即 `decision=block`，
   `blockingReason` 指向第一处缺口 —— 不得用一句「大致就绪」代替逐项结论。
2. **证据时效 24h**：`evidenceAt` 必须带时区；缺失、格式非法、晚于 `now`、或超过 24h 一律阻断（`证据必须当轮可复跑`）。
3. **上限对照既有常量**：`timeoutMs ≤ PROFILE_READ_TIMEOUT_MAX_MS(30000)`、`maxRows` 正整数、
   `maxBodyBytes ≤ FHIR_HTTP_MAX_BODY_BYTES(8MiB)`、`paginationHops ≤ FHIR_HTTP_MAX_PAGINATION_HOPS(3)`；
   超界**阻断**而不是回落默认（回落只存在于纯函数层的既有实现）。
4. **探针只认回环**：`loopbackProbeHosts` 必须非空且每个 host ∈ {`127.0.0.1`, `::1`}；出现任何公网 host 即
   `PROBE_NON_LOOPBACK` 阻断。错误分类必须覆盖 `FHIR_HTTP_STATUS_TO_CODE` 的全部状态键，且 `unclassifiedStatuses` 必须为空。
5. **值班处置**：`decision=block` 时按 `blockingReason` 分流（`EVIDENCE_MISSING` → 补跑对应证据；
   `EVIDENCE_STALE` → 当轮重跑演练；`LIMIT_*` → 改配置到允许区间；`PROBE_NON_LOOPBACK` → 查探针目标；
   `STATUS_UNCLASSIFIED` → 补映射表；`ROLLBACK_UNPROVEN` → 先演练回滚；`FHIR_*` → 修网关配置）。
   **不得**通过把证据写死为 true、放宽常量上限、或跳过该 step 消红。

## PHI 权限码收窄与端点鉴权一致性（S44-C3）

画像读路径（`patient_profile:read`）自 S44-C3 起**不接受 admin 角色直通**：`authz.decidePermission` 的判定顺序为
「显式码 → PHI 收窄（`PHI_EXPLICIT_ONLY_CODES`）→ admin → `report:*` 分组通配 → 拒绝」，`permissions` 含 `*` 视为**显式全授**。

1. **值班可知**：admin 账号访问 `/api/v1/patient-profile/*` 得 403 且 `basis=none`，属**预期**结果，不是故障；
   放行方式只有一种 —— 给该账号显式授予 `patient_profile:read`（或 `*`），**不得**改回「admin 角色恒通过」。
2. **单一判定点**：六个画像端点（`:patientRef` / `source` / `transport` / `metrics` / `contract` / S45 新增的 `authz-metrics`）全部走
   `requirePermissionCode(c, HEALTH_PROFILE_PERMISSIONS.READ)`；路由表本身不携带权限码字段，禁止在 handler 内内联角色判断。
3. **机检口径**：`tests/unit/healthProfileEndpointAuthz.test.ts` 断言 6 端点 × 4 身份（无令牌 401 / 缺码 403 / admin 缺码 403 / 持码 200）
   + 通配与相邻码 403 + 源码级同码计数 + S45-C2 观测闭环（400 之外的 403 归因计数可见）；`healthProfileRoute.test.ts` 守「非 PHI 码的 admin 直通不变」。
4. **不得**为了让演示账号恢复读权限而回退收窄，或把 `patient_profile:read` 加进 `ROLE_PERMISSIONS['admin']`（那就是换壳的角色直通）。

## PHI 权限面审计与判定可观测（S45-C1/C2）

> 收窄之后主攻击面从「谁能拿到 admin」变成「**哪个端点忘了挂码**」，因此本阶段把「PHI 码 → 端点」固化成
> 可断言数据（`docs/security/phi-permission-endpoints.md`），并让「403 为什么 403」在值班侧可见。
> 判定依据的完整口径修正见设计文档 §7.6。

1. **第 13 条 CI 硬门禁**：`bun run scripts/ci/healthProfilePhiAuthzAudit.ts --check` 扫源码切片，逐端点要求
   「恰好 1 处 `patient_profile:read` 门禁 + 0 处其他权限码」、零内联角色判定、映射表 ↔ 源码双向对齐、
   `WILDCARD_EXEMPT_CODES` 派生自 `PHI_EXPLICIT_ONLY_CODES`、角色映射零 PHI 码、判定语义 13 组全绿。任一不符 exit=1。
   反证口径：删掉某一端点的门禁行 → 打印**具体端点**并 exit 1；逐字还原后 exit 0 且文件哈希与改前一致。
2. **新增/删除 PHI 端点必须三处同改**：`PHI_EXPLICIT_ONLY_CODES`（若是新码）→ 路由挂 `requirePermissionCode` → 映射表加/删行。
   只改其中一两处会被第 13 条门禁拦下；**不得**用改表格列语义（写 0 处或加「豁免」列）的方式消红。
3. **观测端点**：`GET /api/v1/patient-profile/authz-metrics`（同一 PHI 码，只读，进程内，不持久化，不写 `audit.*`）。
   报文只含计数：`byBasis`（`explicit` / `wildcard` / `admin` / `report-group` / `none`）、
   `byDenyCause`（`unauthenticated` / `phi-admin-bypass-blocked` / `phi-wildcard-exempt` / `no-code`）、
   `byCode`（上限 24，溢出归 `other` 并累加 `overflowedCodes`）；无样本时 `available=false` + `window=null`（不编造假零）。
4. **值班读法**：`phi-admin-bypass-blocked` 上升 = admin 账号在无码状态下试图读画像（收窄按预期生效，属**治理信号**，
   不是故障；处置是补显式授权或收回账号）；`phi-wildcard-exempt` = 只有分组通配码的人被挡（分组码对 PHI 无效）；
   `wildcard` 档非零 = 有人持 `*` 在读 PHI（**待拍板残余风险**，见下条）。
5. **口径如实**：本窗只统计「走到权限码判定的请求」；带鉴权路由的 401 由 `requireAuth` 先短路，守卫不执行，故 401 不计入本窗。
   值班**不得**把本窗的 `decisions=0` 当作「没人访问过画像」的证据 —— 它只说明没人走到判定点。
6. **待拍板（不自行处置）**：`permissions: ['*']` 主体仍可读 PHI（观测侧归 `wildcard`），三种细化路线
   （维持现状 / 仅允许部分 admin 角色 / admin 需二次确认）与影响面见设计文档 §7.6.4。拍板前**不加白名单、
   不改签发策略、不放宽门禁**。

## 本地合成 FHIR 源（S46-C1/C2）

> 真实网关未拍板前，用它把「接入后必须具备的能力」跑通并留证。**它不是新数据源类型**：`kind` 如实报 `fhir-gateway`，
> 只把最后一跳 HTTP 换成进程内函数；`HEALTH_PROFILE_SOURCE` 默认仍是 `memory`，合成源**默认不装配**。

1. **装配位置**：`createFixtureHealthProfileSource({ definition })` → `{ port, descriptor, transport }`；
   演练/测试用 `_setHealthProfileSourceForTest(asReadSource(port, () => asOf))` 挂到路由。**不要**新增
   `HEALTH_PROFILE_SOURCE=fixture` 分支 —— `resolveHealthProfileSourcePort({ kind: 'fixture' })` 必须继续抛
   `INVALID_CONNECTION_STRING`（有一条用例专门守这个）。
2. **零网络是硬条件**：`FIXTURE_BASE_URL` 是 `127.0.0.1:9` 占位（从不连接），`transport.networkUsed` 恒 `false`、
   `calls()` 里的 URL 全部以该回环前缀开头；把 `globalThis.fetch` 换成抛错桩仍能读出条目。任一条不成立即视为实现走偏。
3. **fail-closed 口径**：空 `bundles` / `pageSize` 非正整数 / 非 `Bundle` 形状 → 构造期 `PROFILE_READ_QUERY`；
   **未登记的 `patientRef` 直接拒绝**（不返回空 Bundle）。值班看到「汇总额为 0」时先分清是「没数据」还是「没登记」。
4. **分页/错误边界各留一例真实驱动**：多个 next → `PROFILE_READ_QUERY` + `[PAGINATION_BUNDLE_MULTIPLE_NEXT]` 且证据桶恰 1 次；
   429 → `PROFILE_READ_CONNECTION`（`503 / SERVICE_NOT_READY`）并计入熔断；超时 → `503 / TIMEOUT`（与 429 可区分）。
5. **PHI**：错误消息只出现 `origin+path`（沿用 `sanitizeUrlForMessage`），不含 `patientRef`、`asOf`、令牌；
   经 HTTP 读出的报文序列化后不含姓名/证件/电话。合成包自带这些字段就是为了**反证**它们不会漏。
6. **第 14 项 smoke 断言表**：CI 里 `bun run scripts/ci/healthProfileInvariantSmoke.ts` 现在跑 14 项，第 14 项即本源的
   3 页全链路对拍（快照 ≡ memory golden、5/12 键不变、零出网、无 PHI）。改 step 名称时 `.github/workflows/ci.yml`、
   `scripts/ci/ciWorkflowPolicy.ts`、`tests/unit/authzBypassCiStep.test.ts` **三处同步**。

## 门禁流水线 `gate:all`（r66 / S47）

以前每轮巡检的 13 条门禁都是人手拼命令（r72 起已是 15 条）、人手抄结果，简报里的数字和门槛之间没有任何机器约束 —— r66 起改为一条可重放流水线，规则如下（违反即返工）：

1. **单一真相**：计划只从 `scripts/ci/ciWorkflowPolicy.ts` 的 `GATE_PIPELINE_STEPS` 生成（其中 15 条门禁又是 `GATE_STEPS.map(...)` 派生的）。**禁止**另写一份步骤清单；改门禁命令只改 `GATE_STEPS` 那一处。
2. **一条命令**：`bun run gate:all`（等价 `bun run scripts/ci/gateAll.ts`）。先用 `--dry-run` 看计划，确认 32 步顺序与阻塞标注。
3. **第 9 条区间自动注入**：编排器用 `git merge-base origin/<branch> HEAD`（兜底 `HEAD~1`）拼出 `--range=<base>..HEAD`。取不到区间时该步标 `blocked:context`，**整体结论必然非 PASS**（没跑过的门禁不算通过）—— 绝不许手填假区间。
4. **红即停**：任一条非 0 立即停（后续标 `fail-fast`），整体 exit=1，摘要 `ok=false`。`--keep-going` **只用于调试**，用了它的那次运行不得当作验收证据。
5. **阻塞显式**：`java-monolith-it` / `monolith-mvn-test`（无 JDK21）在计划里标 `blocked:env` 并写原因，摘要记 `status=blocked`、`exitCode=null`。它们不是红，但**也不计通过**，简报必须原样披露「未跑」。
   - **2026-12-25 纠偏**：`pg-integration` 原先也按 `blocked:env` 记，理由是「Smart App Control 拦 `plpgsql.dll`」。该理由**实测不成立**（PG 16.15 二进制完整、实例在 127.0.0.1:5433 监听、`check-test-db` 预检通过、anchor-b 批次实跑通过），误判源于探针查错路径（把不存在的 `C:\postgres\pgsql\data` 当数据目录）。现在它是**必跑步骤**：跑红即红，不再有「环境不可用」旁路。
6. **摘要落盘**：`reports/gate-runs/gate-all-<YYYYMMDD-HHmm>.json`（`gate-all/v1`），含每步 id/命令/exit/耗时/status、HEAD、branch、dirty、区间、totals。写盘前先过 `validateGateSummary` 自校验，不通过则 exit=2（不落盘）。
7. **简报只许引用摘要**：`--report=reports/patrol/patrol-*.md` 时，编排器把 `<!-- gate-summary:begin/end -->` 区块注入简报（标记外人类文字一字不动），最后一步 `report-sync` 跑 `gateSummaryReportCheck --check --latest`：区块与最新摘要不一致、区块外手抄数字、摘要为红却写「全 PASS」→ 全部 exit=1。**简报里任何门禁数字都必须来自该区块**。
8. **调试过滤**：`--only=` / `--skip=` 会把其余步骤标 `filteredOut`（摘要 `partial=true`）。注意：过滤掉被依赖的步骤（如 `gate-2`、`typecheck-root`）会被计划校验判 `PLAN_DEP_SKIPPED` 并拒绝执行 —— 这是有意的，防止「只跑一条就宣布全绿」。
9. **反证常驻**：`tests/unit/gateAll.test.ts` 36 例覆盖四类反证（计划顺序/完整性/阻塞语义、摘要伪造字段、红步骤 fail-fast、简报与摘要不一致）。改这块逻辑先看它。

### 单测状态隔离：两个「同代码同文件、只在编排器下红」的真因（r66 附带修复）

`gate:all` 头三次实跑都以 `unit-full` 红收场（第 1、2 次 50 例，第 3 次 51 例），同一批文件单独跑却全绿。两个独立真因，都不是本轮代码引入：

**真因一（主因）：`bun` 自动载入 `.env`，单测连到了真库。** `gate:all` 由 `bun` 启动，`.env` 里的 `DATABASE_URL` 进入编排器进程并被每个步骤继承；`getAuditStore()` 见 `DATABASE_URL` 即选 `PgAuditStore`（`auditEventStore.ts:310`），于是单测读到真实库里的历史审计行（实测 `total=3603`），`GET 请求不记录 → total=0`、`verify-chain 全绿` 这类断言必然红。用 `node scripts/ci/run-unit-tests.mjs` 直接跑（不经 bun、不载 `.env`）则全绿 —— 这是「只在编排器下红」的唯一解释。
处理：`tests/support/testEnv.ts`（bunfig `[test].preload`）在非 `TEST_REAL=1` 时显式 `AUDIT_STORE=memory`（`auditEventStore.ts:308` 认定的显式降级唯一入口）并摘掉 `DATABASE_URL`，单测不可能连真库、也不会写坏真实数据。

**r67 只读实测更正：这条泄漏不止「连上并读」，它真的写了 809 行。** 2026-12-15 取证（`psql -d postgres://postgres@127.0.0.1:5433/jlmedaios`，会话级 `PGOPTIONS='-c default_transaction_read_only=on'`，仅 `select`）：

- `audit."events"` 今日插入区间为 `seq 2895–3703`，**809 行**；旁证口径：`count(*)` 与 `max(seq)` 自洽、且与 `reports/audit/chain-baseline.json` 逐项比对一致（**不再用 `pg_stat_user_tables.n_tup_ins` 作零写证据** —— 统计视图会被重置/清零，r78 实测已归 0，见下条更正）；
- 构成为：3 次 `gate:all` 的 `unit-full` 各 234 行（149 行今日时间 + 85 行回填 11-01…11-09 的 cpoe 夹具 `D10/D11/D20/D21`）、1 次本地复刻实验 97 行、前序滞留 7 行；
- 四张业务表（`clinical.patients=80`、`clinical.appointments=0`、`clinical.orders=20`、`iam.users=22`）与 `audit.audit_logs`（10 行，`max=2026-10-17`）三个时点**零变化** → 风险面是「污染审计流水」而非「改坏业务账」；
- 写入在 `tests/support/testEnv.ts` 的 preload 隔离落盘（21:41:44）之后**归零**：其后 21:49–22:13 的 `gate:all`（含全量 `unit-full`）与全量复刻实验新增 0 行（`max_seq` 停在 3703）。

**因此本小节的定性要修正**：`delete DATABASE_URL` 只挡住「连真库」，挡不住「已经连上之后的写」；而且 15 条门禁脚本（`bun run scripts/ci/*.ts`）不走 `[test].preload`，仍会载入 `.env`。这条路径的彻底解法是**门禁级前置断言**（生效 `DATABASE_URL` 命中院内主库即整条流水线 `fail`，非 `blocked`、非 warn），而不是再改一行 preload —— 该步（`env-isolation-guard`）r68 起已作为第 14 条门禁落地（`bun run scripts/ci/envIsolationGuard.ts`）；r72 又补第 15 条（PG 客户端身份前置断言），见 `docs/ops/env-unblock-runbook.md` §4。

**真因二（并发项）：同一个逻辑存储目录两套解析。** 写侧（`wormAuto.ts` 的 `_auto.json` / `_history.json` / `_index.json`）在非 `FileWormStore` 后端下兜底成字面量 `logs/worm-store`，绕过了 `WORM_STORE_DIR`；读侧（`getWormBackendInfo`、`wormStoreFactory`）走 `WORM_STORE_DIR` → 「写 A 目录、读/清理 B 目录」，`_history.json` 与数百个 `_key-ops-*.jsonl` 越积越多。
处理：`wormStore.ts` 导出唯一入口 `resolveDefaultWormStoreDir()`（`WORM_STORE_DIR` 优先，未设才落 `logs/worm-store`），`wormAuto.ts` 三处兜底与 `getWormBackendInfo` 全部改走它；`testEnv.ts` 再把 `WORM_STORE_DIR` / `AUDIT_FALLBACK_DIR` 指到本进程私有临时目录（`jl-test-worm-*` / `jl-test-audit-*`），进程结束 best-effort 清理。

两条都**不放宽 testTimeout、不删用例、不改断言、不动生产缺省**。反证常驻：`tests/unit/wormStoreDirSingleSource.test.ts` 3 例（env 生效 / 自动调度配置落盘跟随 env / 未设 env 回落仓库缺省）。

**复现口径（下轮照此验证）**：用 `bun` 启动（而非 `node`）跑 `scripts/ci/run-unit-tests.mjs` 才是 gate:all 的真实条件；只用 `node` 直跑会掩盖 `.env` 泄漏。跑前跑后各取一次只读读数（`psql -d postgres://postgres@127.0.0.1:5433/jlmedaios -A -t -c "select count(*), max(seq), max(occurred_at) from audit.events"`，务必带只读开关），**三个值逐项相同才算“没写”**；只看断言全绿不能证明没写库。

**零写证据的正确判据（r78 / S59-C4 更正）**：只认 **`rowCount` + `max(seq)` + `max(occurred_at)`（必要时再加当日 `occurred_at` 计数的 0 行）+ 与 `reports/audit/chain-baseline.json` 逐项比对**。
`pg_stat_user_tables.n_tup_ins` **不能当长期零写证据**：它是自上次统计重置以来（或自统计代开始以来）的累计增量，库重启/统计重置后会归 0，于是“0 = 从未写过”是假命题（r78 实测 `n_tup_ins` 已从 810 变成 0，而 `audit.events` 仍是 3703 行）。看门狗的 `max_seq` 判据与本范式同源。

## 传输层失败分类：双轴口径（r80 / S61-C2）

> 起因：r79 实测 `c-breaker-state` 的三次真实失败在 `/transport.evidenceBuckets.codes` 里只呈现 `{processing:3}`，
> 而三次其实是**连接失败** —— 值班看监控读不出病因。根因是 `processing` 是**上游错误体自己声称的码**，
> 分桶原先只记上游这一条轴。

1. **分桶里现在有两条并列的轴，形状不变**（仍是 `{codes,keyCount,otherCount}`，键数上限 32、溢出并入 `OTHER`）：
   - **上游声称轴**（`recordFhirTransportOperationOutcome`）：上游 `OperationOutcome.issue[].code` 原样记；未登记码并入 `OTHER`，原文绝不入库。
   - **本地分类轴**（`FHIR_TRANSPORT_FAILURE_TO_ISSUE_CODE`，显式映射表）：

| 本地失败类 | 触发点 | 映射成（FHIR issue-type 白名单内） |
| --- | --- | --- |
| `timeout` | 读超时（`PROFILE_READ_TIMEOUT_MS`） | `timeout` |
| `connection` | 连接失败/中断（含 500/502/503/504 判成 `PROFILE_READ_CONNECTION`） | `transient` |
| `redirect-rejected` | 3xx（不跟随，主动抛错） | `exception` |
| `body-too-large` | 响应体越过 `FHIR_HTTP_MAX_BODY_BYTES` | `too-long` |
| `rate-limited` | HTTP 429 | `throttled` |
| `server-error` | HTTP 5xx | `transient` |

2. **两条轴互不覆盖**：上游回 `processing` 时，本地分类码另记一条，于是同一批失败会同时出现
   `{processing:3, transient:3}` —— 前者是「上游怎么说的」，后者是「本地实测是哪一类」。**禁止**把任一条轴合并进另一条（合并即回到 r79 的盲区）。
3. **病因四处可辨，值班按这个顺序看**：
   1. `/transport.window.lastErrorCode`（权威错误码，`FHIR_HTTP_STATUS_TO_CODE` 唯一决定，如 `PROFILE_READ_CONNECTION`）；
   2. `/transport.window` 的计数器（`status429` / `status5xx` / `timeouts` / `redirectRejected` / `bodyTooLarge` / `hops`）；
   3. `/transport.evidenceBuckets.codes` 的**本地分类轴**键（上表右列）；
   4. `/metrics.window.byReason` 的六类原因码（读路径统计，与服务端错误响应里的 `reasonTag` 同源）。
4. **`lastOperationOutcomeCode` 语义不变**：它恒为**最近一次失败响应里上游声称的码**，不是本地判定；把它当病因读是误读，病因见上条 3。
5. **口径缺口（如实声明，不粉饰）**：`/transport` 响应形状被契约冻结（`docs/api/health-profile-contract.generated.md` 366 行 + 前 177 行 SHA256）硬约束，
   本轮**不新增第 10 键**、不改契约 §14 措辞，只在既有分桶内加语义码。若要在响应里单列一个 `reasonTag` 字段，
   须把契约冻结常量与生成文档同批升级（属契约版本变更，需单独拍板）。

## 画像时间字段的时区策略（r80 / S61-C3）

> 起因：r79 的随访断言是 `2024-03-12T09:00:00Z`，而 mock 给的是不带时区的本地串 `2024-03-12T09:00:00`。
> 若静默按 UTC 或按 +08 解释，临床上就是**随访时间差 8 小时**。策略必须显式写死，不靠默认。

1. **三条规则**（代码里 `PROFILE_DATETIME_POLICY`，单测逐条锁定）：
   - `YYYY-MM-DD`（FHIR `date`）→ **保留原样**（日期无时刻语义，不受时区影响）；
   - 带偏移（`+08:00` / `-05:00`）或 `Z` 的 datetime → **保留原样**（偏移本身是数据的一部分，**不折算成 UTC**，否则调用方拿到的偏移信息就丢了）；
   - **不带时区的 datetime** → **拒绝**：字段置 `null` + `missing` 追一条 `INVALID_FIELD`（`detail = datetime-without-timezone:<字段>`），并把该维降为 `partial`。
2. **为什么是拒绝而不是补一个默认时区**：补 UTC 或补 +08 都是**编数据**，且两种补法互相矛盾（差 8 小时）。拒绝是唯一能保证「不静默错」的做法；缺值要显式可见，由上游把时区补上再读。
3. **覆盖面**：`diagnoses.onsetDate`（`onsetDateTime`/`recordedDate`）、`medications.authoredOn`（`effectiveDateTime`/`authoredOn`）、`labs.effectiveAt`（`effectiveDateTime`/`issued`）、`followups.plannedAt`（Encounter `period.start`/`period.end`、Appointment `start`/`requestedPeriod[0].start`）四处全部走同一入口 `readDateField()`，不存在“某处漏网按默认解释”。
4. **两种坏值分开记**：缺时区 → `datetime-without-timezone:<字段>`；根本不合法（如 `not-a-time`）→ `datetime-unparsable:<字段>`。值班一眼可分「源端没带时区」与「源端给了垃圾」。
5. **与 `mapping=enforce` 的一致性**：被拒的时间串在 enforce 下仍报 `effective-at-invalid`（**不是** `effective-at-missing` —— 那是「源端没给」），因为拒绝值已在 `buildHealthProfile()` 落过 `datetime-*` 明细，enforce 据此还原 `invalid` 语义。
6. **值域红线**：策略只做「接不接受 + 怎么记缺失」，**不改写展示值**（不接受就置 null），不写库、不猜时区、不动 `asOf` 口径。

## 传输层六计数器逐个真触发（r80 / S61-C1）

> 起因：r79 的 `/transport` 六计数器只有「存在性」没有「会响」的证据（`c-transport` 全窗口只涨 `requests`）。
> 本节的可分辨/不可分辨结论全部来自 `reports/ci/profile-transport-runtime-limit-r80.json` 的独立探针读数
> （Bun 1.2.0 本机实测），**不是推断**。

1. **逐例实测（执行器 `scripts/ci/profileTransportCountersE2E.ts`，每例独立真实 BFF 子进程 + loopback mock）**：

| 场景 | 期望增量 | 实测 | 客户端 / 错误码 | 桶码 |
| --- | --- | --- | --- | --- |
| `c-429` | `requests+1`、`status429+1` | 命中，邻项全 0 | 503 / `PROFILE_READ_CONNECTION` | `throttled` |
| `c-redirect`（302 + Location） | `requests+1`、`redirectRejected+1`、mock 只收 1 次 | 命中（**改 `redirect:'manual'` 前此计数器从未涨过**） | 500 / `PROFILE_READ_QUERY` | `exception` |
| `c-body-large`（超 8MiB） | `requests+1`、`bodyTooLarge+1` | 命中 | 500 / `PROFILE_READ_LIMIT_EXCEEDED` | `too-long` |
| `c-pagination`（`next` 撞 3 跳上限） | `requests+4`、`hops+3` | 命中（`requests = hops + 1`） | 500 / 端口层 `LIMIT_EXCEEDED` | 无（不经传输失败记账） |
| `c-timeout`（`PROFILE_READ_TIMEOUT_MS` 调小） | `requests+1`、`timeouts+1` | 命中 | 503 / `PROFILE_READ_TIMEOUT` | `timeout` |
| `c-mid-close-partial`（声明长度 + 半包 + **abrupt destroy**） | `requests+1`、`timeouts=0` | 命中：连接类 | 503 / `PROFILE_READ_CONNECTION` | `transient` |
| `c-mid-close`（响应头后**零字节**即断） | `requests+1`、`timeouts=0`、连接类 | **未命中（如实记红）**：实测 `timeouts+1`、503 / `PROFILE_READ_TIMEOUT` | 503 / `PROFILE_READ_TIMEOUT` | `timeout` |

   执行器实跑读数 `total=7 passed=6 failed=1`，唯一红例即上表最后一行 —— 它是**运行态限制**（见本节第 3 条），不是判据放宽：期望一律未改，`failureDetails` 单列未通过断言。

2. **两处真修正（据实测红改的源码，不是改判据）**：
   - `healthProfileFhirTransport.ts` 的 `redirect:'error'` → **`redirect:'manual'`**：Bun 对 `redirect:'error'` 的 3xx 直接 reject（探针实测 `UnexpectedRedirect`），请求到不了 3xx 判错分支，于是 `redirectRejected` 从未真涨过、且被上层记成 connection；改 manual 后 3xx 以响应形式回到判错分支、确定性 +1，且仍然**不跟随**（mock 只收到 1 次请求）。
   - **截断守卫**：声明了 `content-length` 却实收不足 → 判 `PROFILE_READ_CONNECTION` 并记账。属纵深防御（对忠实上报长度的运行时/网关有效）。
3. **一类不可分辨的断链（如实登记，不粉饰）**：**响应头已到、body 一个字节都没发就断**。
   探针实测：`fetch` 既不 resolve 也不 reject（挂到读超时 AbortController）；换 `node:http` 同样挂住（`req.setTimeout` 能触发，但 `req.destroy()` 之后 `error` 事件始终不来）。
   结论：这是 **Bun 运行时 HTTP 栈**的形态限制，**换传输实现也分辨不出**；在不新增「body 空闲上限」这类新阈值的前提下，这类断链只能落 `timeouts + PROFILE_READ_TIMEOUT`（值班看到的是「慢」，不是「断」）。
   值班判别建议：若某上游「平时 50ms、最近总是恰好卡在超时上限整点返回、且 `requests` 与成功数同时掉」，优先怀疑对端断链而非慢查询，直接查对端连接数与 LB 空闲超时。
4. **另一类静默错：`res.end()` 提前收尾的半包**。Bun 会把 `content-length` **归一化成实收字节**并当完整响应交出（探针实测声明 100、实收 50 却被读成"读完"），传输层拿不到信号，只能由下游 JSON 解析失败暴露为 `QUERY`。因此**永远不能把「HTTP 200 + 有 body」当成「快照完整」**，要看 `completeness` 与 `missing`。
5. **待拍板（不代拍）**：是否为读路径新增「响应头到达后 body 空闲上限」看门狗（新阈值）以把「零字节断链」从 TIMEOUT 分辨为 CONNECTION。采纳则 `c-mid-close` 可由红转绿；不采纳则长期按上条 3 的口径登记。