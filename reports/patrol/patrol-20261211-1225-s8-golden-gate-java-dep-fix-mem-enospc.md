# 巡检简报 r25 · 2026-12-11

**范围**：健康画像平台 / 健澜AI原生医院操作系统OS
**主仓**：`D:\jianlan-repos\JLAIharnessos` · 分支 `consult-agent-m86`
**本轮起点 HEAD**：`8e759430`（用户告知值，实测一致）→ **本轮推进至** `9b64a7f0` → 本简报提交后为 `HEAD`
**结论一句话**：S8「金标准回归门禁」已落地并接入 CI 第 8 步（可执行、可反证 BLOCK）；Java 集成测试空跑被拆成「代码缺陷已修」+「JDK21 真外部阻塞」两件事；web 全量 vitest 的根因由「内存饥饿」进一步收敛为「16GB 物理内存 + C 盘 pagefile 膨胀导致的 ENOSPC」——本机不适合作为全量 web 门禁宿主，建议迁 CI。

---

## 1. 基线复核（全部实测，未照抄告知值）

| 项目 | 实测结果 | 与告知值 |
|---|---|---|
| 分支 / HEAD | `consult-agent-m86` / `8e759430`（起点） | 一致 |
| 工作区 | `git status --porcelain` 0 项（起点时） | 一致 |
| 三端 refs/heads/consult-agent-m86 | origin / gitcode / mirror 均 `8e759430` MATCH | 一致 |
| C: 可用 | **8.99GB**（起点）→ 本轮结束 **1.27GB** | 告知 12.36GB，以实测为准 |
| D: 可用 | **226.94GB**（起点）→ **226.08GB** | 一致 |
| 物理内存 | 15.67GB，可用 **1.04GB**（起点）→ 低至 0.19GB → 1.00GB（结束） | — |
| PG 5433 | 起点 Connection refused、postgres 进程 0（异常停机） | 未见告知，属本轮新发现 |

**PG 5433 复核（用户第 3 项）**：按既有流程恢复后稳定可达，本轮结束实测
`select 'PG_OK', version(), count(*) from audit.events` →
`PG_OK | PostgreSQL 16.15, compiled by Visual C++ build 1944, 64-bit | 2894`
即 16.15 / 端口 5433 / `audit.events=2894`。start 命令：
`C:\postgres\pgsql\bin\pg_ctl.exe -D C:\postgres\data2 -o "-p 5433" -l <log> start`
日志显示「数据库系统没有正确关闭；正在自动恢复」。**未触碰** `C:\Users\lenovo\pgsql16\data`、仓库 `pgdata`、Temp `jlai\pgdata` 等旧集群。

> 说明：写简报时 C: 仅剩 1.27GB，仍高于 ≥1GB 阈值，但已接近，且原因见 §3（pagefile 膨胀），不是用户数据增长。

---

## 2. Java 侧：把「JDK21 缺失」拆成两个独立阻塞（用户第 1 项）

### 2.1 已闭环：一处真实代码缺陷（不是环境问题）
`services-java/jlmedaios-monolith` 用 **JDK17** 跑 `mvn -B test-compile -DskipTests`，首先死在依赖解析：
`org.springframework.modulith:spring-modulith-starter:jar:1.3.0` 无法解析。

- 已用 Maven Central 目录页核实：`https://repo.maven.apache.org/maven2/org/springframework/modulith/` 只有
  `spring-modulith-starter-core/`、`-jdbc/`、`-jpa/`、`-test/`、`-starters/` 等，**没有** `spring-modulith-starter/`；
  本地 `~/.m2` 该目录仅剩 `.lastUpdated` 失败标记。
- 全目录 `grep -r "import org.springframework.modulith"` **0 命中** —— 该依赖从未被代码使用。
- 处置：删除该无效依赖并在原处留注释（正式引入时应改 `spring-modulith-starter-core`，测试侧 `spring-modulith-starter-test`），提交 `ee7fbf84`。
- 复跑结果：**BUILD FAILURE，但根因变了** → `maven-compiler-plugin:3.14.0:compile` 报「Fatal error compiling: 不支持发行版本 21」。

