# 巡检简报 r26 · 2026-12-12

**范围**：健康画像平台 / 健澜AI原生医院操作系统OS
**主仓**：`D:\jianlan-repos\JLAIharnessos` · 分支 `consult-agent-m86`
**本轮起点 HEAD**：`0add7eb3`（与告知的「S8 C1、45%」不同——S8 的 C1/C2/C3 已在 r25 全部落地，见 `1d8b3b20` / `ee7fbf84` / `9b64a7f0` / `0add7eb3`）
**本轮终点 HEAD**：本简报提交后（前序 `3748ef82` → `4c971426` → 本简报）
**结论一句话**：**web 全量 vitest 在干净 HEAD 上跑出 183 文件 / 1473 用例全绿（48m41s，exit 0，0 超时）**，
r25 的「7 文件 29 用例超时」由此判定为纯环境问题（pagefile 挤占 C 盘 + 同机进程），不是代码回归，也**不需要放宽任何 testTimeout**；
S9 证据锚定缺口策略层已落地并通过全部门禁。

---

## 1. 基线复核（实测）

| 项目 | 实测 |
|---|---|
| 分支 / 起点 HEAD | `consult-agent-m86` / `0add7eb3` |
| 三端 refs/heads | origin / gitcode / mirror 均 `0add7eb3` MATCH（起点） |
| C: 可用 | **55.12GB**（起点，已从 r25 末的 1.08GB 恢复） |
| D: 可用 | 226.98GB |
| pagefile | `C:\pagefile.sys` 20,037MB 已分配 / 6,194MB 在用 |
| 物理内存 | 15.67GB，可用 1.49GB（起点）→ 3.00GB（全量跑完时） |
| PG 5433 | 起点 **Connection refused**（再次异常停机）→ 按 runbook 恢复后 `PG_OK / PostgreSQL 16.15 / audit.events=2894`，6 个 postgres 进程 |

**PG 恢复命令**（与 r25 一致，未触碰 `C:\Users\lenovo\pgsql16\data`、仓库 `pgdata`、Temp `jlai\pgdata`）：
`C:\postgres\pgsql\bin\pg_ctl.exe -D C:\postgres\data2 -o "-p 5433" -l <log> start`

---

## 2. 遗留 worker 甄别（用户要求的「先甄别再复跑」）

`Win32_Process`（node.exe / bun.exe）全量枚举，按命令行判定归属：

| 归属 | 结论 |
|---|---|
| 本仓 `JLAIharnessos` 的 vitest / tsc / bun worker | **0 个遗留**（r25 的两次运行都已自行退出） |
| 兄弟项目 `D:\健澜科技智能体与健康AI助手APP开发\jianlan-open-medical-agent` | **PID 32936 仍在跑** `vitest run tests/rag-pipeline.test.ts`（368MB）；另有 `start-live.mjs`、`servers/runtime-node/dist/bin/s…` 两个常驻服务 |
| 用户应用 | `WorkBuddy-app` 6 个、`DoubaoWork` 17 个、`Doubao` 17 个、`qianwen` 21 个、`QQBrowser` 22 个等 |

**处置**：兄弟项目的运行属**他人进行中的工作**，不是「遗留垃圾」，本轮**未杀**（杀它等于破坏另一条产线的构建）。
本仓侧无需清理即可复跑——所以复跑的前提条件从「清理」转为「给足磁盘与隔离工作区」，见 §3。

---

## 3. web 全量 vitest：干净 HEAD worktree 复跑 → 全绿

**方法（关键，保证结论不被污染）**：r26 起点工作区带着并行方对 6 个测试文件的超时放宽（未提交，见 §7），
若直接在原工作区跑，等于**用放宽后的预算自证清白**。因此本轮用 HEAD 干净副本复跑：

```
git worktree add --detach D:\jianlan-repos\_wt_r26 0add7eb3
# web/node_modules、node_modules 以 Junction 指向主工作区，避免重复安装
cd D:\jianlan-repos\_wt_r26\web
node node_modules\vitest\vitest.mjs run --maxWorkers=2 --minWorkers=2
```

