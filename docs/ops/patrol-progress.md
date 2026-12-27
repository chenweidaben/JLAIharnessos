# 巡检进度台账（每批收口 flush 一次）

> 用途：让巡检/唤醒读到的是**已落盘的收口事实**，而不是上一轮对话里的中间态。每次收口追加一行，不覆盖历史。
> 读数口径：`gate:all` 摘要 JSON + closure 档退出码 + ls-remote 实测 SHA，三者都要给路径/命令。

| 批次 | 收口时间 | gate:all | closure | 三端 SHA（local=origin=mirror） | 摘要文件 |
| --- | --- | --- | --- | --- | --- |
| r81/S62 第 10 批（12-25） | 2026-12-25 14:0x | PASS 34 步 / pass=32 / fail=0 / blocked=2 | GREEN | `5b57140d59109468fe2859fb4d5aaa5e30bfa42f` | `reports/gate-runs/gate-all-20261225-0554.json` |
| 第 10 批 + 12-27 补跑 | 2026-12-27 15:0x | PASS 34 步 / pass=32 / fail=0 / blocked=2（`java-monolith-it`、`monolith-mvn-test`，仅因无 JDK21） | GREEN @ `af67f56c`，最终 HEAD `ff9d59cd` 复跑仍 GREEN | `ff9d59cdfc171dcb41a9678de5b3f532fa3a27bc` | `reports/gate-runs/gate-all-20261227-0644.json` |

## 12-27 补跑要点（已收口，勿再当阻塞）

- `gate-3`：PG 实例未起（主机重启）→ 按 `docs/ops/env-unblock-runbook.md` §3.0 手工 `pg_ctl` 起 `C:\postgres\data2`（5433），`check-test-db.ts` 通过。**不存在"应用控制策略把 postgres.exe/pg_ctl.exe 换成 1 字节占位文件"这一阻塞**（实测 8,687,616 / 124,928 字节，PG 16.15 可执行）。
- `pg-integration`：曾报 `plpgsql.dll` 首载被拦（58P01），复验即通、整批 6 pass exit=0；最终 PASS。
- `gate-15` + `unit-full`：因 runbook 里自写的一条客户端命令缺 `-U`（第 15 条「PG 客户端身份前置断言」扫出）被判红，补 `-U` 后 `pgClientTarget --gate` 违规 0 PASS、两个测试文件 26 pass。
- 红档全留：`gate-all-20261227-0613.json`（fail=1）、`gate-all-20261227-0629.json`（fail=2），未删改。

## 第 11 批（进行中）

开工时间：2026-12-27 16:1x。四项：① pages/admin 第四批直连迁移（棘轮基线 1666 再降 20–30）；② 趋势卡片取数/空态/错误态/加载态/a11y + 窗口粒度配置常量；③ Logs 忽略页登记 + 误挂路由守卫用例；④ Java 兜底结论入 runbook（JDK17 环境受限项）。收口口径同前：`gate:all --keep-going` fail=0、closure 档带远端 GREEN、推送后 ls-remote 三端实证一致。
