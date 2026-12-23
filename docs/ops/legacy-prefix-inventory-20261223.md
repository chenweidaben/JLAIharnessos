# web/src 直连 `/api/v1` 字面量分类台账（2026-12-23）

> **范围**：只对门禁扫描器 `scripts/ci/legacyApiPrefixCodemod.ts` 统计的两类旁路计数——`absoluteFetchLiterals`（raw fetch 直连绝对路径）与 `otherAbsoluteLiterals`（其它绝对路径字面量）——逐项查清、落盘台账。
> **一句话结论**：统一 API 层在 **1783 处**生产页面 raw fetch 直连调用点被绕过（未走 `@/api/client` 封装或 `@/services/request` 实例）；**9 条** `otherAbsolute` 均为注释、单一实现常量或配置默认值，不构成请求调用、不绕过统一层。raw fetch 属历史直连，URL 由 BFF 路径兜底，当前作为历史债可接受；但鉴权注入、CSRF、信封解析、401 跳转与超时被分散到各页面手工实现，存在漂移风险，应独立成批收敛（见 §7）。
> **证据文件**：`reports/ci/legacy-prefix-inventory-20261223.json`；**扫描脚本**：`scripts/ci/legacyApiPrefixInventory.ts`（可复跑）；**扫描器**：`scripts/ci/legacyApiPrefixCodemod.ts`。

## 1. 背景与本批交付

门禁 `--gate` 模式下，扫描器除「候选历史前缀字面量」外还输出两类旁路计数：

- `absoluteFetchLiterals`：`fetch('/api/v1/…')` 形态的直连绝对路径；
- `otherAbsoluteLiterals`：引号紧跟 `/api/v1`、且其后不是 `/` 或单词字符的其它字面量。

前几批对这两类只写了「按设计不动」，没有逐项台账。本批交付三件产物（均在 `D:\jianlan-repos\JLAIharnessos` 下）：

1. `scripts/ci/legacyApiPrefixInventory.ts`：可复跑分类器，复用扫描器已导出的扫描/绑定识别能力，输出结构化 JSON（`--json=<repo 相对路径>`），stdout 打印人可读摘要；
2. `reports/ci/legacy-prefix-inventory-20261223.json`：实跑落盘台账（目录聚合、逐处 file:line+字面量+新增/既有、9 条逐项明细、豁免来源、结论字段）；
3. 本文档：方法、读数、9 条逐项表、豁免依据、绕过判定与待收敛清单。

本批未做任何 git add / commit / push，未改写既有源码、测试或契约文档。

## 2. 方法与复用口径

### 2.1 复用扫描器，不另写正则

台账脚本从 `legacyApiPrefixCodemod.ts` 导入并复用以下既有实现（判定语义未改）：

| 复用项 | 用途 |
| --- | --- |
| `collectRequestBindings(source)` | 识别请求层具名导入 / 默认实例绑定 |
| `findLegacyRequestLiterals(source, bindings)` | 找出走请求层且带历史前缀的字面量（用于对账候选/残留） |
| `FETCH_ABSOLUTE_RE` | fetch 直连绝对路径计数正则（扫描器同源） |
| `OTHER_ABSOLUTE_RE` | 其它绝对路径字面量计数正则（扫描器同源） |
| `walkSourceFiles(dir, out)` | 遍历规则与排除规则（扫描器同源） |
| `codemodSelfTest()` | 门禁自检夹具（①会红 ②幂等 ③fetch 不动 ④不越界 ⑤默认实例会红） |
| `SCAN_FILE_FLOOR` | 扫面文件数下限（4000） |

### 2.2 扫描范围与排除规则

与门禁完全一致：枚举 `web/src` 下 `.ts/.tsx`；排除 `node_modules`、`dist`、`__tests__` 目录与 `*.test.ts` / `*.test.tsx`。测试目录与测试文件内的历史字面量作为反证材料保留，不计入本台账。

### 2.3 两类字面量定义

- **fetchAbsolute**：`FETCH_ABSOLUTE_RE` 命中——`fetch(` 后紧跟引号与 `/api/v1` 字面量；扫描器按设计不改。
- **otherAbsolute**：`OTHER_ABSOLUTE_RE` 命中——引号紧跟 `/api/v1`，且其后不是 `/` 或单词字符（独立段结束 / 查询串 / 片段）。

