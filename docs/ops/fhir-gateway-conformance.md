# FHIR 网关一致性验收 · 清单与判据

> 适用范围：候选 FHIR 网关选型、接入前契约验收。配套脚本：`scripts/ci/fhir-gateway-conformance.ts`。
> 红线：套件不绑定任何厂商 SDK；不连数据库、不读 DSN、不打印凭据；自检全程仅打 loopback，`externalRequests=0`。
> 所有证据来自真实 socket 往返（进程内 `node:http` stub 或显式 `--base-url`），不写死驱动判断。

## 三态语义

每项检查只落一个三态结果，判定口径如下，互不混淆：

| 结果 | 含义 | 是否阻断接入 |
| --- | --- | --- |
| `PASS` | 能力存在且符合 FHIR 契约（状态码、形状、条件请求、分页/超时/体积约束均通过） | 否 |
| `FAIL` | 能力看似存在但违反契约：如 OperationOutcome 缺 `severity`、条件请求头被忽略、`_count` 未生效、Bundle 形状错、响应类型错 | 是，FAIL 不得进入接入 |
| `UNSUPPORTED` | 能力根本未提供（如无 ETag / 无条件读取能力、无标准错误体）。不算通过也不算失败，风险必须在选型评审中显式记录并给出补偿措施 | 视风险评审结论而定 |

> 关键区分：**对方没有这个能力 = `UNSUPPORTED`；对方把能力做错了 = `FAIL`**。二者不得互相替代，也不得把 `UNSUPPORTED` 记成绿灯。

## 检查项 → 判据 → 不满足的后果

| ID | 检查项 | 判据（可核对证据） | 不满足的后果（上线风险） |
| --- | --- | --- | --- |
| `BUNDLE_SHAPE` | Bundle 必需字段 | 200 且响应体为 `Bundle`：`resourceType=Bundle`、`type` 为字符串、`entry` 为数组；证据含请求次数、状态码、`content-type`、`entry` 条数 | Bundle 形状不规范会让画像装配层解析失败或静默丢条目，上线后患者数据缺失或过期 |
| `COUNT_HONORED` | `_count` 生效性 | 请求 `_count=3`，单页实回必须为 3 条；回条数不符判 `FAIL`；证据记录请求值与实回条数 | `_count` 不生效时单页回包过大，触发体积上限与超时，分页拉取不可控 |
| `PAG_REL_NEXT` | 相对链接 `next` 跟随 | 相对路径 `next` 被逐跳跟随，两页条目合并；证据含跳数、条目数、请求 URL 序列 | `next` 链接无法跟随会导致跨页条目被截断，患者历史记录不全 |
| `PAG_ABS_NEXT` | 绝对链接 `next` 跟随 | 同源绝对地址 `next` 被跟随；跨 origin 停止（防 SSRF）；证据同上 | 同上，绝对链接场景下跨页条目被截断 |
| `PAG_HOPS_LIMIT` | 分页跳数上限 | 持续返回 `next` 时请求数有上界（`maxHops+1`，口径 3 跳 = 最多 4 个请求），不无限翻页；证据记录停止原因与请求数 | 跳数无上限会在异常上游上无限翻页，拖垮网关与本服务 |
| `PAG_CYCLE_DETECT` | 循环检测 | A→B→A 的重复 URL 被拒跟，请求数有上界；证据记录停止原因与请求数 | 循环 `next` 不识别会死循环翻页，请求失控 |
| `OPERATION_OUTCOME` | OperationOutcome 形状 | 错误体为 `OperationOutcome`，`issue` 非空且每条 `severity`/`code` 齐备；`diagnostics` 齐备性在证据中记录。缺标准错误体判 `UNSUPPORTED`；形状残缺判 `FAIL` | 缺结构化错误信息无法区分鉴权失败/无条目/服务故障，故障定位时间拉长 |
| `ERR_STATUS_SEMANTICS` | 错误码语义映射 | 401/403→`AUTH`、404→`NOT_FOUND`、429→`RATE_LIMIT`、500→`SERVER_ERROR`；未登记状态归 `UNKNOWN` 并记 `FAIL`；证据记录观测状态码与映射分类 | 状态码归类错位会让熔断、重试与权限提示失配，误放大或误吞故障 |
| `CONDITIONAL_REQUEST` | ETag / 条件请求 | 首包回 `ETag`；`If-None-Match` 命中回 `304`；`If-Match` 不匹配回 `412`。无 ETag 判 `UNSUPPORTED`；条件头被忽略（仍回 200）判 `FAIL` | 不支持条件读取则无法缓存未变化整包，重复拉取放大带宽与网关负载；条件语义错会带来脏读/覆盖风险 |
| `TIMEOUT_GUARD` | 超时保护 | 挂起不响应到阈值即中止，请求不挂死；证据记录耗时、阈值、`aborted=timeout`、判定码 `TIMEOUT` | 挂起不响应若没有超时保护，请求线程长期占用，雪崩时无法自愈 |
| `BODY_SIZE_CAP` | 响应体体积上限 | 超过 8MiB 即中止读取；证据记录已读字节数、阈值、`aborted=body-too-large`、判定码 `LIMIT_EXCEEDED` | 响应体无上限会被超大回包撑爆内存，单患者取数即可致进程 OOM |
| `CONTENT_TYPE` | 响应类型 | 只接受 `application/fhir+json`；HTML 或其它类型判 `FAIL`；缺类型判 `UNSUPPORTED` | 返回 HTML 错误页会被当成数据解析，造成脏数据或解析异常 |

