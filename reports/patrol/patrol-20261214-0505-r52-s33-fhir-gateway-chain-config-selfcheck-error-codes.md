# 巡检简报 r52 · S33 收口（FHIR 网关全链路 / 配置自检 / 错误码三侧贯通）

- 时间：2026-12-14 05:05（Asia/Shanghai）
- 轮次 / 阶段：r52 / S33
- 仓库：`D:\jianlan-repos\JLAIharnessos`（分支 `consult-agent-m86`）
- 代码提交：`7569bf03b8c7263c1204e8279cc376cd312f2bff`（父 `e684c788c5fa6699e26d3f011659c978fa47aaef`）
- 产品：健澜AI原生医院操作系统OS｜健康画像只读域

## 一、本轮交付（四块）

### C1 进程内 FHIR R4 测试网关全链路
- 新增 `tests/unit/healthProfileFhirGatewayChain.test.ts`（4 例）：loopback `Bun.serve` 模拟合规网关，
  `$everything` 返回两页 Bundle（Patient p-s33 / Observation 4 条 / Condition E11.9 / MedicationStatement
  860975 / Encounter planned / RiskAssessment high 0.42，共 9 entries），串起
  `port.read()` → `buildHealthProfile(bundle,{asOf,mapping})` → 契约信封。
- 冻结六维 golden：`JSON.stringify` 逐字段相等（ageYears 52、labs 顺序与 value/unit 原样、risk
  `{level:'high',score:0.42,basis:['RiskAssessment:high']}`、redaction `['identifier','name']`、快照不含姓名与
  `S33-0001`）。
- 覆盖：分页跨页拼接不重不漏；enforce 未知体系 `code-system-not-in-whitelist` 与未声明单位
  `unit-not-declared:mmol/L|umol/L` 进 reasons 且 value/unit 与 off 逐字相同（不误报 mg/dL）；asOf 在传输层
  查询参数与聚合层时间窗一致（`effective-at-after-as-of` 恰 1 条）；跳数上限 1 允许 2 页、
  第 3 页抛 `PROFILE_READ_LIMIT_EXCEEDED` 且实际请求 2 次；探针断言所有请求 host 为 `127.0.0.1`（零真实外发）。

### C2 配置启动自检 fail-closed
- `src/bff/agents/healthProfileSourcePort.ts`：`checkFhirGatewayConfig`（baseUrl 仅 `https` 或 http+loopback
  `127.0.0.1/localhost/::1`；禁 userinfo/查询串/片段；尾斜杠归一且禁 `//`；token 非空且 ≥16，只判长度）、
  `describeFhirGatewayStartup` / `logFhirGatewayStartup`（token 恒 `***`、problems 只含机器码）、工厂装配期
  fail-closed（非法/缺失 → `SOURCE_NOT_CONFIGURED`，不装配、零请求）、构造函数改用自检结果。
- 新增 `tests/unit/healthProfileFhirGatewayConfig.test.ts`（10 例）：baseUrl 七类反例、token 15/16 边界、
  工厂+实例双层 fail-closed 且错误消息无令牌子串、启动日志单行 JSON 且无令牌明文/长度。
- `docs/ops/health-profile-runbook.md` 矩阵 FHIR 两行改为 https/loopback + token≥16 口径；补
  `FHIR_GATEWAY_TOKEN_MIN_LENGTH=16` / `LOOPBACK_HOSTS` 与错误码表指针；`healthProfileRunbook.test.ts` 17→18 例。

### C3 错误码三侧贯通棘轮
- 新增 `scripts/ci/healthProfileErrorCodeMatrix.ts`：后端 16 码枚举 → `classifyProfileReadFailure` **运行时实算**
  （reason/httpStatus/businessCode 不手抄）→ 路由 `businessCode → ErrorCode.SERVICE_UNAVAILABLE/INTERNAL_ERROR`
  单一来源字面 → 前端 `ProfileFailureReason` 联合类型 + `PROFILE_FAILURE_TEXT` 文案表。
  双向棘轮：后端全集⇔矩阵行、前端原因⇔文案键⇔矩阵落点∪HTTP 层独有码（401/403、404、无状态需源码字面证据）、
  文案禁「已启用/已同步/已就绪/已连接/已接通」。
- 对应表：`docs/api/health-profile-error-codes.generated.md`（16 行 + 3 行 HTTP 层独有码），`--write` 生成、
  `--check` 逐字校验（PASS）。
