# 第 10 批收口门禁（closure 档）留痕

- 日期：2026-12-25
- 分支：`consult-agent-m86`
- 摘要：`reports/gate-runs/gate-all-20261225-0554.json`（`dirty=false`、`ok=true`、`head=59e9e267`）
- 命令：`bun run scripts/ci/gateClosureCheck.ts --summary=reports/gate-runs/gate-all-20261225-0554.json --tier=closure`（未加 `--no-remote`，即带远端实时复核）

## 实测记录

| 次序 | 检查时 HEAD | 结论 | exit | 说明 |
|---|---|---|---|---|
| 1 | `63ad53eb` | **GREEN** | 0 | 五笔代码/文档提交 + 记账提交（简报与三端快照）已双推 origin/mirror 之后执行；六条判据全过：摘要 ok 且 report-sync=ok、dirty=false 且无豁免、摘要 head `59e9e267` 为本 HEAD 祖先、`59e9e267..63ad53eb` 仅落 `reports/**` 与 `docs/**`、HEAD 与 origin/mirror 一致、工作区干净 |

## 一处口径说明（为什么还要再跑一次）

本文件自身是**记账提交**（仅 `docs/**`），它会把 HEAD 从 `63ad53eb` 再推进一笔。按收口档判据 4，`reports/**`、`docs/**` 属允许路径，因此这次推进不影响"门禁绿的树就是推上去的树"这一结论；但为了让**最终 HEAD 上也有一次实测**，本文件推送后会在最终 HEAD 再跑一次 closure 档，该次结论以交付时的运行输出为准（不再落盘成又一层记账提交，避免"证据文件永远追不上自己"的循环）。

## 不做的事

未加 `--no-remote`、未用 `dev` 档替代收口档、未使用脏树豁免、未改门禁阈值与基线、未 amend、未强推。

Copyright (c) 2026 杭州健澜科技有限公司
