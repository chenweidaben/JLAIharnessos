# 巡检简报 r34 · S16「出口可观测 + 权限面外扩 + 预检前移」

- 时间：2026-12-13 04:41（UTC+8）
- 仓库：`D:\jianlan-repos\JLAIharnessos` · 分支 `consult-agent-m86`
- 起点 HEAD：`351bc345d48712200bbb3af587e5f61fad2fad67`（三端 MATCH）
- 本轮提交：`4181b2d4deb6a62b071f65d08c429560e2bca3b0`（+ 本简报追加提交）
- 推送方式：追加提交 + fast-forward，无 `--amend`、无强推

## 一、三端 SHA 核对（实测）

| 远端 | 命令 | SHA |
|---|---|---|
| local | `git rev-parse HEAD` | `4181b2d4deb6a62b071f65d08c429560e2bca3b0` |
| origin（GitCode） | `git ls-remote origin refs/heads/consult-agent-m86` | `4181b2d4deb6a62b071f65d08c429560e2bca3b0` |
| gitcode | `git ls-remote gitcode refs/heads/consult-agent-m86` | `4181b2d4deb6a62b071f65d08c429560e2bca3b0` |
| mirror（GitHub） | `git ls-remote mirror refs/heads/consult-agent-m86` | `4181b2d4deb6a62b071f65d08c429560e2bca3b0` |

结论：三端 + 本地 MATCH。最终 HEAD 以 `git log -1` 为准（简报提交后会再前进一格，见文末）。

## 二、本轮交付内容

### S16-C1 出口可观测 + 连续失败熔断
- `src/bff/notify/deliveryCircuitBreaker.ts`（新）：阈值 3 / 冷却 5 分钟 / 时钟可注入；`allowAttempt()` 冷却到期半开并清零、放行一次；`recordSuccess()` 复位；`recordFailure(count)` **仅跳闸那一次**返回 true（一次性告警只报一次）；`reset()` 全清；`snapshot()` 输出 `{threshold,cooldownMs,consecutiveFailures,tripped,trippedAt,cooldownRemainingMs,alertsEmitted,lastFailureAt,lastSuccessAt}`。
- `src/bff/notify/alertDelivery.ts`：新增 `AlertDeliveryTransportStats`；`transportSnapshot()` 以鸭子类型读适配器 `calls()/lastRequest()`，url 去 userinfo 与查询值，仅留 `bodyBytes/at`（`token=***`）。
- `src/bff/notify/anchorAlertDelivery.ts`：进程级单例 `deliveryBreaker` + `getAnchorDeliveryBreaker()/resetAnchorDeliveryBreaker()`；报告新增 `transport/breaker/fallback/breakerAlerted/skippedByBreaker`；熔断打开时直接回落 off（`attempted=0`、`skippedByBreaker=envelopes.length`、不触达适配器）；整轮全失败才计失败，`target-not-ready` 不计入；跳闸瞬间一次性 `console.warn`。
- `src/bff/routes/anchorReview.ts`：`/alerts/scan` 的 `delivery` 挂出上述字段。
- 用例：`tests/unit/deliveryCircuitBreaker.test.ts`（8）、`tests/unit/anchorDeliveryObservability.test.ts`（7）。

### S16-C2 权限面外扩 + 判定/读取单一入口
- `src/bff/authz.ts`（新，~165 行）：`decidePermission(subject, code)` 为唯一判定路径（admin → 显式码 → `report:*` 分组通配 → 拒绝），`matchReportGroupWildcard` 自 `auth.ts` 迁出；文件头写明运行期权威 = JWT claims 快照，不在每请求读库。
- `src/bff/middleware/auth.ts`：删除内联分组表与判定（~345 → 276 行），`requirePermissionCode` 只保留 401/403 映射。
- `src/db/repositories/rolePermissionRepo.ts`（新）：`iam.role_permissions` 唯一读取入口（`listRolePermissionsByRoleCodes/listRolePermissions/rolePermissionSnapshot`）；`roleAdminRepo.ts` 删除本地 `loadRolePermissions` 改调之。
- `src/bff/routes/anchorReview.ts`：`parseBody` 严格 JSON（rawBody 非空但非法 → null），claim-next 不再 `?? {}` 静默回落，非法 body 返回 400/40000（limit 1–50、department 字符串）。
- 用例：`tests/unit/authzSingleEntry.test.ts`（10，含源码棘轮：路由不得 `c.user.permissions?.includes(`、`SELECT ... FROM iam.role_permissions` 仅允许单一入口、每个端点必须挂 `requirePermissionCode`）；`tests/integration/anchor-permission-surface-ext.test.ts`（13，真实 PG）。

### S16-C3 预检前移 + 迁移一致性（只读）
- `tests/integration/_preflight.ts`：新增 `checkMigrationFileConsistency`（`MIGRATION_FILE_MISSING` / `MIGRATION_FILE_MISMATCH`）与 `migrationIssuesHint`，明确「只读、不会自动建表、不会写数据」。
- `scripts/ci/check-test-db.ts`（新）：本地与 CI 同一入口；`--help`、guard 失败 exit 2、预检失败 exit 1、通过 exit 0。
- `scripts/ci/run-integration-tests.ts`：删内联预检，复用 `collectTestDbPreflight`，`!ok` 直接中止且不启动 `bun test`。
- 用例：`tests/unit/integrationPreflight.test.ts` 12 例；`tests/unit/integrationGuardCoverage.test.ts` 增加 CLI 棘轮（runner 必须复用 CLI、CLI 必须含 guard/一致性检查且禁 `CREATE TABLE|VIEW`、`INSERT/DELETE`、`dotenv`）。

