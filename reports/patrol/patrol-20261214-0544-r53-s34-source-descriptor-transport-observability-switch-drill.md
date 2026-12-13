# 巡检简报 r53 · S34 收口（数据源 descriptor / 传输可观测三态 / 切换演练）

- 时间：2026-12-14 05:44（Asia/Shanghai）
- 轮次 / 阶段：r53 / S34
- 仓库：`D:\jianlan-repos\JLAIharnessos`（分支 `consult-agent-m86`）
- 代码提交：`6e4c16bb1230e41e097e0b18f67d60454e22934d`（父 `fe781ba0`）
- 产品：健澜AI原生医院操作系统OS｜健康画像只读域

## 一、本轮交付

### C1 数据源 descriptor 只读端点
- 端点为 `GET /api/v1/patient-profile/source`，注册在 `:patientRef` 之前，权限 `patient_profile:read`，恒定 200。
- 字段：`kind/transport/authMode/configured/servingReads/timeoutMs/maxRows/limitsEnforced/writePolicy/baseOrigin/tokenPresent/reasonCode`。
- 脱敏硬约束：`baseOrigin` 只留 `protocol//host:port`（userinfo/路径/查询串/片段全去）；token 恒不出现，`tokenPresent` 只报布尔；配置非法时 `configured=false` + 稳定 `reasonCode`（`HealthProfileSourceErrorCode` 或 FHIR 配置问题码），不回显任何配置原文。
- `servingReads` 如实：memory / test-db-readonly 为 true，`fhir-gateway` 在拍板前仍为 false（未装配）。
- 测试：纯函数 11 例（含 `originOf` 去凭据、`jlmedaios` 拒绝、token 过短）+ HTTP 栈 5 例（403/401、静态路径优先、响应体无密码/令牌）。

### C2 FHIR 传输层可观测三态
- 端点 `GET /api/v1/patient-profile/transport`（独立端点，理由：既有契约信封 12/9 键与 `profile-a` golden 冻结，不许挤入）。
- 计数：`requests/hops/status429/status5xx/timeouts/redirectRejected/bodyTooLarge/responseBytes/lastErrorCode/lastRequestAt`，全部由传输层真实路径写入。
- 三态：未装配 → `available=false` + `transport-not-assembled`；已装配无样本 → `no-transport-samples`；两者 `window=null`，**绝不补零**；有样本才返回计数。
- 装配标记只在 `resolveHealthProfileSourcePort` 的 fhir 分支配置合法成功后写入。
- 既有契约零改动：12 键快照 / 9 键 contract / `profile-a` golden 未触碰。
- 测试：计数 10 例（含 429/5xx/3xx/超时/体积超限与「报告无令牌无主机」）+ HTTP 栈 4 例。

### C3 切换演练脚本
- `scripts/ci/healthProfileSwitchDrill.ts`：loopback mock（`127.0.0.1:0`，按路径返回 200 Bundle / 404 / 429 / 503），逐项执行 runbook 切换前 6 项并输出 PASS/FAIL 表：

| # | 清单项 | 结果 | 证据（本轮实测） |
| --- | --- | --- | --- |
| 1 | 构造期 fail-closed | PASS | 5/5 非法配置抛 `SOURCE_NOT_CONFIGURED`；装配失败后请求数=0 |
| 2 | 只读双重证明 | PASS | `ALLOWED_METHODS=GET`；非 GET 被拒；`writePolicy=read-only` |
| 3 | 超时/行数/跳数/体积上限 | PASS | 越界回落 3000ms/500 行；8192KiB；3 跳 |
| 4 | 探针零外发 | PASS | host=127.0.0.1；外部请求=0；传输请求数=1 |
| 5 | 错误分类映射 | PASS | 404→QUERY/500、429→CONNECTION/503、503→CONNECTION/503 |
| 6 | memory 一行回滚 | PASS | 回滚后 kind=memory/memory，configured=true |