**结果（`_rep_web_r26_full.txt`）**：

| 指标 | 数值 |
|---|---|
| Start → Duration | `14:13:35` → **2921.17s（48m41s）** |
| Test Files | **183 passed (183)** |
| Tests | **1473 passed (1473)** |
| 超时（`Test timed out`） | **0 条** |
| EXIT | **0** |
| 预算 | `vitest.config.ts` `testTimeout` 仍为 30_000，**未改** |

**对照 r25**：同一条命令在 r25 是 102 分钟、exit 1、7 文件 29 用例超时、无汇总行、`pathway-page` ENOSPC。
差异变量只有三个：C 盘从 1.08GB 回到 55GB（pagefile 可增长）、物理可用内存 1.49→3.00GB、无并行方 vitest 抢跑。

**结论（三条，均可核验）**：
1. r25 的超时失败**不是代码回归**——同一提交、同一 30s 预算，在资源充足时 1473/1473 全绿；
2. **不需要放宽 testTimeout**——并行方那 6 个文件的 90–120s 提额属**无必要改动**，应回退（§7）；
3. 本机可作为全量 web 门禁宿主，但**前提是 C 盘余量 ≥ 数 GB**；pagefile 仍应迁至 D 盘或设固定大小（待拍板）。

---

## 4. S9 交付：证据锚定缺口策略层（AI 原生主线续推）

**断链诊断**：S5 只给「有块 / 无块」二值；S8 的 `MISSING_EVIDENCE` 原因码只活在评测内核。生产链路拿不到
「缺哪一条、缺在哪个科室、属哪级风险」，既不能结构化拒答，也无法把缺口回流门禁。

**新增** `src/bff/agents/evidenceAnchorPolicy.ts`（纯函数、无状态、不连 DB、不发网络）：

| 能力 | 口径 |
|---|---|
| `parseLocator` | 从 `sectionPath` 拆「科室 / 条款 / 来源」；解析不出即 `null` 不补造；来源名本身形如科室（院感科/医务处…）时作科室兜底 |
| `buildAnchorGapReport` | 7 码：`MISSING_EVIDENCE`（与 S8 同名）、`GUARD_REJECTED`、`VERDICT_BLOCK`、`SUPERSEDED_ONLY`、`UNLINKED_SENTENCE`、`MISSING_LOCATOR`、`UNVERIFIED_SOURCE`，每条带 `P0/P1/P2` + `remedy` |
| 三态决策 | 任 P0 → `REFUSE`；P1/P2 → `CAUTION`；无缺口 → `PASS`。P0 含：无引用、仅命中被取代旧版、守卫不允许、校验 BLOCK、未回链占比 > 0.2、全部引用缺条款定位 |
| `renderRefusal` | 逐条列原因码 + 定位（科室/条款/来源）+ 补证据建议，并声明「不得作为处方、医嘱或质控判定依据」 |
| `fingerprintGaps` | 64 位 FNV-1a（BigInt，16 hex），语义字段规范化后按 severity/code/refId 排序；空缺口固定 `0000000000000000` |
| `toGateReasonCodes` | 只做等价映射（→ `MISSING_EVIDENCE` / `VERDICT_MISMATCH`），P1/P2 不进失败码，避免误报 |

**有意留白**：`agentEngine.buildAnchoredCitationBlock` 仍走 S5 旧口径，未直接输出 `renderRefusal` 文案——
拒答话术面向医护，属患者安全文案，须药事/质控/医务三方确认后灰度上线（与 `evals/golden` 数据集「须院内专家复核」同一口径）。
接入方式已预留：`buildAnchorGapReport(anchorEvidence(...)).decision === 'REFUSE'` 时用 `refusal` 替换/追加。

