# r81/S62 第 10 批 · 12-27 补跑收口留痕

> 收口基准：`gate-all-20261227-0644.json`（干净树、head=`74d1e961`）→ 本文件所在提交之前的最后一次推送把 HEAD 推到 `af67f56c` → closure 档在 `af67f56c` 上 GREEN。
> 本文件与 `reports/ci/three-end-sha-20261227-c10-regate.json` 是**记账提交**（只动 `docs/**`、`reports/**`），会把 HEAD 再推进一格；三端一致性以推送后的 ls-remote 实测为准。

## 1. 门禁（gate:all，带 --report）

| 项 | 值 |
| --- | --- |
| 摘要 | `reports/gate-runs/gate-all-20261227-0644.json` |
| 命令 | `bun run gate:all -- --keep-going --report=reports/patrol/patrol-20261227-r81-s62-c10-regate3.md` |
| 结果 | PASS｜steps=34 pass=32 **fail=0** blocked=2 skipped=0，722.7s |
| 未跑（blocked:env） | `java-monolith-it`、`monolith-mvn-test`，唯一原因本机仅 JDK 17 |
| head / dirty | `74d1e9612c108dca3e26fe5154070992279e702a` / `false` |

关键两步由红转绿：
- `gate-3`（测试库预检）：12-25 收口后主机重启使实例停摆；按 `env-unblock-runbook.md` §3.0 手工 `pg_ctl` 起 `C:\postgres\data2`（端口 5433），`check-test-db.ts` 通过。
- `pg-integration`：12-27 第一次补跑曾报 `plpgsql.dll` 首载被应用控制策略拦（58P01），复验即通、整批 6 pass exit=0；本次直接 PASS。

## 2. 收口门禁（closure 档，含远端）

- 命令：`bun run scripts/ci/gateClosureCheck.ts --summary=reports/gate-runs/gate-all-20261227-0644.json --tier=closure`
- 结论：**GREEN**，exit=0，checkedAtHead=`af67f56ca57f3e4362f00c5d10246771a0189859`
- 该档不带 `--no-remote`，即已比对 origin / mirror 的远端分支。

## 3. 三端 SHA（ls-remote 实测）

| 端 | 地址 | SHA | 与本地一致 |
| --- | --- | --- | --- |
| local | `D:\jianlan-repos\JLAIharnessos` | `af67f56ca57f3e4362f00c5d10246771a0189859` | — |
| origin | `git@gitcode.com:weixin_46642356/JLMEDAIOS.git` | `af67f56ca57f3e4362f00c5d10246771a0189859` | ✅ |
| mirror | `git@ssh.github.com:chenweidaben/JLAIharnessos.git` | `af67f56ca57f3e4362f00c5d10246771a0189859` | ✅ |

推送区间：`5b57140d..af67f56c`（5 笔，全部 ff，未 amend、未强推）。

## 4. 六条判据

| 判据 | 结论 | 证据 |
| --- | --- | --- |
| 门禁全量无红 | ✅ fail=0（34 步 / 32 pass / 2 blocked=无 JDK21） | §1 摘要 |
| 干净树 | ✅ dirty=false；记账提交后仍只含 docs/reports | 摘要 + `git status --porcelain` 为空 |
| closure 档 GREEN | ✅ | §2 |
| 三端一致 | ✅ 三条 SHA 全等 | §3 |
| 红档如实留痕 | ✅ 12-27 两次红各留摘要 + patrol 文档 + 提交，未删未改 | `gate-all-20261227-0613.json`、`gate-all-20261227-0629.json` |
| 待拍板不代答 | ✅ Logs 忽略页、趋势窗口粒度、JDK21 阻塞、809 行处置四项仍列待拍板 | 简报 + 本文 §5 |

## 5. 仍待拍板（本批只记录，不代答）

1. `web/src/pages/admin/Logs/index.tsx`：被 `web/.gitignore` 的 `logs` 规则吞掉，已迁到 `get` 但未入库、无路由引用 —— 修 ignore 规则并入档，还是确认废弃删除。
2. 趋势默认窗口粒度（窗口数 × 步长天数）与未挂载历史子页是否挂回路由。
3. `java-monolith-it` / `monolith-mvn-test` 需 JDK 21 才能真跑（本机仅 17，不装 JDK、不改环境策略）。
4. 早前累积的 809 行测试写入处置 A/B/C。

## 6. 口径纠正

- **不存在**"应用控制策略把 `postgres.exe` / `pg_ctl.exe` 替换成 1 字节占位文件"这一阻塞：实测 8,687,616 / 124,928 字节、PG 16.15 可执行；`gate-3` 红只是实例没起。
- `plpgsql.dll` 首载被拦是一次性现象，复验即通；已按"复验后复跑、连两次才记红"写入 runbook。
- 第 10 批 29 个直连迁移调用点**早已入仓**（`1b3ab52f`，28 个受管文件零 `fetch(`、28 处 `get` 导入；第 29 个是被 ignore 的 `Logs` 页）；12-27 的提交只动文档与门禁产物，不动业务代码、不动阈值、不动断言。
