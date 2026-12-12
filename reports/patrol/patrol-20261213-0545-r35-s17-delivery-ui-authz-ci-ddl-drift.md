# 巡检简报 r35 · S17「可观测上屏 + 权限面收尾 + CI 硬化 + 漂移只读报告」

- 时间：2026-12-13 05:45（UTC+8）
- 仓库：`D:\jianlan-repos\JLAIharnessos` · 分支 `consult-agent-m86`
- 起点 HEAD：`b53c6b8a7265c724f572c5bd3cba0a1a31facb8b`（三端 MATCH）
- 本轮代码提交：`247307492c5d4f478492dab269cfd13bba626c72`（+ 本简报追加提交）
- 推送方式：追加提交 + fast-forward，无 `--amend`、无强推

## 一、三端 SHA 核对（实测）

| 远端 | 命令 | SHA |
|---|---|---|
| local | `git rev-parse HEAD`（代码提交时点） | `247307492c5d4f478492dab269cfd13bba626c72` |
| origin（GitCode） | `git ls-remote origin refs/heads/consult-agent-m86` | `247307492c5d4f478492dab269cfd13bba626c72` |
| gitcode | `git ls-remote gitcode refs/heads/consult-agent-m86` | `247307492c5d4f478492dab269cfd13bba626c72` |
| mirror（GitHub） | `git ls-remote mirror refs/heads/consult-agent-m86` | `247307492c5d4f478492dab269cfd13bba626c72` |

结论：代码提交三端 + 本地 MATCH。最终 HEAD 以 `git log -1` 为准（本简报为追加提交，会前进一格）。

## 二、本轮交付内容

### S17-C1 前端告警面板接入投递可观测
- `web/src/api/anchorReview.ts`：新增 `AnchorAlertDeliveryView{ mode, channel, attempted, delivered, deduped, failed, transport, breaker, fallback, breakerAlerted, skippedByBreaker }` 及 `AnchorDeliveryTransport/AnchorDeliveryBreakerSnapshot/AnchorDeliveryLastRequest`；`AnchorAlertScanResult` 增可选 `delivery?`。
- `web/src/hooks/useAnchorReviewBoard.ts`：`scanAlerts` 改为记录 `lastScanDelivery{view, receivedAt}`（原样存服务端返回，不做二次计算），看板状态暴露 `lastDelivery / scanAlertReceivedAt`。
- `web/src/components/medicalQc/AnchorReviewBoard.tsx`：新增「告警投递出口可观测（服务端返回 · 前端不重算）」卡片 + `deliveryBanner` 五分支（熔断回落 / 出口未就绪 / 熔断中 / 半开恢复 / 正常）+ `formatCooldown`（仅秒↔分钟换算）+ 最近一次投递脱敏摘要（无请求时显式「未触达出口」）。
- 组件测试：`AnchorReviewBoard.test.tsx` 新增熔断态、半开恢复、off 回落 3 例 → 该文件 **17 passed**（153.7s）。

### S17-C2 权限面收尾（含一次越权回归拦截）
- `src/bff/authz.ts`：新增 `decideRoleAccess` 作为角色策略唯一判定入口；`hasAnyRole` 改为其薄包装（避免两套判定）。
- `src/bff/middleware/auth.ts`：`requireRole` 删除内联 `roles.some(...)`，改委托 `decideRoleAccess`，自身只保留 401/403 映射。
- **回归拦截（重要）**：初版 `decideRoleAccess` 把 admin 当直通豁免，全量单测立刻报 `superAdmin.test.ts > 普通 admin 访问 → 403，非超管` 失败——即院内 admin 可凭 admin 角色进入平台超管面（等保三级不可接受的越权）。已修正为**角色判定不做 admin 豁免**（admin 豁免只存在于 `decidePermission`），并补用例固定「admin 不满足 superadmin 角色要求 / 要求集合为空时仍放行」。
- `src/bff/routes/anchorReview.ts`：`/metrics/snapshot` 返回契约收敛，`rows` 由嵌套对象改为数组（此前返回 `{rows:{snapshotDate,rows}}` 脏形状）。
- 新增 `tests/unit/rolePolicySingleEntry.test.ts`（10 例：决策矩阵 + 源码棘轮，禁止 `c.user.roles.some(` / `roles.includes(r)` 旁路）。
- 新增 `tests/integration/anchor-alert-permission.test.ts`（12 例，真实 PG）：台账 act 401/403（仅 read、错域 metrics）、400（非法 action/缺 version/负 version/非法 JSON/非 UUID）、409 stale、422 RESOLVED 再 ACK、manage ACK 成功（status=ACKED / version=1 / acked_by=登录态 actor）、成功后旧 version 409 不回滚；快照 401 / 仅 manage 403 / 非法 body 400 零写入 / metrics 成功 200 且落库行数=返回行数。**12 passed**。
- 用例可重入修正：台账 fixture 改为 `ON CONFLICT ON CONSTRAINT uq_anchor_alert_window DO UPDATE`（此前 beforeAll 重跑撞 23505 使 8 例连带失败）。

