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
