# 前端 ↔ 后端契约漂移机检（双向，r81）

> 脚本：`scripts/ci/profileContractDriftCheck.ts`
> 单测：`tests/unit/profileContractDriftCheck.test.ts`
> 证据：`reports/ci/profile-contract-drift-r81.json`
> 契约（只读硬冻结）：`docs/api/health-profile-contract.generated.md`（366 行，前 177 行 sha256 见证据）
> 基线（只读）：`tests/fixtures/health-profile-r43-baseline.json`

## 1. 目的

防止两类静默漂移：

- **后端改了字段**（改名 / 删键 / 改类型），前端类型不报错、运行期读到空值；
- **前端类型声明 / 源码读取了契约里根本不存在的键**，与后端口径脱钩。

机检分两层：声明层双向比对 + 源码读取路径扫描。契约文档与基线全程只读，本脚本不修改二者。

## 2. 运行命令

```bash
# 只判，退出码 0 = PASS，1 = FAIL
bun run scripts/ci/profileContractDriftCheck.ts --check

# 输出可读摘要 + 写证据 JSON
bun run scripts/ci/profileContractDriftCheck.ts --check --json=reports/ci/profile-contract-drift-r81.json

# 反向对照：仅在内存注入一个虚构漂移键，不落任何仓库文件
bun run scripts/ci/profileContractDriftCheck.ts --check --inject-drift=snapshot.demographics.fooBar

# 显式调试开关（默认关闭；正常路径 stdout/stderr 不打印调试行）
bun run scripts/ci/profileContractDriftCheck.ts --check --debug
```

## 3. 双向比对口径

### 3.1 键集合来源

- **前端键**：用 TypeScript 编译器 API 解析 `web/src/api/healthProfile.ts` 的接口成员，展开为路径化键集合（对象嵌套 `.`、数组元素 `[]`），例如 `snapshot.demographics.ageYears`、`snapshot.diagnoses[].code`。
- **契约键**：
  - 快照嵌套键取自冻结基线 JSON 的真实结构（`snapshot.*`）；
  - 信封 / 读指标 / 数据源 / 传输 / 证据桶段键取自后端契约结构化快照（`healthProfileContractCompat.buildContractSnapshot()`，只读参考其键口径）。

### 3.2 双向判据

| 方向 | 判据 | 红判类型 |
| --- | --- | --- |
| 前端 → 契约 | 前端声明 / 读取了契约里不存在的键 | `frontend-only` |
| 契约 → 前端 | 契约必需键前端既未声明、源码也未读取，且未登记豁免 | `contract-unreferenced` |

已登记的有意前端扩展不算漂移（当前：`envelope.completenessValues`、`envelope.readQuery.*`，见脚本 `ACCEPTED_FRONTEND_EXTENSIONS`）。

### 3.3 豁免棘轮

豁免登记表（脚本内 `EXEMPTIONS`）实行棘轮：**条数与内容只许减不许增**。

- 基准写死在 `EXEMPTION_BASELINE`（`count` + 键集 + 规范化 sha256）；
- 当前豁免必须是基准键集的子集；条数相等时内容哈希必须与基准一致；
- 新增豁免条目、或条目被调换，一律红判 `exemption-ratchet`。

新增豁免的正确姿势：先在 `EXEMPTIONS` 登记理由，再同步上调 `EXEMPTION_BASELINE`（含重算 sha256），二者缺一不可。

## 4. 源码扫描与排除规则

扫描 `web/src` 下 `.ts/.tsx`，对画像对象的字段读取链做成员下钻校验：

- 读取段不在对应接口成员集合内（绕过类型的漂移，如 `snapshot.fooBar`）→ 红判 `bypass-typed-member`；
- 记录已解析读取链数量（证据 `counts.scannedReads`）。

**排除规则（留痕为 `unresolved-root` / `non-profile-type` / `builtin-method`）：**

1. 根标识解析不到画像接口（非画像对象读取，如常量表、UI 组件、局部工具变量）；
2. 计算属性访问（`[key]`）不下钻；
3. JS 内建数组 / 对象方法与属性（`filter` / `map` / `length` / `join` / `find` / `includes` 等）不判为画像字段；
4. `__tests__` 目录与 `.test.` / `.spec.` 文件不纳入扫描；
5. `Record<维度, 取值>` 的键名由后端维度枚举决定，进入 Record 后不再做成员查找。

## 5. 门禁挂接状态：尚未挂入 `gate:all`（独立 CLI）

**结论：本轮未把本步登记进 `GATE_STEPS` / `GATE_PIPELINE_STEPS`，以独立 CLI 交付。**

**理由（既有断言不许改）：** 仓内存在对门禁步数的硬编码断言，新增一条门禁会直接使其变红：

- `tests/unit/auditChainGateWiring.test.ts`：`GATE_STEPS.length === 16`、`GATE_PIPELINE_STEPS.length === 33`；
- `tests/unit/authzBypassCiStep.test.ts`：`GATE_STEPS.length === 16`；
- `tests/unit/envIsolation.test.ts`：`GATE_PIPELINE_STEPS.length === 33`；
- `tests/unit/gateAll.test.ts`、`tests/unit/gateStepCounts.test.ts`：门禁条数与 `GATE_STEPS` 同源一致。

按本轮红线：**不改既有计数断言、不删用例、不动阈值与 `gateBaseline`**。因此本步先以独立 CLI 交付，待后续门禁步数基线显式上调（与上述测试同批改口径）后，再把本步追加进 `scripts/ci/ciWorkflowPolicy.ts` 的 `GATE_PIPELINE_STEPS`，并在 `gate:all` 接线。

**后续挂接清单：**

1. 在 `ciWorkflowPolicy.ts` 登记新步骤（`kind: 'gate'`，命令 `bun run scripts/ci/profileContractDriftCheck.ts --check`）；
2. 同批改口径上述步数断言（16 → 17、33 → 34）；
3. 补门禁接线测试与报告步数口径；
4. 本脚本无需为挂门禁修改任何红判口径。

## 6. 本轮读数（干净树）

| 指标 | 值 |
| --- | --- |
| 前端键 `frontendKeys` | 102 |
| 契约键 `contractKeys` | 101 |
| 前端独有 `pairedOnlyFrontend` | 0 |
| 契约未引用 `onlyContract` | 1（已豁免 `envelope.dimensions`） |
| 已豁免 `exempted` | 1 |
| 扫描读取链 `scannedReads` | 110 |
| 棘轮 | 基准 1 条 / 当前 1 条 → PASS |
| 结论 | PASS（exit 0） |
| 反向对照 | 注入 `snapshot.demographics.fooBar` → `observedRed=true`、exit 1 |

> 本轮未执行任何 `git add/commit/push/amend`；证据中的 `git.head/branch` 为任务起点核对值。
