# 审计库分离 · 物料清单（r74 / S55-C3，待批）

> 状态：**可执行但待批**。本目录下的脚本不被任何自动化加载（不在 `init/`，不在迁移器与容器 entrypoint 里）。
> 用户尚未就"审计库是否与院内主库分离"拍板前，**不得对 `jlmedaios` 实例执行本目录任何语句**。
> 口径取舍与代价以 `docs/ops/audit-store-separation-runbook.md` + `reports/design/decisions-r70-audit-store-separation.md` 为准。

## 1. 本目录有什么

| 文件 | 作用 | 是否连库 | 是否落地 DDL |
| --- | --- | --- | --- |
| `131-create-audit-db.sql` | 建独立审计库 + 审计 schema 的**模板**（幂等、fail-closed、零破坏语句） | 否（由 DBA 手工执行） | 是（但**待批**才执行） |
| `README.md` | 本清单 + 迁移顺序 + 校验器用法 | 否 | 否 |

配套的**只读**校验器在 `scripts/audit/separation-dryrun.ts`（静态分析，不连库），反证在 `scripts/audit/schema-bypass-proof.ts`（只发 SELECT）。

## 2. 表结构从哪来（不新写 DDL）

审计库的表结构**复用既有迁移**，按下列顺序在审计库上执行（顺序由依赖决定，不可乱序）：

1. `init/01-extensions.sql` —— 扩展（如有 `pgcrypto` 等）
2. `init/02-schemas.sql` —— schema 声明（`audit` 等；本仓 120 也会 `CREATE SCHEMA IF NOT EXISTS audit`）
3. `init/50-audit.sql` —— 审计基础表
4. `init/51-audit-chain-lock.sql` —— 链写入锁
5. `init/52-audit-chain-state.sql` —— 链头状态表 `audit.chain_state`
6. `init/68-audit-chain-concurrency.sql` —— 并发相关约束（含 `uq_audit_chain_prev`）
7. `init/120-audit-events.sql` —— `audit.events` 主表 + 索引
8. `init/229-audit-log-enhance.sql` —— `audit.audit_logs` 增强列
9. `init/246-audit-log.sql` —— `audit.audit_logs` 主表（若上游已建则幂等跳过）

> ⚠️ 上述清单是**建议顺序**，不是已验证顺序。真实执行前必须先在测试库（`jl_s10_it` 一类白名单库）空库演练，
> 把"第 N 步失败"的位置记下来；本仓没有在审计库上端到端演练过，因此**本清单当前不具备"照抄即成功"的证据**。

## 3. 切换前必须满足（缺一条不许切）

1. `audit.events` 在审计库存在且为空表（`maxSeq=0 / rowCount=0`），链基线可建；
2. 主库 `audit.events` 基线只读记录已完成（`reports/audit/chain-baseline.json`：maxSeq 3703 / rowCount 3703）；
3. `audit.chain_state` 在审计库存在且 `head_seq=0 / head_hash=GENESIS`（新库从创世开始）；
4. 写目标守卫在"应用连审计库"这一新拓扑下判 `AUDIT_TARGET_OK`（库名不同才成立，见第 5 节反证）；
5. 双写窗口的 seq 连续性与"链以哪侧为准"有书面决定 —— **当前无此决定，故不得进双写**。

## 4. 回滚（口径 A）

停写审计库 → `AUDIT_DATABASE_URL` 指回主库 → 重启 BFF → 核对主库链头接续（`verify-chain` 增量应 GREEN、新增 0 行）。
审计库数据**保留归档，不删**（本仓永不批"清理"类动作）。

## 5. 反证：同实例换 schema 为什么不算分离

守卫 `src/db/auditWriteGuard.ts` 的判定输入只有**库名**（`SELECT current_database()`），没有 schema、没有表名。

因此：

- **换 schema 绕不过守卫**：连接仍落在 `jlmedaios` 时，写 `audit` / `audit_e2e` / 任意新建 schema 都判
  `AUDIT_TARGET_HOSPITAL_DATABASE` 拒绝 —— 守卫是对的；
- **但守卫也判不出"是否已分离"**：同实例换个 schema，`current_database()` 返回值一模一样，守卫看不出差别。
  所以"审计已分库"这个结论**只能来自库名不同这一事实**，不能来自 schema 隔离，也不能来自守卫返回 OK。

复跑取证：

```bash
bun run scripts/audit/schema-bypass-proof.ts \
  --url 'postgres://<账号>@127.0.0.1:5433/jl_s10_it' \
  --json=reports/audit/separation/schema-bypass-proof-r74.json
```

期望：`current_database` 在 `search_path=audit` / `audit_e2e` / `public` 三种取值下逐字相同（只发 SELECT，零写）。

## 6. 明确不执行（本轮与今后）

- 809 行处置 **B 方案**（清理测试写入）：**永不批**。
- 对 `jlmedaios` 的任何 DDL/DML（含建视图、`COPY`、`DELETE`、`ALTER`、动 `chain_state`）：**零操作**。
- 本目录脚本在测试库以外的任何实例上执行。