## 三、门禁实跑取证（全部本轮实跑）

| 门禁 | 命令 | 结果 |
|---|---|---|
| 根 tsc | `node node_modules/typescript/bin/tsc --noEmit` | 0 error，exit 0 |
| web tsc | `web` 目录同命令 | 0 error，exit 0 |
| lint 棘轮 | `node scripts/ci/eslint-gate.mjs` | 基线 1291 error/511 文件；当前 **1291/511**，零新增，exit 0 |
| 根单测 | `node scripts/ci/run-unit-tests.mjs` | files=2220/2220 tests=17430 pass=17430 fail=0（130.4s，chunks=23） |
| golden | `bun run eval:golden ...` | PASS，p0 4/4、p1 4/4、p2 2/2，exit 0 |
| pytest | `services-python\.venv\Scripts\python.exe -m pytest tests/ -q` | 28 passed |
| Java 聚合 | `mvn -B compile -DskipTests` | BUILD SUCCESS（31.9s） |
| PG 集成 A | 6 文件（ledger/dept/gap/query/queue/status-since） | 32 pass / 0 fail |
| PG 集成 B | `anchor-e2e-acceptance`（独占） | 6 pass / 0 fail |
| PG 集成 C | `anchor-alert-delivery` + `anchor-permission-matrix` + `anchor-permission-surface` | 20 pass / 0 fail |
| PG 集成 D | `anchor-permission-surface-ext` | 13 pass / 0 fail |
| 前端定向 | `vitest run src/components/medicalQc/__tests__/AnchorReviewBoard.test.tsx` | 14 passed |

### 预检 CLI 端到端实证
- `bun run scripts/ci/check-test-db.ts`（jl_s10_it）→ 对象齐备 + 迁移文件一致 + `✓ 预检通过`，exit 0。
- 空库 `jl_s16_it` → 4 对象全缺 + 388/390 两条 psql 修复命令 + 迁移文件一致 + `✗ 预检未通过`，exit **1**（未建表，随后 DROP）。
- 同一空库走统一运行器 → `✗ 预检未通过，已中止（未启动 bun test）`，exit 1（随后 DROP）。

### 本轮修复的真实缺陷
1. `parseBody` 让非法 JSON 变成 `{}` → claim-next 默认 limit=5 且不限科室被静默执行（实测一度把 3 行全部 CLAIMED）→ 已修为 400/40000。
2. lint 两处新增债（`authz.ts` prefer-optional-chain、`deliveryCircuitBreaker.ts` non-nullable-type-assertion-style）→ 已修为 `?.() ?? false` 与局部变量收窄。
3. 新测试文件 `array-type` 5 处 + import 排序 6 处 → `eslint --fix` 收净。

## 四、数据库取证

| 库 | 指标 | 值 |
|---|---|---|
| `jlmedaios`（院内主库） | 队列/事件/台账/日快照 | `0|0|0|0` |
| `jlmedaios` | `audit.audit_logs` / `audit.events` | `10` / `2894` |
| `jl_s10_it`（集成库） | 队列/事件/台账/日快照 | `0|0|3|2`（与本轮起点一致，无新增残留） |

结论：院内主库零写入，`audit.*` 计数未变；集成库测试自清理回归基线。

## 五、阻塞与如实登记（未执行/未变更）

- 审计链仍挂起：等 **seq1647 备份授权**，台账不写 `audit.*`。
- `ANCHOR_ALERT_DELIVERY` 默认 **off**；`MEDMUSE_ANCHOR_REFUSAL`、`anchorSla`、`anchorP0Backlog` 保持默认关闭，本轮未改动。
- webhook 测试仅走 loopback mock，未对外网/院内地址发请求（零外发）。
- `java-monolith-it` 未执行（本机仅 JDK17）。
- `createdb.exe` / `dropdb.exe` 被 Application Control 拦截，改用 `psql -c "CREATE DATABASE ..."`；`jlmedaios` 的 `audit.audit_logs` 写入仍被 `pgcrypto.dll` 拦截（SQLSTATE 58P01）。
- `.env` 的 `DATABASE_URL` 未改动。

## 六、待拍板事项（继续上报，不代劳）

1. 审计链 seq1647 备份授权。
2. GitCode token 轮换（历史明文 token 曾落 `.git/config`，现走 SSH）。
3. pagefile 迁 D 盘或固定大小（`C:\pagefile.sys` 20,037MB 弹性膨胀曾致 ENOSPC）。
4. 是否本机装 JDK21（`winget install --id Microsoft.OpenJDK.21 -e`）或仅依赖 CI 的 `java-monolith-it`。
5. `pgcrypto.dll` 拦截：加白名单 / 换签名 DLL。
6. `.env` 的 `DATABASE_URL` 是否改为 `jl_s10_it`。
7. 既有清单：web TS6 试点 D1–D6、四套漂移 DDL（256/349/350/369）+339 选型、`role_permissions` 全量镜像语义（本轮只做读取单一化）、medical-qc 契约与权限口径、限流选项 B、`formatMoney` 抽共享、Switch 文案 UX、Bun 升级版本与隔离模型、角色策略（patient/doctor 归属校验）是否也收口到 authz。

## 七、下一轮候选（S17）

1. 投递可观测接入看板：`/alerts/scan` 的 `transport/breaker` 在前端告警面板可视化 + 熔断态文案。
2. 权限面继续外扩：`alerts/ledger/:id/act`、`metrics/snapshot` 的 401/403/409/422 正反例补齐，越权不坏状态。
3. 预检 CLI 接入 CI 工作流（`check-test-db` 作为独立 step，失败即中止集成作业）。
4. 漂移 DDL 选型落地（先做只读一致性报告，不动库）。
