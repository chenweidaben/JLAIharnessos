# 巡检简报模板与每批必做动作清单（r81/S62 第 10 批定稿 · 2026-12-25）

> 用途：每晚/每批巡检写简报时按本模板起稿；**动作清单是硬约束**，漏一项视为该批未收口。
> 简报本体仍受 `gateSummaryReportCheck` 机检约束：门禁数字只许来自摘要区块，正文不许手抄数字。

## 1 每批必做动作清单（按顺序，缺一即未收口）

| # | 动作 | 命令 / 判定 | 机检兜底 |
| --- | --- | --- | --- |
| 1 | 测试库自举 | `pg_ctl -D C:\postgres\data2 start` → `pg_isready -U postgres -d jl_s10_it` → `check-test-db.ts` | 连不上即 `gate-3` 红（如实记，不许改 blocked） |
| 2 | 类型与编译 | 根 `node node_modules/typescript/bin/tsc --noEmit`；`web` 同命令；`services-java` 的 `mvn -B compile -DskipTests` | `gate:all` 的 typecheck-root / typecheck-web / mvn-compile |
| 3 | Python 单测 | `services-python\.venv\Scripts\python.exe -m pytest tests/ -q` | `gate:all` 的 `pytest` |
| 4 | **PG 集成批次（必跑）** | `bun run scripts/ci/run-integration-tests.ts --batch=anchor-b --timeout 20000`（`TEST_DATABASE_URL=...jl_s10_it`、`PGSSLMODE=disable`） | `gate:all` 的 `pg-integration`，**不许**标 `blocked:env`，红了就是红 |
| 5 | 直连棘轮 | `bun run scripts/ci/legacyApiPrefixCodemod.ts --gate` | 打印 `fetch=N｜基线=M｜差额｜PASS` + `[exempt] 清单/命中/漂移` |
| 6 | 全量门禁 | `bun run gate:all -- --report=reports/patrol/patrol-<日期>-<批次>.md`（验收用 fail-fast，`--keep-going` 只用于取全貌，不得当验收证据） | `report-sync` 逐字比对简报区块与最新摘要 |
| 7 | 收口门禁 | `bun run scripts/ci/gateClosureCheck.ts --summary=<摘要> --tier=closure`（**带远端**） | 要求 HEAD==origin==mirror、摘要 `dirty=false`、`head..HEAD` 只落记账集 |
| 8 | 双平台推送 | `git push origin consult-agent-m86` → `git push mirror consult-agent-m86` | 推送输出只是"没报错"，**不算**一致 |
| 9 | 三端 SHA 实测 | `git ls-remote origin refs/heads/consult-agent-m86` + `git ls-remote mirror ...` 与本地 `git rev-parse HEAD` 逐字比对，落 `reports/ci/three-end-sha-<日期>-*.json` | 只认 ls-remote 实测，禁止凭 push 输出宣称一致 |

**第 4 项单独强调**：`pg-integration` 曾经因为一个错误的"环境不可用"判断被登记成 `blocked:env`，
连续多批没跑却一直"不算红"。2026-12-25 起它进 `kind=toolchain` 必跑，跑红即红。
写简报时**不许**再出现"PG 不可用所以跳过"的说法；实例没起就是红，写明原因即可。

## 2 简报骨架

```markdown
# r81/S62 第 N 批：<一句话主题>

> 本简报正文不复写任何过程读数（步数、通过/阻塞条数、耗时、文件数、用例数一律指向摘要 JSON 或证据文件）。

## 0 本批做了什么（3–4 条）
## 1 <P0 项>：结论 + 证据路径
## 2 <P1 项>：结论 + 证据路径
...
## N 环境与待拍板（只记录，不代答）
## N+1 仍未闭环（运行态未取证 / 缺 JDK / 缺凭据 / 待拍板）

<!-- gate-summary:begin -->  ← 由 gate:all 自动注入，不要手写
<!-- gate-summary:end -->
```

写作纪律：

1. **不写不可回溯的数字**。正文出现"N 个文件/N 条/N 例"必须能回溯到摘要 facts 或证据文件，否则 `REPORT_COUNT_UNTRACEABLE`。
2. **摘要红就不许说绿**。出现"全 PASS / 全绿"字样而摘要为 FAIL → `REPORT_CLAIM_CONTRADICTS_RED`（连"未全绿"这种带否定的写法也会被判，因为它不做语义分析——直接换成"存在红步骤"）。
3. **阻塞与红分开写**。`blocked:env` 是"没跑"，`fail` 是"跑了没过"；两者都不许写成通过，但含义不同。
4. **纠正过的错误要留痕**。判错过的环境结论、先写后测的口径错误，在简报里写"先前误判 → 实测结论 → 已改的落点"，不抹掉。
5. **计数必须指到命令**。正文凡出现"N 个文件 / N 个调用点 / N 例"，必须在同一节气一行写上产出该数的**可复跑命令**（台账里同样要有），否则视为手写数字，按不可回溯处理。
6. **复述命令用占位符**。文档里要举例说明某条命令时，一律写成占位符形态（主机、账号、库名用 `<host>` / `<user>` / `<db>` 之类的尖括号占位），**不要写可被第 15 条「PG 客户端身份前置断言」识别的真实命令字面量**——该门禁扫 `docs/`、`scripts/`、`tests/`、`deploy/`、`.github/workflows`，写一次就判红一次。第 10、11 批已各踩一次，第 12 批起把这一条写进模板作为开工自检：**写文档前先问一句"这句话里有没有能被扫描器认出来的命令字面量"**。

## 3 待拍板事项的写法

- 只记录"是什么、影响面、备选路径"，**不代答、不硬编码猜测值**。
- 一旦用户拍板，就在对应文档里改成定稿并注明拍板时间与结论来源，简报里只引用结论。
- 当前挂起项见 `docs/ops/pending-decisions-20261222.md`（第 9 项已于 2026-12-25 按实测撤销）。
