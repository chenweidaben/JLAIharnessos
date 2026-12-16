# GitHub Actions 首轮运行 · 备料与口径（r77 / S58-C2，**本轮未触发**）

> 状态：**只备料，未触发**。远端 Actions 至今从未跑过首轮（真空白）。触发会消耗 Actions 分钟，
> 需用户单独授权；本仓不做任何 `workflow_dispatch`、不推 tag、不点 Re-run。
> 依据：`.github/workflows/ci.yml`、`pages.yml`、`release.yml`、`scripts/ci/ciWorkflowPolicy.ts`（逐行读过）。

## 1. 首轮触发前自检清单（本地可查，不含"触发"动作）

| # | 检查项 | 判定方式 | 本轮读数 |
| --- | --- | --- | --- |
| 1 | workflow 文件语法可解析 | YAML 缩进/`on:`/`jobs:` 结构目视 + 本地门禁跑过 | 3 份：`ci.yml`（25846 B）、`pages.yml`（6281 B）、`release.yml`（2258 B） |
| 2 | 分支在触发器名单内 | `on.push.branches` 含 `consult-agent-m86` | 是（`master/main/develop/consult-agent-m86`） |
| 3 | step 顺序与策略一致 | `checkCiGateSteps(REPO_ROOT)`（`scripts/ci/ciWorkflowPolicy.ts`，由 `tests/unit/authzBypassCiStep.test.ts`、`auditChainGateWiring.test.ts` 在单测全量内调用） | 本地单测 PASS（`unit-full` 绿） |
| 4 | 本地等价门禁全绿 | `bun run gate:all` 全量 | r76：`ok=true`、fail=0（32 步口径，见摘要 `stepCounts`） |
| 5 | 依赖版本与 CI 声明一致 | 比对 `env.BUN_VERSION/NODE_VERSION` 与本机 | **不一致，见 §6.3**（本地 bun 1.2.0 / node 22，CI 同为 1.2.0 / 22；`release.yml` 却是 1.4.2 / 20） |
| 6 | 无写主库路径 | `envIsolationGuard` + `pgClientTarget` + 审计链门禁 | 本地三条均 PASS；CI 用 `jl_ci_it`（service container） |
| 7 | 无隐式联网断言 | `healthProfileSwitchDrill`（loopback mock）+ `C1` dry-run | 本地 PASS（演练期 `networkUsed=false`） |

## 2. secrets / 权限依赖（首轮唯一需要"账号面"的地方)

| 用途 | 来源 | 说明 |
| --- | --- | --- |
| `secrets.GITHUB_TOKEN` | `security-audit` job（`ci.yml` 唯一 `secrets.` 引用） | 仓库自带、无需人工配；默认只读，够用 |
| Pages 部署 | `pages.yml`：`permissions: contents: read` + `pages: write`/`id-token: write` | **仅 `master` 触发**；`consult-agent-m86` 首轮不会跑到 |
| Release | `release.yml`：`permissions: contents: write`，触发是 `tags: ['v*']` 或 `workflow_dispatch` | 首轮不推 tag ⇒ 不会跑 |
| 数据库 | `integration-test` 用 `services: postgres:16`（`jl_ci_it`，`postgres/postgres@127.0.0.1:5432`） | 全部走 CI 容器，**不连院内库、不用 secret** |
| Python 依赖 | `pip install -r services-python/requirements.txt` | 无私有源、无 token |

结论：首轮**不需要新增任何 secret**；只要仓库 Actions 处于启用状态、默认 `GITHUB_TOKEN` 权限未被收紧到只读以外（当前用法只需读），即可跑。

## 3. 预期读数（首轮该看到什么；全部标注"预期"而非读数）

- job 数 11（`typecheck/lint/unit-test/integration-test/security-audit/build/web-build/notify/java-aggregate/java-monolith-it/python-test`），DAG：`typecheck → {lint, unit-test, integration-test, python-test}`，`build` 依赖 `[lint, unit-test, integration-test]`，`notify` 依赖前 7 个；
- 单个 job 超时上限：`unit-test` 20 分、`integration-test` 25 分、`java-monolith-it` 40 分、`python-test` 12 分，其余 5–25 分；
- 首轮**预计**总耗时量级：与本地 `gate:all` 的 `529.3s` 不同源（CI 多跑 Java/前端/集成三块），只能给"数分钟到十几分钟量级"的预估，**不写成读数**；真实耗时以首轮 run 的 `duration` 为准；
- 每条门禁 step 的通过形态：`Run <name>` 绿 + 不出现 `::warning::` 降级（`ci.yml` 全部 step 禁 `continue-on-error`/`if`/`|| true`，由 `ciWorkflowPolicy.ts` 第 4 条机检）。

## 4. 关键结论：CI 侧 pytest 环境坏 = **fail**，不是 **blocked**

口径对照（两套系统，不可混读）：

