# 巡检简报 2026-11-30 02:13 轮（BFF 鉴权/CSRF/幂等指纹/用户视图纯映射补测 · eslint 分目录分批取证 · 无回归）

## 概要
本轮长期待机唤醒，在既定边界内按"取证先行、小步落地、证据闭合再改"推进：①延续 BFF 纯判定/纯校验/纯派生模块补测，为此前未直测的 `middleware/auth.ts`（JWT 签发验签、角色守卫、权限码与分组/通配匹配）、`middleware/csrf.ts`（双重提交 Cookie）、`middleware/idempotency.ts`（请求指纹 SHA-256）与 `view/userView.ts`（登录用户视图纯映射）落地 bun:test 用例，BFF 全目录回归 **425 pass / 0 fail**。②eslint 残留改分目录小批取证：小目录实测聚合，大目录 `aggregators`/`routes` 本机单进程 OOM(134) 未能重跑，沿用快照只读复核，不凭旧快照新增全量计数结论。③本轮 tracked 源码改动 **0**，新增 **4 个 TS 测试文件**；双 typecheck exit 0，新测试 eslint **0 messages**。

## 一、基线与现场
- 起点 HEAD：`8a84c900f8b48b01d0e49ea523d1141b1615f45f`；分支 `consult-agent-m86`；提交前本地 HEAD 与 origin / gitcode / mirror 三远端 `ls-remote refs/heads/consult-agent-m86` 逐字一致；tracked modified 0，untracked 均为约定不入库的留痕/探针/台账/历史简报。
- 工具链：Node v22.23.2 / npm 10.9.8 / Bun 1.2.0（`C:\Users\lenovo\.bun\bin\bun.exe`）/ ESLint 9 + typescript-eslint 8.71.2 / Vitest 2.1.9 + jsdom 25.0.1；python 复用 `services-python/.venv` 内 pytest。
- 上轮收口 eslint 基线：**1291 errors / 3289 warnings**；本轮源码零改动、新测试 0 messages；`no-explicit-any` 残留 **0**。

## 二、测试覆盖补强：BFF 四个纯模块
扫描 `src/bff` 导出函数与既有测试导入对照，甄别零 IO、可确定性断言的纯判定/纯校验/纯派生项；装配类（factory/registry/invoker、端到端驱动、WeakMap/Map 台账）维持不补。

| 新增测试文件 | 被测模块 | 用例 / 断言 | 覆盖分支 |
|---|---|---:|---|
| `tests/unit/bff/authMiddleware.test.ts` | `middleware/auth.ts` `signJwt` / `verifyJwt` / `newJti` / `requireRole` / `requirePermissionCode` / `requireRoleGuard` | 17 / 39 | JWT HMAC-SHA256 签发验签往返、签名篡改拒绝、非三段拒绝、`expiresInSec=0` 即过期；`newJti` UUID 格式；`requireRole` 四分支（401 / 命中放行 / 403 / 空角色放行）；`requirePermissionCode` 六分支（401 / admin 放行 / 精确码 / `report:clinical:read` 分组覆盖临床域不覆盖管理域 / `report:*` 通配仅 :read 不通配非 :read / 无权限 403）；`requireRoleGuard` 工厂拒绝不调 handle、放行透传。篡改用例逐字符等长翻转（避免末字符已是 `0` 导致 replace 未生效）；联合类型经 `instanceof Response` 三元收窄，不用非空断言 |
| `tests/unit/bff/csrf.test.ts` | `middleware/csrf.ts` `verifyCsrf` / `issueCsrfToken` | 8 / 15 | 安全方法 GET/HEAD/OPTIONS 不校验；演示模式跳过；无 Cookie 放行；Cookie 与 `x-csrf-token` 头一致放行；不一致 / 缺头 / 缺 Cookie 返回 403；令牌 32 位十六进制。`DEMO_MODE` 用例前后显式复位 |
| `tests/unit/bff/idempotencyHash.test.ts` | `middleware/idempotency.ts` `computeRequestHash` | 4 / 8 | 相同输入同摘要；method / path / body 各维度变化摘要不同；null body 等同空串；摘要与独立 `node:crypto` 计算逐字一致。模块顶部 repo 链惰性加载、无 DB 连接副作用，无需 `mock.module` |
| `tests/unit/bff/view/userView.test.ts` | `view/userView.ts` `buildAuthView` / `ROLE_PERMISSIONS` | 12 / 60 | 角色优先取 `user_roles` 链接、缺失回落 `users.role`；doctor 职称逐级映射 chief_physician / associate_chief / attending / resident / 缺省 attending；非 doctor 角色直映、未知角色回落 visitor；dataScope self / department 直通、hospital 回落 all；多角色权限码并集去重、交集码仅一次；科室名→编码映射与未分配科室回落；`employeeNo` 缺省回退 `EMP` + 前 8 位 id；非 active 状态映射 disabled；`dept_head` 继承 doctor 权限并叠加 `dept:manage`。`buildRoleView` 内部以 null 职称取角色粗码、`permissionCount` 取原始未去重列表长度，两处口径与源码现状对齐 |

