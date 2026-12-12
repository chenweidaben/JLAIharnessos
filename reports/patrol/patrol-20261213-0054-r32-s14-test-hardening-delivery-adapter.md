# r32 巡检简报 — S14「测试基建硬化 + 业务闭环下一步」

- 轮次：r32（承接 r31 S13 收口，HEAD `58fd386b`，空闲约 53 分钟后唤醒）
- 主题：①集成测试共享基座（主库 fail-closed + 显式 `DATABASE_URL` 必需）②告警投递适配器（接口 + dry-run + 默认关闭）③权限矩阵正反用例 ④门禁全绿 + 三端核对
- 仓库：`D:\jianlan-repos\JLAIharnessos`，分支 `consult-agent-m86`
- 时间：2026-12-13 00:54（UTC+8）

## 一、基线复核（本轮起点）

| 项目 | 实测 |
| --- | --- |
| 本地 HEAD | `58fd386be26736a1e6ed17c2baefc749a7fd4f15` |
| origin / gitcode / mirror | 三端均 `58fd386b…` MATCH |
| 工作区 | 仅未跟踪 `_s10_it_setup.sql` |
| 院内主库 `jlmedaios`（起点） | `anchor_review_queue=0`、`anchor_review_events=0`、`anchor_alert_ledger=0`、`anchor_gap_metrics_daily=0`、`audit.audit_logs=10`、`audit.events=2894` |
| 集成库 `jl_s10_it`（起点） | 四表 0（另存历史 3 行台账，非本轮产生） |

## 二、S14-C1 共享测试基座（提交 `ca2e9b1d`）

### 2.1 构件与接入范围

| 构件 | 位置 | 作用 |
| --- | --- | --- |
| 规则内核 | `tests/integration/_guard.ts` | `TEST_DATABASE_URL` 优先；`DATABASE_URL` 与仓库 `.env` 逐字相同 → `IMPLICIT_DOTENV`；库名 `jlmedaios` → `MAIN_DATABASE`；库名需匹配 `_it/_test/test`；通过后写回 `process.env.DATABASE_URL` |
| import 阶段守卫 | `tests/integration/_entry.ts` | 校验失败直接抛错，**不 skip** |
| 统一运行器 | `scripts/ci/run-integration-tests.ts` | 子进程启动前复用同一规则；失败非零退出 + 修复命令；通过后显式注入连接串 |
| 覆盖率 ratchet | `tests/unit/integrationGuardCoverage.test.ts` | 断言 175 个集成文件都 `import './_entry'`，且不得再用 `skipIf(!HAS_DB)` |
| 契约单测 | `tests/unit/integrationGuard.test.ts` | 11 例正反例（纯函数） |
| CI | `.github/workflows/ci.yml` | 独立库 `jl_ci_it`，三处显式注入 `TEST_DATABASE_URL`/`DATABASE_URL` |
| 样例 | `.env.example` | 新增「集成测试专用库」段（**未改用户 `.env`**） |

接入：`tests/integration` **175/175** 个 `*.test.ts` 全部在 import 头部接入；原 7 个 `skipIf(!HAS_DB)` 改普通 `describe`；
`anchor-e2e-acceptance` 的单文件守卫由基座取代（保留「含全局 TRUNCATE → 独占批次」说明）。

### 2.2 拦截实测（同一文件、同一命令，仅环境不同）

| 场景 | 结果 |
| --- | --- |
| 不注入任何变量（仅仓库 `.env` 生效） | `TestDatabaseGuardError code=IMPLICIT_DOTENV`，文件 import 失败 |
| 显式 `TEST_DATABASE_URL=…/jlmedaios` | `code=MAIN_DATABASE`，拒绝运行 |
| 统一运行器未注入 | `[integration] ✗ IMPLICIT_DOTENV …`，exit=1，并打印修复命令 |
| `TEST_DATABASE_URL=…/jl_s10_it` | 通过（6 文件 32 pass / E2E 6 pass） |
| 守卫前后院内主库 | 四表 `0/0/0/0`、`audit.events=2894` 前后不变 |

