# 809 行处置 · A 方案物料（r77 / S58-C1a，**待批、未在院内库执行**）

> 本目录只放**待批物料**，不在 `deploy/postgres/init/` 里，任何自动化加载（迁移/容器初始化/CI）都不会碰到它。
> 执行与否、何时执行，由用户单独批准；本仓默认拒绝。

## 是什么

45 天事故在 `audit.events` 里留下 **2150 处断点**，其中事故窗口（seq 2895..3703）内 809 处、窗口前 1341 处；
另有 622 处 `prev_hash='GENESIS'` 的重启点。A 方案**不清理、不修链**，只给存量债一个**只读的区间标注**：

| 对象 | 类型 | 作用 |
| --- | --- | --- |
| `audit_annot` | schema | 只放视图，不放表、不存数据 |
| `audit_annot.events_segment` | view | 逐行标注 `segment ∈ {pre-incident, incident-window}` + `debt_label` |
| `audit_annot.segment_stats` | view | 分段汇总（行数、min/max seq），供报表引用 |

**标注 ≠ 修复。** 视图不会让断点消失，也不会让链变成"单一可验证链"；它只是把"哪一段是事故窗口存量债"这件事固化下来，
免得每个值班/报表各自记边界、各自抄数。

## 文件

| 文件 | 性质 |
| --- | --- |
| `140-audit-segment-view.sql` | 建 schema + 两个视图；`CREATE SCHEMA IF NOT EXISTS` + `CREATE OR REPLACE VIEW`，幂等 |
| `141-drop-audit-segment-view.sql` | 回滚：`DROP VIEW IF EXISTS` ×2 + `DROP SCHEMA IF EXISTS`，幂等 |
| `scripts/audit/segment-view-dryrun.ts` | **只读干跑校验器**：在测试库上把"建视图 → 读数 → 撤除"整套跑通并自证零写入 |
| `scripts/audit/segmentAnnotation.ts` | 纯判定层（窗口解析/分类/DDL 安全扫描/窗口一致性），可单测 |

## 单一来源（不许出现第二份边界）

窗口边界 **只来自** `reports/audit/chain-baseline.json` 的 `accidentWindow`（已被 `reports/audit/chain-baseline-guard.json`
的 sha256 锁住）。DDL 里的 `BETWEEN <from> AND <to>` 必须与它逐值相等、且**恰好一处**；
不然 dry-run 判 `DDL_WINDOW_MISMATCH`。要改窗口 → 先走基线变更（`--refresh-pin` + 简报显式声明），再改 SQL。

## 干跑校验器做什么（`segment-view-dryrun.ts`）

1. **库身份 fail-closed**：只连 loopback、必须显式账号；读到 `current_database()` 命中 `jlmedaios` 或不是测试库 → `exit 3`（blocked:env 口径）。
2. **静态层**：DDL 安全扫描（禁 INSERT/UPDATE/DELETE/TRUNCATE/CREATE TABLE/ALTER TABLE/COPY）、幂等性、窗口一致性、回滚脚本只撤自己。
3. **运行层**：在**单个事务**里 `建视图 → 查两个视图 → 执行回滚脚本 → COMMIT`，然后校验
   `audit_annot` 不残留、`audit.events` 的行数与 max(seq) 与跑前**逐值相同**（零写入自证）。
4. **反证**：故意把 DDL 窗口改成 2895..3702 / 在脚本里塞 `DELETE` → 必须红（`reports/audit/audit-809/` 下留档）。

## 明确不做

- 不在 `jlmedaios` 执行任何语句（建视图、DROP、COPY、DELETE、ALTER、动 `chain_state` 一律零操作）；
- 不清理 809 行（B 方案永不批）、不"重算哈希回填"、不动 `chain_state`；
- 不把本目录脚本放进 `init/`，也不挂进任何 CI step（在门禁之外，靠人批准）。

## 与 B 方案的关系

B 方案（清理这 809 行）**永不批准**：清理会销毁"事故形态"的原始证据，而 A 方案保留证据、只加标注。
如果将来要真正修链，那是另一个方案（需要重建链并重新签字），不属于本目录。
