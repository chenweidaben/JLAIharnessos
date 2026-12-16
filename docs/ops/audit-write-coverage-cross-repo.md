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

## 6. r75 / S56-C3 收口：写点逐一判定 + 入口不可静默跳过

### 6.1 该仓**全部** `audit.*` 写点（逐一判定，不留"看起来接了其实还有旁路"）

扫描口径：`git grep` 全仓（`src` / `scripts` / `tests`），关键词 `audit.`、`audit_log(` / `audit_logs`、`writeAuditLog`、
`INSERT|UPDATE|DELETE|TRUNCATE|COPY ... audit`、`AuditLogger`、`logAudit`。结果如下（**穷举**，共 8 处命中）：

| # | 位置 | 实际行为 | 判定 |
| --- | --- | --- | --- |
| 1 | `src/db/repositories/auditRepo.ts:32-39`（`writeAuditLog`） | `INSERT INTO audit.audit_log (...)` | **已接闸**：`guardAuditWrite(db)` 在 L31，位于任何 SQL 之前、且不在任何"重试/降级"catch 内（拒绝即抛 `AuditWriteGuardError`） |
| 2 | `src/security/audit/AuditLogger.ts:143-172`（`log`） | 交给 `this.storage.write(entry)` | **豁免**：写入目标是 `FileLogStorage` / `FileWormStorage` / `MemoryLogStorage`（`LogStorage.ts:89`、`LogIntegrity.ts:228`、`LogStorage.ts:345`），**不落 `audit.*` 表** |
| 3 | `src/core/tools/MedicalToolContext.ts:189`（`logAudit`） | 组装条目后委托 `this.audit`（`AuditLogger`） | **豁免（委托链）**：终点是 #2，本身不碰 DB |
| 4 | `src/core/tools/ToolExecutor.ts:188 / 455`（`context.logAudit`） | 同 #3 | **豁免（委托链）** |
| 5 | `src/db/repositories/prescriptionRepo.ts:74` | `INSERT INTO clinical.prescriptions (... audit_result)` | **豁免**：`audit_result` 是业务列名，写的是 `clinical.prescriptions`，不是 `audit.*` |
| 6 | `src/db/repositories/auditRepo.ts:56`（`queryAuditLogs`） | `dynamicSelect(..., 'audit.audit_log', ...)` | **豁免**：只读查询 |
| 7 | `scripts/db/check-sql.ts:64 / 101-104` | 对迁移 **SQL 文本**做正则断言（`audit.audit_logs`、`BEFORE INSERT` 触发器存在性） | **豁免**：纯静态文本断言，不连库、不写库 |
| 8 | `scripts/db/restore.sh:57` | `psql -c "SELECT * FROM audit.verify_chain();"` | **豁免**：只读校验函数 |

结论：**入库写点只有 1 处**（#1），已接闸；其余 7 处为文件/内存型审计日志、委托链、业务列、只读查询与静态断言，逐条有理由。
不存在"绕过 auditRepo 直接 INSERT `audit.*`"的旁路（grep 未命中第二条 INSERT）。

### 6.2 定向入口「不可静默跳过」

只登记 `package.json` 里一个 script 名**不是闸**：删脚本、改 script 目标、把脚本退化成 `echo`，都会让入口变成一句空话。
本轮加机械守卫 `scripts/ci/auditCheckEntryGuard.ts`（主仓侧，只读该仓文件，不改该仓）：

- 退出码：`0` 通过｜`1` 红（退化/缺失/减配）｜`2` 不在仓库根｜`3` 目标仓不可达 → **blocked:env（不算 pass）**
- 判据（任一命中即红）：`ENTRY_MISSING`（删 script 名）、`ENTRY_TARGET_MISMATCH`（目标不是 `bun run scripts/ci/audit-subset-check.ts`）、
  `SCRIPT_FILE_MISSING`（删脚本）、`SCRIPT_DEGRADED_NO_COMMAND`（不起子进程）、`SCRIPT_DEGRADED_NO_VERDICT`（只打印、无 `process.exitCode`）、
  `SCRIPT_DEGRADED_ECHO`（`echo` / `|| true`）、`SCRIPT_DEGRADED_EXIT0`（恒 `exit 0`）、`SCRIPT_NO_TYPECHECK`（减配 tsc）、
  `SCRIPT_NO_TESTS`（减配 test）、`SCRIPT_SUBSET_NOT_AUDIT`（子集不含 `tests/unit/db`）、`PACKAGE_UNREADABLE` / `PACKAGE_MALFORMED`

反向取证（真改该仓再逐字节还原，`reports/audit/check-entry-negative-r75.json`，`verdict=PASS`）：

| 样本 | 期望 | 实测 |
| --- | --- | --- |
| 原样对照 | `exit=0`（否则是"永远红"，闸同样不可信） | `exit=0`，无 FAIL 码 |
| `check:audit` → `echo ok` | `exit=1` + `ENTRY_TARGET_MISMATCH` | 一致 |
| 删 `scripts/ci/audit-subset-check.ts` | `exit=1` + `SCRIPT_FILE_MISSING` | 一致 |
| 脚本换成 `console.log('ok')` | `exit=1` + `NO_VERDICT`/`NO_COMMAND`/`NO_TYPECHECK`/`NO_TESTS` | 一致（另命中 `SCRIPT_SUBSET_NOT_AUDIT`） |
| 还原 | 两文件 sha256 与前一致 | `package.json 0EED5A37…`、`audit-subset-check.ts 7227D52F…`，逐字节一致；`git status` 干净 |

该守卫本身由 `tests/unit/auditCheckEntryGuard.test.ts`（12 例）钉住：**退化样本必须红、在位样本必须绿**，
单测里同时喂"坏 JSON""空 script"等边界，避免这道闸自己变成"永远红"或"永远绿"。

### 6.3 边界与归属（不代答）

- 本守卫证明的是"入口不可被静默改成空话"，**不证明** `check:audit` 跑得过——那由 `bun run check:audit` 自己白/红；
- `jlmedaios-work` **仍不推送**，归属（含是否纳入主仓 `gate:all`、推往何处）**仍待用户拍板**；
- 目标仓不可达时本守卫 `blocked:env`，巡检简报必须如实写"未取到结论"，不许当绿。