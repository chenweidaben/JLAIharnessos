# r47 / S28 巡检简报 · 画像读隔离加固 + 前端入口闭环 + 契约文档同源

- 生成时间：2026-12-13 20:26（Asia/Shanghai，UTC+8）
- 仓库：`D:\jianlan-repos\JLAIharnessos` · 分支 `consult-agent-m86`
- 本轮起始 HEAD：`b8759a2840ea831ca35c8219d8eaa9b1ba6be648`（r46 简报）
- **代码提交 HEAD：`fa3785c73c48af714c9e94dce04ffbac0e41fb89`**
- 三端实测核对（`git rev-parse HEAD` + `git ls-remote refs/heads/consult-agent-m86` 逐字）：
  - HEAD = `fa3785c73c48af714c9e94dce04ffbac0e41fb89`
  - origin（gitcode）= `fa3785c73c48af714c9e94dce04ffbac0e41fb89` → **MATCH**
  - mirror（GitHub）= `fa3785c73c48af714c9e94dce04ffbac0e41fb89` → **MATCH**
- 本轮口径更正：上一条末尾「鹅鹅鹅…」为输入残留噪声，已忽略；S28 范围以正文 C1–C4 为准。

---

## 一、C1 只读数据源失败隔离加固（已交付）

| 项 | 落地内容 |
| --- | --- |
| 读上限 | `PROFILE_READ_DEFAULTS = { timeoutMs: 3000, maxRows: 500 }`；`resolveProfileReadLimits(env)` 对空串 / 0 / 负数 / 小数 / 非数字一律回落默认（默认值即生产口径） |
| 原因码 | `PROFILE_READ_FAILURE_REASONS = ['TIMEOUT','CONNECTION','QUERY','TRUNCATED','CLOSE','SOURCE_CLOSED']`，类型由数组派生（类型与文档单源） |
| 分类映射 | `classifyProfileReadFailure()`：超时 / 连接 / 关闭 / 已关闭 → 503 `SERVICE_NOT_READY`；查询 / 超限 → 500 `INTERNAL_ERROR`；连接串不进 detail |
| 超时 | `withProfileReadTimeout()`：定时器必清；超时后置 `closed=true` 并静默释放执行器（不泄漏连接），后续读快速失败 `SOURCE_CLOSED` |
| 行数上限 | 超出 maxRows 抛 `PROFILE_READ_LIMIT_EXCEEDED` → `[TRUNCATED]`，**拒绝返回截断结果**，绝不静默截断 |
| close | `close()` 幂等；仅 `ownsExecutor` 才真关；异常收敛为 `PROFILE_READ_CLOSE` |
| 路由 | `src/bff/routes/healthProfile.ts` catch 改为分类映射，返回 `fail(50300|50000, '画像快照生成失败[REASON]：…')` |

单测取证：
- `tests/unit/healthProfileReadIsolation.test.ts`（新建）**12 pass**：默认值 / 非法回落 / 超时关闭连接+死连接快速失败 / 超量 TRUNCATED / 边界恰等于上限 / ECONNREFUSED→CONNECTION / 语法错误→QUERY / close 抛错→CLOSE 且二次幂等 / 成功路径 close 恰好一次。
- `tests/unit/healthProfileHttp.test.ts` 增 S28-C1 四例（超时 503+50300、连接 503 不回显 IP、超限 500+50000、异常后同进程下一请求 200）。

附带修复：`withProfileReadTimeout` 的 `reject(error)` 触发 eslint `prefer-promise-reject-errors`，使 lint 由 1291 → 1292（新增劣化）。已改为「非 Error 一律包成 Error」，**未使用 eslint-disable、未改基线**，lint 回到 1291 error / 511 文件。

## 二、C2 画像前端入口与权限闭环（已交付）

复用既有范式，不新造第二套导航：

