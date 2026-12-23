# 简报正文「禁写 token」机器约束（r81/S62 第 7 批 P0）

> **一句话**：第 6 批把「简报正文不许手抄过程读数」写进了文档，但那只是教训；本批把它变成**可判定的规则 + 正负单测 + 全库普查 + 防洗稿的 sha 冻结基线**，从此换人换模型也踩不动。

## 1. 为什么必须做（真实事故）

第 6 批 `gate-all-20261223-0513.json` 唯一红因是「简报与摘要一致性」：33 步实跑全过，正文里手写了「2/24 分片」，
被年报校验器当成「24 分钟」耗时主张，报出 `REPORT_COUNT_UNTRACEABLE`——**真正病因是手写过程读数，报错语义却是耗时不可回溯**。
症状与病因错位，说明规则本身缺一条：过程读数没有自己的判据。

## 2. 规则（`scripts/ci/gateSummaryReportCheck.ts`）

三条禁写形态，各自落到明确的 problem code，同一处不重复报两条：

| 形态 | 判据 | problem code |
| --- | --- | --- |
| 正文出现 `steps=<数字>` | 既有 `STEP_COUNT_HARDCODE_RE` | `REPORT_STEP_COUNT_HARDCODED` |
| 正文出现 `<数字> 步` | 同上 | `REPORT_STEP_COUNT_HARDCODED` |
| 正文出现 `N/M 分片` | `PROSE_TOKEN_RULES[SHARD_FRACTION]` = `/\d+\s*\/\s*\d+\s*分片/u` | `REPORT_PROSE_FORBIDDEN_TOKEN` |
| 正文出现 `计划=N` / `入表=N` / `planned=N` / `inReport:N` | `PROSE_TOKEN_RULES[STEP_TABLE_HARDCODE]` = `/(?:计划\|入表\|planned\|inReport)\s*[=：:]\s*\d+/u` | `REPORT_PROSE_FORBIDDEN_TOKEN` |

两个工程细节：

1. **先判红再遮蔽**：`maskProseTokenViolations()` 把命中的 token 遮成 `﹤禁写token﹥`，再用遮蔽后的文本去算「带单位数字主张」。
   这样「2/24 分片」只会报一条原因正确的码，不会顺带报一条语义错位的耗时码。
2. **计数与判据解耦**：规则表里每条规则独立实例化 RegExp（避免 `/g` 状态跨调用泄漏），命中片段用 `snippetAround()` 取上下文，
   报错文案带规则 id + 命中 token + 正确写法提示。

数字的唯一合法来源：摘要 JSON（`reports/gate-runs/*.json`）与 `gate-summary` 区块的渲染行；正文只许写中文数字或指向摘要。

## 3. 白名单口径：只允许「sha 冻结」，不存在整篇跳过

历史简报多份已被 sha 锁定、不可改写，因此需要豁免机制；但豁免必须是**可审计且不可被用来洗稿**的：

| 情形 | 判定 |
| --- | --- |
| 简报批次日期 ≥ `PROSE_RULE_EFFECTIVE_FROM`（2026-12-23） | **无条件受约束**，基线登记也不认（`--all-prose` 与单测双重校验） |
| 历史简报 + 基线登记 + 磁盘 sha 与冻结值一致 | 豁免，且理由与冻结的违规计数写进输出与 `facts.proseExemption` |
| 历史简报 + 基线登记 + sha 不一致（文件被改写） | **豁免失效，按新写口径判红**，同时报「基线 sha 失配」 |
| 历史简报 + 基线未登记 | 受约束（本应无违规；若已判红请改正文，而不是加白） |

基线文件：`reports/ci/prose-token-baseline-20261223.json`（`buildProseBaseline()` 生成，`--prose-baseline-write`）。
写入器**拒收**生效日当批及以后的违规简报（`rejected[]` 如实打印并以非零退出），从源头堵住「自我加白」。
本批实跑基线为**空**（`entries: []`）：现网历史简报在本规则口径下无需任何豁免。

## 4. CLI（与 `--check` 互斥，禁止拿普查冒充整份校验）

```powershell
# 单份简报只跑禁写 token 规则
bun run scripts/ci/gateSummaryReportCheck.ts --prose-only --report=reports/patrol/<简报>.md

# 全库普查（reports/patrol 下全部 patrol-*.md）+ 基线完整性校验
bun run scripts/ci/gateSummaryReportCheck.ts --all-prose

# 生成/刷新历史违规基线（只收生效日之前且盘上确有违规的文件）
bun run scripts/ci/gateSummaryReportCheck.ts --prose-baseline-write

# 整份校验（区块逐字/摘要最新性/回溯/sha，本次新增规则也在其中）
bun run scripts/ci/gateSummaryReportCheck.ts --check --report=reports/patrol/<简报>.md
```

普查输出必含四栏：总份数、受约束份数、sha 冻结豁免份数、违规份数 + 基线路径（缺失即「无历史豁免」，不是跳过校验）。

## 5. 正负单测（`tests/unit/gateSummaryReportProseRules.test.ts`，15 例全绿）

- **负向必红**：`2/24 分片`、`计划=35`、`入表：34`、`planned=35`、`inReport:34` 各自命中 `REPORT_PROSE_FORBIDDEN_TOKEN`；
  且 `2/24 分片` 用例额外断言**不再**被判成 `REPORT_COUNT_UNTRACEABLE`（验证遮蔽生效）。
- **正向必绿**：合规写法（「分片进度逐值见摘要 JSON」「计划/入表步数见区块首行」）零问题。
- **白名单反证**：生效日之后登记进基线 → 仍判红且基线被认定非法；历史文件 sha 失配 → 豁免失效；
  写入器拒收新批次。三条反证保证「基线不可洗稿」，不是纸面承诺。
- **现网棘轮**：`sweepProseRules()` 对真实仓库全量普查必须零违规、零完整性错误——这条随 `unit-full` 门禁常驻。
- **登记棘轮**：新 problem code 必须同时出现在 `GATE_REPORT_PROBLEM_CODES` 与 `ALL_PROBLEM_CODES`
  （防止下游按 code 过滤时静默漏检）。

## 6. 本批实测

| 项目 | 读数 | 来源 |
| --- | --- | --- |
| 普查份数 / 受约束 / 豁免 / 违规 | 逐值见 `--all-prose` stdout 与简报门禁区块 | `bun run scripts/ci/gateSummaryReportCheck.ts --all-prose` |
| 基线条目 | `entries: []`（零豁免） | `reports/ci/prose-token-baseline-20261223.json` |
| 新单测 | 15 pass / 0 fail | `bun test tests/unit/gateSummaryReportProseRules.test.ts` |
| 既有步数规则兼容 | `gateStepCountReport.test.ts` 3 pass（未改断言） | 同上 |

## 7. 未闭环 / 明确不做

- **未新增门禁步骤**：新规则挂在既有 `report-sync` 步（校验当前简报）与 `unit-full` 步（全库棘轮），
  步数口径不变（计划/入表数仍由 `ciWorkflowPolicy.ts` 单一来源派生）。
- **不做「整篇跳过」开关**：`--all-prose` 与 `--check` 不可混用；豁免只作用于正文 token 规则，其它检查项照旧。
- **不改 `HAND_COPIED_RE` / `ALL_GREEN_RE` / 计数主张口径**：本批只补「过程读数」这一档。
