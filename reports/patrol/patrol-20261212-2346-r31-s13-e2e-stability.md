# 巡检简报 r31 · S13「端到端验收 + 稳定性治理」

- 时间：2026-12-12 23:46（Asia/Shanghai）
- 仓库：`D:\jianlan-repos\JLAIharnessos`，分支 `consult-agent-m86`
- 起点 HEAD：`e4cb5a3a736cbc8c6575e4a6b82129536f96deb2`（三端 MATCH）
- 本轮主题：全链路 E2E 验收 + 上轮 2 例根单测 flaky 的根因治理与 3 轮复跑

---

## 1. 门禁实跑（全绿）

| 门禁 | 命令口径 | 结果 |
| --- | --- | --- |
| 根 tsc | `node node_modules/typescript/bin/tsc --noEmit` | exit 0 |
| web tsc | `web/` 下同命令 | exit 0 |
| lint 棘轮 | `node scripts/ci/eslint-gate.mjs` | **1291 error / 511 文件**（与基线一致，未新增债），exit 0 |
| 根单测 | `node scripts/ci/run-unit-tests.mjs` | **3 轮连续全绿**：`files=2212/2212 tests=17343 pass=17343 fail=0`，耗时 179.4s / 142.2s / 128.7s |
| golden eval | `bun run eval:golden …`（clinic-gate-v1，基线指纹 `c393610ce1924075`） | PASS，P0 4/4、P1 4/4、P2 2/2，0.0950 元 |
| pytest | `services-python` + `.venv\Scripts\python.exe -m pytest tests/ -q` | 28 passed / 1 warning |
| Java 聚合 | `services-java` + JDK17 + `mvn -B compile -DskipTests` | BUILD SUCCESS，42.8s |
| PG 集成（批次 A） | `DATABASE_URL=…/jl_s10_it` + 6 个 anchor 集成文件 | **32 pass / 0 fail**（19.7s） |
| PG 集成（批次 B） | 同库 + `anchor-e2e-acceptance.test.ts` 单独成批 | **6 pass / 0 fail**（13.2s），跑完四表恢复空表 |
| 前端定向 | `web` + `bun x vitest run src/components/medicalQc/__tests__/AnchorReviewBoard.test.tsx` | 14 passed（130s） |

> 未改动任何 CI 阈值 / `testTimeout` / 断言强度；根单测本地门禁口径登记为
> `node scripts/ci/run-unit-tests.mjs`，基线 `files=2212 / tests=17343 / fail=0`（较 r30 的 17342 例 +1，来自本轮新增的只读打标用例）。

---

## 2. S13-C1 稳定性治理：上轮 2 例 flaky 的根因（全部实测，未放宽任何断言/超时）

### 2.1 `wormArchive` P5-5 / P5-11 / P5-12（3 例撞 5s 用例预算）

- 根因**在被测生产代码**：`src/bff/aggregators/wormStore.ts::FileWormStore.put()` 在 `platform === 'win32'` 时
  执行 `execSync('attrib +R "<file>"', { timeout: 1500, killSignal: 'SIGKILL' })`。
- 实测（同机同文件，3 次）：

| 调用方式 | 第 1 次 | 第 2 次 | 第 3 次 |
| --- | --- | --- | --- |
| `cmd /c attrib +R`（PowerShell 直调） | 0ms | 0ms | 0ms |
| `execSync('attrib +R')`（Node v22） | 650.9ms | 270.2ms | 282.0ms |
| `execSync('attrib +R')`（Bun 1.2.0） | 345.0ms | **4457.7ms** | **4352.2ms** |
| `fs.chmodSync(0o444)`（Bun） | 2.8ms | 1.2ms | — |
| `fs.chmodSync(0o444)`（Node） | 1.6ms | 1.4ms | — |

  结论：不是 AV / 文件系统抖动（同机 `Flush(true)` 基准 0–1ms、`attrib` 经 cmd 直调 0ms），而是
  **Bun 在 Windows 上的同步子进程路径**；P5-5（2 put + 1 dup）≈3s、P5-11（3 put）≈4.9s、P5-12≈4.8–5.2s，正好撞 5s。

- 改造：只读加固改 `fs.chmodSync(0o444)`（Windows 上等价置 `FILE_ATTRIBUTE_READONLY`，可断言 `mode & 0o200 === 0`，
  `rmSync(force)` 仍可回收）；保留 `WORM_READONLY_MODE=off` 逃生开关与 `readonlySettled()` 显式等待钩子，
  语义「只读属性是加固、失败不阻断落盘」不变。