### 2.2 外部阻塞（如实登记，未伪造绿灯）
**本机无 JDK21**。深度探测结论：
- 唯一 JDK：`C:\Program Files\Microsoft\jdk-17.0.19.10-hotspot`（17.0.19 LTS），`JAVA_HOME` 指向它；
- 扫描 `C:\Program Files`、`C:\Program Files\Java`、`Eclipse Adoptium`、`C:\Users\lenovo\Tools`、`C:\Users\lenovo\.jdks`、Amazon Corretto、Zulu 均无 21；`Downloads` 无 jdk21 安装包；
- `winget` 可用（`C:\Users\lenovo\AppData\Local\Microsoft\WindowsApps\winget.exe`）。

因此 monolith 下 **117 个 `*Test.java` / `@SpringBootTest` 全部无法执行**，这是外部阻塞，不是测试失败。

### 2.3 可执行方案（任选其一，需用户拍板）
- **方案 A（本机解锁）**：`winget install --id Microsoft.OpenJDK.21 -e` 安装后，仅对 monolith 用
  `JAVA_HOME=<jdk21> mvn -B test -DskipTests=false` 单模块跑；根 `services-java` 聚合仍用 JDK17（其 14 个 module 不依赖 21）。
- **方案 B（推荐，不改本机）**：CI 增独立作业 `java-monolith-it`，`actions/setup-java` 用 `temurin 21`，只构建 `jlmedaios-monolith`，
  与主门禁解耦（该模块本就使用独立 parent 与 JDK21，见 `services-java/pom.xml` 的两处注释）。
- 无论 A/B，**JDK17 下继续 `mvn -B compile -DskipTests`** 仍是有效门禁（本轮 `BUILD SUCCESS` / exit 0）。

---

## 3. web 全量 vitest：内存量化 → 并发策略（用户第 2 项）

### 3.1 内存占用方量化（进程级实测）
| 组 | 进程数 | 工作集合计 |
|---|---|---|
| 全机 | 414 | **10.09GB / 15.67GB** |
| `node` | 10 | 1602MB |
| `WorkBuddy-app` | 6 | 1544MB |
| `DoubaoWork` | 17 | 942MB |
| `Doubao` | 17 | 895MB |
| `svchost` | 84 | 655MB |
| `qianwen` | 21 | 527MB |
| `QQBrowser` | 22 | 502MB |
| `qmlauncher` | 7 | 357MB |
| `WeChatAppEx` | 7 | 345MB |

启动时曾抓到他项目重型流水线并发（`D:\健澜科技智能体与健康AI助手APP开发\jianlan-open-medical-agent`：3×`tsc -p` + `vite build` + `vitest run` + `node --conditions development`，6 个 node 进程约 700MB+）；本轮结束时该流水线已退出，`node` 降至 10 个 1602MB —— 说明「同机他项目」不是唯一变量。

### 3.2 关键新证据：C 盘被 pagefile 吃掉约 7.7GB，并触发 ENOSPC
- C: 起点 8.99GB → 结束 **1.27GB**；同期 D: 基本不变（226.94→226.08GB），说明增长不在仓库盘。
- `Win32_PageFileUsage`：`C:\pagefile.sys` **AllocatedBaseSize=15,338MB、CurrentUsage=8,600MB** —— 内存饥饿导致 Windows 把页面文件扩到 15GB 并落在 C 盘。
- `%TEMP%`（`C:\Users\lenovo\AppData\Local\Temp`）：**3.88GB / 55,361 个文件**。
- 直接后果：隔离复跑最后一个文件 `pathway-page.test.tsx` 以
  `FAIL ... Error: ENOSPC: no space left on device, write` 失败（0 test 被执行）；同一时段本机 PowerShell 命令通道也报 `no space on device (system_error=28)` 两次，属于同一磁盘事件。

### 3.3 全量运行（`--maxWorkers=2`，受控实跑）
- 10:21:52 起跑 → 11:44:29 结束，约 **102 分钟**，**EXIT=1**；
- 日志末尾**没有 vitest 汇总行**；可解析的完成文件仅 **58 个 / 828 用例**（远少于全量 183 文件 / 1473 用例）→ 主进程在收尾前终止；
- 失败 **7 个文件 / 29 个用例**：`ris-page`(9/5)、`data-governance-page`(14/2)、`careComponents`(39/10)、`lis-page`(8/3)、`transfusion-page`(12/6)、`surgery-page`(10/2)、`pathway-page`(10/1)；
- 日志中 `Test timed out` 共 **28 条**，**无一条断言失败**；
- 单用例耗时已膨胀到 30–90s（`careComponents` 文件 1461s、`transfusion` 411s、`data-governance` 398s、`ris-page` 352s）。