## 三、S14-C2 告警投递适配器（提交 `7386cb5c`）

| 层 | 文件 | 要点 |
| --- | --- | --- |
| 接口 + dry-run | `src/bff/notify/alertDelivery.ts` | `AlertDeliveryAdapter{channel, external, deliver}`；dry-run `external=false`、只打印与内存留痕、零网络；`AlertDeliveryDispatcher` 负责幂等抑制（默认 30min 窗口）、指数退避重试（3 次 / 50ms 基数）、单次超时（2s）、结果留痕（100 条） |
| 接线 | `src/bff/notify/anchorAlertDelivery.ts` | 幂等键按窗口分桶；`ANCHOR_ALERT_DELIVERY` 仅认 `dry-run`，其余回落 `off`；与 `notifyConfig` 的 `anchorSla`/`anchorP0Backlog`（默认 false）双保险 |
| 路由 | `src/bff/routes/anchorReview.ts` | `/alerts/scan` 用 `deliverAnchorAlerts()`；响应保留 `notified`，新增 `delivery{mode,channel,attempted,delivered,deduped,failed}` |

用例：契约 16 例（`tests/unit/anchorAlertDelivery.test.ts`）+ 联动 4 例（`tests/integration/anchor-alert-delivery.test.ts`）。

| 联动断言 | 实测 |
| --- | --- |
| 默认 off | `delivery.mode=off`、`notified=0`、适配器 `calls()=0`，台账照常落 2 行（detections=1） |
| dry-run + 开关打开 | 投递 2 条（anchorSla + anchorP0Backlog），`fetch` 探针 **0 调用**，台账 detections=2 |
| 同窗口重扫 | `delivered=0`、`deduped=2`、渠道调用次数不增长，台账 detections=3（不新增行） |
| 收尾 | 本用例科室行清空、队列无残留 |
| 审计链 | 扫描前后 `audit.audit_logs` 行数不变 |

## 四、S14-C3 权限矩阵（提交 `ede5b453`）

`tests/integration/anchor-permission-matrix.test.ts` 8 例：

| 场景 | 断言 |
| --- | --- |
| 未登录 | `/queue`、`claim`、`/metrics/live` 均 **401/40100**；body 伪造 actor 不落库（`status=OPEN`、`claimed_by=NULL`） |
| 登录无权限 | 读/写/指标分别 403/40300，提示含 `anchor_review:read` / `anchor_review:manage` / `anchor_gap:metrics` |
| 仅 read | 读 200；claim、review、claim-next 403；指标 403 |
| 仅 manage | 读队列 403、指标 403；claim 200；CLAIMED 直接 close → **422/40000**，状态仍 CLAIMED |
| 仅 metrics | live/daily/alerts 200；队列读 403、claim 403 |
| actor 不可伪造 | body 的 `actor`/`actorId`/`actor_id`/嵌套 `user` 全被丢弃；`claimedBy` 与事件表 `actor_id` == 登录用户 id |
| admin 直通 | `roles=['admin']` 读 200；未登录 401 |

## 五、本轮门禁实测

| 门禁 | 命令 | 结果 |
| --- | --- | --- |
| 根 tsc | `node node_modules/typescript/bin/tsc --noEmit` | 0 error |
| web tsc | `web/` 内同命令 | 0 error |
| lint 棘轮 | `node scripts/ci/eslint-gate.mjs` | **1291 error / 511 文件**（与基线一致，零新增债） |
| 根单测 | `node scripts/ci/run-unit-tests.mjs` | `files=2215/2215 tests=17374 pass=17374 fail=0`（179.5s；较 r31 增 3 文件 / 31 例） |
| golden | `bun run eval:golden --dataset …` | PASS（P0 4/4、P1 4/4、P2 2/2，0.0950 元） |
| pytest | `services-python/.venv/Scripts/python.exe -m pytest tests/ -q` | 28 passed / 1 warning（4.5s） |
| Java 聚合 | `mvn -B compile -DskipTests`（JDK17） | BUILD SUCCESS（59.5s） |
| PG 集成 A | 六个 anchor 文件（`TEST_DATABASE_URL=…/jl_s10_it`） | 32 pass / 0 fail（21.2s） |
| PG 集成 B | `anchor-e2e-acceptance`（独占批次） | 6 pass / 0 fail（18.4s）；跑后 `queue/events/ledger/metrics_daily = 0/0/0/0` |
| PG 集成 C | 投递联动 + 权限矩阵 | 12 pass / 0 fail（16.3s） |
| 前端定向 | `vitest run AnchorReviewBoard.test.tsx` | 14 passed（142.7s） |