- 新增 `tests/unit/healthProfileErrorCodeMatrix.test.ts`（13 例：6 自证 + 7 反证）。
- 关键落点：`SOURCE_NOT_CONFIGURED` → 503/`SERVICE_NOT_READY`/前端「暂未就绪」；`PROFILE_READ_LIMIT_EXCEEDED`
  → 500 + `[TRUNCATED]` → 前端 TRUNCATED；`PROFILE_READ_QUERY`、`SOURCE_NOT_IMPLEMENTED`、8 个装配期码 →
  500/`INTERNAL_ERROR` → 前端 UNKNOWN。

## 二、门禁实跑（全部本机实测，非引用）

| 门禁 | 结果 |
| --- | --- |
| 根 tsc `node node_modules/typescript/bin/tsc --noEmit` | exit=0 |
| web tsc（`web` 目录） | exit=0 |
| lint `scripts/ci/eslint-gate.mjs` | 1291 error / 511 文件（持平；本轮新违规 `prefer-includes` 按根因改为 `path.includes('//')`） |
| 根单测 `scripts/ci/run-unit-tests.mjs` | files=2250 / tests=17758 / fail=0（333.6s；上轮 2247/17730，+3 文件 +28 例） |
| golden | p0 4/4、p1 4/4、p2 2/2，PASS |
| pytest（services-python） | 46 passed |
| Java 聚合 `mvn -B compile -DskipTests` | 15 模块 BUILD SUCCESS（48.5s） |
| monolith `clean compile` release17 | BUILD SUCCESS（655 源，2:11） |
| monolith `test-compile` release17 | BUILD SUCCESS（119 源，1:10） |
| PG `anchor-a` | 42 pass / 0 fail，exit=0 |
| PG `anchor-b` | 6 pass / 0 fail，exit=0 |
| PG `anchor-cd` | 45 pass / 0 fail，exit=0 |
| PG `anchor-e` | 4 pass / 0 fail，exit=0 |
| PG `profile-a` ×3 连跑 | 4 pass / 0 fail，三次 exit=0 |
| 前端 `AnchorReviewBoard`（单独跑） | 27 passed（235.95s） |
| 前端画像四套 | 33 passed（6+14+7+6） |
| 旁路扫描 `authz-bypass-scan.ts` | PASS（helper 78/78、画像门禁 3/3、java 5/5、python 0/0、CI 4 step） |
| 标签字面量扫描 | PASS（4575 文件，字面量 0） |
| 契约文档 `gen-health-profile-contract-doc.ts --check` | PASS（177 行） |
| 错误码矩阵 `healthProfileErrorCodeMatrix.ts --check` | PASS（16 + 3 行） |
| 性能 `healthProfileBuildBench.ts --assert` | PASS（frozen p50 0.037 / p95 0.148ms；synthetic 1.18 / 2.23ms） |

未跑（环境阻塞，未写成通过）：`java-monolith-it`、monolith `mvn -B test` —— JDK21 未安装，维持上轮状态。

## 三、口径与边界遵守
- 开关默认：`HEALTH_PROFILE_SOURCE=memory`（未改）、`MEDMUSE_FHIR_MAPPING=off`（未改）、FHIR 网关
  仍**默认未装配**、`configured=false`、路由走 memory；本轮仅新增自检与测试，无任何真实外发（测试只打
  `127.0.0.1` 随机端口）。
- 无新环境变量（`FHIR_GATEWAY_*` 为既有项，仅收紧取值口径）；无新表、无 DDL、`jlmedaios` 零读写、
  未写 `audit.*`（等 seq1647 授权）。
- 阈值未放宽：lint 基线 1291/511 未动，perf 阈值 3× 未动，用例无删除；`profile-a` 连跑 3 次全绿。
- 小步回滚：仅一个代码提交 + 一个简报提交，fast-forward 推送，无 `--amend` / 强推。

## 四、遗留与待拍板（不代劳）
- 待用户决定：JDK21 安装（解锁 monolith `mvn -B test` 与 `java-monolith-it`）；FHIR 网关选型与
  `MEDMUSE_FHIR_MAPPING` 切 enforce 时点；数据源接入方式（网关 or 直连只读库）。
- 观测项：`security/detect-possible-timing-attacks` 警告（token 长度比较，非密钥比较，保留）；
  web 侧无本域改动，前端定向测试仅作回归。
- `?? _s10_it_setup.sql` 仍为本地未跟踪临时件（不入库）。

## 五、三端核对
- 本地 HEAD：见下节（简报提交后回填）
- 远端（逐字核对）：
  - 代码提交阶段：origin=`7569bf03b8c7263c1204e8279cc376cd312f2bff`，mirror 同值
  - 简报提交后最终 HEAD 见文末

---
生成：巡检 r52（S33）｜证据命令均可按本简报逐条复跑
