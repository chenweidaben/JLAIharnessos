# ADR-0003 画像 Bundle Fuzz 全量跑的流水线位置

> 状态：Accepted（2026-12-22，r81 / S62-C2）
> 相关脚本：`scripts/ci/profileBundleFuzz.ts`（全量/限量 fuzz 执行器）、`scripts/ci/profileBundleFuzzCore.ts`（纯函数判据与输出目标约束）
> 配套证据门禁（另一工作线）：`scripts/ci/profileFuzzEvidenceGate.ts`（校验已入库证据自洽 / 新鲜 / 与 HEAD 关系；本 ADR 只定位置与理由，不复述其实现）
> 证据位：`reports/ci/profile-bundle-fuzz-r81.json`（schema `profile-bundle-fuzz-r81@2`）

## Status

Accepted。1070 例全量结构化变异 fuzz 不纳入 `gate:all` 的每次提交门禁；流水线内只跑秒级证据门禁，全量跑由显式命令触发。

## Context

画像读路径结构化变异 fuzz 共十维 1070 例，装配口径为：每例独立 loopback mock FHIR + 独立真实 BFF 子进程（`spawn(bun, ['run','src/bff/server.ts'])`，新进程保证计数器/内存基线干净），一次画像读并佐证 `/transport`。

资源与时序事实（来自仓内实测与脚本 policy，未改阈值/基线）：

- 单次全量约 39 分钟；worker 数受本机内存约束（单例峰值 RSS 上限 768MiB，BFF 基线工作集约 572MiB，重负载 ≤581MiB），多 worker 子进程的 RSS 不能叠加摊薄；
- 提交前流水线（`gate:all`）的定位是 9 分钟级快速反馈：每提交一次即跑，必须短、稳、可重复；
- 每例都 spawn 真实 BFF 子进程，全量跑的进程数与端口编排规模远大于常规门禁步骤。

**r81/S62 事故复盘（如实登记）**：一次 `--limit=3` 小样本跑未指定 `--out`，而脚本默认输出路径正是全量证据位 `reports/ci/profile-bundle-fuzz-r81.json`，全量证据被 3 例小样本覆盖；随后该文件又被一次 200 例限量跑覆盖，却仍带着「十维共 1070」的 `dimensions` 声明，被简报写成「全量 200/200」。

事后判据 `assessEvidenceCompleteness()`（schema `profile-bundle-fuzz-r81@2`）已能在证据写完之后判红：全量模式实跑数必须等于维度声明总和、逐维相等、`summary.total` 与 cases 条数一致；限量模式实跑数必须等于 `min(limit, 声明总和)`。但它只能回答「这份证据自洽吗」，**挡不住覆盖本身**——文件被小样本顶替之后，判红是事后结论，事故形态（小样本占据全量证据位、简报误读为全量通过）仍会复现。

## Decision

1. **1070 例全量 fuzz 不进 `gate:all` 的每次提交门禁。** 单次约 39 分钟、3 worker 受本机内存约束、每例 spawn 真实 BFF 子进程，与 9 分钟级的提交前流水线定位不匹配；时间与内存均不可承受。
2. **改为两层定位**：
   - **秒级证据门禁**进流水线：由另一工作线的 `scripts/ci/profileFuzzEvidenceGate.ts` 校验已入库证据的自洽性、新鲜度及其与 HEAD 的关系；该门禁不 spawn BFF、不跑真实变异用例，离线可重算；
   - **全量跑由显式命令触发**：人工或定时执行 `scripts/ci/profileBundleFuzz.ts`，不在每次提交时自动跑。
3. **本轮补齐前置路径约束**：在写文件之前，由纯函数 `assessOutputTarget()` 做路径级拒绝，把「限量跑不许隐式覆盖全量证据位」从事后判红升级为事前拒绝（详见 Mechanism）。

## Mechanism

### 流水线位置

| 层 | 何时跑 | 做什么 | 资源形态 |
| --- | --- | --- | --- |
| 证据门禁（`profileFuzzEvidenceGate.ts`，另一工作线） | 随流水线每次提交 | 校验已入库证据自洽 / 新鲜 / 与 HEAD 关系；不触达 BFF、不跑真实变异 | 离线、秒级、可重算 |
| 全量 fuzz（`profileBundleFuzz.ts`） | 显式命令触发 | 十维 1070 例，每例独立 mock + 独立 BFF 子进程，产出全量证据 | 长时、受内存约束、端口编排 |

### 事前路径约束（本轮新增，纯函数、零 IO、可单测）

