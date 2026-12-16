# 809 行存量债 · A 方案（只读区间标注）说明与实测读数

> 状态：**物料已备、未在院内库执行**。执行需用户单独批准；B 方案（清理 809 行）永不批准。
> 物料位置：`deploy/postgres/audit-809/`（不在 `init/`，无自动加载）、`scripts/audit/segmentAnnotation.ts`、`scripts/audit/segment-view-dryrun.ts`。

## 1. 为什么是"标注"而不是"修链"

事故 45 天里"每次起进程另起一链"，在 `audit.events` 留下 2150 处断点（事故窗口内 809、窗口前 1341）、622 处 `prev_hash='GENESIS'`。
A 方案**保留原始证据**、只把"哪一段属于事故窗口存量债"固化成只读视图：

- `audit_annot.events_segment`：逐行 `segment ∈ {pre-incident, incident-window}` + `debt_label`；
- `audit_annot.segment_stats`：分段汇总（行数 / min / max seq）。

**标注不等于修复**：视图不会让断点消失，也不会让链变成"单一可验证链"。链完整性门禁（`auditChainIntegrityGate`）仍然按登记基线（3703/2150/622/1553）判红/绿，与视图无关。

## 2. 单一来源（不许出现第二份边界）

窗口 `2895..3703` 只来自 `reports/audit/chain-baseline.json` 的 `accidentWindow`（该文件被 `chain-baseline-guard.json` 的 sha256 锁住）。
DDL 里 `BETWEEN <from> AND <to>` 必须**恰好一处**且与基线逐值相等：

- DDL 只在内层算 `segment`，`debt_label` 由 `segment` 派生 → 结构上不可能出现第二个窗口口径；
- dry-run 的 `ddl-window-equals-baseline` 与 `runtime-ddl-semantics-on-synthetic-seqs` 两道机检一起咬这个点。

## 3. r77 实跑读数（jl_s10_it，非推演）

命令：

```
bun run scripts/audit/segment-view-dryrun.ts --url 'postgres://<账号>@127.0.0.1:5433/jl_s10_it' \
  --json=reports/audit/audit-809/dryrun-r77.json
```

正样本（`exit=0`，静态 5/5 + 运行 6/6）：

| 判据 | 读数 |
| --- | --- |
| ddl-no-data-writes | 无 INSERT/UPDATE/DELETE/TRUNCATE/CREATE TABLE/ALTER TABLE/COPY |
| ddl-idempotent | `CREATE SCHEMA IF NOT EXISTS` + `CREATE OR REPLACE VIEW` |
| ddl-window-equals-baseline | 窗口 2895..3703 与基线逐值一致（恰好一处） |
| does-not-declare-schema-in-view-name | 视图落在 `audit_annot`，不进 `audit` schema |
| rollback-only-drops-own-views | 只撤 `audit_annot`（`IF EXISTS` 幂等） |
| runtime-ddl-executable | 事务内建视图成功，`audit_annot.events_segment` 可见 |
| runtime-view-readable | 按段读数取到（空测试库无行，按段为 0 亦成立） |
| runtime-ddl-semantics-on-synthetic-seqs | seq=1/2894→pre-incident，seq=2895/3703→incident-window，seq=3704→pre-incident |
| runtime-rollback-executed | 回滚脚本在**同一事务内**执行并撤除 schema |
| runtime-zero-residue | COMMIT 后 `information_schema.schemata` 无 `audit_annot` |
| runtime-zero-writes | `audit.events` 行数 0→0、`max(seq)` 0→0 |

反证（三连，`exit` 分别为 1/1/3）：

| 反证 | 构造 | 读数 |
| --- | --- | --- |
| 窗口漂 1 位 | DDL 改成 `BETWEEN 2895 AND 3702` | 静态 4/5 → `runtime-refused-by-static-gate`，`exit=1`（**未发任何语句**） |
| 塞入写语句 | DDL 末尾追加 `DELETE FROM audit.events WHERE seq >= 2895` | 静态 4/5（`DDL_HAS_DELETE`）→ 同样 refuse，`exit=1`（**未发任何语句**） |
| 指向主库 | `--url .../jlmedaios` | 身份判定即 BLOCKED，`exit=3`，连静态检查之后都不再往下走 |

证据文件：`reports/audit/audit-809/dryrun-r77.json`、`dryrun-negative-window-r77.json`、`dryrun-negative-write-r77.json`。

## 4. 一处施工中修出的真缺陷（记录，不外推）

首版 DDL 在两个 CASE 里各写了一遍 `BETWEEN 2895 AND 3703`，被"窗口字面量恰好一处"机检判红（2 处）。
改法是**结构性**的：内层只算 `segment`，外层由 `segment` 派生 `debt_label`。
顺带修出第二个真缺陷：负样本首跑会把 `DELETE` 真的发到库上（当时测试库空表，未造成影响）——
现在静态判据不过就**拒绝执行任何 DDL**（`runtime-refused-by-static-gate`），校验器自己不许越线。

## 5. 执行前若要真跑（需用户批准）

1. 目标库只允许 `jl_s10_it` / `jl_test` 演练类；`jlmedaios` 一律 `exit 3`；
2. 先跑 dry-run 正样本拿 PASS，再按批准口径在某库执行 `140-...sql`；
3. 撤除用 `141-...sql`（幂等）；撤除后 `pg_namespace` 无 `audit_annot`；
4. 任何情况下都不许在 `jlmedaios` 执行本目录脚本——包括"只是看看能不能建"。
