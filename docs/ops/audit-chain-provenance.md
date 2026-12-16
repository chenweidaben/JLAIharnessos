# 审计链的"同源生成"与"增量哨兵"

> 适用：`audit.events` 的哈希链（r67 事故 809 行、r72 取证、r73 修复）。
> 配套代码：`src/bff/aggregators/auditEventHash.ts`、`src/bff/aggregators/auditEventStore.ts`、
> `src/bff/aggregators/auditEventAggregator.ts`、`scripts/audit/verify-chain.ts`。

## 1. 问题不是"链断了"，是"两个 seq 来源"

r72 的只读取证给出的事实：`audit.events` 3703 行里有 2150 处断点，其中事故窗口
2895–3703 的 **809 行 hash 重算 809/809 不符、自洽 0 行**；而事故前 2894 行里有 1553 行
能按本仓公式算对。这不是"有人在改数据"，是**写的时候就没按落库内容算哈希**：

- 聚合器用"进程内已读条数 + 1"当 seq，并以此计算 `hash`；
- 存储层落库时用 `MAX(seq)+1` 分配真实 seq。

两个 seq 不一致 → hash 的输入与落库内容天然不同 → 任何按落库内容复算的校验必然不符。
602 处以上的 `prev_hash='GENESIS'`（共 622 处）说明"每次进程启动各自起链"，是同一个病的另一种表现。

## 2. 修的是"今后"，不是"过去"

现在的规则只有一条，写在代码里也写在注释里：

> **seq 的唯一真相来自存储层；hash 必须用最终 seq 与最终 prev_hash 计算，进程内计数绝不参与哈希输入。**

- 存储层（`MemoryAuditStore` / `PgAuditStore`）在**分配完 seq、取到链头 hash 之后**，调用
  `sealHash()` 封签，并把封签后的整条事件回传给调用方（`AppendResult.event`）。
- PG 路径的三个动作在**同一事务、同一把 advisory lock** 内完成：取 `MAX(seq)+1` 与链头 `hash`
  → JS 里按最终值封签 → 带最终值 INSERT。外部读者看不到中间态，跨进程重启也不会另起链。
- 若库回传的 seq 与预读 seq 不一致（触发器改写/异常并发），**事务内直接失败并回滚**，
  宁可让这次写失败可见，也不落一行"按错 seq 算的 hash"。
- 聚合器的 `events` 池只接收存储层回传的封签对象，不再接收草案。

**历史 3703 行一行未改、未重链、未重算写回。** 本仓库到目前为止没有任何针对 `audit.events`
的 UPDATE/DELETE。这一条很重要：不要把它读成"历史已修复"——历史仍是"事故留存状态"，
它的处置（A/B/C）另等决策。

## 3. 增量哨兵：每轮只判新增，不再全表刷数字

`scripts/audit/verify-chain.ts` 新增基线能力：

```powershell
# 首跑（或历史处置落地后）落基线：全量重算一次，把数字与接续点写下来
bun run scripts/audit/verify-chain.ts --url 'postgres://<账号>@127.0.0.1:5433/jlmedaios' --write-baseline=reports/audit/chain-baseline.json

# 之后每轮：只重算基线之后的新增行 + 三项历史完整性核对
bun run scripts/audit/verify-chain.ts --url 'postgres://<账号>@127.0.0.1:5433/jlmedaios' --json=reports/audit/verify-chain-increment.json
```

判定（`judgeIncrement`，纯函数）：

| 情形 | 判定 |
| --- | --- |
| 新增行条条可重算、且首行接在基线链头之后、seq 连续 | `GREEN` |
| 新增行任一 `hash_recompute` / `prev_mismatch` / 缺字段 / 时间倒序 | `RED`（新债，退出码 1） |
| 新增行 seq 断档（无法验证中间段） | `RED` |
| 历史区间行数 / 最大 seq / 链头 hash 任一变化 | `RED`（HistoryDrift：历史被动过） |
| 历史断点（基线里的存量） | 不阻塞，但每轮必须随报告带出 |

## 4. 口径与边界（别把它当"全量校验"用）