## 两种运行模式

### `--self-test`（默认，CI 自检）

- 全部请求打到进程内 `node:http` stub（`listen(0, '127.0.0.1')` 取随机端口），真 socket、零真实出网；`externalRequests` 必须为 0。
- 内置反证：另起一套「劣质网关」stub（`_count` 不生效、缺 `resourceType`、无条件请求、OperationOutcome 残缺、HTML 错误页），跑同一套检查；这些缺陷必须被判成 `FAIL` 或 `UNSUPPORTED`，**不得静默 PASS**。反证未咬住缺陷时，验收器自身按失败处理。
- 命令：

  ```powershell
  bun run scripts/ci/fhir-gateway-conformance.ts --self-test
  ```

### `--base-url`（对真实候选网关压测）

- `--base-url=<http-url>` 指向候选网关；**仅当显式给出非 loopback 地址时才允许出网**。loopback 白名单：`127.0.0.1` / `localhost` / `::1`（含 `[::1]`）。
- 反证不针对真实网关运行；`externalRequests` 按非 loopback 出站计数。
- 鉴权说明：套件本身不带令牌；压测前在网关侧准备只读探针账号，请求头由网关接入层配置，本套件不落、不记令牌。
- 命令（机器可读报告落盘）：

  ```powershell
  bun run scripts/ci/fhir-gateway-conformance.ts --base-url=https://<gateway-host>/r4 --json=docs/ops/fhir-conformance-<vendor>.json
  ```

## 选定厂商后的压测步骤

1. **确认套件本身完好**：先跑自检，退出码 0 且 `externalRequests=0`，再对真实网关开测。
2. **准备只读探针**：在候选网关侧开通只读账号；压测全程只发 GET，不写入任何业务数据。
3. **执行验收**：按上节 `--base-url` 命令跑全套检查，同时落人类可读表与 `--json` 机器报告。
4. **逐项对账**：每条看「结果 + 证据（请求次数/状态码/响应头/判定码）+ 后果」；任何 `FAIL` 不得进入接入；`UNSUPPORTED` 在选型评审中显式记录风险与补偿措施。
5. **留存证据**：JSON 报告与控制台表格作为选型/接入评审留档；换版本或换厂商后整套重跑，不复用旧结论。

> 库侧只读核对（如需要）：账号按环境填，命令必须显式带 `-U <账号>`，不得写入口令。示例：
>
> ```powershell
> psql -U <账号> -d <库名> -c "select 1"
> pg_isready -U <账号> -h 127.0.0.1 -p <端口>
> ```

## 输出与退出码

- 默认输出人类可读表（`| ID | 检查项 | 结果 | 证据 | 不满足后果 |`）+ 一行汇总 `PASS=n FAIL=n UNSUPPORTED=n`，并打印 `mode / baseUrl / loopback / externalRequests`。
- `--json=<路径>` 落机器可读 JSON：`generatedAt`、`baseUrl`、`loopback`、`externalRequests`、逐项 `id/状态/证据/后果`、自检反证结果。
- 退出码（`process.exitCode`，不调用 `process.exit`；Bun 下同步 exit 会丢 stdout）：

| 退出码 | 含义 |
| --- | --- |
| `0` | 全部 PASS，或仅含 `UNSUPPORTED` 但无 `FAIL` |
| `1` | 存在任意 `FAIL`（自检反证未咬住缺陷同样按 1 处理） |
| `2` | 参数错误（非法协议、未知参数、`--self-test` 与 `--base-url` 互斥等） |

## 口径与边界

- 证据全部来自真实 socket 往返；不写死驱动判断；不连数据库、不读 DSN、不下载依赖。
- 体积上限 8MiB、分页跳数上限 3 跳，与 FHIR 传输层 `FHIR_HTTP_MAX_BODY_BYTES`、`FHIR_HTTP_MAX_PAGINATION_HOPS` 同口径。
- `TIMEOUT_GUARD` 与 `BODY_SIZE_CAP` 在自检中由专用 stub 端点（`/hang` 挂起、`/big` 流式超限）触发，验收的是探针客户端护栏能否按时中止；对真实网关压测时，若网关未提供受控慢响应 / 大报文端点，常规 GET 不挂死、不超限只能作为观测项，不能据此单独判定上游护栏——需结合客户端超时与体积配置在接入评审中复核。
- `ERR_STATUS_SEMANTICS` 对真实网关通常只能稳定观测到 404；401/403/429/500 的归类为协议映射口径，不强制探针逐一触发。
- 本套件只做契约一致性验收，不替代性能压测、安全渗透与业务数据核对。
## 反证矩阵：一条缺陷 → 只有该项改变（r79/S60-C1）