### 3.4 隔离复跑（`--maxWorkers=1`，7 个失败文件）
`11:45:51` 起跑 → `12:22` 结束，**Duration 1935.09s（32m15s）**，`Test Files 2 failed | 5 passed (7)`、`Tests 1 failed | 91 passed (92)`、`EXIT=1`：

| 文件 | 结果 | 耗时 |
|---|---|---|
| `ris-page.test.tsx` | 9/9 ✓ | 170141ms |
| `data-governance-page.test.tsx` | 14/14 ✓ | 163526ms |
| `lis-page.test.tsx` | 8/8 ✓ | 91501ms（该文件带本地未提交的 120s 预算改动，见 §7） |
| `transfusion-page.test.tsx` | 12/12 ✓ | 155029ms |
| `surgery-page.test.tsx` | 10/10 ✓ | 143383ms |
| `careComponents.test.tsx` | **1 failed / 38 ✓** | `OrderBoard 全动作闭环 > 执行/双人核对：高风险药填写核对人后保存执行记录` → `Test timed out in 30000ms`（实测 54804ms） |
| `pathway-page.test.tsx` | 批内 **0 test（ENOSPC）** → 单独补跑 **10/10 ✓** | 补跑 `12:29` 结束，`10 passed (10)` / 72819ms / **EXIT=0**（`_rep_web_r25_iso2.txt`） |

判定：**7 个文件里 6 个在单 worker 下全绿**（`pathway-page` 在磁盘恢复后单独跑 10/10 通过）；唯一残留是 `careComponents` 的 1 个用例「单用例 54.8s > 30s 默认预算」。**全程没有任何断言失败**。即：失败与产品逻辑无关，是**本机资源（内存→pagefile→C 盘）不足 + jsdom 重页面单用例本就 30–90s** 的组合。

### 3.5 策略（择一已定：迁 CI 为主，本机收敛为辅）
**主门禁 → CI（Linux，内存与磁盘充足）**；**本机只做批次化**，理由与留证如上。

明确不做的事（纪律）：
- 不放宽任何断言、不改 `web/vitest.config.ts` 的 `testTimeout`（现为 30_000，保持不变）；
- 不删用例、不改被测代码以迁就环境；
- 不使用「把超时提到 120s」这类掩盖手段（已有并行方这么做，见 §7，本轮未纳入提交）。

本机可用的替代口径（已实证，r25 内）：`bun test tests/unit/bff` → **578 pass / 0 fail / 29795 expect / 50 文件 / 58.69s / EXIT=0**；
`bun test tests/unit/goldenGate.test.ts tests/unit/goldenSetEvaluator.test.ts` → **52 pass / 0 fail / 112 expect / EXIT=0**。

**顺带建议（配置层，未擅自执行）**：C 盘 pagefile 已达 15GB 并随负载膨胀，建议把页面文件移到 D 盘（226GB 空闲）或改固定大小，可一次性消除「ENOSPC + C 盘掉到 1GB」的系统性风险。

---

## 4. S8 AI 原生能力：把 S6 评测内核落成可执行金标准门禁（技术主线续推）

### 4.1 S5/S6/S7 复核（第 4 项的前置）
| 阶段 | 落点 | 实测 |
|---|---|---|
| S5 证据锚定 | `src/bff/agents/evidenceCitationBridge.ts` + `agentEngine.ts` 接线（`MEDMUSE_EVIDENCE_ANCHOR` 默认开；markedNoEvidence / verdict=BLOCK 时退回旧 `buildCitationBlock`） | 文件存在 ✓，提交 `b52896d2` |
| S6 金标准评测内核 | `src/bff/agents/goldenSetEvaluator.ts`（`scoreGoldenCase` / `evaluateGoldenSet` / `evaluateRegressionGate` / `aggregateAdoption` / `detectAdoptionDrift`） | 文件存在 ✓，提交 `f2e7eae0` |
| S7 路由安全收敛 | `0008a5ba`（5 组重复路由 auth 口径冲突）+ `8e759430`（移除遮蔽真实路由的 demo 桩），测试 `tests/unit/bff/routeRegistry.test.ts` | ✓ |
| **S8（本轮新增）** | `src/bff/agents/goldenGate.ts`、`scripts/ci/golden-gate.ts`、`evals/golden/*` | ✓ 提交 `1d8b3b20` |