### 2.4 新增 / 既有判定

以历史前缀一次性收敛提交 `6ab6d53b`（完整哈希 `6ab6d53b51f52c38bea9d719ec660f2ef9c3de1c`）为基线：

- 当前文件相对基线未变更：字面量记为「既有」；
- 有变更的文件：逐处比对基线 blob（`git show 6ab6d53b:<rel>`），包含该字面量记「既有」，否则记「本批新增」；git 不可用时记 `unknown`，不做估算。

实测 `git diff --name-only 6ab6d53b..HEAD` 在 `web/` 下为 **0 个文件**，因此台账中全部 1783 处均记为「既有」，本批新增 **0**。

### 2.5 对账方式

台账脚本复算两类旁路计数后，再起子进程跑扫描器 `--gate`，从其 stdout 解析扫描文件数、引请求层文件数、fetch 计数与其它绝对路径计数，逐值比较；不一致则在 JSON `reconciliation.diffs` 如实写出差异。

### 2.6 对扫描器的最小改动（仅导出，未改判定语义）

为让台账脚本复用同一判据，对 `legacyApiPrefixCodemod.ts` 做了**纯导出**最小改动：

- 将两处内联计数正则提升为导出常量 `FETCH_ABSOLUTE_RE` / `OTHER_ABSOLUTE_RE`；
- 将私有遍历函数 `walk` 改名导出为 `walkSourceFiles`，内部递归与调用点同步改名；
- `main` 内计数改为引用上述常量，正则字面量与匹配语义保持不变。

改动后门禁复跑计数仍为 1783 / 9（见 §3），既有单测 15 个全部通过（见 §8）。未下调任何判据、未改扫描器行为。

## 3. 读数（实跑，与扫描器逐值一致）

| 指标 | 扫描器 `--gate` | 台账复算 | 对账 |
| --- | ---: | ---: | --- |
| 扫描源文件数 | 4582 | 4582 | MATCH |
| 引请求层文件数 | 1177 | 1177 | MATCH |
| 候选历史前缀字面量 | 0 | 0 | MATCH |
| 残留历史前缀字面量 | 0 | 0 | MATCH |
| fetch 直连绝对路径（fetchAbsolute） | 1783 | 1783 | MATCH |
| 其它绝对路径（otherAbsolute） | 9 | 9 | MATCH |

`fetchAbsolute` 分布（JSON `fetchAbsolute` 段）：

- 处数 **1783**，文件 **1432**，目录 **540** 个；
- 既有 **1783**，本批新增 **0**；
- 文件级正则检出手工注入 Authorization / CSRF 头的文件 **490** 个、处数 **830**（口径见 §5.2）；
- 顶层聚合：全部位于 `pages/`（1783 处 / 1432 文件）；`components/`、`services/`、`api/`、`hooks/`、`utils/` 等顶层目录 fetch 直连计数为 **0**。

自检 `codemodSelfTest()` 结果 **PASS**；扫描文件数 4582 ≥ 下限 4000。

## 4. otherAbsolute 9 条逐项明细

| # | file:line | 字面量 | 形态 | 判定 | 一句结论 |
| --- | --- | --- | --- | --- | --- |
| 1 | `web/src/api/apiPath.ts:11` | `/api/v1` | JSDoc 注释 | 生产代码·注释 | 注释里的示例前缀，不是可执行请求调用；不绕过统一层。 |
| 2 | `web/src/api/apiPath.ts:18` | `/api/v1` | JSDoc 注释 | 生产代码·注释 | 同上；`'/api/v1'` → `'/'` 是规范化语义示例，非请求调用。 |
| 3 | `web/src/api/apiPath.ts:29` | `/api/v1` | 常量定义 `LEGACY_VERSION_PREFIX` | 生产代码·常量定义 | 统一实现 apiPath.ts 自身的版本前缀常量，被 `normalizeApiPath` 消费；不是旁路请求。 |
| 4 | `web/src/api/client.ts:72` | `/api/v1` | JSDoc 注释 | 生产代码·注释 | 注释说明历史包袱，不是请求调用；不绕过统一层。 |
| 5 | `web/src/api/healthProfile.ts:154` | `/api/v1` | JSDoc 注释 | 生产代码·注释 | 根因修复说明文字，不是请求调用；不绕过统一层。 |
| 6 | `web/src/api/healthProfile.ts:155` | `/api/v1` | JSDoc 注释 | 生产代码·注释 | 同上；注释内的默认 baseURL 示例，非请求调用。 |
| 7 | `web/src/config.ts:17` | `/api/v1` | 配置默认值（`??` 回退 baseURL） | 生产代码·配置默认值 | 环境变量未设置时的回退 `API_BASE_URL`，是统一层 baseURL 的单一来源；不是旁路请求。 |
| 8 | `web/src/services/request.ts:75` | `/api/v1` | 行内注释 | 生产代码·注释 | 拦截器注释说明双前缀 404 成因，不是请求调用；不绕过统一层。 |
| 9 | `web/src/utils/config.ts:9` | `/api/v1` | 配置默认值（`??` 回退 apiBaseUrl） | 生产代码·配置默认值 | 环境变量未设置时的回退 `apiBaseUrl`，供 axios 实例 `baseURL` 消费；不是旁路请求。 |

