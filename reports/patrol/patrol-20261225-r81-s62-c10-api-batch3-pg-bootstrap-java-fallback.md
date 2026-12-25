# r81/S62 第 10 批：第三批直连迁移（29 处）· pg-integration 入简报硬清单 · Java monolith 侧 Cookie 兜底可判定实验 · 趋势卡片补强

> 本简报正文**不复写任何过程读数**（步数、通过/阻塞条数、耗时、调用点数一律指向摘要 JSON 或证据文件；少数必须写在正文的判断，均标注出处）。

## 0 本批四件事

- **①迁移**：第三批 `pages/admin` 直连页面迁到统一请求层，棘轮基线继续只降不抬。
- **②口径固化**：把「每批必跑 pg-integration」写进简报模板与 runbook 动作清单，并补「测试库自举」小节（手工 `pg_ctl` 起库、非服务、不开机自启）。
- **③可判定实验补角**：上一批只证了 BFF 侧无 Cookie 兜底，本批把 **Java monolith 侧**也做成可判定实验。
- **④产品待拍板之外的补强**：趋势卡片只做不依赖拍板的部分（混合序列、窗口参数以服务端为准），两个拍板项仍然不代答。

## 1 ①第三批迁移（29 个调用点）

**面**：28 个受版本管理的 `pages/admin` 页面文件 + 1 个特殊文件（见下文"一处存量问题"），共 29 个 raw `fetch` 调用点，全部为 GET、单调用、无 Blob/SSE/rawBody/upload 标记、无手写 `Authorization`、无 `signal` 分支。

**改法**：沿用第一、二批同一套机械替换——删掉 `fetch` + `resp.json()` + `json.code !== 0` 判定，改成 `setData(await get<T>('<相对路径>'))`；查询串原样保留在 path 里；`catch` 兜底文案、`setError`、`setData(null)` 全部不动；类型定义、UI、`qs/q` 构造、依赖数组零改动。

**行为差异（逐条写清，不用"看起来一样"糊过去）**：

1. 信封 `code !== 0`：原先页面自己判并 `setError(json.message || 兜底文案)`，现在由请求层抛 `ApiError` 走同一 `catch`——错误分支与数据置空等价，差异只在文案来源（信封无 `message` 时取 `ApiError` 默认文案，页面硬编码兜底不再兜这一路）。
2. HTTP 非 2xx/网络异常：原先 `resp.json()` 在 5xx HTML 上抛解析错误，现在抛带状态码与信封 message 的 `ApiError`，文案更准确。
3. 401：原先各页自己渲染"加载失败"，现在统一层清令牌跳登录（页面 `catch` 仍会跑一次 `setError`，被跳转覆盖）。
4. 成功态：`json.data as T` → `get<T>()`，同一 `data` 字段、同一 `T`。

逐文件清单、相对路径与泛型、行为差异表见 `docs/ops/api-layer-consolidation-batch3-20261225.md`。

**实测**（本机）：`web` 目录 `node ..\node_modules\typescript\bin\tsc --noEmit` **EXIT=0**；28 个改动文件逐文件扫 `fetch(` **残留 0**；`bun run scripts/ci/legacyApiPrefixCodemod.ts --gate` 读数 **1666**，基线已显式下调到 1666、差额 0、豁免清单 3 条命中 3 漂移 0。

**一处存量问题（只登记，未擅自处置）**：`web/src/pages/admin/Logs/index.tsx`（M132-C 管理员日志查询页）**从未入库**——`web/.gitignore` 的 `logs` 规则（本意忽略日志输出目录）在 Windows 大小写不敏感地命中了 `Logs/` 目录；该页当前也无任何路由/import 引用。它对门禁读数有实质影响：codemod 按磁盘扫描，迁移前它为基线贡献 1 处直连，这也是「HEAD 快照实测 1694 / 磁盘口径 1695」相差 1 的全部来源。是否修 ignore 规则并把该页正式入库、或确认废弃后删除，属仓库文件集变更，**列为待拍板**，本批不代答。

