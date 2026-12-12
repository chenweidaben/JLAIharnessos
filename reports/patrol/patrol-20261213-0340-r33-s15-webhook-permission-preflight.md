# r33 巡检简报 — S15「出口骨架 + 权限面收口 + 基座加固」

- 轮次：r33（承接 r32 S14 收口，HEAD `8c298d4d`，任务空闲约 2 小时后唤醒）
- 主题：①webhook 告警出口（真实可插拔 + 默认关闭 + 零外发取证）②权限面扩到台账动作 / 指标快照 / 队列重开 ③集成基座加对象存在性预检 + CI 缓存与超时 ④门禁全绿 + 三端核对
- 仓库：`D:\jianlan-repos\JLAIharnessos`，分支 `consult-agent-m86`
- 时间：2026-12-13 03:40（UTC+8）

## 一、基线复核（本轮起点）

| 项目 | 实测 |
| --- | --- |
| 本地 HEAD | `8c298d4d9381b16644e791664c9f7896f2afc85c` |
| origin / gitcode / mirror | 三端均 `8c298d4d…` MATCH |
| 工作区 | 仅未跟踪 `_s10_it_setup.sql` |
| 院内主库 `jlmedaios`（起点） | 队列/事件/台账/指标日快照 = `0|0|0|0`；`audit.audit_logs=10`、`audit.events=2894` |
| 集成库 `jl_s10_it`（起点） | `queue=0 events=0 ledger=3 metrics_daily=0`（3 行台账为 S11/S12 历史残留） |

## 二、S15-C1 webhook 告警出口（默认关闭、零外发）

### 2.1 构件

| 构件 | 位置 | 要点 |
| --- | --- | --- |
| webhook 适配器 | `src/bff/notify/alertWebhookAdapter.ts` | POST JSON（幂等键 / kind / 标题 / 正文 / meta / occurredAt）；`channel='webhook'`、`external=true`；自带 AbortController 单次超时（默认 1500ms）；5xx 与异常只回失败原因，不抛 |
| 目标守卫 | 同文件 `resolveWebhookTarget` / `webhookTargetFromEnv` | **默认只允许回环**（127.0.0.1 / localhost / ::1）；非回环需显式 `ANCHOR_ALERT_WEBHOOK_ALLOW_EXTERNAL=1`（仅认 `"1"`）；缺地址/非法 URL/非 http(s) 各有原因码，构造阶段抛 `WebhookTargetError` |
| 脱敏 | `redactUrl` + `snippet` | 抹 userinfo 与全部查询参数值；响应体去控制字符并截断（默认 120 字符）；token 只进请求头，不打印 |
| 模式接线 | `src/bff/notify/anchorAlertDelivery.ts` | 模式扩展 `off｜dry-run｜webhook`；webhook 未就绪即回落 off；编排器按模式缓存；报告新增 `channel` |
| 路由 | `/alerts/scan` | `delivery.channel` 用真实渠道（off → `none`）；`POST /metrics/snapshot` 非空但非法 body → 400（修掉 `?? {}` 静默回落） |

### 2.2 三层防线实测

| 防线 | 实测 |
| --- | --- |
| 模式默认 off | 未设置 / `off` / `on` / `web-hook` → `off`；`DRY-RUN`→dry-run、`webhook`→webhook |
| 目标校验 | `https://hooks.example-hospital.com` → `NON_LOOPBACK` 拒绝（构造即抛）；`ALLOW_EXTERNAL=true` 不放行，仅 `1` 放行 |
| 回落 off | `mode=webhook` 且无地址 → 打印 `MISSING_URL` 后按 off 处理，`attempted=2 / delivered=0`，注入桩 0 调用 |

零外发取证：全局 `fetch` 探针 0 调用；本机回环 mock 服务端到端跑通 200 与 500 两条，服务端收到幂等键与 `Bearer` 头。

用例：`tests/unit/alertWebhookAdapter.test.ts` **16 pass**（另与既有 `anchorAlertDelivery.test.ts` 16 例合计 32 pass / 0 fail）。

## 三、S15-C2 权限面收口

新增 `tests/integration/anchor-permission-surface.test.ts` **8 pass / 0 fail**：

| 端点 | 正例 | 反例 |
| --- | --- | --- |
| `POST /alerts/ledger/:id/act` | ACK→ESCALATE→RESOLVE 全 200；`ackedBy/resolvedBy` == 登录态 | 未登录 401；无权限 403（提示 manage）；重复 ACK 422；RESOLVED 后再动 422；过期版本 409；状态/版本不被改坏 |
| `POST /metrics/snapshot` | `scope=hospital` 200；本用例同时验证 `dept` 可用 | 无权限 403（提示 metrics）；`scope=ward` 400/40000；只有 manage 时 403 |
| `POST /queue/:id/reopen` | REVIEWED→OPEN 200；`REOPENED.actor_id` == 登录态 | OPEN 再重开 422；伪造 actor 不入库；未登录 401 |

另：只读权限对三端点全 403；admin 直通快照与队列，未登录仍 401。

## 四、S15-C3 基座加固

