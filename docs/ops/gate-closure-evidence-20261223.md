# 收口门禁证据判定说明（gate closure evidence）

- 日期：2026-12-23
- 适用分支：`consult-agent-m86`
- 配套脚本：`scripts/ci/gateClosureCheck.ts`
- 配套自检证据：`reports/ci/gate-closure-selftest-20261223.json`

## 1. 要解决的问题

门禁 PASS 只证明「跑门禁的那棵树通过了门禁」，证明不了「交付的就是那棵树」。
历史上出现过两类自欺：

1. 门禁在一棵脏树上跑出全绿，随后未提交的改动被一并带走；
2. 摘要记的是旧提交，门禁跑完之后树又被推进（或被改稿/改名），简报却沿用旧绿结论。

收口门禁证据判定把「门禁绿的那棵树就是推上去的那棵树」拆成六条可机检判据，
每条给稳定 reason code；任一不满足即判红（exit 1）。

## 2. 两档定义

### 2.1 收口档（`closure`，默认）

六条判据全部满足才记 GREEN；任一不满足 → RED，exit 1。收口档拒绝任何带豁免的摘要。

| 序号 | 判据 | 红码 |
| --- | --- | --- |
| 1 | 摘要 `ok === true` 且 `reportSync.status === 'ok'` | `CLOSURE_SUMMARY_NOT_OK` / `CLOSURE_REPORT_SYNC_NOT_OK` |
| 2 | 摘要 `dirty === false`，且未带豁免（`dirtyWaiver !== true`） | `CLOSURE_DIRTY_TREE` / `CLOSURE_WAIVER_PRESENT` |
| 3 | `head` 为 40 位十六进制、`git cat-file -e <head>^{commit}` 存在、且 `<head>` 是当前 HEAD 的祖先（含相等） | `CLOSURE_HEAD_FORMAT` / `CLOSURE_HEAD_MISSING` / `CLOSURE_HEAD_NOT_ANCESTOR` |
| 4 | `git diff --name-only <head>..HEAD` 每条路径都落在记账路径允许集（`reports/**`、`docs/**`） | `CLOSURE_FORBIDDEN_PATH` |
| 5 | 当前 HEAD == `origin` == `mirror`（`git ls-remote` 实时读数；`--no-remote` 记 skipped，不算绿） | `CLOSURE_REMOTE_UNREADABLE` / `CLOSURE_REMOTE_MISMATCH` |
| 6 | 当前工作区干净（`git status --porcelain` 为空） | `CLOSURE_DIRTY_WORKTREE` |

### 2.2 开发中间态档（`dev`，`--tier=dev`）

允许 dirty，判据问题仍逐条留痕，但结论 `ok=true`、exit 0。
该档输出明确标注「不可作为收口证据」：exit 0 仅代表中间态可用，收口必须重跑收口档。

## 3. 为什么需要「祖先 + 记账允许集」这条表达

### 3.1 只比 `head == HEAD` 不够

若判据只写「摘要 head 等于当前 HEAD」，存在两个漏洞：

- **自写产物被误判为代码改动**：收口轮在记账路径（`reports/`、`docs/`）留下证据文件，
  这些文件本来就该进 diff；若用「工作区必须零改动」去卡，会把正常留痕打成红。
- **旧提交冒充当前树**：摘要 head 是一个旧提交，当前 HEAD 已在其上推进；只比相等会漏掉
  「门禁跑在旧树上、交付的是新树」这类错配。

### 3.2 祖先关系回答「门禁跑在哪棵树上」

`git merge-base --is-ancestor <head> HEAD` 为真（含相等）说明：摘要记录的提交是当前
HEAD 的祖先，门禁跑过的提交包含在当前树的历史里。配合判据 4 的路径允许集，即可把
「门禁之后才落盘的记账产物」与「门禁之后被改动的代码/配置」分开。

### 3.3 记账允许集回答「门禁之后动了什么」

`<head>..HEAD` 的改动逐条过路径分类：

- 放行：`reports/**`、`docs/**`（证据与文档，本就允许在收口轮落盘）；
- 判红：`src/`、`web/`、`services-java/`、`services-python/`、`scripts/`、`tests/`、
  `deploy/`、`package.json`、`*.config.*`、`pom.xml`，以及允许集之外的任何未登记路径
  （登记标签为 `outside-accounting-paths`）。

含义：收口证据只认记账路径的改动；代码、脚本、测试、配置、部署清单一旦出现在
`<head>..HEAD` 里，就说明「门禁绿的树」和「当前树」不一致，必须重跑门禁后再收口。

## 4. reason code 含义一览

