# 审计存储分库 · 操作卡（r70 配套）

> 配套决策包：`reports/design/decisions-r70-audit-store-separation.md`。本卡只给值班/运维速查；口径取舍、代价与回滚以决策包为准。
> 纪律：本卡不执行任何命令；连接凭据走密钥管理，不写进文档/工单/日志；拍板前默认拒绝。

## 守卫关键事实（不可误读）

- 守卫 `src/db/auditWriteGuard.ts` 只读 `SELECT current_database()` 判库身份，与 schema 无关。
- **连接仍落在主库 `jlmedaios` 时，写入任何 schema（`audit` / `audit_e2e` / 新建专用 schema）一律按 `AUDIT_TARGET_HOSPITAL_DATABASE` 拒绝。同实例独立 schema 不等于分库，不能绕过守卫。**
- 判定码闭集：`AUDIT_TARGET_OK / AUDIT_TARGET_HOSPITAL_DATABASE / AUDIT_TARGET_UNRESOLVED / AUDIT_TARGET_EMPTY`；拒绝文案不含具体库名。

## 口径 A：审计库与主库分离

- 落点：独立库 `jlmedaios_audit`（不与主库混 schema）。
- 建表迁移（按编号）：`01-extensions.sql` → `02-schemas.sql` → `50-audit.sql` → `52-audit-chain-state.sql` → `68-audit-chain-concurrency.sql` → `120-audit-events.sql` → `229-audit-log-enhance.sql`；`operation_log` DDL 需固化进迁移。
- 应用指向：拟议 `AUDIT_DATABASE_URL` 指向审计库；四条写路径切审计执行器；读路径（审计管理页、链校验）同步切库。
- 先建后切：建表只读校验通过再动连接；双写窗口需先定 seq 连续性与链以哪侧为准；灰度先非关键事件路径，再 ADT 链路径。
- 回滚：停写审计库 → 连接指回主库 → 重启 BFF → 核对主库链头接续；审计库数据保留归档不删。

## 口径 B：同库可写（生产审计落主库）

- 拟议开关：`AUDIT_ALLOW_HOSPITAL_DATABASE_WRITE=on` + `AUDIT_WRITE_OVERRIDE_REASON=<审批编号>`；缺任一即拒绝。
- 默认必须拒绝：未设置/空串/非法值一律不视为开启；启动留痕（状态、原因编号、主体）+ metrics 分桶；守卫不得进降级 catch。
- 闸 1（测试/集成连主库，`tests/integration/_guard.ts`、`scripts/ci/check-test-db.ts`）**不随 B 放宽**；两条闸分开配置、分开留痕。
- 回滚：关开关（删 env 或置拒绝值）→ 重启 BFF → 守卫回到 fail-closed；主库已写审计行另案处置，不自动清理。

## 切换前核对

1. 基线只读记录：`audit.events` max(seq)=3703、count=3703（2026-12-15 23:21 起零新增）。
2. 链校验 0 断裂；`uq_audit_chain_prev` 约束存在。
3. 测试/CI 语境下开关无法被放行；误连主库无第二道拦截的风险已评估。

## 待批物料（r74 / S55-C3 新增，**均未执行**）

| 物料 | 路径 | 性质 |
| --- | --- | --- |
| 建库模板 | `deploy/postgres/separation/131-create-audit-db.sql` | 可执行但待批；不在 `init/`，无自动化加载；幂等 + fail-closed + 零破坏语句 |
| 物料清单 | `deploy/postgres/separation/README.md` | 迁移顺序建议 + 切换前条件 + 回滚 + 边界 |
| 只读 dry-run 校验器 | `scripts/audit/separation-dryrun.ts` | **静态**校验（不 import 任何数据库客户端，自身源码自检可证）；只读文件、只输出报告 |
| schema 绕不过反证 | `scripts/audit/schema-bypass-proof.ts` | 只发 SELECT + `SET LOCAL search_path`；read-only 连接 |

### 已取得的证据（实跑，非推演）

- dry-run PASS：7 项检查全绿（无禁止语句 / 无凭据字面量 / 建库幂等 / 建 schema 幂等 / 9 份依赖迁移齐全 / 校验器离线自检 / 受检脚本齐全），`reports/audit/separation/dryrun-r74.json`；
- dry-run 可判红：故意写坏的样本（无守护 `CREATE DATABASE`/`CREATE SCHEMA` + `TRUNCATE` + 注释里的 DSN）→ 4 项 FAIL、退出 1，`reports/audit/separation/dryrun-negative-r74.json`；
- schema 反证成立（目标 `jl_s10_it`，只读）：`search_path=audit` / `audit_e2e` / `public` 下 `current_database` 恒为 `jl_s10_it`，而 `current_schema` 依次为 `audit` / `NULL` / `public`；`decideAuditWriteTarget('jlmedaios')` 恒 `AUDIT_TARGET_HOSPITAL_DATABASE`、`('jl_s10_it')` 恒 `AUDIT_TARGET_OK`；守卫源码 `q\`SELECT current_database() AS db\`` 且不含 schema 概念。证据 `reports/audit/separation/schema-bypass-proof-r74.json`。

### 本轮修出的一个真缺陷（记录，不外推）

反证首跑 FAIL：`current_schema` 三档全为 `NULL`。原因是 `SET search_path` 与随后的 `SELECT` 落在 postgres.js 的两条独立隐式事务里，SET 被回滚 —— 探针本身写错了，不是数据库行为问题。改为**同一事务内** `SET LOCAL search_path` + `SELECT` 后三档取值正常分化。
这类"探针写法导致读不到差异"的坑与 r73-C1 那类"代码对但运行态不成立"同源：**验证器自身也必须被反证**，否则绿只是探针不响。

### 明确不执行

- 809 行处置 **B 方案**（清理）：永不批。
- 对 `jlmedaios` 的任何 DDL/DML（建视图、`COPY`、`DELETE`、`ALTER`、动 `chain_state`）：零操作。
- 本目录脚本在测试库以外实例执行。审计库是否分离的**拍板权在用户**，本仓只备料。