### 4.2 诊断→交付
S6 原先只有纯函数内核，缺「数据集格式 / 基线留痕 / CLI 退出码」，所以「有金标准与回归门禁」不可核验、无法进 CI。本轮补齐：
- **JSONL 数据集严格校验**：跳空行与 `#` 注释；错误码 `LINE_NOT_JSON` / `LINE_NOT_OBJECT` / `MISSING_FIELD` / `FIELD_TYPE` / `ENUM_OUT_OF_RANGE` / `DUPLICATE_ID` / `UNKNOWN_CASE_ID`，均带物理行号；
- **内容指纹** `datasetFingerprint`：64 位 FNV-1a（BigInt，16 位 hex），只对语义字段规范化并按 id 排序 → 行序、无关字段、`requiredEvidence` 顺序变化不影响指纹；
- **基线** `GoldenBaseline`（schemaVersion=1 + 指纹 + caseIds + byRisk + generatedAt + note）+ `checkDatasetDrift`（指纹不符 / CASES_ADDED / CASES_REMOVED / BASELINE_ABSENT）；
- **门禁语义** `runGoldenGate`：退出码 **0=PASS/WARN、1=BLOCK、2=输入非法**；P0 用例首次运行失败即 BLOCK；数据集漂移一律 BLOCK（禁止静默沿用旧基线）；
- **报告**：结论 / 准确率 / 相对基线变化 / 分组表 / 失败原因码 / P0 红线 / 未观测用例 / 医疗安全声明。

自研缺陷两处已修：①无基线时 `delta` 曾算成 +100pt（会误导报告）→ 改为 `baseline ? delta : null`；②`--baseline` 不存在时曾直接 exit 2 → 改为「有 `--update-baseline` 视为首次运行，否则 exit 2 并提示」。

### 4.3 端到端留证（不只是单测绿）
| 场景 | 结果 |
|---|---|
| 无基线首跑 | PASS / exit 0（原因 `BASELINE_ABSENT`） |
| `--update-baseline` 写基线 | PASS / exit 0（10 例全过：P0 4/4、p1 4/4、p2 2/2，成本 0.0950 元，指纹 `c393610ce1924075`） |
| 带基线复核 | PASS / exit 0，相对基线变化 **0.0pt** |
| `bun run eval:golden` | PASS / exit 0 |
| **反证（可信门禁的关键）**：把 `CRIT-001` 观测改成 `actualEvidence: []` | **BLOCK / exit 1**，`P0 失败：CRIT-001`，原因码 `MISSING_EVIDENCE` |

数据文件头部已明确标注「结构示例、非临床金标准，须院内药事/质控/院感专家复核」——防止把示例集当临床依据使用。

### 4.4 下一步（沿 S5/S6/S7/S8 继续，不在本轮强推）
按依赖顺序建议：
1. **S9 证据锚定硬化**：把 `anchorEvidence` 的「锚点缺失」升级为结构化拒答（含科室/条款定位），复用 S8 的 `MISSING_EVIDENCE` 原因码体系；
2. **S10 金标准落地化**：`goldenGate` 的看板与人工复核队列落库（S6 遗留项），先做只读看板再做人审队列；
3. **S11 路由安全收敛收尾**：把 `routeRegistry` 的 auth 口径表纳入 CI 快照比对，防止新增路由绕过。

---

## 5. 本轮门禁取证表