## 2 ②口径固化：每批必跑 pg-integration + 测试库自举

**简报模板**（`docs/ops/patrol-brief-template.md`，新增）把每批动作压成 9 步硬清单：测试库自举 → tsc/mvn → pytest → **pg-integration 必跑（严禁标 blocked:env）** → codemod 棘轮 → gate:all → closure → 双推 → ls-remote 三端实测；并固定简报骨架与四条写作纪律（不手抄数字、摘要红不许说绿、阻塞与红分开写、未跑不写成通过）。

**runbook 新增 §3.0 测试库自举**（`docs/ops/env-unblock-runbook.md`）：`pg_ctl -D C:\postgres\data2 ... start -w` → `pg_isready` 必须带 `-U` 与库名（不带会回落 OS 用户 `lenovo`，造出"假就绪"）→ `check-test-db.ts` 复核对象与迁移文件一致性 → `pg_ctl status`；附事实基线（`postgres.exe` 8,687,616 字节 / PG 16.15 / 数据目录 `data2` / 端口 5433）与三条纪律（连不上就记红、不注册 Windows 服务、误判要留痕）。

**本批实跑遇到的两件事（都写进 runbook 事实，不粉饰）**：

1. 会话中途两台 Windows 客户端离线，恢复后 **PG 实例已不在**：5433 无监听、无 `postgres` 进程。按 §3.0 手工 `pg_ctl` 拉起，启动日志显示上次为**非正常关闭**、实例自动进入恢复（`redo` 起点 `0/C55FF68`、`invalid record length at 0/C560068`）、随后 `数据库系统准备好接收连接`；`check-test-db.ts` 预检通过，`gate:all` 的 `pg-integration` 实跑通过。**这正是"库是手工进程、不会开机自启"的必然结果，属预期，不是可绕过的故障。**
2. 本机**应用控制策略拦 `pg_isready.exe`**（`应用程序控制策略已阻止此文件`，进程启动即失败）。因此就绪判定不依赖该二进制：改用 TCP 探测 + `check-test-db.ts`，两者都在本批实跑里跑通。此约束已记入 runbook，避免下一批把它当成"库挂了"。

## 3 ③Java monolith 侧 Cookie 会话兜底：可判定实验

**做法**（`scripts/ci/javaSessionFallbackProbe.mjs`，新增）：纯 Node 内置模块，**不启 Spring、不连库**，只对 monolith 源码事实做断言，因此不依赖 JDK21 也能跑、也能被后人重跑复核：

- A1 `SessionCreationPolicy.STATELESS`；A2 无 `ALWAYS` / `IF_REQUIRED`；A3 只从 `Authorization` 取 Bearer；A4 认证装配文件无 Cookie 读取；A5 **全量 `.java` 零 Cookie/会话读取**；A6 废弃的 `AuthInterceptor` 为空壳且未注册；A7 `/api/**` 走 `authenticated()`。

**结果**：7 条断言 **7/7 PASS**；负样本（临时目录里合成 `ALWAYS` + `JSESSIONID` + 拦截器 `setAuthentication`）**7/7 判红**（`allRed=true`），即探针有区分力、不是恒绿。

**边界（不夸大）**：monolith 的 pom 要求 Java 21，本机只有 JDK17，**运行态未执行**，证据里明写 `runtime.verdict=NOT_EXECUTED`，不冒充跑过；待补的运行态用例（MockMvc：只带 Cookie→401、裸请求→401、合法 Bearer→200）连同设计写在 `docs/ops/java-session-fallback-experiment-20261225.md` §6。证据：`reports/ci/java-session-fallback-probe-20261225.json`。