**Java 侧配套**：`.github/workflows/ci.yml` 拆为 `java-aggregate`（JDK17，`mvn -B compile -DskipTests`）与
`java-monolith-it`（JDK21 temurin，`test-compile` → `test` → 失败也上传 surefire 报告），
使「本机无 JDK21」不再连坐聚合门禁，也不再用 JDK17 空跑冒充绿灯。

---

## 5. 门禁取证（本轮实测）

| 门禁 | 命令 | 结果 |
|---|---|---|
| 根 tsc | `node node_modules/typescript/bin/tsc --noEmit`（`NODE_OPTIONS=--max-old-space-size=4096`） | **0 error / exit 0** |
| Lint 基线棘轮 | `node scripts/ci/eslint-gate.mjs` | 基线 1291 error / 511 文件，当前 **1291 / 511**，**exit 0**（无新增债） |
| eslint（新增文件） | `eslint src/bff/agents/evidenceAnchorPolicy.ts tests/unit/evidenceAnchorPolicy.test.ts src/bff/agents/index.ts` | **0 error / 0 warning** |
| S9 单测 | `bun test tests/unit/evidenceAnchorPolicy.test.ts` | **31 pass / 0 fail / 82 expect** |
| BFF + S8 两件套 + S9 | `bun test tests/unit/bff tests/unit/goldenGate.test.ts tests/unit/goldenSetEvaluator.test.ts tests/unit/evidenceAnchorPolicy.test.ts` | **661 pass / 0 fail / 29989 expect / 53 文件 / 29.30s** |
| 金标准门禁 | `bun run eval:golden --dataset … --observations … --baseline …` | 结论 **PASS**，10 例（P0 4/4、p1 4/4、p2 2/2），成本 0.0950 元，**exit 0** |
| web 全量 | 见 §3 | **183/183 文件、1473/1473 用例、exit 0** |
| Java 聚合 | `mvn -B compile -DskipTests`（r25 已实测；本轮未重复） | BUILD SUCCESS / exit 0 |
| Java monolith | 本机 JDK17 无法执行（release 21） | **外部阻塞**，由 CI `java-monolith-it` 承接 |
| Python | `.venv\Scripts\python.exe -m pytest tests/ -q` | **28 passed / 1 warning / 18.90s / exit 0** |
| PG 5433 | `select … from audit.events` | `PG_OK / 16.15 / 2894` |

留痕日志：`_rep_web_r26_full.txt`（全量 183/1473 全绿）、`_pg_r26.log`（PG 启动）。均不入库（`_rep_*.txt` 被 `.gitignore` 覆盖）。

---

## 6. 提交、推送与三端核对

| 提交 | 内容 |
|---|---|
| `3748ef82` | `feat(ai-native): S9 证据锚定缺口策略层——原因码对齐 S8、科室/条款定位、三态决策与结构化拒答、缺口指纹`（新增 2 文件 + `index.ts` 导出） |
| `4c971426` | `ci(java): 拆 java-aggregate(JDK17) 与 java-monolith-it(JDK21) 双作业…；docs: 补 S9 锚定缺口策略实施记录` |
| 本简报 | `docs(patrol): r26 巡检简报——web 全量 183/1473 全绿、S9 锚定缺口策略、JDK21 CI 承接与流程卫生` |

三端 `ls-remote refs/heads/consult-agent-m86` 逐字核对（起点与每轮推送后各一次，均需只解析含 `refs/heads/consult-agent-m86$` 的行，SSH 横幅会污染首个 token）。

---

## 7. 流程卫生与安全（无凭据回显）

### 7.1 origin 明文凭据：已改 SSH 并核实配置洁净
- 原：`origin = https://oauth2:***@gitcode.com/weixin_46642356/JLMEDAIOS.git`（**明文 token 长存 `.git/config`**）。
- 现：`origin = git@gitcode.com:weixin_46642356/JLMEDAIOS.git`（与 `gitcode` 远端同仓，SSH 免密可用，push 已实测通过）。
- 核实：扫描 `.git/config` 中 `oauth2:|glpat|access_token|@gitcode.com/weixin` → **0 命中**。
- **仍需你操作**：该 token 曾以明文落盘，仅换 URL 不足以消除暴露，请到 GitCode 后台**轮换/吊销**该 token（我无法代你登录后台）。