| 门禁 | 命令 | 结果 |
|---|---|---|
| 根 tsc | `node node_modules/typescript/bin/tsc --noEmit`（`NODE_OPTIONS=--max-old-space-size=4096`） | 0 error / exit 0 |
| web tsc | `web` 目录同命令 | 0 error / exit 0 |
| Java 聚合 | `mvn -B compile -DskipTests` | BUILD SUCCESS / exit 0 |
| Java monolith | `mvn -B test-compile -DskipTests` | 修依赖前：`spring-modulith-starter:1.3.0` 无法解析；修后：`不支持发行版本 21`（exit 1，外部阻塞） |
| GoldenGate 单测 | `bun test tests/unit/goldenGate.test.ts` | 34 pass / 0 fail / 79 expect / 3.70s |
| 两件套 | `bun test tests/unit/goldenGate.test.ts tests/unit/goldenSetEvaluator.test.ts` | 52 pass / 0 fail / 112 expect / exit 0 |
| BFF 批次 | `bun test tests/unit/bff` | 578 pass / 0 fail / 29795 expect / 50 文件 / exit 0 / 58.69s |
| Python | `.venv\Scripts\python.exe -m pytest tests/ -q` | 28 passed / 1 warning（starlette testclient 弃用）/ exit 0 |
| eslint（新增文件） | `eslint --fix src/bff/agents/goldenGate.ts` 等 | 0 error / 0 warning |
| web 全量 vitest | 见 §3.3 | 102 分钟 / exit 1 / 7 文件 29 用例超时 / 无断言失败 |
| web 隔离复跑 | 见 §3.4 | 5/7 文件全绿，1 用例超时，1 文件 ENOSPC |

日志（均不入库，`_rep_*.txt` 被 `.gitignore` 覆盖）：
`_rep_web_r25_mw2.txt`、`_rep_web_r25_iso.txt`、`_rep_web_r25_iso2.txt`、`_rep_java_compile_r25.txt`、`_rep_java_monolith_jdk17_r25.txt`、`_rep_java_monolith_r25b.txt`、`_rep_bff_r25.txt`、`_rep_pytest_r25.txt`、`_pg_r25.log`。

---

## 6. 提交与推送

| 提交 | 内容 |
|---|---|
| `1d8b3b20` | `feat(ai-native): S8 金标准门禁落地——数据集校验/内容指纹/基线漂移/退出码语义，并接入 CI 第 8 步`（10 files，+1201/−11） |
| `ee7fbf84` | `fix(java): 移除 monolith 无效依赖 spring-modulith-starter（Maven Central 无此坐标，阻塞整模块依赖解析）` |
| `9b64a7f0` | `docs(blueprint): 补 S5/S6/S7 实施记录与 S8 金标准门禁说明，更新里程碑状态` |

三端 `ls-remote refs/heads/consult-agent-m86` 逐字核对均为 `9b64a7f0` MATCH（origin / gitcode / mirror）。
> 注意：gitcode 走 SSH，`ls-remote` 的 stderr 会先输出 post-quantum 警告横幅，必须只解析含 `refs/heads/consult-agent-m86$` 的行，否则会误判 MISMATCH。

---

## 7. 治理与安全卫生（不予回显任何凭据）

### 7.1 origin 远端内嵌明文凭据（配置层风险，建议处置，本轮未擅自改）
- `origin` 形如 `https://oauth2:***@gitcode.com/weixin_46642356/JLMEDAIOS.git` —— **URL 内嵌明文 token**，长期以明文存于 `.git/config`。
- 建议：`git remote set-url origin git@gitcode.com:weixin_46642356/JLMEDAIOS.git`（与 `gitcode` 远端同仓，可避免重复配置）或启用 credential helper；
  **并轮换该 token**（它已在明文文件中暴露过，仅换 URL 不足以消除风险）。
- 本轮所有命令回显均已按 `oauth2:[^@]+@` → `oauth2:***@` 脱敏，未打印明文。

### 7.2 并行方改动：6 个测试文件被放宽 testTimeout（**未提交，建议回退**）
本轮结束 `git status --porcelain` 出现 6 个修改，均为把单用例/全局超时提到 90–120s：
`web/tests/pages/{lis,ris,transfusion,pharmacy,data-governance}-page.test.tsx`、`web/tests/unit/components/careComponents.test.tsx`。
- 该改动来自同机并行 agent（另一执行环境与本环境共用 D 盘主仓），**与本轮纪律「不得放宽断言或 testTimeout 掩盖」直接冲突**；
- 本轮**未纳入提交**，也未擅自丢弃（属他人工作区状态），在此登记为待处理项；
- 处置建议：`git checkout -- web/tests/...` 回退，改用 §3.5 的 CI 迁移方案；若要保留「重型交互用例」的特殊预算，应单独立项评审（单独文件、明确理由、并在 CI 上同时以 30s 预算跑一遍对照）。

