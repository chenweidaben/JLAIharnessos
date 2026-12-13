# r46 / S27 巡检简报 —— profile-a 退出期崩溃根治 + 契约信封扩键 + 访问审计口径预留

- 时间：2026-12-13 19:20（CST，UTC+8）
- 仓库：`D:\jianlan-repos\JLAIharnessos`，分支 `consult-agent-m86`
- 代码提交：`e097ae9df55f209c81a1e6d9483dfce2b5afdeef`
- 基线（r45）：`fc70a12de0e2e0d9898a23990f3632e20d92797f`
- 三端核对（实测 `git rev-parse HEAD` + `git ls-remote` 正则逐字）：HEAD = origin = mirror = `e097ae9df55f209c81a1e6d9483dfce2b5afdeef`（MATCH）
- 工作区：仅 `?? _s10_it_setup.sql`（不入库）；临时探测文件 `_probe_*` 已全部删除

## 1. S27 交付范围（C1–C4）

### C1 profile-a 崩溃根治（非隔离绕开）

**根因**：`postgres.js` 的 `sql.end({timeout:5})` 返回时套接字关闭回调尚未跑完，bun 1.2.0 测试运行器在 exit 期回收连接对象与未完成的关闭回调竞争，触发非确定性 `STATUS_HEAP_CORRUPTION`（`0xC0000374`，exit=-1073740940）。属运行器退出期缺陷，不是用例断言失败，也不是 S26 改动引入（r45 已用 `git stash -u` 回 `1eba0802` 复现同样崩溃）。

**取证（复现命令 + 退出码）**：

| 场景 | 命令 | 结果 |
| --- | --- | --- |
| 最小复现（单测内两执行器：ok 事务→拦截事务→close） | `bun test tests/integration/profile-e2e.test.ts` | 3 次采样 exit = 0 / -1073740940 / -1073740940 |
| 逐例采样（每例单独进程，各 3 次） | `bun test tests/integration/profile-e2e.test.ts -t <例名>` | 例①0,0,0；例②-1073740940,0,-1073740940；例③0,0,0；例④0,0,0 |
| 非测试运行时对照（同一逻辑脚本） | `bun run _probe_run.ts` | exit=0（first ok / second caught WRITE_STATEMENT_BLOCKED） |
| close 策略对照（各 4 次采样） | 临时探针 `_probe_exec5.test.ts` | plain 0,-1073740940,-1073740940,-1073740940；drain 4×0；settle 4×0；idle_timeout=0 4×崩 |

**修复（本侧，改退出路径而非改测试）**：`makePostgresReadOnlyExecutor().close()` 在 `sql.end({ timeout: 5 })` 之后让出一轮宏任务（`setTimeout 0`）把关闭回调排空；查询语义、断言、用例数量零变化。

**修复后对比**：

| 场景 | 结果 |
| --- | --- |
| `bun test tests/integration/profile-e2e.test.ts` ×10 | exit = 0,0,0,0,0,0,0,0,0,0 |
| `bun run scripts/ci/run-integration-tests.ts --batch=profile-a` ×3 | exit = 0 / 0 / 0 |
| r46 全量门禁里 profile-a | 4 pass / 0 fail，exit=0 |

**结论**：崩溃已根治，`--isolate-cases` 未启用（无必要）；**上报项**：建议后续把 bun 升级到 1.2.0 之后修过 exit 期回收缺陷的版本（本轮未改工具链）。

### C2 契约信封只增不改（`mappingMode` + `labelRegistryVersion`）

- `healthProfileContract.ts`：新增 `PROFILE_CONTRACT_ENVELOPE_KEYS`（9 键，顺序即契约）；`buildProfileContractEnvelope(mappingMode = resolveFhirMappingMode())` 追加 `mappingMode`、`labelRegistryVersion`（与 `PROFILE_LABEL_REGISTRY_VERSION` 同源）。
- `routes/healthProfile.ts`：同一份 `mappingMode` 同时喂快照与信封，避免「信封说 off、快照按 enforce 算」的口径分歧。
- 前端 `web/src/api/healthProfile.ts` 类型同步（`mappingMode: 'off' | 'enforce'`、`labelRegistryVersion: string`）。
- 断言：信封键序全等；旧 7 键一个不缺；`mappingMode` 缺省 off / 未知值 off / 显式 enforce 透传；`labelRegistryVersion` = registry 版本 = 契约版本；**off 快照与 `tests/fixtures/health-profile-r43-baseline.json` 逐字相等**、快照 12 键不变；HTTP 出口 `/contract` 与快照内 `contract` 两处新键口径一致。

### C3 画像访问审计口径预留（默认 off、零库写入）

- 新模块 `src/bff/agents/profileAccessLog.ts`（纯函数，零 IO）：
  - 开关 `MEDMUSE_PROFILE_ACCESS_LOG` **默认 off**，只认 `on`（大小写/空白不敏感），其余取值一律 off（fail-safe）；
  - 事件 `profile_access`，字段集 11 项：`event / patientRefHash / hashAlgorithm / actorId / permissionCode / outcome / occurredAt / asOf / source / mappingMode / labelRegistryVersion`；
  - `patientRef` 只落 `sha256:<64 hex>`，不落原文，也不落姓名 / 电话 / 证件号 / 生日；
  - 结果码字典 `OK / PERMISSION_DENIED / BAD_REQUEST / INTERNAL_ERROR`；单行结构化 JSON；可注入 sink。