### S17-C3 CI 硬化
- `.github/workflows/ci.yml`：8 个作业加 `timeout-minutes`（typecheck 10 / lint 10 / build 20 / web-build 25 / security-audit 15 / notify 5 / python-test 10 / integration 25）；`integration-test` 新增作业级 `concurrency: ci-integration-${{ github.ref }}`、`cancel-in-progress: false`（排队而非抢占，避免两 run 抢同一测试库）；在「初始化数据库」之后、「启动 BFF 基座」之前插入独立 step「测试库预检（对象存在性 + 迁移文件一致性，只读）」（`TEST_DATABASE_URL=…/jl_ci_it`，失败非零即中止，后续 `bun test` 不启动）。
- 新增 `tests/unit/ciIntegrationGate.test.ts`（6 例，解析 ci.yml）：预检 step 必须存在且严格早于集成测试、env 只指向 `jl_ci_it`、预检 run 不含 DDL/DML 关键字、作业级并发组参数、全部作业正整数超时、needs 拓扑。**6 passed**。

### S17-C4 漂移 DDL 只读比对报告（只出报告，不动库）
- 报告：`reports/design/2026-12-13-ddl-drift-readonly-report.md`（22.4 KB）；探针：`scripts/ci/ddl-drift-probe.ts`（19.7 KB，连接层 `default_transaction_read_only=on` + 写语句前缀二次拦截）。
- 核心结论：四个锚定对象（`anchor_review_queue/events`、`anchor_alert_ledger`、`anchor_gap_metrics_live/dept_live`）在 `jl_s10_it`、`jlmedaios` 与迁移声明之间**列/索引/约束零差异**；唯一结构分叉是集成库缺 `trg_anchor_queue_updated_at`（根因：基座 `public.set_updated_at()` 缺失，388 迁移条件分支降级）。
- 口径校正：任务书点名的 256/339/349/350/369 实为随访/孪生/满意度/治理/运营模块，锚定对象实际由 **388/389/390** 定义；两组均纳入比对。旁证组集成库缺失声明对象 8 个、院内库缺 7 个 + 满意度旧基座部分落地。
- 选型给出 A/B/C 三方案（A=冻结只读基线暂不动库，B=基座归一后按序受控重放、集成库先行演练，C=手工补对象，不推荐）。**选型待拍板**。

## 三、门禁实测（本轮全部实跑）

| 门禁 | 命令 | 结果 |
|---|---|---|
| 根 tsc | `node node_modules/typescript/bin/tsc --noEmit` | exit 0 |
| web tsc | `web` 目录同命令 | exit 0 |
| lint 棘轮 | `node scripts/ci/eslint-gate.mjs` | 1291 error / 511 文件，**零新增** |
| 根单测 | `node scripts/ci/run-unit-tests.mjs` | files=2222/2222 tests=17446 pass=17446 fail=0，135.9s，chunks=23 |
| golden | `bun run eval:golden …` | PASS（P0/P1/P2 全 100%），exit 0 |
| pytest | `services-python\.venv\Scripts\python.exe -m pytest tests/ -q` | 28 passed |
| Java 聚合 | `mvn -B compile -DskipTests`（JAVA_HOME=jdk-17.0.19.10-hotspot） | BUILD SUCCESS（34.5s） |
| PG 集成 A | ledger/dept-metrics/gap-metrics/review-query/review-queue/status-since | 32 pass / 0 fail |
| PG 集成 B | `anchor-e2e-acceptance`（timeout 30000） | 6 pass / 0 fail，清理后四表 0 |
| PG 集成 C | alert-delivery / permission-matrix / permission-surface | 20 pass / 0 fail |
| PG 集成 D | permission-surface-ext + anchor-alert-permission | 25 pass / 0 fail |
| 前端定向 | `vitest run …/AnchorReviewBoard.test.tsx` | 17 passed |

单测基线更新：2220 文件 / 17430 例 → **2222 文件 / 17446 例**（新增 ciIntegrationGate 6 + rolePolicySingleEntry 10）。

## 四、数据面取证

- 院内主库 `jlmedaios`（只读查询）：`anchor_review_queue|anchor_review_events|anchor_alert_ledger|anchor_gap_metrics_daily` = `0|0|0|0`，`audit.events=2894`，`audit.audit_logs=10` —— **零写入，与前轮一致**。
- 集成库 `jl_s10_it` 为唯一写入目标（显式 `TEST_DATABASE_URL`）；e2e 收尾自证四表清空。
- 开关：`ANCHOR_ALERT_DELIVERY` 默认 off；`MEDMUSE_ANCHOR_REFUSAL`、`anchorSla`、`anchorP0Backlog` 均未改默认；webhook 测试仍只用 loopback mock（零外发）。

## 五、遗留与待拍板（不代劳）

1. 审计链 seq1647 备份授权（未授权前不写 `audit.*`）。
2. GitCode token 轮换；pagefile 迁 D 盘或固定大小；是否本机装 JDK21；`pgcrypto.dll` 白名单/换 DLL；`.env` 的 `DATABASE_URL` 是否改 `jl_s10_it`。
3. 四套漂移 DDL 选型（见 C4 报告方案 A/B/C）。
4. 既有清单：web TS6 试点 D1–D6、`role_permissions` 全量镜像语义、medical-qc 契约、限流选项 B、`formatMoney` 抽共享、Switch 文案 UX、Bun 升级与隔离模型、角色策略是否继续扩到其它域。
5. `java-monolith-it` 仍未执行；`createdb.exe/pgcrypto.dll` 拦截如实登记。

## 六、下一阶段（S18 建议）

- 观测面：把熔断/投递指标接 `/metrics/live` 侧汇总，让值班单页可看「投递健康度」而不必进告警面板。
- 权限面：把 `decideRoleAccess` 推广到其余自带 `roles.includes` 的域（先做源码棘轮盘点，再逐域收口）。
- 数据面：等 C4 选型拍板后，再决定是否在集成库演练基座归一。