| 红码 | 判据 | 含义与处置 |
| --- | --- | --- |
| `CLOSURE_SUMMARY_NOT_OK` | 1 | 摘要整体 `ok=false`（有红步或阻塞门禁）。不可作为收口证据；按摘要 `failed`/`blocked` 先消红。 |
| `CLOSURE_REPORT_SYNC_NOT_OK` | 1 | 简报 ↔ 摘要一致性校验结论不是 `ok`（区块失配/交付对象被改等）。须重跑 report-sync。 |
| `CLOSURE_DIRTY_TREE` | 2 | 摘要记录 `dirty=true`（脏树无豁免）。收口档拒绝；开发中间态用 `--tier=dev` 留痕。 |
| `CLOSURE_WAIVER_PRESENT` | 2 | 摘要携带 `dirtyWaiver=true`。豁免只代表开发中间态，收口档一律拒绝；不得拿豁免摘要收口。 |
| `CLOSURE_HEAD_FORMAT` | 3 | `head` 不是 40 位小写十六进制。摘要被伪造或字段损坏。 |
| `CLOSURE_HEAD_MISSING` | 3 | `head` 提交在对象库中不存在（`git cat-file -e` 失败）。摘要记的提交已不在本地历史。 |
| `CLOSURE_HEAD_NOT_ANCESTOR` | 3 | `head` 存在但不是当前 HEAD 的祖先（含相等）。门禁跑在另一棵树上。 |
| `CLOSURE_FORBIDDEN_PATH` | 4 | `<head>..HEAD` 含非记账路径改动（源码/前端/脚本/测试/配置/部署清单等）。须重跑门禁使代码改动与门禁同树。 |
| `CLOSURE_REMOTE_UNREADABLE` | 5 | `origin`/`mirror` 读数不可得（`git ls-remote` 失败）。无法证明三方一致，按红处理；网络恢复后复核。 |
| `CLOSURE_REMOTE_MISMATCH` | 5 | 本地 HEAD 与 `origin` 或 `mirror` 不一致。推送/同步到三方一致后再收口。 |
| `CLOSURE_DIRTY_WORKTREE` | 6 | 当前工作区存在未提交改动（`git status --porcelain` 非空）。收口前必须先提交或搁置。 |

配套简报一致性门禁（`gateSummaryReportCheck.ts`）在 `--require-clean-tree` 下另登记两条：

| 红码 | 含义 |
| --- | --- |
| `REPORT_SUMMARY_DIRTY_TREE` | 摘要 `dirty=true` 且无 `dirtyWaiver` 豁免。 |
| `REPORT_SUMMARY_HEAD_MISMATCH` | 摘要 `head` 与当前 `git HEAD` 不一致。 |

该开关默认关闭，避免误伤历史复核；`gate:all` 的 report-sync 链路固定开启。

## 5. 旧摘要如何判别

收口判定不依赖摘要的年代，而按字段逐条机检：

1. **无 `dirtyWaiver` 字段**：视为未带豁免。`dirty=true` 即触发 `CLOSURE_DIRTY_TREE`；
   摘要自洽校验（`validateGateSummary`）在脏树无豁免时同样判红 `SUMMARY_DIRTY_WAIVER_INCONSISTENT`。
2. **`reportSync.status` 缺失/非 `ok`**：判据 1 直接红。
3. **`head` 与当前 HEAD 不等**：先看格式与存在性，再看祖先关系；不满足即按对应红码处理。
4. **路径允许集对新旧摘要一视同仁**：旧摘要里 `<head>..HEAD` 只要含代码/配置改动，
   同样判 `CLOSURE_FORBIDDEN_PATH`，不因摘要旧而放宽。
5. **`--require-clean-tree` 默认关闭**：简报一致性复核不会因脏树/head 不一致误伤历史复核；
   收口档与 gate:all 的 report-sync 链路显式开启该开关。

## 6. 现成第二负样本：为什么不误伤

局面：HEAD 已推进、工作区干净、摘要 `head=a19125f8…` 是当前 HEAD 的祖先，
但 `<head>..HEAD` 的 diff 含 `web/`、`src/`、`scripts/`、`tests/` 改动
（对应真实摘要 `reports/gate-runs/gate-all-20261223-0752.json`）。

判定：判据 2（脏树）与判据 4（非记账路径）同时成立，收口档判红，红码含
`CLOSURE_DIRTY_TREE` 与 `CLOSURE_FORBIDDEN_PATH`。

为什么这不是误伤：

- 收口证据只认记账路径（`reports/**`、`docs/**`）的改动；`web/`、`src/` 等代码路径
  出现在 `<head>..HEAD` 里，说明门禁跑过的提交与当前树不一致——门禁绿的不是当前这棵树。
- 判据 3 确认 head 为祖先，排除了「提交不存在 / 岔开分支」这类假红；剩下的红完全由
  路径越界触发，可逐条列出是哪些文件、命中哪类禁用前缀。
- 干净树（判据 6）本身不构成放行理由：工作区干净只代表没有未提交改动，不代表已提交的
  代码改动经过了门禁。

### 6.1 本工作副本的复核限制（须在本地 D 盘复跑）

- 本副本对象库不含 `a19125f8…`，判据 3 在本副本记 `CLOSURE_HEAD_MISSING`；
  「head 为祖先但 diff 含 `web/src` 改动」的真实局面与 `CLOSURE_FORBIDDEN_PATH` 的
  实机命中，须在本地 D 盘副本（HEAD `f3a1d048…`）复跑确认。
- 本副本无 `mirror` 远端、`origin` 为 HTTPS 无凭据，判据 5（本地 == origin == mirror）
  **未在本副本联网判定**；自检中远端条按 `--no-remote` 记 skipped。远端一致性的收口
  判定在本地 D 盘执行。

## 7. 自检与复跑

```bash
# 纯函数单测（不依赖 git 与网络）
bun test tests/unit/gateClosureCheck.test.ts
bun test tests/unit/gateSummaryReportCheck.requireCleanTree.test.ts

# 根类型检查（本地 D 盘口径）
node node_modules/typescript/bin/tsc --noEmit

# 收口证据自检（含现成真实负样本 + 合成正负样本），证据落 reports/ci/
bun run scripts/ci/gateClosureCheck.ts --selftest --no-remote
```

自检证据 JSON：`schema=gate-closure-selftest/v1`，含 `ok` 与逐例
`expectedOk / actualOk / expectedCodes / actualCodes / issues / pass`。
任何一例与期望不符，自检 exit 1，不得写成通过。