### 7.3 并行方协同改动（已并入提交）
`scripts/ci.sh` 新增「第 8 步 金标准回归门禁（只读，禁止 --update-baseline）」并把 step x/7 → x/8；`src/bff/agents/index.ts` 导出被重排。
二者内容与本轮交付一致（引用同一套路径），判定为协同改动，随 `1d8b3b20` 一并提交。

---

## 8. 未完成项与待拍板

**未完成（事实陈述）**
- monolith 117 个 `@SpringBootTest` 仍未执行（JDK21 缺失，§2.2）。
- web 全量 vitest 在本机**未取得绿**：2 worker 中途终止；1 worker 隔离复跑 6/7 文件全绿，残留 1 个用例在本机 54.8s 超 30s 预算 + 1 文件先 ENOSPC（已单独补跑 10/10 通过）。
  该单例**尚未在 CI 上验证**，不能断言「迁 CI 必然绿」；建议 CI 首跑即验证，仍超时则按「用例本身过重」单独立项（拆交互 / 显式预算 + 30s 对照），而非全局放宽。
  全量总数（183 文件 / 1473 用例）本机仍未实测完整。
- S6 看板与人工复核队列落库未闭环（S10）。

**需用户拍板**
1. JDK21：本机 `winget install Microsoft.OpenJDK.21`（方案 A）还是 CI 独立作业（方案 B，推荐）。
2. web 全量门禁归属：确认「迁 Linux CI 为主门禁」，本机只保留 bff/bun 批次（§3.5）。
3. 6 个测试文件的 timeout 放宽：回退，还是按特殊预算立项（§7.2）。
4. origin 明文 token：是否按 `git@gitcode.com:...` 改 URL 并轮换 token（§7.1）。
5. C 盘 pagefile 迁到 D 盘 / 固定大小（配置层，需授权）。
6. 既有待拍板项维持：web TS6 试点 D1–D6、四套漂移 DDL(256/349/350/369)+339 选型、role_permissions 全量镜像、medical-qc 契约与权限口径、限流选项 B、`patientBilling.formatMoney` 与 `bill.formatMoney` 是否抽共享、Switch 文字联动 UX、审计链 seq1647 待授权备份、Bun 升级版本与隔离模型。

---

## 9. 复现命令

```powershell
# 基线
git -C D:\jianlan-repos\JLAIharnessos rev-parse --short HEAD
git -C D:\jianlan-repos\JLAIharnessos status --porcelain
git -C D:\jianlan-repos\JLAIharnessos ls-remote origin refs/heads/consult-agent-m86

# 磁盘 / 内存 / pagefile
Get-PSDrive C,D | Select-Object Name,@{n='FreeGB';e={[math]::Round($_.Free/1GB,2)}}
Get-CimInstance Win32_PageFileUsage | Select-Object Name,AllocatedBaseSize,CurrentUsage

# JDK21 探测
Get-ChildItem 'C:\Program Files\Microsoft' -Directory | Select-Object Name

# Java 双口径
cd D:\jianlan-repos\JLAIharnessos\services-java; mvn -B compile -DskipTests
cd D:\jianlan-repos\JLAIharnessos\services-java\jlmedaios-monolith; mvn -B test-compile -DskipTests

# 金标准门禁
cd D:\jianlan-repos\JLAIharnessos; bun run eval:golden --dataset evals/golden/clinic-gate-v1.dataset.jsonl --observations evals/golden/clinic-gate-v1.observations.jsonl --baseline evals/golden/clinic-gate-v1.baseline.json

# web 单文件隔离复跑（本机唯一可信口径）
cd D:\jianlan-repos\JLAIharnessos\web; node node_modules\vitest\vitest.mjs run --maxWorkers=1 --minWorkers=1 tests/pages/ris-page.test.tsx

# PG 5433
$env:PGPASSWORD='postgres'; C:\postgres\pgsql\bin\psql.exe -h 127.0.0.1 -p 5433 -U postgres -d jlmedaios -c "select count(*) from audit.events;"
```