## 六、提交与三端核对

| 提交 | 内容 |
| --- | --- |
| `ca2e9b1d` | S14-C1 共享测试基座（175 文件接入 + 运行器 + CI + ratchet + 契约单测） |
| `7386cb5c` | S14-C2 投递适配器（接口 + dry-run + 接线 + 契约/联动用例） |
| `ede5b453` | S14-C3 权限矩阵（8 例） |
| 本节提交 | S14-C4 蓝图 §20 + 本简报 |

三端 SHA 核对（`git ls-remote <remote> refs/heads/consult-agent-m86`，逐字正则提取）：

| 远端 | SHA | 结论 |
| --- | --- | --- |
| origin（gitcode 同址） | `6fd5b909aca0ac49aca76226d0e3ff0e2ebc5934` | MATCH |
| gitcode | `6fd5b909aca0ac49aca76226d0e3ff0e2ebc5934` | MATCH |
| mirror（GitHub） | `6fd5b909aca0ac49aca76226d0e3ff0e2ebc5934` | MATCH |

推送为 fast-forward：`58fd386b..6fd5b909  consult-agent-m86 -> consult-agent-m86`（origin 与 mirror 各一条），无 `--force`、无 `--amend`、无远端历史改写。

## 七、阻塞与待拍板（延续，未代劳）

- 审计链 **seq1647 备份授权**：仍挂起，台账不写 `audit.*`（本轮实测前后行数不变已留证）。
- GitCode token 轮换（历史明文 token 曾落 `.git/config`，现走 SSH）。
- pagefile（`C:\pagefile.sys` 20,037MB 弹性膨胀曾致 C 盘 ENOSPC）迁 D 盘或固定大小。
- 本机是否装 JDK21（当前仅 JDK17；`java-monolith-it` 未执行，仍如实登记）。
- `pgcrypto.dll` 被 Application Control 拦截（58P01）：加白名单 / 换签名 DLL。
- **`.env` 的 `DATABASE_URL` 是否改为 `jl_s10_it`**（本轮按要求未改；已提供 `.env.example` 与统一运行器口径）。
- 既有清单：web TS6 试点 D1–D6、四套漂移 DDL（256/349/350/369）+339 选型、`role_permissions` 全量镜像、
  medical-qc 契约与权限口径、限流选项 B、`formatMoney` 抽共享、Switch 文案 UX、Bun 升级版本与隔离模型。

## 八、轮末实测

- 本地 HEAD：`6fd5b909aca0ac49aca76226d0e3ff0e2ebc5934`（S14-C4 蓝图与简报）。
- 推送前复核：根 `tsc --noEmit` = 0 error；`eslint-gate` = 1291 error / 511 文件（零新增债）。
- 三端 SHA：origin / gitcode / mirror 均 `6fd5b909aca0ac49aca76226d0e3ff0e2ebc5934` **MATCH**（逐字正则提取核对）。
- 工作区：仅未跟踪 `_s10_it_setup.sql`（历史重建脚本），`_rep_*`/`_msg_*` 已被忽略规则覆盖。
- 院内主库：`0|0|0|0`、`audit.audit_logs=10`、`audit.events=2894`（本轮全程零写入，起点/末点一致）。
- 集成库 `jl_s10_it`：末态 `queue=0 events=0 ledger=3 metrics_daily=0`（3 行台账为 S11/S12 历史残留，本轮未增删）。
- 新增阻塞：无（除上述待拍板项）。