- 甄别后维持不补：`agents/outpatient/*`、`agents/inpatient/*`、`agents/modelRouter`、`agents/multimodality`、`agents/contextSummary`、`agents/agentMetrics`、`alertBus`、`eSign`、`outboxRelay` 等纯/派生项既有测试已覆盖；`mfaRuntime.getMfaService` 为服务装配台账、`wsChat` 为 WebSocket 运行时装配；`permissions.ts` 为纯常量登记，`ALL_*` 数组即 `Object.values` 直出，自洽断言边际价值低；`middleware/tenant.ts` 为 WeakMap 台账 + resolver 装配。
- 测试 lint 约束沿用既有约定：不用非空断言 `!`、不用 `any`、可空/联合类型经 `instanceof` 或 `as unknown as` 收窄、不用 `await expect(promise).resolves`、import 顺序交 eslint `--fix`；数组类型用 `T[]` 不用 `Array<T>`。

## 三、services-python 覆盖复核（无新增）
`app/core` 纯函数（`config.is_forbidden`、`sensitive.mask_phi`、`audit_middleware._mask_token`、`rate_limit_store` 键名与计数）已由 `test_core_pure.py` 覆盖；`llm_client` 为 httpx 客户端（有 IO），`_write_audit` 写文件，鉴权端到端由 `test_api_key_middleware.py` 覆盖。本轮无可离线确定性断言的新增纯函数，python 不新增用例。

## 四、eslint 残留分目录取证（源码零改动）
本机全量 `eslint .` 与 `src/bff` 整目录均退出码 **134（SIGABRT，堆/原生内存 OOM）**；改按小目录分批跑通取证。本轮实测聚合（`_rep33_lint_*.json`）：

| 目录 | 文件 | errors | warnings | 备注 |
|---|---:|---:|---:|---|
| orchestrator | 35 | 15 | 48 | 9 处 `consistent-type-imports` 与 rep31 快照位置一致（loader.ts:12、registry.ts:9、schema.ts 186/187/191/192/196/197、engine.ts:66）；无 no-duplicates / newline / import-first |
| bff/middleware | 13 | 0 | 5 | 本轮触达 auth/csrf/idempotency 所在目录，0 error |
| bff/agents | 33 | 10 | 26 | 既有存量 |
| bff/prompt | 5 | 5 | 4 | 既有存量 |
| bff/utils | 2 | 1 | 0 | `mask.ts:108` `no-unsafe-return` 存量（本轮未改该源码） |
| bff/config / adapters / signing / events / llm / notify / observability / view | 各 1–2 | 0 | 0 | 干净 |
| bff/providers / runtime / jobs | 各 1 | 0 | 1 / 2 / 1 | 仅 warning |

- 四类残留规则在可跑小目录仅命中 orchestrator 9 处 type-imports，与基线一致；bff 小目录无 `no-duplicates` / `newline-after-import` / `import/first` 命中。
- **取证限制**：大目录 `aggregators`（1986 文件）、`routes`（2475 文件）单进程即 OOM；`routes` 首批 120 文件仍退出 134、json 写空。该两目录本轮未重跑，其残留位置沿用 rep31 快照明细只读复核（2 no-duplicates、4 newline、3 import/first、其余 9 处 type-imports），**不凭旧快照新增全量计数结论**；全量 1291 / 3289 为快照基线对照值。
- 本轮未对源码做任何 eslint 风格 `--fix`；18 type-imports（16 处动态 `import()` 注解不可自动 fix + loader zod 命名空间 + registry enum 随 sort 分组）、2 no-duplicates、4 newline、3 import/first 维持既有分级挂起。