- 增量模式**不重算历史行**：它读历史区的行数、最大 seq、链头 hash 三项做完整性核对，
  因此能发现"历史被删/被加/链头被改"，但**发现不了"某条历史行只改了非 hash 字段且 hash 未变"**。
  需要那种强度时用 `--full`（全表重算）做一次专项核对，不要把它当成每轮默认。
- 真实 PG 写入路径在 r73 未实跑（`pg-integration` 仍 `blocked:env`）：本轮用假执行器把
  事务内 SQL 语句、封签值、seq 漂移 fail-closed 逐项钉住。解封后应用一次真库写入并立即重算验证。
- 基线文件 `reports/audit/chain-baseline.json` 是**证据**，不是配置：不要手工改它的数字来"变绿"。

## 5. 运行态证据（r74）：同一进程、写完立刻重算

单测只能证明"公式对"，证明不了"真库写进去的那几行本身可重算"。所以补了一个可复跑的运行态取证：

```powershell
bun run scripts/audit/runtime-seal-proof.ts --url 'postgres://<账号>@127.0.0.1:5433/jl_s10_it' --schema audit `
  --baseline-out reports/audit/chain-baseline-jl_s10_it.json --report-out reports/audit/runtime-seal-proof-r74.json
```

脚本做的事（**同一进程、进程未重启、写与算连续**）：

1. 读白名单测试库的现状 → 落基线（空表就是 maxSeq=0 / rowCount=0）；
2. 用**真实写路径**（aggregator `recordEvent` → `PgAuditStore.append` → 事务内 advisory lock + `MAX(seq)+1` + 链头 hash → JS 封签 → INSERT）写 3 条；
3. **紧接着**读回落库行，按增量判定重算 → 必须 GREEN、newDebt 为空、每行 hash 与库内值一致；
4. 反证：直插一条"hash 按错 seq（seq-1）算"的行 —— 这正是 r73 之前的写法 —— 增量判定必须 RED，且新债恰为该 seq；
5. 收尾默认删掉本次植入行（`--keep` 可留），再判一次必须 GREEN / 新增 0 行；
6. 全程对 `jlmedaios` 只发一条 SELECT（行数 + 最大 seq），前后读数必须相同（零写入旁路证明）。

取证结果（r74，测试库 `jl_s10_it`，表由迁移 `deploy/postgres/init/120-audit-events.sql` 建立，**测试库 DDL，院内库零操作**）：

| 场次 | 读数 |
| --- | --- |
| 3 条真实写入 | seq 1/2/3，prev 依次 `GENESIS` → h1 → h2，`persisted=true` |
| 写完立刻增量重算 | `GREEN`，newRows=3，newBreaks=0，newDebt=[]，continuity ok（首行 seq=1） |
| 逐行重算 | seq 1/2/3 全部 `match=true` |
| 植入错链行 | `RED`，newDebt=[4]（hash_recompute） |
| CLI 增量（错链行在） | 退出 1，新债 seq 4（`reports/audit/verify-chain-jl_s10_it-red.json`） |
| CLI 增量（删错链行后） | 退出 0（`...-green.json`） |
| CLI 增量（全部删除后） | 退出 0，新增 0 行（`...-empty.json`） |
| `jlmedaios` 旁路 | 前后均 3703 行 / max seq 3703（零写入） |

**S53 的教训落在这里**：重启后全绿只能证明"代码对"；只有"同一进程写完立刻重算"才能证明"这一笔落库的行本身可重算"。
重启换来的绿不算证据。

## 6. 空基线的哨兵口径（r74 修正）

基线若建在空表上（`maxSeq=0 / rowCount=0`），历史区永远读不到行，调用方按约定给 `null`。
`judgeIncrement` 现在把 `null` 归一成 `0` 再比较，避免"空基线每轮误判 HistoryDrift"。
这不是放宽：行数对不上仍由 `countOk` 咬住；非空基线一旦被掏空仍是 `0 ≠ maxSeq` → 照样 RED（已加用例钉住）。
## 7. 跨进程重启连续性（r75）：冷启的新进程必须接上一进程的链头

第 5 节证明的是"同一进程写完立刻可重算"，这只能说明"这一次对"。45 天事故的真实机制是**每次起进程另起一链**（`jlmedaios.audit.events` 里有 622 处 `prev_hash='GENESIS'`）：seq 取自库内 `MAX(seq)+1` 仍是连续的，但 prev_hash 取自**进程内内存队尾**，冷启为空 → `GENESIS`，于是每重启一次就断一次。

所以 r75 的判据必须是"跨进程"的：三段接力，三个**不同 pid** 的真写入/只读进程，跑在 `jl_s10_it`（白名单测试库）。

| 段 | 角色 | 做什么 | 判据 |
| --- | --- | --- | --- |
| A | `--role=write` | 经 `recordEvent` → `PgAuditStore.append`（事务内 advisory lock + 库内 `MAX(seq)+1` + 库内链头 hash → `sealHash` → INSERT）写 3 条 | `persisted=true`，行数与 `seq` 落库 |
| B | `--role=write`（**新进程冷启**） | 同样走真路径再写 2 条 | 首条 `seq = A 末条 + 1`；首条 `prev_hash = A 链头 hash`；**不得为 `GENESIS`**；全表 `GENESIS` 计数恰为 1 |
| C | `verify-chain` 增量（**第三个进程**） | 只读重算增量 | `exit=0 / verdict=GREEN / newBreaks=0` |

反证（必须红）：把 prev_hash 来源改回"进程内内存队尾"（冷启为 `null` → `GENESIS`），seq 仍取库内 `MAX+1`——这正是事故形态。
结果：B 首条 `prev_hash=GENESIS`，C 增量 `exit=1 / verdict=RED / newDebt=[4]`，原因**只有** `prev_mismatch`（`time_regression` 已被父进程统一时间基准排除，不参与判定）。
反证的 RED 只由 prev 重置引起，才说明"事故形态"被准确复现，而不是被别的原因顺带判红。

取证：`scripts/audit/restart-continuity-proof.ts`（父进程编排 + 子进程真写入，10 项 checks，fail-closed：非 loopback / 缺账号 / `decideAuditWriteTarget` 非 allow 一律 `exit 2`；`to_regclass` 判表存在、**不建表**、零 DDL；收尾清空测试表；院内库只发只读 `SELECT` 做旁路读数）。
判定纯函数 `judgeContinuity(a, b, tableGenesisCount)` 由 `tests/unit/auditRestartContinuity.test.ts`（5 例）钉住：正常形态三条判据全 true；事故形态 `prevLinksHead/prevNotGenesis` 必须 false；seq 断档必须 false；空输入不得误判为连续；`GENESIS` 计数为 0 也不算通过。

**结论口径**：至此"根因已消除"有资格写进文档——不是"某一次跑对了"，而是**进程退出、另一进程冷启之后，seq 与 prev_hash 仍然接在同一链上，且第三个进程只读重算仍 GREEN**。
边界同样要写清：这证明的是"同一个库 + 同一份 `audit.events` 表口径下跨进程连续"，**不覆盖**多实例并发抢锁以外的场景，也不覆盖"历史已断的 2150 处断点"——存量债仍按 A/B/C 待批处置，不因本轮取证而消失。
## 8. 第 16 条门禁：这条结论的机器哨兵（r75 / S56-C2）

§7 的结论是人跑出来的；第 16 条门禁（`scripts/ci/auditChainIntegrityGate.ts`）把它变成机器守的约束：
基线 sha256/下限/链头/存量债数字锁定、`sealHash` fixture 口径棘轮、`judgeContinuity` 三形态 + `prev_hash` 来源静态扫描
（必须有库内 advisory lock + 库内 `MAX(seq)+1` + 库内链头 `AS prev_hash`，**不得**出现 `memTail`），
外加一个「只在 `AUDIT_CHAIN_GATE_DB=1` 时开」的院内库**只读**运行态段：连不上即 `blocked:env`（不计通过、整体不得 PASS）。

口径细节、两种假绿的堵法、三条反证与 CI/本机差异见 `docs/ops/audit-chain-gate.md`；
反证报告 `reports/audit/chain-gate-negative-r75.json`。