**形态汇总**：注释 **6** 条（#1、#2、#4、#5、#6、#8），单一实现常量 **1** 条（#3），配置默认 baseURL **2** 条（#7、#9）。逐条核对：**无** XMLHttpRequest、**无** axios 调用、**无**测试文件或工具脚本字符串。9 条 `provenance` 均为 `existing`（基线 `6ab6d53b` 已存在）。

## 5. fetchAbsolute 目录聚合

### 5.1 目录前列（按处数降序，完整 540 个目录见 JSON `fetchAbsolute.byDirectory`）

| 目录 | 处数 | 文件数 | 其中手工鉴权/CSRF 头注入处数 |
| --- | ---: | ---: | ---: |
| `pages/admin` | 161 | 123 | 64 |
| `pages/security` | 64 | 64 | 0 |
| `pages/patient` | 48 | 44 | 9 |
| `pages/cds` | 41 | 41 | 0 |
| `pages/emr` | 37 | 37 | 0 |
| `pages/telemed` | 30 | 30 | 0 |
| `pages/workflow` | 28 | 28 | 0 |
| `pages/bi` | 22 | 22 | 0 |
| `pages/pharmacy` | 21 | 18 | 4 |
| `pages/fhir` | 20 | 20 | 0 |
| `pages/hr` | 20 | 20 | 0 |
| `pages/oncology` | 19 | 18 | 2 |
| `pages/research` | 19 | 14 | 10 |
| `pages/community` | 18 | 18 | 0 |
| `pages/finance` | 18 | 18 | 0 |

逐文件清单（含 `file` / `directory` / `hits` / `existing` / `introduced` / `manualAuthHeader` / `literals`）见 JSON `fetchAbsolute.files`，共 **1432** 个文件。

### 5.2 手工鉴权头标记口径（文件级启发式）

`manualAuthHeader` 是**文件级**正则标记，命中 `headers:`、`Authorization:`、`X-CSRF-Token:` 或 `getAccessToken(` 即置真；不保证每一处 raw fetch 都实际带了头，也不替代调用点人工复核。台账读数：**490** 个文件、**830** 处被标记；其余 **942** 个文件、**953** 处未见鉴权头注入。被标记的文件属重复实现统一层的鉴权/CSRF 职责，未被标记的文件在迁移时需优先确认鉴权是否由后端会话/Cookie 兜底。

## 6. 白名单 / 豁免依据

| 编号 | 豁免规则 | 证据来源 | 适用范围 |
| --- | --- | --- | --- |
| E1 | fetch 直连绝对路径按设计不改：raw fetch 不在 codemod 改写面内。 | `legacyApiPrefixCodemod.ts` 头注 15–16 行；自检③（fetch 不动） | fetchAbsolute |
| E2 | href / URL 构造不改写。 | `legacyApiPrefixCodemod.ts` 头注 15–16 行 | otherAbsolute |
| E3 | `__tests__` 与 `*.test.*` 排除出扫描范围；测试内历史字面量保留为反证材料。 | `walkSourceFiles` 排除规则（`node_modules` / `dist` / `__tests__` / `*.test.*`） | 扫描范围 |
| E4 | 注释、统一实现常量、配置默认 baseURL 不属于请求调用，不计入候选历史字面量。 | `apiPath.ts:29`（`LEGACY_VERSION_PREFIX`）；`config.ts:17`；`utils/config.ts:9` | otherAbsolute |