- 新增确定性断言：`put` 返回后文件已落盘且（win32）只读；连续 5 次 put 总耗时 < 4s（旧实现单次即 1.5s×5=7.5s）；
  文件 57 → **58 例全绿**，整文件 16.2s（此前 19.5s+ 且含 3 例 5s 超时）。

### 2.2 `queryCache` TTL 两例（真实时钟敏感）

- 根因：`tests/unit/queryCache.test.ts` 用 `createCache(30)/(40)` + 真实 `sleep(60)`/`sleep(20)`，
  40ms TTL 只留 20ms 余量，进程调度抖动即 miss；文件头注释「不等待真实时间流逝」与实现自相矛盾。
- 改造：`createCache(ttlMs, { now })` 注入时钟（默认 `Date.now`，行为零变化）；两例改用可推进假时钟，
  断言 `29ms 命中 → 30ms 恰好过期 → 回拨不复活 → 重写后 39ms 命中 → 40ms 过期`，**全程零 sleep**；
  另一份 `tests/unit/bff/queryCache.test.ts`（16 例同步断言）未受影响，两文件 16 pass。

---

## 3. S13-C2 全链路 E2E（`tests/integration/anchor-e2e-acceptance.test.ts`）

链路：证据缺口入队 → 科室取件 → 认领 → 复核 → 关闭 → 指标回落 → 告警扫描留痕 → 台账 ACK/ESCALATE/RESOLVE。
全部断言走**真实路由 handler**（`anchorReviewRoutes` + `newCtx` 注入 admin 身份）。

| 步骤 | 断言要点 | 结果 |
| --- | --- | --- |
| 1 入队 | 3 条缺口 OPEN；同 `dedupe_key` 重复命中 `occurrence_count 1→2`；`ENQUEUED` 事件 3；`scope=dept` 出现两科室 | pass |
| 2 科室取件 | `claim-next(department=甲)` claimed=2 且 id 精确匹配；再取 0；乙科室仍 OPEN；`CLAIMED` 事件 2 | pass |
| 3 认领 / 拒绝 | `release`→`claim` 成功；**陈旧 version → 409(40900)**；CLAIMED 再 claim、OPEN 直接 review → **422(40000)** | pass |
| 4 复核 → 关闭 | `REVIEWED`（结论+说明落库）→`CLOSED`；OPEN 以 REMEDIATED 关闭 → **422**；`REVIEWED/CLOSED/RELEASED` 事件各 2/2/1 | pass |
| 5 指标回落 | ALL 行 **claimed 2→0、closed 0→2、open 1**、滞留≈0（before/after 全量 JSON 已打印留证） | pass |
| 6 告警扫描 | 200h 前首次观测的 P0 进入 `slaOverdue`、`p0Backlog≥1`、`ledgerCount≥2`（科室行 + 医院级 `-` 行） | pass |
| 7 台账幂等 | 同窗口重扫不新增行，`detections 1→2`、`version` 递增；**扫描前后 `audit.audit_logs` 行数不变**（台账不写审计链） | pass |
| 8 台账处置 | ACK→ACKED → ESCALATE→ESCALATED(level 1) → RESOLVE→RESOLVED；旧 version → **409**；RESOLVED 后 ACK（版本正确）→ **422**；同窗口重扫按设计重开为 OPEN 且 `resolved_at` 清空 | pass |

隔离与安全口径（本轮新增）：
- `beforeAll` / `afterAll` 对 `anchor_review_queue / anchor_review_events / anchor_alert_ledger /
  anchor_gap_metrics_daily` 执行 `TRUNCATE … RESTART IDENTITY`：起点四表为 0，**跑完实测 `queue=0 ledger=0 md=0`**（恢复空表）。
- 因含全局 TRUNCATE，**必须单独成批**：与其余 6 个 anchor 文件并跑会互相干扰（实测并跑 36 pass/2 fail，拆分后 32 pass + 6 pass）。
- **主库 fail-closed 守卫**：仓库根 `.env` 的 `DATABASE_URL` 默认指向院内主库 `jlmedaios`，用例检测到库名即
  import 阶段抛错（不 skip、不 TRUNCATE、不造数）；实测守卫触发时主库 `queue=0 / ledger=0 / audit.events=2894` 前后不变。

---

## 4. 事故复盘（如实登记）：一次误连主库的执行

- 现象：本轮在**未显式设置 `DATABASE_URL`** 的一次试跑中，bun 自动加载仓库根 `.env`（`DATABASE_URL=…/jlmedaios`），
  该次 E2E 因此在院内主库上创建/删除过夹具行。