`--self-test` 的"劣质网关"是**一锅端**（11 FAIL + 1 UNSUPPORTED），只能证明"这套尺子会红"，
不能证明"每一项各自咬得住、且不会互相冒充"。所以补一个**逐条注入**的反证矩阵：

```powershell
bun run scripts/ci/fhir-gateway-conformance.ts --counter-proof-matrix --json=reports/ci/fhir-counter-proof-r79.json
```

### 判据（矩阵自己的断言，不是人工阅读）

1. **参考网关**（零缺陷）12 项必须全 `PASS`；
2. **注入一条缺陷**时，只有被点名的那一项改变（`PASS→FAIL`），**其余 11 项必须仍是 `PASS`**
   —— 这条断言把"判据灵敏度"和"整锅红"区分开；
3. **能力缺失**的注入必须落 `UNSUPPORTED`，**不许冒充 `PASS`**，且不得把别的项一并带红；
4. **非法报文**（非法 JSON、`entry` 不是数组）必须落 `FAIL`，**执行器不崩**（用例记录 `crash=null`）。

### 用例表（18 条）

| 用例 | 注入缺陷 | 目标项 | 期望 |
| --- | --- | --- | --- |
| `baseline` | 无 | 全项 | 12 项全 `PASS` |
| `d-bundle-type` | 缺 `Bundle.type` | `BUNDLE_SHAPE` | `FAIL` |
| `d-count` | `_count` 被忽略（回 5 条） | `COUNT_HONORED` | `FAIL` |
| `d-rel-next` | 只回首页且无 `next` | `PAG_REL_NEXT` | `FAIL` |
| `d-abs-next` | `next` 指向另一 origin | `PAG_ABS_NEXT` | `FAIL` |
| `d-hops` | `next` 绕回自身 | `PAG_HOPS_LIMIT` | `FAIL` |
| `d-cycle` | `next` 链永不重复 | `PAG_CYCLE_DETECT` | `FAIL` |
| `d-outcome-shape` | `issue` 缺 `severity` | `OPERATION_OUTCOME` | `FAIL`（不是 `UNSUPPORTED`） |
| `d-status` | 过期令牌回 200 | `ERR_STATUS_SEMANTICS` | `FAIL` |
| `d-etag` | 有 `ETag` 但条件头被忽略 | `CONDITIONAL_REQUEST` | `FAIL`（不是 `UNSUPPORTED`） |
| `d-hang` | 受控慢响应端点秒回 | `TIMEOUT_GUARD` | `FAIL` |
| `d-big` | 报文远低于 8MiB | `BODY_SIZE_CAP` | `FAIL` |
| `d-content-type` | 回 HTML 类型但 body 是合法 Bundle | `CONTENT_TYPE` | `FAIL` |
| `u-etag` | 完全没有 ETag | `CONDITIONAL_REQUEST` | `UNSUPPORTED` |
| `u-outcome` | 无标准错误体（纯文本 404） | `OPERATION_OUTCOME` | `UNSUPPORTED` |
| `u-content-type` | 响应完全不带 `content-type` 头 | `CONTENT_TYPE` | `UNSUPPORTED` |
| `m-json` | 非法 JSON（截断报文） | `BUNDLE_SHAPE` | `FAIL`，`crash=null` |
| `m-entry` | `Bundle.entry` 不是数组 | `BUNDLE_SHAPE` | `FAIL`，`crash=null` |

### 一处显式例外（口径写明，不糊）

`u-content-type` 是 `scope=single-check`：**Bun 的 `node:http` 会给缺省响应自动补
`content-type: text/plain`**，所以"根本没提供类型"没法用 `ServerResponse` 表达。该用例改用裸 socket
（`startRawStub`）写原始 HTTP 报文（不带 `content-type`），只跑 `CONTENT_TYPE` 一项；其余 11 项的
PASS 由 `baseline` 用例负责证明。这是**唯一**的例外，任何新增 `single-check` 用例都必须写明同类理由。

### 退出码与机器报告

- 全部用例达标 → `0`；任一用例不达标 → `1`（"尺子自己失效"按失败处理，不允许因缺陷注入未咬住而看似绿）；
- `--json` 落 `generatedAt / baseUrl / externalRequests / baselineAllPass / cases[]（observed/affected/satisfied/crash）/ summary{failIsolated, unsupportedNotPass, malformedNoCrash}`。