| 层 | 改动 |
| --- | --- |
| 页面 | 新增 `web/src/pages/patient-profile/index.tsx`（薄壳）：路由参数 `:patientRef` 或手动录入；本地校验 `^[A-Za-z0-9._:-]{1,64}$`（与后端同口径），非法不发请求；面板仍由 `HealthProfilePanel` 承担 |
| 路由 | `web/src/router/index.tsx`：`PatientProfile = lazy(...)` + 两条路由 `patient-profile`、`patient-profile/:patientRef`，均包 `RequirePermission permission="patient_profile:read"`（缺码 → `Navigate /403`） |
| 侧栏 | `web/src/components/layout/SideMenu.tsx`：`navItems` 增 `{ key: '/patient-profile', label: '健康画像', perm: 'patient_profile:read' }`，无码整项隐藏；`selectedKey` 把子路径归一到入口 key 保持高亮 |
| 测试 | 新增 `web/src/components/healthProfile/__tests__/PatientProfileEntry.test.tsx` **6 pass**：持码可见 / 无码隐藏（患者管理仍在，证明只按该码过滤）/ 缺码 403 且零请求 / 持码 200 渲染且只按该引用取数 / 非法引用本地拦截 / 合法录入进入面板 |

> 说明：`patient_profile:read` 仍是唯一入口码；`risk` 二次授权、标签版本治理归属等仍按未决清单等拍板，本轮未改任何鉴权行为。

## 三、C3 契约文档自动生成 + 同源棘轮（已交付）

- 生成器：`scripts/ci/gen-health-profile-contract-doc.ts`
  - 内容全部来自代码常量：12 快照键、9 信封键、六维字段集、4 缺失原因码、6 读隔离原因码、9 标签键、3 迁移失败码、slug 分隔符口径；
  - 每类键的人读注释以 `Record<KeyUnion, string>` 穷举声明 → **新增键不补注释即 tsc 失败**；生成结果无时间戳/无环境依赖，可逐字 diff；
  - `--check` 供 CI 用，`assertDocMatchesContent()` 报首个差异行号。
- 产出：`docs/api/health-profile-contract.generated.md`（109 行，头部标注「禁止手改」+ 重生成命令）。
- npm 脚本：`docs:health-profile-contract`。
- 棘轮：`tests/unit/healthProfileContractDoc.test.ts` **11 pass**：逐字同源、键全集覆盖与行数相等、生成器幂等、**漂移反证**（追加行 / 改键 / 删行均被拦截并定位行号）、slug canonical 全 `_`、`-` 变体通过语法仍判 `UNKNOWN_LABEL`、文档不残留「只允许连字符」旧表述。
- 设计文档 `reports/design/2026-12-13-health-profile-top-design.md`：§4.1 规则改为「三段用 `:` 分隔；slug 允许 `-`/`_`，实现同时接受、registry canonical 用 `_`、未登记 `-` 变体判 `UNKNOWN_LABEL`、统一口径待拍板」，§4.3 表下补 canonical 注记并指向自动生成片段——§4.1/§4.3 的 slug 分隔符矛盾已消除。

## 四、C4 门禁实跑取证（全部本机实跑，未沿用历史结论）

