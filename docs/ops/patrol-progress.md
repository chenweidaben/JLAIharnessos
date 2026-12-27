# 巡检进度台账（每批收口 flush 一次）

> 用途：让巡检/唤醒读到的是**已落盘的收口事实**，而不是上一轮对话里的中间态。每次收口追加一行，不覆盖历史。
> 读数口径：`gate:all` 摘要 JSON + closure 档退出码 + ls-remote 实测 SHA，三者都要给路径/命令。

| 批次 | 收口时间 | gate:all | closure | 三端 SHA（local=origin=mirror） | 摘要文件 |
| --- | --- | --- | --- | --- | --- |
| r81/S62 第 10 批（12-25） | 2026-12-25 14:0x | PASS 34 步 / pass=32 / fail=0 / blocked=2 | GREEN | `5b57140d59109468fe2859fb4d5aaa5e30bfa42f` | `reports/gate-runs/gate-all-20261225-0554.json` |
| 第 10 批 + 12-27 补跑 | 2026-12-27 15:0x | PASS 34 步 / pass=32 / fail=0 / blocked=2（`java-monolith-it`、`monolith-mvn-test`，仅因无 JDK21） | GREEN @ `af67f56c`，最终 HEAD `ff9d59cd` 复跑仍 GREEN | `ff9d59cdfc171dcb41a9678de5b3f532fa3a27bc` | `reports/gate-runs/gate-all-20261227-0644.json` |
| r81/S62 第 11 批（12-27） | 2026-12-27 16:3x | PASS 34 步 / pass=32 / fail=0 / blocked=2（同上，仅 JDK21 两项；首跑红档 fail=2 已保留） | GREEN @ `521190fc` | `521190fcfda4732011924b8a24080436088a3f6e` | `reports/gate-runs/gate-all-20261227-0814.json` |

## 12-27 补跑要点（已收口，勿再当阻塞）

- `gate-3`：PG 实例未起（主机重启）→ 按 `docs/ops/env-unblock-runbook.md` §3.0 手工 `pg_ctl` 起 `C:\postgres\data2`（5433），`check-test-db.ts` 通过。**不存在"应用控制策略把 postgres.exe/pg_ctl.exe 换成 1 字节占位文件"这一阻塞**（实测 8,687,616 / 124,928 字节，PG 16.15 可执行）。
- `pg-integration`：曾报 `plpgsql.dll` 首载被拦（58P01），复验即通、整批 6 pass exit=0；最终 PASS。
- `gate-15` + `unit-full`：因 runbook 里自写的一条客户端命令缺 `-U`（第 15 条「PG 客户端身份前置断言」扫出）被判红，补 `-U` 后 `pgClientTarget --gate` 违规 0 PASS、两个测试文件 26 pass。
- 红档全留：`gate-all-20261227-0613.json`（fail=1）、`gate-all-20261227-0629.json`（fail=2），未删改。

## 第 11 批（已收口）

| 项 | 事实 |
| --- | --- |
| 收口时间 | 2026-12-27 16:2x–16:3x |
| gate:all（绿档） | PASS｜34 步｜pass=32｜fail=0｜blocked=2｜`dirty=false`｜head=`5b3819d1`｜摘要 `reports/gate-runs/gate-all-20261227-0814.json` |
| 首次门禁（红档，保留） | FAIL｜fail=2（`gate-15` + `unit-full`）｜摘要 `reports/gate-runs/gate-all-20261227-0758.json`｜根因与改法见 §1 |
| closure（带远端比对） | GREEN @ `521190fc`（`gateClosureCheck.ts --summary=...0814.json --tier=closure`，exit=0）；台账 flush 后的文档提交 `6d866af4` 上再复跑，仍 GREEN |
| 三端 SHA | 收口验证点 `521190fcfda4732011924b8a24080436088a3f6e` → 台账提交后 `6d866af487b39916f471f89b77e658c20ca71cce`，两次均 local=origin=mirror（实测）｜证据 `reports/ci/three-end-sha-20261227-c11.json` |
| 推送区间 | `ff9d59cd..6d866af4`，origin / mirror 均 fast-forward，无强推无 amend |
| 简报 | `reports/patrol/patrol-20261227-r81-s62-c11-batch4-trend-logs-java.md` |
| 阻塞（未跑） | 仅 `java-monolith-it`、`monolith-mvn-test`，唯一原因无 JDK21；`pg-integration` / `pytest` / `mvn-compile` 本批真跑真过 |