- 演练结束恢复 memory 装配、还原进程环境变量、不写库、不落 `.env`；任一项 FAIL 即 `exit=1`。
- `tests/unit/healthProfileSwitchDrill.test.ts` 3 例守护（全 PASS / host 断言 / 环境无残留）。
- runbook 增「运维只读端点（S34）」表；切换 checklist 第 4 项证据补演练命令。

## 二、门禁实跑（本机实测）

| 门禁 | 结果 |
| --- | --- |
| 根 tsc | exit=0 |
| web tsc | exit=0 |
| lint `eslint-gate.mjs` | 1291 error / 511 文件（持平，零新增债） |
| 根单测 | files=2253 / tests=17791 / fail=0（398.4s；上轮 2250/17758，+3 文件 +33 例） |
| golden | p0 4/4、p1 4/4、p2 2/2 PASS |
| pytest | 46 passed |
| Java 聚合 | 15 模块 BUILD SUCCESS |
| monolith `clean compile` release17 | BUILD SUCCESS |
| monolith `test-compile` release17 | BUILD SUCCESS |
| PG `anchor-a` / `anchor-b` / `anchor-cd` / `anchor-e` | 42 / 6 / 45 / 4 pass，全 exit=0 |
| PG `profile-a` ×3 | 4 pass ×3，exit=0 |
| 前端 `AnchorReviewBoard`（单独跑） | 27 passed（245.05s） |
| 前端画像四套 | 33 passed |
| 旁路扫描 | PASS（helper 78/78、画像门禁 3/3、java 5/5、python 0/0、CI 4 step） |
| 标签字面量扫描 | PASS（4577 文件，字面量 0） |
| 契约文档 `--check` | PASS（177 行） |
| 错误码矩阵 `--check` | PASS（16 + 3 行） |
| 性能 `--assert` | PASS（frozen p50 0.039 / p95 0.212ms；synthetic 1.609 / 5.343ms，阈值 3× 未动） |

未执行（环境阻塞，未写成通过）：`java-monolith-it`、monolith `mvn -B test` —— JDK21 未安装。

## 三、口径与边界
- 路由默认仍 memory；FHIR 默认未装配、`configured=false`；`MEDMUSE_FHIR_MAPPING` 默认 off（三者均未改）。
- 无新表、无 DDL、`jlmedaios` 零读写、未写 `audit.*`（等 seq1647 授权）。
- 测试与演练只打 `127.0.0.1`，真实外网 0 次；`.env` 未改（演练仅进程内临时环境变量并在 finally 还原）。
- 阈值/基线/用例零放宽；lint 持平 1291/511。
- 一个代码提交 + 一个简报提交，fast-forward 推送，无 `--amend` / 强推。

## 四、遗留与待拍板（不代劳）
- 待决定：数据源接入方式（FHIR 网关 vs 直连只读库）、FHIR 网关选型、`MEDMUSE_FHIR_MAPPING` 切 enforce 时点、`risk` 二次授权、标签治理归属、`birthDate` 直出、slug 分隔符统一、患者详情页→画像页入口参数来源、JDK21 安装、审计链 seq1647 授权、Bun 升级、GitCode token 轮换、pagefile 迁 D 盘、`pgcrypto.dll`、`.env` 的 `DATABASE_URL`、漂移 DDL A/B/C、`MultiTenantService`、Lombok `callSuper`、`authz-bypass-scan` 的 `.ts` 命名偏差。
- 观测项：`security/detect-possible-timing-attacks`（token 长度比较）保留为 warning；`?? _s10_it_setup.sql` 仍为本地未跟踪临时件（不入库）。

## 五、三端核对
- 代码阶段：origin=`6e4c16bb1230e41e097e0b18f67d60454e22934d`，mirror 同值（实推输出 `fe781ba0..6e4c16bb`）。
- 简报提交后最终 HEAD 与三端 `ls-remote` 见文末回填（以 `git rev-parse HEAD` + `git ls-remote` 实测为准）。

---
生成：巡检 r53（S34）｜每项证据均可按本简报命令复跑
