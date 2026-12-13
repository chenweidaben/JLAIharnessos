# 巡检简报 r51 · S32 · FHIR 传输层可测实现 + 基线平台维度 + 数据源切换 checklist

- 时间：2026-12-14 04:01（Asia/Shanghai）
- 阶段：S32（r51），承接 S31/r50（代码 `e2fda39a`、简报 `ad1d1f4e`）
- 代码提交：`ac9cbfb6494a3a7f3a6ff2f9f6d63dedddd9b39d`（父 `ad1d1f4e`，纯追加，无 amend/强推）
- 三端核对：`git rev-parse HEAD` = origin = mirror = `ac9cbfb6`（`git ls-remote` 逐字比对）
- 工作区：仅 `?? _s10_it_setup.sql`（本地一次性脚本，不入库）

## C1 FHIR 传输层（可测实现，仍不选型、不启用）

新增 `src/bff/agents/healthProfileFhirTransport.ts`：

- 真实 HTTP 客户端：`fetch` + `AbortController`（超时复用 `PROFILE_READ_TIMEOUT_MS`）；
- **只允许 GET**（`FHIR_HTTP_ALLOWED_METHODS=['GET']`），方法不在白名单即构造期/调用期拒绝；
- **禁止重定向**：`redirect:'error'` + 3xx 双保险判错；302 目标 server 命中 0 次（测试实证）；
- **只接受 `application/fhir+json`**：`text/html` 错误页直接判 `PROFILE_READ_QUERY`；
- 响应体上限 `8MiB`：`content-length` 先行判 + 无 content-length 时流式累计判并 cancel；
- 429 `Retry-After` 解析（秒/HTTP-date → ms，非法 null），错误消息附 `Retry-After Ns`；
- URL 与错误消息脱敏：只留 `origin+path`，`Authorization` 只进请求头，消息中永不出现令牌；
- 状态映射单一来源 `FHIR_HTTP_STATUS_TO_CODE`：400/404/**409**→`QUERY`、401/403→`SOURCE_NOT_CONFIGURED`、408→`TIMEOUT`、429/5xx→`CONNECTION`。

`healthProfileSourcePort.ts`：已配置时逐页真实请求——同源校验、防循环（重复 URL 判错）、跳数上限 3（`FHIR_HTTP_MAX_PAGINATION_HOPS`）、`next` 相对 URL 支持；返回 `kind:'fhir-gateway'`、`realDataSourceConnected:false`、`statements:[]`。**默认不装配、`configured=false`、路由仍走 `memory`**；未配置仍 `SOURCE_NOT_CONFIGURED` 且零请求。

测试（loopback mock，真实出网 0 次）：

| 用例组 | 覆盖 | 结果 |
| --- | --- | --- |
| `tests/unit/healthProfileFhirTransport.test.ts` | 正常 GET/分页合并/跳数上限/循环/跨 origin 拒绝/302 不跟随/内容类型/体积上限（两路）/超时/11 个状态码/Retry-After/令牌不入消息/探针只打 127.0.0.1 | **15 pass** |
| `tests/unit/healthProfileSourcePort.test.ts`（改造） | 注入 `RecordingTransport`：已配置成功路径、传输错误收敛、零外发探针、409 映射 | **14 pass** |

全局 `fetch` 探针记录 host 并断言全部为 `127.0.0.1`；未配置路径一次请求都不发。

## C2 基线平台维度与 schema 棘轮

- 基线 JSON 新增 `platform{os,arch,cpuModel,cpuCount,runtime,bunVersion,kernelRelease}` 与 `capturedAt`（原 `machine`/`generatedAt` 收敛为单一口径）；计数值本身保持 r50 实测不变（未借机重采放宽）。
- `assertBaselineFileShape`：顶层键严格 9 项、平台字段齐全、`capturedAt` 必须 ISO-8601 UTC、`regression` 与代码常量逐字一致；`--write` 前先自检。
- `assertBaselinePlatform`：基线 `os/arch` 与当前机器不同即拒绝套用（Windows 数字不判 Linux），`--assert` 在比阈值之前先过这两关。
- 新增 5 例：平台字段/schema 反证（缺字段、多键、坏 capturedAt、阈值被改成 10×、空依据）/跨平台护栏/采集侧元数据/「CI 跳过计时 ≠ 阈值失效」。
- 依据文档补「平台维度」表与 Linux 重采四步（`--write` 后必须 `--assert`，且同步改文档）。

`--assert` 实测：frozen P50 0.112ms/P95 0.385ms、synthetic 1.715/3.419ms，阈值内 PASS。

## C3 数据源切换 checklist（runbook 双向棘轮）

新增「切换数据源前必须过的 6 项」，每项都带可复跑证据：

1. 构造期 fail-closed 复核 —— 端口契约测试三类正反例；
2. 只读双重证明 —— `assertNoWriteStatements` + 只 GET + 画像门禁 3/3；
3. 超时与行数上限 —— ≤30000、8MiB、跳数 3；
4. 探针零外发 —— loopback mock + host 断言；
5. 错误分类映射 —— 逐状态表 + `Retry-After`；
6. 回滚到 memory 一行装配 —— `HEALTH_PROFILE_SOURCE=memory` 即回滚，不改代码。

棘轮（删节/缺项/私增第 7 项/重复项均失败）已并入 `checkRunbookText`；runbook 测试 10→17 例。FHIR 两行文案由「桩/SOURCE_NOT_IMPLEMENTED/零网络」改为「真实传输已就绪但默认未装配、`configured=false`」，并断言文档不再出现 `SOURCE_NOT_IMPLEMENTED` 与「已启用」。

## 门禁（本机实测，逐项 exit code）

| 门禁 | 结果 |
| --- | --- |
| 根 tsc | exit 0 |
| web tsc | exit 0 |
| lint 棘轮 | 1291 error / 511 文件（与基线持平；新增 `healthProfileSourcePort.ts` 的 `no-unsafe-argument` 按根因改为 `asEntryList` 过滤，未动基线） |
| 根单测 | files=2247 / tests=17730 全绿（r50：2246/17702，+1 文件 +28 用例），246.5s |
| golden | PASS（p0 4/4、p1 4/4、p2 2/2） |
| pytest | 46 passed |
| Java 聚合 | 15 模块 SUCCESS |
| monolith 双编译 | `clean compile` 655 源、`test-compile` 119 源，release17 SUCCESS |
| PG 集成 | anchor-a 42、anchor-b 6、anchor-cd 45、anchor-e 4、profile-a 4（连跑 3 次）全部 exit=0 |
| 前端定向 | AnchorReviewBoard 27（单独跑 251.8s）；画像四套 6+14+7+6=33 |
| 旁路扫描 | PASS（内联 0、authz 1/1、helper 78/78、导出面 0、画像门禁 3/3、java 5/5、python 0/0、CI 结构 4 step） |
| 标签字面量扫描 | PASS（4575 文件，字面量 0、版本拼接 0） |
| 契约文档 | `--check` 177 行 PASS（未改契约内容，无需重生成） |

**未跑、不计为通过**：`java-monolith-it` 与 monolith `mvn -B test`（JDK21 未安装）。

## 未决（不代劳）

- 数据源接入方式（FHIR 网关 or 直连只读库）、FHIR 网关选型、`birthDate` 是否直出、`MEDMUSE_FHIR_MAPPING` 何时切 enforce；
- JDK21 安装（解锁 monolith `mvn -B test` 与 `java-monolith-it`）；`audit.*` 写入等 seq1647 授权；
- 基线跨平台替换（Linux CI 若要启用计时用例，需在该平台 `--write` 并同步改文档）。

## 纪律核对

- 开关默认 off / 路由默认 memory / `configured=false` 未变；无新增环境变量；无真实出网（测试只打 loopback）；
- 院内主库 `jlmedaios` 零读写、未建新表、未写 `audit.*`、未动 `.env`；
- 阈值/基线未放宽（`factor=3`、`minSlackMs=1` 与代码常量一致，schema 棘轮反证覆盖「被改宽」场景）；
- 只追加提交 + fast-forward 推送，未 `--amend`、未强推；简报与代码提交分开。