## 五、simple-import-sort 守卫（留痕，不入库）
- 2474 文件 8 批清单 `_rep29_sort_manifest.json`、EOL/SHA1 快照 `_rep29_sort_eol.json`、增强守卫 `_rep30_sort_guard2.cjs`（bodyHash 剥离 import/re-export 与多行 `import type {` 块 + 清单外未误改校验）、快照 `_rep30_sort_snapshot.json` 沿用，`verify-all` exit 0。
- 本轮未新增批次、未在主干批量重排；落地仍须独立分支 + 每批 tsc/eslint/diff 复核。

## 六、门禁与回归取证（真实退出码）
| 门禁 / 批次 | 结果 | 退出码 |
|---|---|---:|
| 后端根 `tsc --noEmit`（本轮复测） | 0 error | **0** |
| 前端 web `tsc --noEmit`（本轮复测） | 0 error | **0** |
| orchestrator 单测 | 232 pass / 0 fail，674 expect，23 文件 | **0** |
| BFF 全目录单测（含本轮 4 个新文件） | 425 pass / 0 fail，1356 expect，32 文件 | **0** |
| services-python pytest 全量 | 26 passed，3 warnings | **0** |
| 4 个新 TS 测试文件 eslint 复核 | **0 messages** | **0** |
| 全量 eslint 复核 | 本机 OOM(134) 未重跑；沿用快照基线 **1291 errors / 3289 warnings** 持平；`no-explicit-any` **0** | — |

- BFF 对账：上轮收口 384/1234/28 → 本轮 425/1356/32，净增 41 用例 / 122 expect / 4 文件（含上一收口轮已跑绿、本轮一并入库的 authMiddleware / csrf / idempotencyHash 三文件）。
- web 全量 vitest：本轮 `web/` 零改动，沿用既有串行 **208 passed / 0 failed** 取证基线，未重跑全量；不改 `maxForks` / 全局超时 / 缓存策略。
- 本轮未改任何业务源码；新增测试覆盖既有模块真实分支，未放宽断言、未跳过用例、未伪造通过。
- 留痕（均不入库）：`_rep33_lint_*.json` 分目录 eslint 快照，及前序 `_rep32_*` / `_rep31_*` / `_rep30_*` / `_rep29_*` 系列探针与台账。

## 七、代码质量复核
- 二次走查本轮测试触达的 `auth.ts` / `csrf.ts` / `idempotency.ts` / `userView.ts`：测试断言与源码现状口径一致，未发现证据闭合的真实缺陷；`userView` 两处口径差异（`roles[].code` 粗码不带职称、`permissionCount` 原始未去重长度）为源码现状，测试锁定现状，不改业务语义。
- `wormArchive` 恒 true 观察项证据不足继续挂起：当前控制流经 `real.ok` 短路不致误判，链断裂分支语义偏乐观属对外契约评审，不在主干改业务语义。

## 八、红线复核
- 未升级 Bun/Node/依赖版本，未切 TS6 试点；未改四套漂移 DDL（256/349/350/369）与 339 选型、role_permissions 镜像、medical-qc 契约、369 快照回写、350 旧表、限流选项 B。
- monolith 117 个 `@SpringBootTest` 待 JDK21 工具链 + PG 可达；审计链 seq 1647 待测试库授权与备份——具备条件前不动，未伪造测试通过。
- CI Actions 并行基线本地取不到，未改并发数/超时/缓存策略结论。
- 未 ALTER/DROP 表、未回填、未改上线契约、未放松生产限流；未回显 token/密钥。

## 九、遗留阻塞与下一步
- **测试覆盖**：继续甄别后端纯函数/边界；大体量入口聚合器集成路径待 DB/网络环境可达后补真实缺口；`snapshotService` 类边界待低成本 Context 夹具后评估。
- **eslint 残留**：16 处动态 `import()` 类型注解、2 处 type-only 混合块、2 处 no-duplicates、4 处 newline、3 处 import/first 维持分级；随 simple-import-sort 独立分支或专项安全批次统一处理。
- **全量 eslint OOM**：本机单进程跑全量 SIGABRT，后续可评估分目录聚合或拆进程；基线计数以快照对照为准。
- **simple-import-sort**：增强守卫与 8 批清单就绪，待拍板是否切独立分支分批执行。
- **外部阻塞维持原状、不伪造通过**：monolith 117 个 `@SpringBootTest`、审计链 seq 1647；待拍板项维持 Bun 升级版本与隔离模型、web TS6 试点 D1–D6、四套 DDL + 339 选型、role_permissions 事实来源、medical-qc 契约与权限口径、限流选项 B。