- 接入点：`GET /api/v1/patient-profile/:patientRef` 四个出口（403 / 400 / 200 / 500）统一走 `recordProfileAccess()`；off 时整链路短路（不构造事件、不写日志）。
- 设计文档 `reports/design/2026-12-13-health-profile-top-design.md` 追加 **§11.7**：口径表 + 接入点 + seq1647 备份授权后的 5 步上线流程 + 本轮明确未做事项。
- **红线守住**：未写 `audit.*`、未建表、未改既有审计中间件、未向院内发通知；`MEDMUSE_PROFILE_ACCESS_LOG` 默认 off。

## 2. 门禁实跑（r46 逐项，非"已通过"式口述）

| 门禁 | 结果 |
| --- | --- |
| 根 tsc | exit=0 |
| web tsc | exit=0 |
| lint 棘轮 | 1291 error / 511 文件（与 r45 基线持平，未升） |
| 根单测 | files=2239/2239、tests=17614 全绿（r45：2238 / 17597 → +1 文件 / +17 例） |
| golden | `[golden-gate] 结论 PASS，exit=0` |
| pytest | 46 passed（4.29s） |
| Java 聚合 | 15 模块 BUILD SUCCESS（JDK17） |
| monolith 主源 | `Compiling 655 source files` + BUILD SUCCESS（release 17） |
| monolith 测试源 | `Compiling 119 source files` + BUILD SUCCESS |
| PG anchor-a | 42 pass / 0 fail，exit=0 |
| PG anchor-b | 6 pass / 0 fail，exit=0 |
| PG anchor-cd | 45 pass / 0 fail，exit=0 |
| PG anchor-e | 4 pass / 0 fail，exit=0 |
| PG profile-a | 4 pass / 0 fail，exit=0（修复后） |
| 前端 AnchorReviewBoard（单独跑） | 27 passed（195.34s） |
| 前端画像定向 | 16 passed（21.26s） |
| 旁路扫描 | PASS：内联旁路 0、helper 78/78、导出面 0、画像门禁 3/3、java 5/5、python 0、CI 结构棘轮 3 step |

**未运行 / 未声称通过**：`java-monolith-it` 与 monolith `mvn -B test` 仍未跑（本机只有 JDK17，JDK21 未装），故本简报不声称 Java 测试通过。

## 3. 变更清单（本提交）

| 文件 | 变更 |
| --- | --- |
| `src/bff/agents/healthProfileSource.ts` | close 退出路径收尾（排空关闭回调） |
| `src/bff/agents/healthProfileContract.ts` | 信封键集合 + `mappingMode` + `labelRegistryVersion` |
| `src/bff/agents/profileAccessLog.ts` | 新增：访问审计口径纯函数 + 开关 + sink |
| `src/bff/routes/healthProfile.ts` | 信封同源 mappingMode；四出口接入审计记录 |
| `tests/unit/healthProfileContract.test.ts` | 新增 S27-C2 五例（含与 r43 基线逐字对照） |
| `tests/unit/healthProfileHttp.test.ts` | `/contract` 新键出口断言 + 两处口径一致 |
| `tests/unit/profileAccessLog.test.ts` | 新增：开关/哈希/脱敏/单行/零库写入 17 例 |
| `web/src/api/healthProfile.ts` | 前端契约信封类型同步 |
| `web/src/components/healthProfile/__tests__/HealthProfilePanel.test.tsx` | 契约样例补两键 |
| `reports/design/2026-12-13-health-profile-top-design.md` | 追加 §11.7 |

## 4. 待拍板（沿用未决项，本轮不代劳）

- 画像域：①真实数据源接入方式（FHIR 网关 or 直连只读库）②`risk` 二次授权生效口径 ③标签版本治理归属 ④FHIR 网关选型 ⑤`birthDate` 直出 ⑥标签 slug 分隔符 `-` / `_` 统一 ⑦`MEDMUSE_FHIR_MAPPING` 何时切 enforce。
- 既有：审计链 seq1647 备份授权（C3 上线前置）、GitCode token 轮换、pagefile 迁 D 盘、本机 JDK21、`pgcrypto.dll`（58P01）、`.env` 的 `DATABASE_URL` 是否改 `jl_s10_it`、漂移 DDL（256/339/349/350/369）选型、Bun 升级版本。

## 5. 下一阶段（S28 建议，待用户确认）

1. 画像标签与前端渲染的端到端只读视图补齐（趋势位 / 随访超期高亮），仍走既有 16/27 例定向测试；
2. `MEDMUSE_FHIR_MAPPING=enforce` 的裁定前置：把 enforce 分支的 `UNMAPPED_UNIT` 明细做成可下发的原因码清单（不改结构）；
3. 若 JDK21 到位，补 `java-monolith-it` 与 monolith `mvn -B test` 两条从未跑过的门禁。