- 影响核查（实测）：`jlmedaios` 的 `medmuse.anchor_review_queue=0`、`anchor_review_events=0`、
  `anchor_alert_ledger=0`、`anchor_gap_metrics_daily=0`；`audit.audit_logs=10`（最新一条为 2026-10-17，**今日无新增**）；
  `audit.events=2894`（与基线一致）。→ **无数据残留、无审计链写入**。
- 处置：立即为该用例加主库 fail-closed 守卫并复测拦截生效；后续所有集成批次一律显式 `DATABASE_URL=…/jl_s10_it`。
- 遗留风险（待拍板）：`web`/根 `.env` 默认库名仍指向主库，任何人直接 `bun test tests/integration` 都可能误连；
  建议把开发默认库改为 `jl_s10_it` 或在测试基建统一加同一守卫（**未擅自修改用户 `.env`**）。

---

## 5. 环境阻塞与挂起项（照旧，不粉饰）

| 项 | 状态 |
| --- | --- |
| 审计链 seq1647 备份授权 | **挂起**：台账刻意不写 `audit.*`，等授权后再挂钩 |
| `java-monolith-it` | 未执行：本机仅 JDK17（全盘无 JDK21），JDK21 替代方案走 CI 作业 |
| `pgcrypto.dll` | 本机 `audit.audit_logs` 写入仍被 Application Control 拦截（SQLSTATE 58P01），未改断言 |
| `MEDMUSE_ANCHOR_REFUSAL` | 保持默认关闭 |
| 通知外发 | `anchorSla` / `anchorP0Backlog` 默认 false（本轮日志可见「开关关闭，跳过 1」） |

---

## 6. 待用户拍板清单（沿用 + 本轮新增）

1. 审计链 **seq1647 备份授权**（台账挂审计的前提）。
2. GitCode token 轮换（历史明文 token 曾落在 `.git/config`，现走 SSH，吊销/重发需登录）。
3. pagefile（`C:\pagefile.sys` 20,037MB 弹性膨胀曾致 C 盘 ENOSPC）迁 D 盘或设固定大小。
4. 是否本机装 JDK21（`winget install --id Microsoft.OpenJDK.21 -e`），或仅依赖 CI 的 `java-monolith-it`。
5. `pgcrypto.dll` 白名单 / 换签名 DLL（机器级策略变更）。
6. **（新增）测试默认库**：是否把 `.env` 的 `DATABASE_URL` 从 `jlmedaios` 改为 `jl_s10_it`，或在测试基建统一加主库守卫。
7. 既有清单：web TS6 试点 D1–D6、四套漂移 DDL（256/349/350/369）+339 选型、`role_permissions` 全量镜像、
   medical-qc 契约与权限口径、限流选项 B、`formatMoney` 抽共享、Switch 文案 UX、Bun 升级版本与隔离模型。

---

## 7. 提交与三端核对

- 本轮提交（只追加，无 `--amend`、无强推）：
  - `S13-C1`：`wormStore` 只读打标改 `chmod`＋`queryCache` 时钟注入＋用例确定性化。
  - `S13-C2`：全链路 E2E 用例（含 409/422、TRUNCATE 隔离、主库 fail-closed 守卫）。
  - `S13-C3`：蓝图 §19 + 本简报。
- 提交链：`e4cb5a3a`（r30 末）→ `68fbf862`（C1 稳定性治理）→ `1c8463de`（C2 全链路 E2E）
  → `e7222840`（C3 蓝图 §19 + 本简报）→ 本提交（仅回填下表 SHA，纯文档）。
- 三端 SHA 实测（推送后逐字核对 `refs/heads/consult-agent-m86`，只追加提交 + fast-forward）：

| 远端 | SHA | 与本地 |
| --- | --- | --- |
| 本地 HEAD | `e7222840d50d11166cccfb4dab2ee956775bfed3` | — |
| origin（gitcode 同址） | `e7222840d50d11166cccfb4dab2ee956775bfed3` | **MATCH** |
| gitcode | `e7222840d50d11166cccfb4dab2ee956775bfed3` | **MATCH** |
| mirror（GitHub） | `e7222840d50d11166cccfb4dab2ee956775bfed3` | **MATCH** |

---

## 8. 下一轮候选（r32）

1. S14：把「主库 fail-closed 守卫」抽成共享测试基建（`tests/integration/_guard.ts`），并对全部集成文件生效（需先拍板第 6 项）。
2. 复核队列的告警台账与看板联动：台账窗口可配置化（1/6/24/72h）与前端窗口切换。
3. `wormAuto` / `worm-e2e` 的真实 fs 路径复跑一次跨进程自动检测（验证 `chmod` 后 `autoDetect` mtime 语义无回归）。
4. 继续等 seq1647 授权后再做 S15「审计链挂钩」。
