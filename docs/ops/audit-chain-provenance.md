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