**与上一批的关系**：上一批证的是 BFF 侧"带 Cookie 的裸请求与完全裸请求判定一致"；本批证的是 monolith 侧**连 Cookie 通道都不存在**（无状态、无会话创建策略、零 Cookie 读取）。两侧合起来才敢说"不存在靠后端会话兜底的省事路线"；缺任一侧都只是半边结论。

## 4 ④趋势卡片：只做不依赖拍板的部分

新增两例（`web/src/components/healthProfile/__tests__/ProvenanceTrendCard.test.tsx`），实跑 `bun x vitest run` **7 passed**：

- **混合序列**：`present / absent / degraded` 同屏，顺序按服务端 `series`；`absent` 与 `degraded` 块剥离 ISO 时点后**均无 0 读数**；`present` 块仍带账本，证明不是整卡退化成占位。
- **窗口参数以服务端为准**：把响应改成 `windows=7 / stepDays=7` 后上屏「窗口 7 · 步长 7 天」，并断言**不出现**写死的「窗口 3 · 步长 30 天」——默认粒度属产品口径，前端不把它落成常量。

顺带修掉一处类型错误：原测试直接给只读字段赋值（`TS2540`），改为 `makeResponse(series, trendOver)` 传参；复跑 `web` tsc **EXIT=0**。两项待拍板（默认窗口粒度、未挂载历史子页是否挂回路由）已列表化写入 `docs/ops/health-profile-trend-20261223.md` §7，**不代答、不硬编码**。

## 5 门禁与收口

**`gate:all`（带 `--report`，干净树）**：`PASS`，摘要 `reports/gate-runs/gate-all-20261225-0554.json`（`dirty=false`、`ok=true`、`head=59e9e267`），机器写入的摘要区块见 `reports/patrol/patrol-20261225-r81-s62-c10-gate.md`（`report-sync` 逐字一致）。步数/通过/阻塞/耗时读数一律以该摘要为准，本简报不重复抄写。

**阻塞与红分开写**：本批 **fail=0**；未跑两项仍是 `java-monolith-it`、`monolith-mvn-test`，原因唯一且同一：本机无 JDK21。**没有**把 `pg-integration`、`pytest`、`mvn-compile` 之类算成"环境阻塞"——它们本批都是真跑真过。

**推送与三端**：5 笔提交推送区间 `994f90ed..0dfb055d`，origin 与 mirror 均 fast-forward；推送后立即 `git ls-remote` 实测三端同为 `0dfb055d`（`reports/ci/three-end-sha-20261225-c10.json`）。

**收口门禁（closure 档，带远端）**：在包含本简报的记账提交之后实跑，命令
`bun run scripts/ci/gateClosureCheck.ts --summary=reports/gate-runs/gate-all-20261225-0554.json --tier=closure`；
结论与 `checkedAtHead` 记入同批 `docs/ops/c10-closure-addendum-20261225.md`（下一笔仅记账提交），避免"结论写在还没提交的文件里"这类自欺。

## 6 仍未闭环 / 待拍板（只记录，不代答）

1. **`pages/admin/Logs` 忽略页处置**：修 ignore 规则并入档，还是确认废弃删除（影响仓库文件集与门禁扫描面）。
2. **趋势默认窗口粒度**（窗口数 × 步长天数）。
3. **未挂载的历史子页是否挂回路由**。
4. **java-monolith-it / monolith-mvn-test**：需 JDK21 运行时才能真跑；本批不装 JDK、不改环境策略。
5. 早前累积的其他待拍板项（含 809 行测试写入处置 A/B/C）仍无表态。

## 7 本批红线遵守情况

零写院内库、只 loopback、零真实出网；只追加、只 fast-forward，未 amend、未强推；未改 `gateBaseline` 与门禁阈值、未删用例、未放宽断言；未注册 PG 服务、未改 SAC/应用控制策略；未跑的一律写成"未跑"，不写成通过；精确 `git add`，未夹带无关文件；未回显任何 token/密码/DSN。

Copyright (c) 2026 杭州健澜科技有限公司