| | 本地编排器 `gateAll` | 远端 Actions `python-test` |
| --- | --- | --- |
| 判定机制 | `blockedExitCodes:[3]` → `status:'blocked'`、`blocked:'env'`、`exitCode:null`、整体 `ok` 可保持 true | **只有 0=success / 非 0=failure**，没有 blocked 概念，也没有 `continue-on-error` 可用（被策略禁止） |
| pytest 步实际命令 | `bun run scripts/ci/pyPytestStep.ts`（先预检，环境坏 → exit 3） | `cd services-python && pytest tests/ -v`（**直跑，不经包装**） |
| 环境坏了会怎样 | 记 `blocked:env`，摘要写"未跑"，不算通过 | **job 红**，与"用例真失败"在 UI 上同形 |

因此：**CI 侧环境坏会被记成 fail（红），而且从 run 页面颜色上无法与"测试真失败"区分。**
这是刻意的、已声明的差异（`scripts/ci/ciWorkflowPolicy.ts` L329–331 原文注明：CI 侧仍是 setup-python + 直接 pytest，不走本包装）。

判读纪律（首轮若 `python-test` 红，必须按此分辨，不许默认"CI 环境一定好"）：

1. 看 pytest 汇总行：出现 `=== N passed ===`/`collected N items` ⇒ 环境是好的，红在**用例**；出现 `ModuleNotFoundError`/`ImportError`/`command not found`/`pip ... ERROR` ⇒ 红在**环境/依赖**；
2. 看前一步 `Install dependencies` 是否绿：它红则 pytest 根本没跑（这一步红=环境问题，不是测试问题）；
3. 只读日志不重跑：重跑消耗 Actions 分钟，需授权。

为什么 CI 不能照搬本地包装（写清结论，防"顺手改 CI"）：CI runner 是**全新镜像**，`services-python/.venv` 根本不存在，
`pyPytestStep.ts` 的 `PY_VENV_MISSING` 会把"正常无 venv"判成 blocked（exit 3）→ 在 Actions 里照样是红，等于把
"环境坏"和"没 venv"混在一起且毫无收益。要做"CI 也能分环境/用例"，得给包装加"系统解释器模式"，那是另一个方案，本轮不做。

## 5. 失败处置与回滚

| 场景 | 处置 |
| --- | --- |
| 首轮红在**环境/依赖**（第 4 节判读 1/2） | 只读日志定位（runner 侧），本地复现同一命令；修 workflow 或引脚版本 → **下一次**运行才验证，不做同轮重跑 |
| 首轮红在**用例/门禁** | 当成本地缺陷处理：本地 `gate:all` 复现 → 修代码 → 本地全绿 → 再走一次远端验证 |
| 首轮红在**策略机检**（`check-code-quality`） | 说明 `ci.yml` 与 `ciWorkflowPolicy.ts` 漂移：改 workflow 迁就策略，**不许**放宽策略/阈值 |
| 首轮因超时被杀 | 先查是否真的慢（本地耗时对照），**不许**直接上调 `timeout-minutes`；上调属"阈值改动"，需用户批准 |
| 需要"撤销触发影响" | Actions 本身无状态可回：删 run 记录不改变仓库；真要回滚是**回滚 workflow 文件的那次提交**（`git revert` + 推送），禁 `--amend`/强推 |
| 误触发 | 立即 `Cancel workflow`（管理员操作，属外部动作，需用户点头）；本轮不预置任何触发命令 |

## 6. 首轮前发现的真实差异（如实登记，不修只记）

1. **`release.yml` 存在降级通道**：`bun test || echo "::warning::测试存在 CI 环境差异问题，暂不阻塞发版..."` ——
   发版流水线里测试失败只出 warning 不阻塞。`ci.yml` 侧由策略第 4 条禁止该写法，但 `release.yml` **不在**该机检范围。
   首轮若只跑 `ci.yml`（push 到分支）不受影响；但只要推 `v*` tag 就会命中这条。**建议**：把 `release.yml` 一并纳入
   `ciWorkflowPolicy` 机检（属新门禁，需批准，本轮不做）。
2. **Bun/Node 版本双轨**：`ci.yml` 用 bun 1.2.0 / node 22；`release.yml` 用 bun **1.4.2** / node **20**。
   同一提交在两套流水线上可能表现不同（`bun test` 行为差异是已知风险面）。
3. **Python 版本与 pytest 版本双轨**：CI 用 Python **3.11** + `requirements.txt` 里 `pytest>=8.0`（无上界，实际拉到最新）；
   本地是 3.13.18 + pytest 9.2.0、`46 passed`。⇒ 首轮 `python-test` 若有红，**先怀疑版本差**，不是先怀疑用例。
4. **`python-test` 无 DB 依赖**（实测 grep：`services-python/tests` 无 `conftest.py`、无 `DATABASE_URL`/`psycopg` 引用）⇒
   该 job 只受 `pip install` 与解释器版本影响；所以"CI 侧环境坏"的真实入口是 **pip 网络/依赖解析**，不是数据库。

## 7. 本轮明确不做

- 不 `workflow_dispatch`、不 push、不推 tag、不点 Re-run（会消耗 Actions 分钟，需单独授权）；
- 不改任何 `timeout-minutes`、不加 `continue-on-error`、不在 workflow 里放 `|| true`（策略明令禁止）；
- 不改 `ciWorkflowPolicy.ts` 的 `GATE_STEPS` 与 `gateBaseline`；
- 不根据"预期读数"写"已通过"——首轮结论只能来自真实 run 的日志与 duration。