四项落地读数（详见简报与 `docs/ops/api-layer-consolidation-batch4-20261227.md`）：④批迁移 35 文件 / 39 调用点，棘轮 1666→**1628**（差额 0 PASS），`pages/admin` 保留直连 6 处（Backup 2、Import 1、Migrations 2、reports/Export 1，逐条写了原因）；趋势卡片默认窗口粒度收成 `trendWindowPolicy.ts` 可配置常量（非法值不夹取不回退、不发请求）+ 空态/系列长度不一致提示/a11y，定向 `vitest` 9 文件 132 例全绿；`pages/admin/Logs` 只登记「存在但未入库、无路由引用」+ 3 条守卫断言，**未改** `web/.gitignore`；runbook 新增 §1.5 把 Java monolith Cookie 兜底结论与 JDK17 受限判定口径固化（允许写环境受限，禁止写通过/跳过/已验证）。

## 第 11 批踩坑（同类第二次，写进反面清单）

- 上一批：runbook 里写了缺 `-U` 的客户端命令 → `gate-15` 判红。
- 本批：**复述**这件事时又把那条命令字面量写回台账 → `gate-15` 再判红，并连带 `unit-full` 两条真仓扫面用例失败（扫描面 3406 文件）。
- 结论：文档里描述这类事故时，**不要写出可被扫描器识别的命令字面量**，用「一条缺 `-U` 的客户端命令」这类表述；门禁与断言不动。

## 计数口径（第 12 批起强制：不许手写）

- 迁移文件数 / 调用点数 / 用例数一律由命令产出，并在台账或简报里**同时写下那条命令**；手写数字按不可回溯处理。
- 第 11 批的 35 文件 / 39 调用点由以下命令产出（此前基线 note 与简报里的「34 文件 / 38 调用点」已按此更正，棘轮差额 -38 不变）：
  - 文件数：git show fc2e0966 --name-only --pretty=format: | Select-String '^web/src/' → 36 行，其中 1 个是本批新增测试文件，故迁移文件 = 35。
  - 调用点数：git show fc2e0966 --unified=0 --pretty=format: -- 'web/src/**' | Select-String '^-' | Select-String 'fetch\(' | Measure-Object → 39 条删除行（新增 0 条）；其中 1 条是变量式 etch(url)，不被棘轮计数，所以棘轮只降 38。
- 第 12 批起，凡在文档里复述命令，一律用占位符（<host> / <user> / <db>），不写可被第 15 条门禁识别的命令字面量；该自检已写入 docs/ops/patrol-brief-template.md 写作纪律第 6 条。
## 第 12 批（进行中 → 收口后改）

开工 2026-12-27 17:0x。六项：① 迁移计数口径修复（35/39 带命令）；② 统一请求层补 blob/流式/rawBody 能力并收掉 Migrations、eports/Export、Backup、Import 共 6 处直连（棘轮 1628→1622、豁免清单 3→0）；③ 写动作：POST /migrate/run 支持 dryRun、写按钮受 ADMIN_WRITE_ACTIONS_ENABLED 回退、导出页补只读口径块；④ dataMart 刷新运行态取证（loopback 真 HTTP 逐 header + jsdom DOM 更新，脚本内 UI 步记 NOT_EXECUTED）；⑤ 趋势历史子页默认关闭开关；⑥ 命令字面量占位符与模板自检。计数口径与占位符规则见本文件末节。