### 7.2 并行方 6 个测试文件的超时放宽（建议回退，我已证明不必要）
`web/tests/pages/{lis,ris,transfusion,pharmacy,data-governance}-page.test.tsx`、`web/tests/unit/components/careComponents.test.tsx`
仍停在未提交状态（把单例/全局预算提到 90–120s）。§3 已在**同一提交的干净副本、原 30s 预算**下跑绿 1473/1473，
因此这些提额属无必要改动，且违反「不得放宽 testTimeout 掩盖」纪律：
- 本轮**未纳入任何提交**，也未擅自丢弃他人工作区内容；
- 建议处置：`git checkout -- web/tests/pages/… web/tests/unit/components/careComponents.test.tsx`（你确认后执行，或授权我下轮执行）。

---

## 8. 待拍板与阻塞

**需你提供 / 需外部条件**
1. **GitCode token 轮换**（§7.1）：需登录 GitCode 后台操作，我无权限。
2. **JDK21**：本机仍只有 `jdk-17.0.19.10-hotspot`。CI 作业 `java-monolith-it` 已就位，但**该作业尚未真正跑过**（需推到远端由 Actions 执行，属下次推送后观察项）；若要在本机跑 117 个 `@SpringBootTest`，仍需 `winget install --id Microsoft.OpenJDK.21 -e`。
3. **6 个测试文件的超时放宽**：回退，还是立项（§7.2）。
4. **pagefile 迁 D 盘 / 固定大小**（配置层）：C 盘余量会随内存压力跌到 1GB 级，是 r25 ENOSPC 的根因。

**既有待拍板项维持**：web TS6 试点 D1–D6、四套漂移 DDL(256/349/350/369)+339 选型、role_permissions 全量镜像、
medical-qc 契约与权限口径、限流选项 B、`patientBilling.formatMoney` 与 `bill.formatMoney` 是否抽共享、
Switch 文字联动 UX、审计链 seq1647 待授权备份、Bun 升级版本与隔离模型、S6 看板与人工复核队列落库（S10）。

---

## 9. 复现命令

```powershell
# 基线
git -C D:\jianlan-repos\JLAIharnessos rev-parse --short HEAD
git -C D:\jianlan-repos\JLAIharnessos ls-remote origin refs/heads/consult-agent-m86

# 干净副本全量 web 门禁（不污染工作区、不用放宽预算）
git -C D:\jianlan-repos\JLAIharnessos worktree add --detach D:\jianlan-repos\_wt_r26 <HEAD>
cd D:\jianlan-repos\_wt_r26\web; node node_modules\vitest\vitest.mjs run --maxWorkers=2 --minWorkers=2

# S9 单测 + BFF 批次
cd D:\jianlan-repos\JLAIharnessos; bun test tests/unit/evidenceAnchorPolicy.test.ts
bun test tests/unit/bff tests/unit/goldenGate.test.ts tests/unit/goldenSetEvaluator.test.ts

# 门禁
node node_modules/typescript/bin/tsc --noEmit          # 需 NODE_OPTIONS=--max-old-space-size=4096
node scripts/ci/eslint-gate.mjs
bun run eval:golden --dataset evals/golden/clinic-gate-v1.dataset.jsonl --observations evals/golden/clinic-gate-v1.observations.jsonl --baseline evals/golden/clinic-gate-v1.baseline.json

# PG 5433
C:\postgres\pgsql\bin\pg_ctl.exe -D C:\postgres\data2 -o "-p 5433" -l D:\jianlan-repos\JLAIharnessos\_pg_r26.log start
$env:PGPASSWORD='postgres'; C:\postgres\pgsql\bin\psql.exe -h 127.0.0.1 -p 5433 -U postgres -d jlmedaios -c "select count(*) from audit.events;"
```