豁免边界：以上豁免只针对「是否改写 / 是否计入候选」，不代表这些调用点绕过统一层是允许的架构状态——§7 据此给出收敛判断。

## 7. 结论与待收敛清单

### 7.1 统一 API 层是否被绕过

**是，部分绕过。** 统一请求层为 `web/src/api/client.ts` 的 fetch 封装（`request/get/post/put/del`，统一注入 Authorization、CSRF、信封解析、401 跳转、超时）与 `web/src/services/request.ts` 的 axios 实例（拦截器注入 token、`normalizeApiPath` 幂等剥离），两层共用 `web/src/api/apiPath.ts` 的 `normalizeApiPath` 单一实现。

- **fetchAbsolute（1783 处 / 1432 文件，全部在 `pages/`）**：raw `fetch('/api/v1/…')` 未走上述任一封装，统一层的鉴权注入、CSRF、信封解析、401 跳转与超时控制在这些调用点被绕过。其中 **490** 个文件（**830** 处）在文件内手工补了 Authorization/CSRF 头，属重复实现统一层职责；其余未见鉴权头注入。
- **otherAbsolute（9 条）**：6 条注释、1 条统一实现常量、2 条配置默认 baseURL，均不是请求调用，**不构成绕过**。

### 7.2 是否可接受

当前作为**历史债可接受**：raw fetch 直连 BFF 路径，URL 层面由后端鉴权兜底；门禁判绿的原因是这些位置属「按设计不动」的历史直连，而非已经过统一层。但鉴权/CSRF/信封/401/超时被分散到 1432 个页面手工实现，存在规则漂移、漏加鉴权头、信封解析不一致的风险，**不应长期保留**。

### 7.3 待收敛清单

- **对象**：JSON `fetchAbsolute.files` 列出的 **1432** 个文件、**1783** 处 raw fetch 直连；目录级聚合见 §5.1 与 JSON `fetchAbsolute.byDirectory`（540 个目录）。
- **建议做法**：逐处迁移到 `@/api/client` 的 `get/post`（或 `@/services/request` 实例），由统一层注入 Authorization/CSRF、解析响应信封、处理 401 跳转与超时；URL 只写资源路径，版本前缀由 `API_BASE_URL` 单一来源提供。迁移时优先复核未见鉴权头注入的 942 个文件（953 处），确认后端会话/Cookie 兜底方式后再改。
- **本批为何不动**：codemod 判据只收敛「该文件确实 import 了请求层具名函数或默认实例」的调用第一实参；raw fetch 不在改写面。大批量把 raw fetch 迁入统一封装需逐处核对鉴权头、信封解析、401 与超时行为，风险面独立，故本批只登记台账、不做改写。

### 7.4 待办开放项

无。本批未留下需要后续跟进的开放项；上述 1783 处 raw fetch 收敛列入独立批次规划，不在本台账开放项内。

## 8. 证据来源

- **分类器脚本**：`scripts/ci/legacyApiPrefixInventory.ts`（复跑命令：`bun run scripts/ci/legacyApiPrefixInventory.ts --json=reports/ci/legacy-prefix-inventory-20261223.json`）
- **扫描器**：`scripts/ci/legacyApiPrefixCodemod.ts`（门禁命令：`bun run scripts/ci/legacyApiPrefixCodemod.ts --gate`）
- **台账 JSON**：`reports/ci/legacy-prefix-inventory-20261223.json`（`reconciliation.match = true`，`diffs = []`）
- **HEAD 提交**：`54cfd725543b9a04f16a14688b7543da9d70a87f`
- **新增/既有基线提交**：`6ab6d53b51f52c38bea9d719ec660f2ef9c3de1c`（P0(web) 历史 `/api/v1` 前缀字面量一次性收敛到 apiPath 单一实现）
- **既有单测**：`tests/unit/legacyApiPrefixCodemod.test.ts`、`tests/unit/legacyApiPrefixGateStep.test.ts`；本批改动后实跑 **15 pass / 0 fail**（56 个 expect 断言）。
- **读数口径**：本文所有数字均来自上述脚本实跑结果，无估算；如复跑数字与本文不一致，以 JSON `reconciliation` 段为准并如实记录差异。
