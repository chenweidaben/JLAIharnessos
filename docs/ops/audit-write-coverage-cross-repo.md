# 跨仓审计写闸的"能证明什么 / 证明不了什么"（r74 / S55-C2）

> 对应扫描登记：`scripts/ci/auditWriteScan.ts` 的 `JLMEDAIOS_WORK_SPEC`（接闸 + 自证标记）。
> 对应主仓用例：`tests/unit/auditWriteCoverageExternal.test.ts`（含登记与代码是否脱节的棘轮）。

## 1. 为什么有这份文档

`jlmedaios-work` 的审计写路径（`src/db/repositories/auditRepo.ts` 的 `writeAuditLog`）在 r73 补上了
fail-closed 守卫（`src/db/auditWriteGuard.ts`）。但"接了闸"跟"有门禁"是两件事：

- **接了闸**：代码不变式成立，守卫用例 + 反证可复跑；
- **有门禁**：有一条稳定、可重复、失败即红的校验入口，能在每次改动后自动判。

`jlmedaios-work` 目前只有前者 + 一个**定向子集入口**，没有全量门禁。这份文档把差别写死，避免
"闸已接"被读成"仓已绿"。

## 2. 现状（事实登记）

| 仓 | 审计写路径 | 守卫 | 校验入口 | 全量门禁 |
| --- | --- | --- | --- | --- |
| `JLAIharnessos`（主仓） | 4 处接闸（`auditEventStore` / `auditRepo` / `auditChainRepo` / `middleware/audit`） | 有（`src/db/auditWriteGuard.ts`） | `gate:all` 第 15 条（PG 客户端身份）+ 全量单测 | **有**（31 步） |
| `jlmedaios-work` | `src/db/repositories/auditRepo.ts` 1 处 | 有（该仓内本地实现 `src/db/auditWriteGuard.ts`） | `bun run check:audit`（`tsc --noEmit` + `tests/unit/db` + `tests/unit/security`） | **无**：全量 `bun test` 因既有 `tests/unit/core/DeepSeekProvider.test.ts` 挂起而不可用 |
| `bailing-cli` | 0 处审计写 | — | — | 扫描登记为 0 命中（1374 文件） |

## 3. 定向入口能证明什么

- `bun run check:audit` 退出 0 ⇒ 该仓类型检查通过，且审计写路径与其安全邻域（db + security，286 例）全部通过；
- 该入口**可判红**（本轮实做反证：把"命中院内主库"分支改判为放行 → 退出 1；改回后文件逐字节还原、退出 0）；
- 守卫语义与主仓同口径：判定码闭集、`HOSPITAL_DATABASES` 只用于拒绝、身份取自 `current_database()`、
  读失败不缓存、拒绝文案只带 code 不带库名/DSN。

## 4. 定向入口证明不了什么（边界，必须带着讲）

- **不等于全仓绿**：全量 `bun test` 未取得结论（既有挂起文件），`tests/integration` / `tests/e2e` 从未纳入该入口；
- **不覆盖"该不该连"**：守卫判"连上的库是谁"，不判连接串是否指向院内实例——那属环境层断言与凭据管理；
- **不覆盖同实例换 schema**：`current_database()` 在 `audit` 与 `audit_e2e` 两个 schema 下返回同一个库名，
  所以"换个 schema 就绕开守卫"是真实存在的缝。审计库分离方案必须处理它，不能靠"加了守卫"了事；
- **没有 CI 接线**：该入口靠人或巡检脚本调用，不随提交自动跑。

## 5. 治理归属

`jlmedaios-work` 的补闸归属（谁维护、失败谁修、是否纳入主仓 `gate:all` 或独立 CI、是否推送远端）
**待用户拍板**。本仓只登记工程事实与边界，不代做归属决定。

远端提示（事实）：`jlmedaios-work` 的 `origin/master` 比本地 master 领先 3214 个提交，本地是派生旧副本；
向其推送会撞车，推送目标与方式需与归属一并决定。
