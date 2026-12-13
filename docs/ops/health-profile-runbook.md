# 健康画像域 · 运维手册（runbook）

> 适用范围：`GET /api/v1/patient-profile/{patientRef}`、`/api/v1/patient-profile/contract`、`/api/v1/patient-profile/metrics` 三个端点，以及其只读数据源（`healthProfileSource.ts`）与读路径可观测（`profileReadMetrics.ts`）。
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
| `MEDMUSE_PROFILE_ACCESS_LOG` | `off` | 逐字 `on`（大小写不敏感）才开启；其余取值一律 `off` | `on` 时每次访问向进程日志写一行 `profile_access` JSON（患者引用只以 `sha256:` 哈希出现，不含原文/姓名/证件号/电话/生日）；**不写 `audit.*`** |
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

## 运维只读端点（S34）

> 以下端点均要求 `patient_profile:read`，全部只读；不可用时 `available=false` + 稳定原因码 + `window=null`，**绝不补零**。

| 端点 | 说明 | 不可用原因码 |
| --- | --- | --- |
| `GET /api/v1/patient-profile/source` | 当前数据源 descriptor：`kind/transport/authMode/configured/servingReads/timeoutMs/maxRows/limitsEnforced/writePolicy/baseOrigin/tokenPresent/reasonCode`；`baseOrigin` 只留 `protocol//host:port`，token 恒不出现 | 配置非法时 `configured=false` + `reasonCode`（`HealthProfileSourceErrorCode` 或 FHIR 配置问题码） |
| `GET /api/v1/patient-profile/transport` | FHIR 传输层计数：请求数/分页跳数/429/5xx/超时/重定向拒绝/体积超限/响应字节/最近错误码 | `transport-not-assembled` / `no-transport-samples` |
| `GET /api/v1/patient-profile/metrics` | 读路径近窗健康度（六类原因码计数） | `no-reads-yet` |
| `GET /api/v1/patient-profile/contract` | 契约信封（12 键/9 键与 `mappingMode`/`labelRegistryVersion`） | — |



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
