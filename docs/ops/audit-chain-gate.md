# 审计链完整性门禁（第 16 条，r75 / S56-C2）

> 脚本：`scripts/ci/auditChainIntegrityGate.ts`
> 反证：`scripts/audit/chain-gate-negative-proof.ts` → `reports/audit/chain-gate-negative-r75.json`
> 登记：`reports/audit/chain-baseline-guard.json`
> 接线：`scripts/ci/ciWorkflowPolicy.ts`（`GATE_STEPS` 第 16 条）→ `scripts/ci/gatePlan.ts` → `.github/workflows/ci.yml`

## 1. 为什么要有这一条

r73 把「seq 有两个来源」修成同源；r74 证明「同一进程写完立刻可重算」；r75 证明「进程退出、另一进程冷启之后仍然接在同一链上」。
但这三件事都是**人跑出来的证据**，不是**机器守住的约束**：代码可以被改回去、基线可以被改小、哈希口径可以被悄悄改，
而任何一次「改完之后还能自圆其说」的回归，都会把 45 天事故的形态重新放回来。所以把它挂成门禁。

## 2. 四层判据

| 层 | 判据 | 依赖 | 失败码 |
| --- | --- | --- | --- |
| 1. 基线守卫 | `reports/audit/chain-baseline.json` 存在、schema=`audit-chain-baseline/v1`、sha256 与登记一致、`rowCount`/`maxSeq` 不低于登记下限、`rowCount==maxSeq`、`headHash` 为 64 位 hex 且与登记一致、`breakpointsTotal`/`genesisRestarts`/`selfConsistentTotal` 与登记**逐字相等** | 离线 | `BASELINE_MISSING` / `BASELINE_TAMPERED` / `BASELINE_SHRUNK` / `BASELINE_INCONSISTENT` / `BASELINE_MALFORMED` |
| 2. 口径棘轮 | `sealHash` 对 **2 个固定 fixture** 的输出必须等于登记值 | 离线 | `HASH_CANON_CHANGED` |
| 3. 连续性判据棘轮 | `judgeContinuity` 三形态：正常形态三条判据全 true；事故形态 `prevLinksHead`/`prevNotGenesis`/`genesisCountOk` 必须全 false；seq 断档 `seqContinues` 必须 false。外加静态扫描：`auditEventStore.ts` 必须有 `pg_advisory_xact_lock` + 库内 `MAX(seq)+1` + 库内链头 `AS prev_hash`，且**不得**出现 `memTail` / 模块级 `lastHash`；反证脚本必须在位 | 离线 | `CONTINUITY_JUDGE_WEAKENED` / `PREV_SOURCE_NOT_DB_HEAD` |
| 4. 运行态段 | `AUDIT_CHAIN_GATE_DB=1` 时：目标库可达、库名 = 基线登记库、增量 verdict=GREEN 且 `newBreaks=0` 且 `history.drift=false`；**若 `newRows=0`（基线之后无新增行）则增量段只给 `NO_NEW_CONTENT` 标记、不构成背书，改由 `verify-chain --full --no-baseline` 全表复算与登记数字逐项比对**（`rowCount`/`breaks`/`genesis`/`selfConsistent` + 库里链头 `de66373098e4…`）；跑完再读一次库名（本步只读自证） | 院内库只读 | `DB_UNREACHABLE` / `DB_TARGET_MISMATCH`（→ **exit 3 blocked:env**）、`LIVE_CHAIN_RED` / `LIVE_FULL_DRIFT` / `LIVE_FULL_UNREADABLE`（→ exit 1） |

**第 4 层的 `NO_NEW_CONTENT`（r76 / S57-C3，堵「pass ≠ 链完好」）**

r75 首个运行态段的读数是 `newRows=0`：基线之后院内没再写入，增量段其实**什么都没判**，但输出上它显示 `[PASS]`。
「这次没验到东西」被读成「链完好」，是比代码 bug 更危险的一类失真。现在拆成两条互不掩盖的结论：

| 形态 | 输出 | 含义 |
| --- | --- | --- |
| `newRows>0` | `live-increment-green`（GREEN/RED） | 真判新增行 |
| `newRows=0` | `live-no-new-content`（`code=NO_NEW_CONTENT`，`ok=true`，detail 明写「不构成链完好背书」）+ `live-full-recompute` | 增量段弃权；背书由**全表复算**给出 |
| 全表复算与登记不一致 | `live-full-recompute` → `LIVE_FULL_DRIFT`，exit 1 | 整链与登记数字漂移（行数/断点/GENESIS/自洽/链头任一项） |
| 全表复算跑不出报告 | `LIVE_FULL_UNREADABLE`，exit 1 | 不许当成「没问题」 |