`profileBundleFuzzCore.ts` 新增 `assessOutputTarget(input)`，在 runner 真正写文件之前调用；不安全时逐条打印 blocking、置退出码 2（`exitCode=2`，流冲刷后自然退出，不继续启动 BFF/子进程），warning 打到 stdout。四类判据：

1. **限量跑隐式 out 阻断**：本次为限量跑（`--limit` / `--dimension` / `--only` 任一命中）且未显式 `--out` → 阻断，原因写明「限量跑必须显式 --out，禁止隐式落到默认全量证据位 `<defaultOutPath>`」；
2. **限量覆盖全量证据阻断**：限量跑且目标路径已被一份 `complete=true` 的全量证据占用 → 阻断，除非调用方显式传 `--allow-overwrite-partial`（开关解析在 runner，纯函数只按传入的 `allowOverwrite` 判定）；
3. **全量替换限量证据告警**：全量跑覆盖旧的限量/不自洽证据（`existingComplete === false`）→ 安全，给一条告警「旧证据将被全量证据替换，旧内容需可从 git 历史取回」；
4. **路径穿越阻断**：输出路径含 `..` 穿越段、越出仓库根 → 阻断。

runner 侧读取 `existingComplete` 时只读文件（`existsSync` + `JSON.parse`）；无文件 / 解析失败 / 缺 `run` 段 / `run.complete` 非布尔一律按 `null` 处理并给 warning，**不修改任何已存在的证据文件**。

### 两层判据的分工

- 事后判据（`assessEvidenceCompleteness`）：回答「这份证据自洽吗」——跑完之后核对声明、实跑、摘要是否一致；
- 前置约束（`assessOutputTarget`）：回答「这次写入允许落到这个目标吗」——在覆盖发生之前拦截危险路径与危险模式。

两层互补、不互相替代：前置约束挡覆盖，事后判据挡「限量冒充全量」的证据形态失真。

## Consequences

- 流水线反馈保持 9 分钟级，不被 39 分钟全量 fuzz 拖垮；本机内存不被多 worker BFF 子进程叠加压满。
- 全量证据的新鲜度依赖显式触发节奏，加上证据门禁的 HEAD 关系校验；若长期不触发，门禁只能证明「入库证据当时自洽」，不能替代「最近代码被全量跑过」。这一点在简报与 runbook 中必须显式说明，不得把证据存在读成全量通过。
- 限量跑必须显式 `--out`；覆盖全量证据位需要显式豁免开关，操作留痕，避免小样本静默顶替全量证据。
- 证据位保持固定（`reports/ci/profile-bundle-fuzz-r81.json`），简报、门禁、跨轮对比引用同一锚点。

## Alternatives considered

1. **全量跑进每次 `gate:all`**：单次约 39 分钟、3 worker 受本机内存约束、每例 spawn 真实 BFF 子进程；时间与内存均不可承受，与 9 分钟级提交前流水线定位不匹配。**否决。**
2. **只留事后判据**：证据文件已被覆盖，判红只能在事后指出不自洽，无法阻止小样本顶替全量证据位；事故形态（简报写成「全量 200/200」）仍会复现。**否决。**
3. **默认 out 改成时间戳文件名**：证据路径漂移，简报、门禁、跨轮对比引用失锚；历史证据散落，难以核对「同一证据位被谁覆盖」。**否决。** 保留固定证据位，配合本轮的事前路径约束收口。

## Verification

- **单测**：`tests/unit/profileBundleFuzzOutputTarget.test.ts`（10 例），覆盖上述四类判据——限量 + 隐式 out 阻断、限量 + 显式 out 放行、限量覆盖 complete 证据阻断、显式 `--allow-overwrite-partial` 后放行、全量覆盖限量证据放行且有 warning、`..` 越界路径阻断、`existingComplete=null` 不阻断、全量跑未显式 out 覆盖 complete 证据安全。
- **回归单测**：`tests/unit/profileBundleFuzzCore.test.ts`（21 例）、`tests/unit/profileBundleFuzzEvidence.test.ts`（11 例），确认既有判据与已交付证据机检未被本轮改动破坏。
- **真机门禁复现**：限量跑、未显式 `--out` 的调用（`bun run scripts/ci/profileBundleFuzz.ts --only=baseline`）在写文件之前被拒绝，退出码 2；阻断原因写入 stderr，不写 `reports/ci/profile-bundle-fuzz-r81.json`。实跑读数与退出码随本轮交付报告登记。