| 门禁 | 命令要点 | 结果 |
| --- | --- | --- |
| 根 tsc | `node node_modules/typescript/bin/tsc --noEmit`（NODE_OPTIONS 4096） | **exit 0** |
| web tsc | `web` 下同命令 | **exit 0** |
| lint 棘轮 | `node scripts/ci/eslint-gate.mjs` | **1291 error / 511 文件**（与基线持平；中途发现 1292/512 已修复，未放宽基线） |
| 根单测 | `node scripts/ci/run-unit-tests.mjs` | **files=2241 tests=17641 pass=17641 fail=0**（较 r46：+2 文件 / +27 用例） |
| golden | `bun run eval:golden …` | **PASS，exit=0** |
| pytest | `services-python` venv | **46 passed** |
| Java 聚合 | `mvn -B compile -DskipTests` | **15 模块 BUILD SUCCESS** |
| monolith 主源 | `mvn -B clean compile -DskipTests -Dmaven.compiler.release=17` | **655 source files，BUILD SUCCESS** |
| monolith 测试源 | `mvn -B test-compile -DskipTests …release=17` | **119 source files，BUILD SUCCESS** |
| PG 集成 | `run-integration-tests.ts --batch=<实名>`，`TEST_DATABASE_URL=…jl_s10_it` | anchor-a **42** / anchor-b **6** / anchor-cd **45** / anchor-e **4** / profile-a **4**，全 exit=0、0 fail |
| profile-a 采样 | 连跑 3 次 + 首次共 4 次 | **4/4 exit=0**（8.5–10.0s，无 heap/exit 崩溃） |
| 前端定向 · 看板 | `vitest run AnchorReviewBoard.test.tsx`（单独） | **27 passed**（193.70s，独立进程） |
| 前端定向 · 画像 | `HealthProfilePanel` + `healthProfile.loadError` + `PatientProfileEntry` | **22 passed**（16 + 6） |
| 旁路扫描 | `bun run scripts/ci/authz-bypass-scan.ts` | **PASS**：内联 0、authz 自身 1/1、helper 78/78（42 文件）、导出面 0、画像门禁 **3/3**、java 5/5、python 0/0、CI 结构棘轮 3 step |

**未跑且不得写成通过**：`java-monolith-it`、monolith `mvn -B test`（JDK21 未装）。`gateBaseline` 未改动。

## 五、提交与工作区

- 代码提交：`fa3785c7`（squash 到单个提交，含 `.github src tests web/src scripts services-java services-python reports docs package.json`）
- 提交后 `git status --porcelain` 仅剩 `?? _s10_it_setup.sql`（按既有约定不入库）；`_msg_r47.txt`、`_gate_r47_unit.txt` 为本地临时件，本轮未入库（仅当初未纳入提交路径，已核验不在暂存区）。
- 本地库 `jlmedaios` 零读写；未建新表、未写 `audit.*`；所有新增环境变量均有默认值（`PROFILE_READ_TIMEOUT_MS`/`PROFILE_READ_MAX_ROWS` 默认即生产口径）；既有开关默认仍为 off。

## 六、遗留与待拍板（不代劳）

1. `java-monolith-it` 与 monolith `mvn -B test`：仍受 JDK21 未装阻塞（CI 作业已备，本机不可跑）。
2. 画像域七项：数据源接入方式、`risk` 二次授权生效口径、标签版本治理归属、FHIR 网关选型、`birthDate` 是否直出、slug 分隔符统一 `-`/`_`、`MEDMUSE_FHIR_MAPPING` 何时切 enforce。
3. 审计链 seq1647 备份授权（C3 访问审计上生产前置）；Bun 升级（修过 exit 期回收缺陷的版本）；GitCode token 轮换；pagefile 迁 D 盘；`pgcrypto.dll`（58P01）；`.env` 的 `DATABASE_URL` 是否改 `jl_s10_it`；漂移 DDL（256/339/349/350/369）A/B/C 选型；`MultiTenantService` 立项；4 条 Lombok `callSuper` 警告；`authz-bypass-scan` 的 `.ts` 命名偏差；web TS6 试点 D1–D6；`role_permissions` 全量镜像语义；medical-qc 契约与权限口径；限流选项 B；`formatMoney` 抽共享；Switch 文案 UX。
4. 新增待观察项：`patient-profile` 入口在侧栏无给定患者引用时只能手动录入，如后续接「患者详情页跳转」需拍板入口参数来源（本轮未擅自扩展）。

---

> 本简报为代码提交时点实测 + 最终 HEAD 以 `git rev-parse HEAD` 为准；简报提交完成后将再核对三端 SHA。