**链头为什么不由报告给**：`verify-chain --full` 的报告里没有 `audit.events` 的链头 hash——`report.chainState` 与
`report.auditLogs` 都是 `audit.audit_logs` 那张表的（`chain_state` 只由 `audit.audit_logs` 的触发器推进）。
r76 第一次实跑就踩了这个坑：拿 `auditLogs.headHash` 去比登记，比出 `3f8f0518…`，判据当场误红。
所以链头改由本步**单独只读**从 `audit.events` 取（`SELECT hash FROM audit.events ORDER BY seq DESC LIMIT 1`），
取不到（`null`）也算红，不许「空则跳过」。

反证（真库、真报告、纯判定三连，r76 实测）：真报告 → `OK`；`total.breaks` 2150→2151 → `LIVE_FULL_DRIFT`；链头改 `deadbeef` → `LIVE_FULL_DRIFT`。

## 3. 两种「假绿」是怎么被堵住的

1. **库不可用不许算 pass**：运行态段开启后连不上 → `exit 3`。编排器（`scripts/ci/gateAll.ts`）把步骤**显式登记**的
   `blockedExitCodes: [3]` 映射成 `status=blocked, blocked='env'`：**不伪造 exit、不进 pass 计数**，而且因为它是 `kind='gate'`，
   `computeOverall` 直接让整体 `ok=false`——「库没连上」绝不会以任何形式变成绿色。
   未登记的退出码（例如 1）仍按 `fail` 处理，不许借这条通道洗白。
2. **基线被改小不许变长期绿灯**：三层叠加——sha256 逐字节登记（任何编辑即红）、`rowCount/maxSeq` 下限（改小即 `BASELINE_SHRUNK`）、
   `headHash/breakpointsTotal/genesisRestarts/selfConsistentTotal` 语义锁定（把 622 处 GENESIS 写成 0 也红）。
   基线**真的**变了（例如院内又写入了新行）时，唯一合法路径是 `--refresh-pin` 重签 + 在简报里显式声明；这属于「基线显式变动」，
   不是「改小基线换绿」的通道。

## 4. CI 与本机的差异（写清楚，不留模糊）

- **CI**（`.github/workflows/ci.yml` 的 `unit-test` 作业）：不设 `AUDIT_CHAIN_GATE_DB`，因此只跑第 1–3 层；
  输出会明写 `[NOT-RUN] live-leg-disabled` 与「本条不替运行态背书」。CI 无院内库，硬跑 DB 段只会制造假红/假绿。
- **本机编排**（`bun run gate:all`）：`GATE_STEP_ENVS['gate-16']` 注入 `AUDIT_CHAIN_GATE_DB=1`，运行态段**真的跑**：
  读 `jlmedaios`（只读、`PGOPTIONS=-c default_transaction_read_only=on`、`psql -U postgres`），增量 GREEN + 跑完库名不变。
  若本机库不可达，该步 `blocked:env`、整体不得 PASS——这就是「本机常态不该出现」的红。

## 5. 反证（必须红的三条）

`bun run scripts/audit/chain-gate-negative-proof.ts` 逐个喂坏样本，跑完把基线恢复成逐字节一致（sha256 复核）：

| 样本 | 期望 | 实测 |
| --- | --- | --- |
| 运行态段开启 + DSN 指向关闭端口 5499 | `exit 3`（blocked:env），**不许 0** | `exit 3`，`[FAIL] live-db-unreachable` |
| 基线 `rowCount` 3703 → 3000 | `exit 1`（`BASELINE_SHRUNK` + `BASELINE_TAMPERED` + `BASELINE_INCONSISTENT`） | `exit 1` |
| 删除 `chain-baseline-guard.json` | `exit 2`（前置缺失，不许"没登记就算过"） | `exit 2` |
| 恢复后基线 | sha256 与动手前一致 | `2b2ebcba…` → `2b2ebcba…`（一致） |

## 6. 与其它门禁的关系

- 第 14 条（`envIsolationGuard`）守「生效 `DATABASE_URL` 不指向院内主库」；第 15 条（`pgClientTarget`）守「命令必须带身份」；
  本条守「链本身还是那条链」——三条互补，任何一条被拆掉都会让另外两条的结论失去意义。
- 运行态**写入**连续性证据仍是 `scripts/audit/restart-continuity-proof.ts`（r75-C1，10/10 checks PASS）。
  本条是它的**机器哨兵**：不重跑写入，但一旦写入路径或口径被改回去就立刻红。

## 7. 边界（本条证明不了什么）

- 证明不了「历史 2150 处断点被修复」——存量债按 A/B/C 待批处置，数字被锁在登记里，`--refresh-pin` 只是重签不是修复。
- 证明不了「多实例并发写」以外的分布式一致性问题；advisory lock 的正确性由 `auditEventStore` 的事务口径保证，不在本条范围。
- 运行态段只在**本机可读院内库**时有意义；CI 的绿灯不覆盖运行态，不能拿 CI 绿灯替代本机取证。