| 项 | 实现与实测 |
| --- | --- |
| 对象存在性预检 | 新增 `tests/integration/_preflight.ts`：探测队列 / 事件 / 实时视图 / 台账；**空库实测**（`jl_s15_it`）→ 一次性打印 4 个缺失对象 + 388/390 两条 psql 命令 + exit=1，且**未启动 bun test**；随后已 drop 该库 |
| 不吞错 | 预检连接失败原样上抛（非缺表错误），单测断言类型 |
| 运行器修正 | bun 的 `spawnSync` 在子进程非零退出时也填 `error`（message 为 `"null"`）→ 改为 `status === null` 判「没起来」，不再把用例失败误报成启动失败 |
| CI | 单测与集成作业加 Bun 依赖缓存；集成 `timeout-minutes: 25`、单测 20 |
| ratchet | 覆盖率用例新增：运行器须同时接线 `_guard` + `_preflight`、预检失败须 `exit(1)`、预检清单须覆盖队列与台账；175 文件全接入不变 |
| 文档 | `.env.example` 新增「告警投递出口」段（off/dry-run/webhook、回环白名单、ALLOW_EXTERNAL 仅认 1、token 不入库）；**未动用户 `.env`** |

## 五、门禁实测

| 门禁 | 结果 |
| --- | --- |
| 根 tsc | 0 error（最终复核） |
| web tsc | 0 error |
| lint 棘轮 | 1291 error / 511 文件（零新增债；新文件定向 eslint 0） |
| 根单测 | `files=2217/2217 tests=17399 pass=17399 fail=0`（124.9s；较 r32 增 2 文件 25 例） |
| golden | PASS（P0 4/4、P1 4/4、P2 2/2，0.0950 元） |
| pytest | 28 passed / 1 warning（4.22s） |
| Java 聚合 | BUILD SUCCESS（31.9s，JDK17） |
| PG 集成 A | 6 个 anchor 文件：32 pass / 0 fail（18.85s） |
| PG 集成 B | `anchor-e2e-acceptance` 独占：6 pass / 0 fail（10.19s） |
| PG 集成 C | 投递联动 + 权限矩阵：12 pass / 0 fail（首跑 1 fail 系 channel 语义收紧，改为断言真实语义后复跑全绿） |
| PG 集成 D | 权限面新用例：8 pass / 0 fail |
| 前端定向 | `AnchorReviewBoard.test.tsx` 14 passed（118.1s） |

## 六、提交与三端核对

| 提交 | 内容 |
| --- | --- |
| `f941e662` | S15-C1 webhook 出口适配器 + 目标守卫 + 接线（模式 off/dry-run/webhook）+ channel 语义 + 契约 16 例 + `.env.example` |
| `9f646621` | S15-C2 权限面 8 例 + snapshot 非法 body 400 |
| `e6817f97` | S15-C3 预检 `_preflight.ts` + 统一运行器接线 + 运行器 status 判定修正 + CI 缓存/超时 + ratchet 三条 |
| `ab36ffb0` | S15-C4 蓝图 §21（参考来源顺延 §22）+ 本简报 |

推送：`8c298d4d..ab36ffb0 consult-agent-m86 -> consult-agent-m86`（origin 与 mirror 各一条 fast-forward），
无 `--force`、无 `--amend`、无远端历史改写。

三端 SHA 核对（`git ls-remote <remote> refs/heads/consult-agent-m86`，逐字正则提取）：

| 远端 | SHA | 结论 |
| --- | --- | --- |
| origin（gitcode 同址） | `ab36ffb0b3d692f0324dcb621e50942ede8c2e59` | MATCH |
| gitcode | `ab36ffb0b3d692f0324dcb621e50942ede8c2e59` | MATCH |
| mirror（GitHub） | `ab36ffb0b3d692f0324dcb621e50942ede8c2e59` | MATCH |

## 七、阻塞与待拍板（延续，未代劳）

- 审计链 **seq1647 备份授权**：仍挂起；台账不写 `audit.*`，本轮扫描前后 `audit.audit_logs` 行数不变已取证。
- GitCode token 轮换；pagefile 迁 D 盘或固定大小；是否本机装 JDK21（`java-monolith-it` 仍未执行，本机仅 JDK17）。
- `pgcrypto.dll` 被 Application Control 拦截（58P01）：白名单 / 换签名 DLL。
- `.env` 的 `DATABASE_URL` 是否改为 `jl_s10_it`（本轮按要求未改；基座 + 预检已替代其必要性）。
- 既有清单：web TS6 试点 D1–D6、四套漂移 DDL（256/349/350/369）+339 选型、`role_permissions` 全量镜像、medical-qc 契约、限流选项 B、`formatMoney` 抽共享、Switch 文案 UX、Bun 升级版本与隔离模型。

## 八、轮末实测

- 本地 HEAD：C4 推送后 `ab36ffb0b3d692f0324dcb621e50942ede8c2e59`；其上仅叠加 C5 简报回填提交（只改本文件，不含代码）。
  最终 HEAD 以 `git log -1` 为准（简报不记录自身提交号，避免自指）。
- 推送前复核：根 `tsc --noEmit` = 0 error；`eslint-gate` = 1291 error / 511 文件（零新增债）；新文件定向 eslint 0。
- 三端 SHA（C4 推送后实测）：origin / gitcode / mirror 均 `ab36ffb0b3d692f0324dcb621e50942ede8c2e59` **MATCH**（逐字正则提取核对）；
  C5 回填后重测三端亦同值 MATCH。
- 工作区：仅未跟踪 `_s10_it_setup.sql`（历史重建脚本）与 `_rep_*`/`_msg_*`（已被忽略规则覆盖）。
- 院内主库：`0|0|0|0`、`audit.audit_logs=10`、`audit.events=2894`（本轮全程零写入，起点/末点一致）。
- 集成库 `jl_s10_it`：末态 `queue=0 events=0 ledger=3 metrics_daily=2`（3 行台账为 S11/S12 历史残留；
  metrics_daily 的 2 行是 C2 快照用例写入的 2026-12-13 医院/科室快照，属测试库预期产物；队列/事件零残留）。
- 新增阻塞：无（除待拍板项）。
