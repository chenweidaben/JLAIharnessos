# 环境解封执行手册（r69 / C2）

> 适用范围：本机（`D:\jianlan-repos\JLAIharnessos`，分支 `consult-agent-m86`）上三类环境项的处置与判定口径——① JDK21 安装与 Java 集成批次开闸（含 §1.5 Java monolith Cookie 兜底实验结论、JDK17 环境受限项判定）；② Smart App Control 与 `plpgsql.dll`：现状已更正为「实例没起 + 首载偶发拦截」，历史三条处置路径（A/B/C）保留作记录、当前不需要执行；③ 5433 PostgreSQL 实例启动（§3.0 测试库自举）与 `anchor-a` / `anchor-b` / `profile-a` 三批集成复跑。
>
> **纪律红线（先于一切步骤）**
>
> 1. 本手册只写步骤与可复现命令，**手册作者未执行其中任何一条命令**；执行前由值班人员在本机核对。
> 2. 任何环境阻塞导致的未跑/失败，一律如实标注「未跑 / 环境阻塞」，**不许写成通过**；不许放宽断言、不许跳过步骤消红。
> 3. 全文不出现密码 / token / 连接串明文；数据库连接位置一律写作 `<本地回环连接串>` 占位。测试库名 `jl_s10_it`、回环主机 `127.0.0.1`、端口 `5433` 非凭据，可直接书写。
> 4. 本手册不执行 `git add / commit / push`，不改仓库其它文件；所有命令给出绝对路径与工作目录。

## 0. 环境事实与工具链基线（只读核实）

| 项 | 值 / 路径 | 核实来源 |
| --- | --- | --- |
| 仓库根 | `D:\jianlan-repos\JLAIharnessos` | 本机目录 |
| 分支 / HEAD | `consult-agent-m86` / `a6c2cb93cc0c171d11504fa37b4dd7584d34f1cb` | 任务上下文 |
| JDK17（在用） | `C:\Program Files\Microsoft\jdk-17.0.19.10-hotspot`；当前会话 `JAVA_HOME` 指向该目录 | 本机只读核实；常量见 `scripts/ci/ciWorkflowPolicy.ts`（`JAVA_HOME_17`） |
| Maven | `C:\Users\lenovo\Tools\apache-maven-3.9.9\bin\mvn.cmd` | `scripts/ci/ciWorkflowPolicy.ts`（`MVN`） |
| Bun（不在 PATH） | `C:\Users\lenovo\.bun\bin\bun.exe` | `scripts/ci/gateAll.ts`（`BUN_BIN_DIR`）；`package.json` |
| Node | `C:\Program Files\nodejs\node.exe` | 任务上下文 |
| PG 安装目录 | `C:\postgres\pgsql`（`bin\` 下 `pg_ctl.exe` / `psql.exe` / `pg_isready.exe` / `initdb.exe` / `postgres.exe` 均在） | 本机只读核实 |
| PG 数据目录 | `C:\postgres\data2`（`PG_VERSION` = 16）；被拦文件 `C:\postgres\pgsql\lib\plpgsql.dll` 存在 | 本机只读核实；与 `docs/ops/health-profile-runbook.md`「集成测试库前置检查」一致 |
| PG 实例现状 | `127.0.0.1:5433` **现已停机**（connection refused）；任何连库命令此刻都会失败，不得当作「跑通了」 | 任务上下文 |
| 聚合工程 Java 版本 | 17（`services-java/pom.xml`：`java.version=17`，source/target=17） | 仓库 pom |
| 单体模块 Java 版本 | 21（`services-java/jlmedaios-monolith/pom.xml`：`java.version=21`，source/target=21，Spring Boot 3.5.3） | 仓库 pom |

---

## 1. JDK21 安装与开闸

### 1.1 做什么：用 winget 安装 Microsoft Build of OpenJDK 21

**命令（在 PowerShell 7 中执行；本手册未执行）：**

```powershell
winget install --id Microsoft.OpenJDK.21 --exact --accept-source-agreements --accept-package-agreements
```

- 包 id `Microsoft.OpenJDK.21` 对应 Microsoft 官方 OpenJDK 21（与现有 JDK17 同发行线，并存安装互不覆盖）。
- 安装后默认落到 `C:\Program Files\Microsoft\jdk-21.0.<patch>.<hotspot>-hotspot\`，**版本后缀以安装后实际目录为准**，先用下面命令列出真实目录再替换路径。

**怎么算成功（逐条核对）：**

1. 列出 JDK21 目录，确认存在 `bin\java.exe`：

```powershell
Get-ChildItem -LiteralPath 'C:\Program Files\Microsoft' -Directory | Select-Object Name
```

2. 直接调用该 `java.exe` 看版本，**首行必须看到 `21.`**（形如 `openjdk 21.0.x 2025-xx-xx`）：

```powershell
& 'C:\Program Files\Microsoft\jdk-21.0.<版本后缀>-hotspot\bin\java.exe' -version
```

- 判定标准：版本主版本号 = 21；若仍显示 17.x，说明调用的是旧路径，未装成功。
- 不要求把 JDK21 塞进系统 `PATH`；本手册按「按目录显式调用 + 会话级 `JAVA_HOME`」组织命令。

### 1.2 做什么：与 JDK17 并存的环境变量安排（不覆盖既有常量）

**不改的项：**

| 项 | 现状 | 说明 |
| --- | --- | --- |
| 仓库 `JAVA_HOME_17` 常量 | `scripts/ci/ciWorkflowPolicy.ts` 内 `JAVA_HOME_17 = 'C:\Program Files\Microsoft\jdk-17.0.19.10-hotspot'` | **保持原样，不要改、不要删**；聚合工程编译步骤继续用它 |
| JDK17 安装目录 | `C:\Program Files\Microsoft\jdk-17.0.19.10-hotspot` | 不动 |
| 默认 `JAVA_HOME` | 当前会话指向 JDK17 | 不全局重定向到 21；聚合编译门禁预期跑在 JDK17 上 |

**新增的项（仅作 JDK21 路径引用，不替换默认 `JAVA_HOME`）：**

| 变量 | 取值 | 作用域 |
| --- | --- | --- |
| `JAVA_HOME_21` | JDK21 安装目录（`1.1` 核实出的真实路径，去掉尾部 `\bin`） | 建议设为「用户」或「机器」环境变量，持久保留；只作引用 |

持久化设置示例（PowerShell 7；执行前把路径换成 `1.1` 核实出的真实目录）：

```powershell
# 用户级持久变量（不需要管理员；注销后仍在）
[Environment]::SetEnvironmentVariable('JAVA_HOME_21', 'C:\Program Files\Microsoft\jdk-21.0.<版本后缀>-hotspot', 'User')
```

> 说明：仓库代码里目前只引用 `JAVA_HOME_17`，不存在 `JAVA_HOME_21` 常量；本手册新增的 `JAVA_HOME_21` 是本机环境引用，不构成仓库变更。要让 `gate:all` 流水线本身把单体步骤跑在 21 上，需另走仓库变更（修改注册表步骤的 env），不在本手册范围。

### 1.3 做什么：两个被阻塞的 Java 批次从 `blocked:env` 变成真跑

**先对齐注册表事实**（来源：`scripts/ci/ciWorkflowPolicy.ts` 的 `GATE_PIPELINE_STEPS`）：

| 步骤 id | 注册表 cwd | 注册表命令 | 注册表 env | 阻塞原因（原文） |
| --- | --- | --- | --- | --- |
| `java-monolith-it` | `services-java` | `"C:\Users\lenovo\Tools\apache-maven-3.9.9\bin\mvn.cmd" -B verify -DskipTests=false` | `JAVA_HOME=JAVA_HOME_17` | 本机无 JDK21（monolith 集成批次要求 JDK21 运行时），本轮不跑，不得写成通过 |
| `monolith-mvn-test` | `services-java/jlmedaios-monolith` | `"C:\Users\lenovo\Tools\apache-maven-3.9.9\bin\mvn.cmd" -B test` | `JAVA_HOME=JAVA_HOME_17` | 同上：无 JDK21 |

**仓库侧版本口径（来源：两个 pom）：**

- 聚合工程 `services-java/pom.xml` 是 Java 17；单体模块 `services-java/jlmedaios-monolith/pom.xml` 是 Java 21（source/target=21）。
- CI 作业 `java-monolith-it`（`.github/workflows/ci.yml`）在 `services-java/jlmedaios-monolith` 下顺序执行 `mvn -B test-compile -DskipTests` → `mvn -B test`，并在跑测试前硬校验 JDK 主版本 = 21。

**开闸步骤（按顺序；每条命令给出 cwd 与绝对路径）：**

1. **前置：确认 JDK21 已装并可调用**（回到 `1.1` 判据）。
2. **聚合工程 verify（Java 17，不切 `JAVA_HOME`）**——cwd = `D:\jianlan-repos\JLAIharnessos\services-java`：

```powershell
& 'C:\Users\lenovo\Tools\apache-maven-3.9.9\bin\mvn.cmd' -B verify -DskipTests=false
```

- 环境变量：沿用既有 `JAVA_HOME_17`；本步**不要**把 `JAVA_HOME` 指到 21。
- 怎么算成功：Maven 结尾打印 `BUILD SUCCESS`；进程 exit 0。

3. **单体模块测试（Java 21，会话级覆盖 `JAVA_HOME`）**——新开一个 PowerShell 7 窗口，cwd = `D:\jianlan-repos\JLAIharnessos\services-java\jlmedaios-monolith`：

```powershell
# 会话级覆盖：仅当前窗口生效，关闭窗口即失效；不改默认 JAVA_HOME
$env:JAVA_HOME = $env:JAVA_HOME_21

# 先 test-compile（依赖解析即失败的信号最清晰，与 CI 顺序一致）
& 'C:\Users\lenovo\Tools\apache-maven-3.9.9\bin\mvn.cmd' -B test-compile -DskipTests

# 再跑 @SpringBootTest 集成测试
& 'C:\Users\lenovo\Tools\apache-maven-3.9.9\bin\mvn.cmd' -B test
```

- 环境变量：`JAVA_HOME` 必须指向 JDK21；聚合工程那条仍用 JDK17，不要混在同一个窗口里交替跑。
- 怎么算成功：
  - `test-compile` 阶段 `BUILD SUCCESS`，exit 0；
  - `test` 阶段 surefire 汇总行形如 `Tests run: N, Failures: 0, Errors: 0, Skipped: 0`，Maven 结尾 `BUILD SUCCESS`，进程 exit 0。

**不得写成通过的情形（继续如实标注）：**

- 本机仍未装 JDK21 时，`java-monolith-it` / `monolith-mvn-test` 在 `gate:all` 摘要里保持 `status=blocked`、`exitCode=null`；
- 会话里 `JAVA_HOME` 指错版本（用 17 跑单体 21 模块）导致编译报「不支持发行版本 21」，属环境错误，不是代码红，也不是假绿；
- 注册表步骤当前仍把这两步 env 绑到 `JAVA_HOME_17`；在完成仓库变更让流水线本身跑 21 之前，本地手动等价执行的结果**不得**回填为流水线步骤通过。

### 1.4 回滚：卸载 JDK21 / 切回 JDK17

**做什么：** 撤销 `1.1`–`1.3` 的本机变更；JDK17 全程未动，无需恢复。

**命令（PowerShell 7；本手册未执行）：**

```powershell
# 1) 卸载 JDK21（包 id 与安装时一致）
winget uninstall --id Microsoft.OpenJDK.21 --exact

# 2) 删除持久化的 JAVA_HOME_21（若不再需要）
[Environment]::SetEnvironmentVariable('JAVA_HOME_21', $null, 'User')
```

**切回 JDK17 的核对：**

```powershell
# 确认默认 JAVA_HOME 仍为 JDK17（新开窗口后读取）
$env:JAVA_HOME
& 'C:\Program Files\Microsoft\jdk-17.0.19.10-hotspot\bin\java.exe' -version
```

- 怎么算回滚成功：`java -version` 首行回到 `17.`；`C:\Program Files\Microsoft\` 下不再有 `jdk-21*` 目录；聚合工程编译门禁按 JDK17 口径恢复。
- 可逆性：本块所有操作可逆；JDK17 安装目录与仓库 `JAVA_HOME_17` 常量自始至终未被覆盖。

### 1.5 Java monolith 侧 Cookie 兜底实验：结论与「JDK17 环境受限」判定口径

**为什么写在这里：** 这个结论决定「迁移到统一请求层的页面必须显式带 `Bearer`」这条前提是否成立，而它的运行态那一半被 JDK 版本卡住，属于本手册负责的**环境受限项**，必须在同一处以同一种口径登记，不能散落在简报里被读成「已通过」。

**实验（2026-12-25，第 10 批落地）：**

```powershell
Set-Location D:\jianlan-repos\JLAIharnessos
& 'C:\Program Files\nodejs\node.exe' scripts/ci/javaSessionFallbackProbe.mjs `
    --json=reports/ci/java-session-fallback-probe-20261225.json
```

- 只用 Node 内置模块；**不启动 Spring、不连库**；退出码 `0` = 断言全绿且负样本全红。
- 证据：`reports/ci/java-session-fallback-probe-20261225.json`（每条断言带证据行号与负样本逐条结果）。
- 设计与盲区全文：`docs/ops/java-session-fallback-experiment-20261225.md`。

**已证（源码事实层）：** monolith 为 `SessionCreationPolicy.STATELESS` + 仅 `Authorization: Bearer` 鉴权栈；`setAuthentication` 装配点不读 Cookie/会话；`src/main/java` 全量 655 个 `.java` 文件零 `getCookies()/JSESSIONID/getSession()/HttpSession` 命中；废弃 `AuthInterceptor` 是 `return true` 空壳且未注册；`/api/**` 为 `authenticated()`。负样本（故意写一份 ALWAYS + 读 Cookie 恢复认证的实现）**7/7 判红**，证明断言不是空转。

**未证（运行态）：** `jlmedaios-monolith/pom.xml` 的 `java.version=21`，本机只有 JDK17 —— 编不出、跑不了 MockMvc，`runtime.verdict = NOT_EXECUTED`，**没有一条「只带 Cookie → 401」的实测证据**。该字段在证据 JSON 里独立存在，不写进断言冒充通过。

**因此这两步在 JDK17 环境的判定口径（与 §1.3「不得写成通过的情形」同源）：**

| 步骤 | 现状 | 允许的写法 | 禁止的写法 |
| --- | --- | --- | --- |
| `java-monolith-it` | `status=blocked`、`exitCode=null` | 「环境受限：需 JDK21，本机 JDK17」 | 「通过」「跳过（skip）」「已验证」 |
| `monolith-mvn-test` | `status=blocked`、`exitCode=null` | 同上 | 同上 |

- `gate:all` 摘要里这两步的 `blocked` 是**环境项**，与代码红分开统计；`fail=0` 时才可写 PASS，且必须同时写 `blocked=2`。
- 想真正闭环：装 JDK21 后补三条 MockMvc 断言（只带 Cookie → 401/403；裸请求 → 401/403；合法 Bearer → 200），设计见实验文档 §6。三条齐了才允许把 `runtime.verdict` 从 `NOT_EXECUTED` 改成实测结论。
- 与 BFF 侧结论（`reports/ci/cookie-fallback-probe-20261223.json`）的关系：两边含义一致 —— 不存在「靠后端会话省事」的路线，前端页面必须显式带 Bearer；这正是第 8–11 批持续把 raw `fetch` 迁进 `@/api/client` 的前提。

---

## 2. Smart App Control 与 `plpgsql.dll`：现状更正 + 三条历史处置路径

### 2.0 现状更正（2026-12-27 实测）

**先说结论：本机不存在「SAC 把 `postgres.exe` / `pg_ctl.exe` 替换成 1 字节占位文件」这一问题。** 2026-12-27 实测：

| 项 | 实测值 |
| --- | --- |
| `C:\postgres\pgsql\bin\postgres.exe` | 8,687,616 字节；`postgres --version` → `PostgreSQL 16.15` |
| `C:\postgres\pgsql\bin\pg_ctl.exe` | 124,928 字节 |
| `C:\postgres\data2` | 存在；`pg_ctl status -D C:\postgres\data2` → `no server running` |
| 127.0.0.1:5433 | 起库前未监听 |

即：**`gate-3` 红的真实原因是实例没起**，按 §3.0 起库即清（当日最终 `gate:all` 摘要 `reports/gate-runs/gate-all-20261227-0644.json` 中 gate-3 与 pg-integration 均 PASS）。另一条实测是 `plpgsql.dll` 在实例刚重启后的**第一次**调用被应用控制策略拦了一次（58P01），同机复验即通、整批集成 6 pass —— 判定为一次性现象，处置口径见 §3.0 失败回退路径表最后一行。

> 下面 2.1–2.3 是 2026-12 早些时候按「SAC 拦截导致实例不可用」这一（后被实测推翻的）前提写的三条路径，**保留作历史记录，当前不需要执行**。若将来真的出现「DLL 被稳定拦截、重启也不恢复」，再回到本节按 A/B/C 评估；任何时候都不以「改应用控制策略」作为常规解封手段。

### 2.1 背景与被拦对象（历史假设）

| 项 | 内容 |
| --- | --- |
| 被拦文件 | `C:\postgres\pgsql\lib\plpgsql.dll`（本机 PG 16 发行版自带） |
| 依赖位置 | 同目录 `C:\postgres\pgsql\lib\` 与 `C:\postgres\pgsql\bin\` 的配套 DLL / 可执行文件 |
| 拦截表现 | （历史假设）5433 实例无法启动；SAC 在 DLL / 可执行文件加载层拦截未签名或无信誉的文件 |
| 现状 | **已被 2026-12-27 实测推翻**：二进制完好（8,687,616 / 124,928 字节）、PG 16.15 可执行、实例按 §3.0 起库正常；本节仅作历史记录 |
| 三条路径 | A：关闭 SAC（整体开关）；B：按文件允许（**结论：不可行**）；C：换受信任发行版重装实例 |

> 三条路径均需人工在本机核对；SAC 的 UI 位置、版本行为属系统级事实，仓库内无法核实。

### 2.1 路径 A：关闭 SAC（整体开关，不可逆口径见下）

**做什么：** 把 SAC 从开启（Enforce）切到关闭（Off），解除对未签名 / 未知信誉 DLL 的加载拦截。

**入口（UI，推荐个人开发机走这条）：**

1. 打开「设置」→「隐私和安全性」→「Windows 安全中心」→「应用和浏览器控制」→「Smart App Control 设置」；
2. 选择「关（Off）」，在 UAC 提示中确认。

**命令行方式（管理员 PowerShell；属企业策略口径，个人设备优先 UI）：**

```powershell
# 0 = Off；1 = On；2 = Evaluation
reg add HKLM\SYSTEM\CurrentControlSet\Control\CI\Policy /v VerifiedAndReputablePolicyState /t REG_DWORD /d 0 /f
# 让策略立即生效（按提示回车）
CiTool.exe -r
```

**代价与可逆性（必须显式标注）：**

- **不可逆（保守口径）**：按本机当前适用的保守判断，SAC 一旦在系统内关闭，无法再从系统内重新开启；如需恢复 SAC，须重装或重置 Windows。不同 Windows 版本行为可能不同，**动手前先在 Windows 安全中心确认本机版本是否允许回切**；若不允许，按不可逆处理。
- 安全面下降：关闭后未知程序 / DLL 不再被 SAC 拦截；Defender 与 SmartScreen 仍在，但不再有 SAC 这一道加载层防护。
- 仅放行执行环境，不代表该 PG 发行版变得「可信」；后续下载、安装可执行文件仍需自行甄别来源。

**对现有 5433 实例与数据的影响：**

- 不改数据目录、不动库内数据；SAC 是加载层开关，关闭后实例用原 `C:\postgres\data2` 即可按第 3 节启动。
- 旧实例未被删除、未被迁移；只要不主动删 `data2`，数据原样保留。

**回滚步骤：**

- 系统内无法把 SAC 重新打开；唯一恢复途径是重装 / 重置 Windows（代价见上）。
- 若不接受这一不可逆代价，不要走路径 A，改评估路径 C。

### 2.2 路径 B：把 `plpgsql.dll` 与其依赖加入允许

**结论：不可行。** SAC **不提供**按文件、按文件夹、按发行方或按哈希的允许清单入口；不存在「信任此 DLL」按钮，没有右键例外，也没有用户可写的排除目录。

**SAC 下实际可用的操作面（据实说明）：**

| 操作面 | 是否存在 | 说明 |
| --- | --- | --- |
| 单文件放行 / 单应用放行 | 不存在 | SAC 不能「只放行这一个 DLL、继续拦其它」 |
| 文件夹 / 路径排除 | 不存在 | 没有可配置的开发目录或 DLL 目录豁免 |
| 发行方 / 证书信任 | 不存在用户入口 | 唯一合规路径是让软件方用受信任 CA 证书重新签名（属发行版侧动作，本机做不到） |
| 企业策略下发 | 仅企业设备 | 可经 MDM / `CiTool` 下发策略，但那是**策略层整体关闭**，不是文件放行；本机为个人开发机，不适用 |

**禁止事项：**

- 不要编造注册表白名单路径、不要尝试把 `plpgsql.dll` 复制到其它目录规避（PG 的加载依赖关系会断，实例照样起不来）；
- 不要把路径 B 写成「可以加白名单」；它在 SAC 下没有可用操作面，等于维持现状（5433 仍起不来）。

**对现有 5433 实例与数据的影响：** 无操作面，无变更；数据目录与停机状态保持原样。

**回滚步骤：** 无变更可回滚。

### 2.3 路径 C：换受信任发行版重装实例（保留数据目录的策略与风险）

**做什么：** 用 EDB 官方 PostgreSQL 安装包（或另一套经签名、受信任的 PG 发行版）安装一套新实例；旧实例与旧数据目录先停、先冷备；新实例用新数据目录创建，再从备份恢复测试库 `jl_s10_it`。**院内主库 `jlmedaios` 零接触**：不连、不建表、不写 `audit.*`。

**策略与步骤概要：**

1. **停旧实例**（命令见 `3.4`），确认 5433 端口释放；不要在旧实例运行时复制数据目录。
2. **冷备旧数据目录**：备份 `C:\postgres\data2` 整个目录（文件级冷备）；或在旧实例可启动时用 `pg_dump` 单独导出测试库 `jl_s10_it`。
3. **获取受信任安装包**：从 EDB 官方渠道下载 PostgreSQL 16 安装包（版本与旧实例 16 对齐，避免 dump 跨大版本兼容问题）；核对安装包签名 / 官方来源。
4. **安装新实例**：安装向导或 `initdb` 创建**新的数据目录**（不要复用、不要覆盖旧 `data2`）；端口可复用 5433（旧实例已停）或另选端口并同步改连接串占位。
5. **恢复数据**：从冷备目录还原，或把 `pg_dump` 备份恢复进新实例的 `jl_s10_it`；核对 `plpgsql` 等扩展在新发行版中可用。
6. **起服务并预检**：按第 3 节启动、`pg_isready` 与 `select 1` 判就绪，再跑 `check-test-db.ts` 预检。

**代价：**

- 额外安装一套 PG；迁移期间 5433 不可用；需要重新配置扩展、编码、时区与端口；
- 版本 / 插件若与旧实例不一致，存在备份恢复失败的风险。

**可逆性：** 可逆。卸载新发行版、删除新数据目录后，旧 `data2` 冷备完整保留，可回切到旧实例；旧实例在整条路径中未被删改。

**对现有 5433 实例与数据的影响：**

- 旧实例保持停机不动；数据以冷备 / dump 形式保留；
- 风险面是「新实例版本或插件不齐导致恢复不完整」，恢复后必须按 `3.3` 判读用例计数，不得凭「装上了」判定成功。

**回滚步骤：**

1. 卸载新装的受信任发行版；删除其新建的数据目录；
2. 用旧 `data2` 冷备还原目录；
3. 按 `3.1` 重新启动旧实例并判就绪。

### 2.4 三路径并列对比

| 维度 | 路径 A：关闭 SAC | 路径 B：按文件允许 | 路径 C：换受信任发行版 |
| --- | --- | --- | --- |
| 解决拦截面 | 整体关闭加载层防护 | 无可用操作面 | 用已签名可信发行版绕开被拦 DLL |
| 代价 | 安全面下降；未知程序不再被 SAC 拦 | 等于维持现状 | 额外装一套 PG；迁移期不可用；版本/插件对齐工作量 |
| 可逆性 | **不可逆（保守口径）**；恢复须重装/重置系统（先确认本机版本是否允许回切） | 不适用（无变更） | 可逆：卸载新版 + 删除新目录 + 冷备回切 |
| 对 5433 实例与数据 | 不改数据目录；原 `data2` 直接可用 | 无影响 | 旧实例停机不动；数据以冷备/dump 保留；恢复后需复核 |
| 回滚动作 | 系统内无法回滚；只能重装/重置 | 无 | 卸载新发行版 → 删新目录 → 还原冷备 → 重启旧实例 |
| 适用前提 | 接受不可逆与安全下降 | 不适用 | 有官方可信安装包、能对齐 PG 16 版本与插件 |

---

## 3. PG 启动与三批集成复跑

### 3.0 测试库自举（每批开工前的第一件事，2026-12-25 定稿）

`gate-3`（测试库预检）与 `pg-integration`（anchor-b 集成批次）都跑在真实 `jl_s10_it` 上。
`pg-integration` 自 2026-12-25 起是**必跑步骤**（不再是 `blocked:env`），因此**实例没起 = 门禁真红**，
不是"环境原因可豁免"。所以每批开工先自举，四步：

```powershell
# ① 起实例（手工进程；非 Windows 服务，机器重启即失效，不开机自启）
& 'C:\postgres\pgsql\bin\pg_ctl.exe' -D 'C:\postgres\data2' -l 'C:\postgres\data2\startup.log' start -w

# ② 探活（必须带 -U，否则会回落 OS 用户 lenovo 并留下 角色不存在 的假就绪）
& 'C:\postgres\pgsql\bin\pg_isready.exe' -h 127.0.0.1 -p 5433 -U postgres -d jl_s10_it

# ③ 预检（对象齐备 + 迁移文件一致）
$env:TEST_DATABASE_URL='postgres://postgres@127.0.0.1:5433/jl_s10_it'; $env:PGSSLMODE='disable'
bun run scripts/ci/check-test-db.ts

# ④ 收工不放：它不是服务，别指望下次还在；下一批重复 ①
& 'C:\postgres\pgsql\bin\pg_ctl.exe' -D 'C:\postgres\data2' status
```

**事实基线（本轮实测，供下批复用）**：

| 项 | 值 |
| --- | --- |
| `postgres.exe` | 8,687,616 字节；`--version` = `PostgreSQL 16.15, compiled by Visual C++ build 1944, 64-bit` |
| `pg_ctl.exe` | 124,928 字节 |
| 数据目录 | `C:\postgres\data2`（`PG_VERSION`=16、`port = 5433`、`listen_addresses='localhost'`） |
| 监听 | `::1:5433` 与 `127.0.0.1:5433`（手工进程，实测 PID 37060） |
| 库 | `jl_s10_it`、`jlmedaios`、`postgres` 均存在，`jl_s10_it` 可用 |

**纪律**：

1. 连不上库 → `gate-3` / `pg-integration` **如实记红**，并在简报写明"实例未起"；**不许**回退成
   `blocked:env` 豁免（这条豁免已被 2026-12-25 的纠偏删除，见 §2 末尾）。
2. **不注册 Windows 服务**、不改 SAC、不改系统启动项——手工 `pg_ctl start` 即可，重启后重新自举。
3. 曾经有一版 runbook 把"二进制被 Smart App Control 换成 1 字节"当成事实，那是探针查错路径
   （把不存在的 `C:\postgres\pgsql\data` 当数据目录）导致的误判，已在 §2 末尾更正并留痕。

**失败回退路径（2026-12-27 实测补，三种真实故障各一条处置）**：

| 现象 | 真实原因 | 处置 |
| --- | --- | --- |
| 端口 5433 在听，但 `pg_isready` 回 `rejecting connections`、`check-test-db` 报「数据库系统正在启动」 | `-l` 把日志写到了**数据目录内** `logs\pg.log`，与 `logging_collector`（`log_directory=logs`、`log_filename=pg.log`）争用同一文件，子进程报「无法打开文件 ./logs/pg.log：权限冲突」并反复重试，实例长停在启动态 | `pg_ctl stop -m fast -w` 后改用数据目录**外**的独立日志重启（如 `-l C:\postgres\pg-YYYYMMDD.log`），等 `accepting connections` 再跑预检 |
| 启动后短时间拒绝连接、日志出现 `redo` / `invalid record length` | 上次是**非正常关闭**（掉电、进程被杀），实例在做崩溃恢复 | 等恢复完成（`pg_isready` 回 `accepting connections`）再跑 `check-test-db` 与门禁；**不要**在恢复期间判红，也不要手工删 `postmaster.pid` |
| `pg_isready.exe` 启动即被拦（`应用程序控制策略已阻止此文件`） | 当时该二进制被应用控制策略拦（一次性，非"文件被替换成 1 字节"） | 先 `Test-NetConnection 127.0.0.1 -Port 5433` + `bun run scripts/ci/check-test-db.ts` 作为等价就绪判据；2026-12-27 复测该二进制已可正常执行并返回 `accepting connections`，结论以复测为准 |
| 实例已起、`gate-3` 通过，但 `pg-integration` 报 `PostgresError: 无法加载库 "C:/postgres/pgsql/lib/plpgsql.dll": An Application Control policy has blocked this file`（SQLSTATE 58P01） | **plpgsql 动态库首载被应用控制策略拦了一次**（实测发生于实例刚重启后的第一次 plpgsql 调用；同机复测下面这条语句成功、`run-integration-tests --batch=anchor-b` 6 pass exit=0） | 判定为**偶发**：用 `psql.exe -h 127.0.0.1 -p 5433 -U postgres -d jl_s10_it -c "DO \$\$ BEGIN RAISE NOTICE 'plpgsql ok'; END \$\$;"` 复验 plpgsql 可加载，再复跑该批次；连着两次都被拦才记环境红并上报。**不改应用控制策略、不注册服务、不改断言**；台账里必须同时留"红的那次"与"复跑通过"两条证据，不许只留绿 |

判定顺序固定为：`pg_ctl status` → 端口监听 → `pg_isready`（可执行时）→ `check-test-db.ts`。
前三项任一不过就**不要**去跑 `gate:all`；若三步都过而门禁仍红，那是真红，按纪律 1 记红并上报，
**不注册服务、不改 SAC/应用控制策略、不改门禁断言**。

### 3.1 做什么：启动 5433 实例

**数据目录如何确定：**

- 现网实例数据目录为 `C:\postgres\data2`（`PG_VERSION` = 16，本机只读核实）；与既有 `docs/ops/health-profile-runbook.md` 的前置检查口径一致。
- 启动前先读版本号确认目录有效：

```powershell
Get-Content -LiteralPath 'C:\postgres\data2\PG_VERSION'
```

- 若该目录不存在或版本不符，先核对安装位置与备份，**不要**对旧目录直接 `initdb` 覆盖。

**启动命令（cwd 不限；`-D` 给绝对路径；本手册未执行）：**

```powershell
& 'C:\postgres\pgsql\bin\pg_ctl.exe' -D 'C:\postgres\data2' -l 'C:\postgres\data2\startup.log' start -w
```

- `-w`：等待启动完成再返回；日志写入 `C:\postgres\data2\startup.log`。
- 状态权威判据是 `pg_ctl status`，不看残留的 `postmaster.pid` 文件。

**怎么算成功（两道判据，缺一不可）：**

1. 就绪探测：必须回 `accepting connections`：

```powershell
& 'C:\postgres\pgsql\bin\pg_isready.exe' -h 127.0.0.1 -p 5433 -U postgres -d jlmedaios
```

> **`-U` 必给（r71 取证）**：不带 `-U` 的 `pg_isready` 会让 libpq 回落 OS 用户名（本机 `lenovo`），
> PG 侧留下一条 `致命错误: 角色 "lenovo" 不存在`，而命令**仍然**回 `accepting connections` 且 exit 0。
> 也就是说该输出只证明「TCP 通」，不证明「身份可用」——判就绪必须带上账号与库名。

2. 连通性探测：必须输出 `1`：

```powershell
& 'C:\postgres\pgsql\bin\psql.exe' -U postgres -d '<本地回环连接串>' -A -t -c 'select 1'
```

- 当前 5433 为停机态（connection refused）；在两道判据通过之前，任何集成用例的失败都先记为「环境未就绪」，不得记为代码红。
- 若 `pg_ctl status` 报 `no server running` 而 pid 文件残留，以 `pg_ctl status` 为准清理后再启动。

### 3.2 做什么：三批集成复跑（真实入口）

**统一入口（来源：`scripts/ci/run-integration-tests.ts`；`package.json` 的 `test:integration` 脚本）：**

- 命令形态：`bun run scripts/ci/run-integration-tests.ts --batch=<批次名>`；
- cwd = 仓库根 `D:\jianlan-repos\JLAIharnessos`；
- 环境变量：`TEST_DATABASE_URL=<本地回环连接串>`（测试库 `jl_s10_it`）、`PGSSLMODE=disable`；入口会把同一连接串同时注入子进程的 `DATABASE_URL` 与 `TEST_DATABASE_URL`。

**批次清单（来源：`scripts/ci/integrationBatches.ts`）：**

| 批次名 | 标题 | 独占标记 | 测试文件数 | 并发纪律 |
| --- | --- | --- | --- | --- |
| `anchor-a` | 证据缺口指标/队列/提醒（非破坏性） | 非独占 | 8 | 可与其它非独占批次并行 |
| `anchor-b` | S13 全链路验收（全局 TRUNCATE） | **独占** | 1 | 必须单独运行，禁止与任何批次并发 |
| `profile-a`（任务口径中的 `profile`） | S24 健康画像域只读数据源与权限面（`jl_s10_it`，独占） | **独占** | 1 | 必须单独运行，禁止与任何批次并发 |

**复跑命令（PowerShell 7；三批各一条，串行执行；本手册未执行）：**

```powershell
# 会话级环境变量（当前窗口生效）
$env:TEST_DATABASE_URL = '<本地回环连接串>'
$env:PGSSLMODE = 'disable'

# 批次 1：anchor-a（非独占）
& 'C:\Users\lenovo\.bun\bin\bun.exe' run scripts/ci/run-integration-tests.ts --batch=anchor-a

# 批次 2：anchor-b（独占：全局 TRUNCATE，单独跑）
& 'C:\Users\lenovo\.bun\bin\bun.exe' run scripts/ci/run-integration-tests.ts --batch=anchor-b

# 批次 3：profile-a（独占：全局 TRUNCATE，单独跑）
& 'C:\Users\lenovo\.bun\bin\bun.exe' run scripts/ci/run-integration-tests.ts --batch=profile-a
```

**预检与守卫红线：**

- 入口在启动 `bun test` 前先跑测试库预检（对象齐备 + 迁移文件一致，实现见 `scripts/ci/check-test-db.ts` 的 `collectTestDbPreflight`）；预检不过不启动用例。也可单独先跑预检：

```powershell
$env:TEST_DATABASE_URL = '<本地回环连接串>'
& 'C:\Users\lenovo\.bun\bin\bun.exe' run scripts/ci/check-test-db.ts
```

- 守卫（`tests/integration/_guard.ts`）fail-closed：连接串缺失、与仓库 `.env` 同值（被静默接管）、指向院内主库 `jlmedaios`、库名不像测试库，一律非零退出；**主库零读写、不建表、不写 `audit.*`**。
- 独占纪律：`anchor-b`、`profile-a` 含全局 TRUNCATE，必须单独运行；`anchor-a` 非独占。不得为了省时间把独占批次拼到同一并发窗口。
- 批次名必须用注册表清单里的名字；未知批次名入口直接非零退出，不静默回落到全量。

### 3.3 结果判读：pass / fail 计数与「一红不许写成通过」

**怎么读每批结果：**

| 看什么 | 通过判据 | 不通过 / 阻塞判据 |
| --- | --- | --- |
| 进程退出码 | exit 0 | exit ≠ 0 即该批未通过 |
| 用例汇总行 | `Tests run: N, Failures: 0, Errors: 0`（Skipped 可如实记录） | `Failures > 0` 或 `Errors > 0` |
| 预检行 | `✓ 必需对象齐备`、`✓ 迁移文件一致`、`✓ 预检通过` | 缺对象 / 迁移漂移 / 连库失败 → 中止，不启动用例 |

**三批合计口径：**

1. 逐批记录 pass / fail 计数（用例总数、Failures、Errors、Skipped、exit code）；三批全部 exit 0 且无 Failure / Error，才算集成复跑通过。
2. **任何一红都不许写成通过**：一批存在 Failure / Error，整体结论即非 PASS；不得放宽断言、不得删用例、不得把环境错误包装成「基本通过」。
3. 环境阻塞如实标注：库未就绪、SAC 拦截、预检未过导致的未跑，记「未跑 / 环境阻塞」，`exitCode=null` 口径，**不计通过**；解封前 `java-monolith-it`、`monolith-mvn-test`、`pg-integration` 在 `gate:all` 摘要里保持 `status=blocked`。
4. 摘要计数口径（来源：`scripts/ci/gateSummary.ts`）：`totals.pass / fail / blocked / skipped`；整体 `ok=true` 要求 `failed` 为空且无被阻塞的门禁；`blocked` 既不是 pass，也不许被掩盖成绿。

### 3.4 收尾与回滚：跑完是否停库、如何停

**做什么：** 复跑结束后按场景决定留库运行或停库；夜间 / 结束后建议停库，次日复跑再按 `3.1` 起。

**停库命令（cwd 不限；本手册未执行）：**

```powershell
& 'C:\postgres\pgsql\bin\pg_ctl.exe' -D 'C:\postgres\data2' stop -w
```

**怎么算停干净：**

```powershell
& 'C:\postgres\pgsql\bin\pg_isready.exe' -h 127.0.0.1 -p 5433 -U postgres -d jlmedaios
```

- 不再回 `accepting connections`；`pg_ctl status` 报 `no server running`。
- 同 §3 的口径：探针必须带 `-U`；不带 `-U` 时 libpq 会用 OS 用户名连库，PG 侧留一条
  `致命错误: 角色 "lenovo" 不存在`，反而干扰"停干净"的判断。

**回滚口径：**

- 测试库夹具由各批次 TRUNCATE / 重建；不回写主库；若需把测试库恢复到复跑前状态，用 `3.1` 之前做好的冷备 / `pg_dump` 备份。
- 本块不涉及删库、不涉及删数据目录；旧实例数据在 `data2` 原样保留。

---

## 4. 门禁口径附录（写简报 / 摘要时必须照此，不得写错）

| 门禁环节 | cwd | 命令 | 工具链 |
| --- | --- | --- | --- |
| 根 tsc | 仓库根 `D:\jianlan-repos\JLAIharnessos` | `node node_modules/typescript/bin/tsc --noEmit` | Node `C:\Program Files\nodejs\node.exe` |
| web tsc | `D:\jianlan-repos\JLAIharnessos\web` | `node ../node_modules/typescript/bin/tsc --noEmit` | 同上 |
| Java 编译 | `D:\jianlan-repos\JLAIharnessos\services-java` | `"C:\Users\lenovo\Tools\apache-maven-3.9.9\bin\mvn.cmd" -B compile -DskipTests` | JDK17（`JAVA_HOME_17`） |
| Python 单测 | `D:\jianlan-repos\JLAIharnessos\services-python` | `.venv\Scripts\python.exe -m pytest tests/ -q` | 仓库内 `.venv` |
| 全量编排 | 仓库根 | `bun run gate:all -- --report=<简报路径>`（等价 `bun run scripts/ci/gateAll.ts`） | Bun `C:\Users\lenovo\.bun\bin\bun.exe` |

- **步数口径（r76 / S57-C1 起，禁止再写死数字）**：计划步数、入表步数、门禁条数、计划内阻塞四个数**只在摘要区块的「步数口径」行出现**，由 `scripts/ci/gateAll.ts` 从 `GATE_PIPELINE_STEPS` 一处派生、`scripts/ci/gateSummary.ts` 渲染，并由 `validateGateSummary` 校验恒等式（计划 − 自指 = 入表）。历史记录里的「31→32」「32→33」是当轮的变更声明，不再作为当前口径；**任何文档、简报正文、聊天回报都不许手写 N 步**（简报正文由 `scripts/ci/gateSummaryReportCheck.ts` 的 `REPORT_STEP_COUNT_HARDCODED` 机检兜底）。
- **基线变动（r72 / S53-C3，显式声明）**：`GATE_STEPS` 14 → **15**、`GATE_PIPELINE_STEPS` 31 → **32**。新增第 15 条「PG 客户端身份前置断言」（`bun run scripts/ci/pgClientTarget.ts --gate`）：扫 `.github/workflows` / `deploy` / `scripts` / `docs` / `tests` 五处，任一 `psql` / `pg_isready` 类命令缺 `-U`（或连接串无 userinfo）即失败；自带防伪绿（扫面根缺失、扫面文件数 < 2500 即红），并有常驻反证（植入一条缺 `-U` 命令必红）。
- 其中三批因环境阻塞标 `blocked:env`，解封前不得记通过：
  - `java-monolith-it`：本机无 JDK21（monolith 集成批次要求 JDK21 运行时）；
  - `monolith-mvn-test`：同上，无 JDK21；
  - ~~`pg-integration`：SAC 拦 `C:/postgres/pgsql/lib/plpgsql.dll`，本机不可解；最多一次取证复跑，不盲跑。~~
    **2026-12-25 纠偏（该条已作废）**：实测 `postgres.exe` 8,687,616 字节、`pg_ctl.exe` 124,928 字节、`postgres.exe --version`=PostgreSQL 16.15（Visual C++ 1944, 64-bit）；数据目录是 `C:\postgres\data2`（`PG_VERSION`=16，`port = 5433`，`listen_addresses='localhost'`），实例在 `::1:5433` / `127.0.0.1:5433` 监听。`bun run scripts/ci/check-test-db.ts`（`TEST_DATABASE_URL=postgres://postgres@127.0.0.1:5433/jl_s10_it`、`PGSSLMODE=disable`）预检通过，`run-integration-tests.ts --batch=anchor-b` 实跑通过。原「1 字节占位 / 数据目录不存在」是探针查错路径导致的误判。`pg-integration` 已改为**必跑步骤**（`kind=toolchain`），不再计入 `blocked:env`。
- 编排纪律：任一红即 fail-fast（`--keep-going` 仅调试用，该次运行不得当验收证据）；阻塞步骤在摘要里 `status=blocked`、`exitCode=null`；简报里的门禁数字只许来自摘要区块，禁止手抄。
- **全类计数反手抄（r77 / S58-C3 起）**：简报正文里**任何带单位的数字**都要能回溯到事实集，找不到即红。
  - 机检码：`REPORT_COUNT_UNTRACEABLE`（耗时/文件数/用例数/条数·次数）、`REPORT_TIME_UNTRACEABLE`（`HH:MMZ` / `HH:MM CST`）；步数仍由 `REPORT_STEP_COUNT_HARDCODED` 单独管。
  - 事实集 = 摘要 JSON + 默认外部来源（`reports/audit/chain-baseline.json`、`reports/audit/chain-baseline-guard.json`、最新 `reports/gate-runs/audit-watch-*.json`）+ 显式 `--facts=<a,b>`／环境变量 `GATE_REPORT_FACTS`。
  - 派生规则：`durationMs` 自动派生「秒(1/2 位小数、取整)」「分钟(1 位小数)」，所以 `529.3s` 这类合法；`generatedAt` 自动进「UTC `HH:MM`」与「CST `HH:MM`（+8h）」两个池，所以 `04:49Z` 可回溯。
  - 时刻的第二种合法来源：简报**自声明**一行 ``定稿时间：`<ISO>` ``（只声明一次）；正文里的 `HH:MM CST` 必须等于它或等于摘要 `generatedAt` 换算值。
  - 反向保护：超过 50 项的数组（如基线 `breakSeqs`）**不进**事实集，避免"判定池被泡软"导致什么都通过；
  - 正向对照：正确引用（值取自上述来源）一律 PASS，不罚；要引用外部读数（如 pytest 用例数），把它写进一份证据 JSON 用 `--facts` 传进来，**不许凭空写数**。

## 5. 命令来源与人工核对边界

### 5.1 已从仓库 / 本机只读核实的真实入口

| 命令 / 事实 | 来源文件路径 |
| --- | --- |
| 三批阻塞步骤 id、cwd、命令、env、阻塞原因；`JAVA_HOME_17` 常量；`MVN` 路径 | `scripts/ci/ciWorkflowPolicy.ts` |
| 批次名、文件清单、独占标记；`--batch=` 解析 | `scripts/ci/integrationBatches.ts` |
| 集成统一入口、预检调用、子进程环境注入；`--list-batches` | `scripts/ci/run-integration-tests.ts` |
| 测试库预检 CLI（对象存在性 + 迁移文件一致） | `scripts/ci/check-test-db.ts` |
| 测试库 fail-closed 守卫（主库拒绝、命名校验、`.env` 接管识别） | `tests/integration/_guard.ts` |
| 聚合工程 Java 17 版本口径 | `services-java/pom.xml` |
| 单体模块 Java 21 版本口径（source/target=21，Spring Boot 3.5.3） | `services-java/jlmedaios-monolith/pom.xml` |
| CI 作业 `java-monolith-it` 的 JDK21 校验与 `test-compile` → `test` 顺序 | `.github/workflows/ci.yml` |
| `gate:all` / `test:integration` 脚本名 | `package.json` |
| 编排器 Bun 目录、摘要 totals 字段、blocked 语义 | `scripts/ci/gateAll.ts`、`scripts/ci/gateSummary.ts` |
| PG 二进制、`plpgsql.dll`、`data2` / `PG_VERSION`=16 | 本机只读核实（`C:\postgres\pgsql\bin`、`C:\postgres\pgsql\lib`、`C:\postgres\data2`） |

### 5.2 无法在仓库核实、只能给系统级步骤并要求人工核对的项

| 项 | 说明 |
| --- | --- |
| winget 包 id `Microsoft.OpenJDK.21` 与安装后目录后缀 | 包 id 经 Microsoft 官方文档核对；落地目录的版本补丁后缀以本机安装后实际为准 |
| SAC 入口位置、On/Off/Evaluation 行为、不可逆口径 | 属 Windows 系统事实；动手前在 Windows 安全中心核对本机版本与是否允许回切 |
| SAC 企业策略命令（`reg add` / `CiTool.exe`） | 企业设备口径；个人开发机优先走 UI，命令行方式需管理员复核 |
| EDB 官方安装包来源、版本与签名核对 | 需人工从官方渠道获取并核对；版本对齐 PG 16 |
| Windows 版本是否允许 SAC 重新开启 | 不同版本行为不同，按本机实际情况确认；不允许时按不可逆处理 |
| 本机 PG 实例的端口、数据目录与既有备份位置 | 已只读核实 `5433` / `data2`；若历史上另有实例或备份，需人工核对后再操作 |

## 6. 客户端身份：`致命错误: 角色 "lenovo" 不存在` 的机制与处置（r71 / S52-C1）

### 6.1 现象与口径

`C:\postgres\data2` 下 7 个 startup 日志各出现同一行 `致命错误:  角色 "lenovo" 不存在`（`lenovo` = 本机 OS 用户名），跨会话一直复现：`startup-r57.log 12-14 12:00:31`、`r58 14:02:01`、`r59 15:47:06`、`r60 16:38:04`、`r61b` 四条（`12-15 12:08:31 / 14:02:12 / 16:16:27 / 17:51:11`）、`startup-r70.log 12-16 04:17:20.491`、`startup-r70b.log 04:21:43.470` 与 `05:11:27.542`。

**口径**：这不是写库路径的报错，而是 **libpq 客户端未给身份（`-U` / 连接串无 userinfo）时回落 OS 用户名**的签名。它属于"探测/一次性客户端"这一类，与 `pool.ts` 早年 `PGDATABASE ?? 'jlmedaios'` 猜库名是同一类病：靠默认值补全缺失配置。

### 6.2 机制（同日志逐条 diff 的可复现实验）

| 探针写法 | 结果 | 结论 |
| --- | --- | --- |
| `pg_isready.exe -h 127.0.0.1 -p 5433 -U postgres -d jlmedaios` | 新增 0 行，回 `accepting connections` | 带身份：干净 |
| 同一个就绪探针，**只是省略了 `-U`**（其余连接参数照给） | 新增 1 行同文 FATAL（实测 `05:23:30.063 [55028]`，命令 05:23:29.404，偏移 0.6s） | 缺身份即造一行；**但退出码 0、仍回 `accepting connections`** |
| 同一个 `psql` 连通性探针，**只是省略了 `-U`**（连接参数与查询照给） | 各新增 1 行同文 FATAL（实测 `05:13:48.335`、`05:13:50.689`） | 同上 |
| `psql.exe -d 'postgres://postgres@127.0.0.1:5433/jlmedaios'` 复跑两次 | 新增 0 行 | 连接串带 userinfo 即可 |

由此得到两条纪律：**① 就绪/连通性探针必须带 `-U <账号>` 与 `-d <库>`；② `accepting connections` 只证明 TCP 通，不证明身份可用**。`hba` 为 `127.0.0.1/32 trust`，所以报的是"角色不存在"而不是口令错；本机进程级/用户级/机器级均无 `PG*` 环境变量、无 `.pgpass` / `pg_service.conf`，故裸 `psql` 会打 5432 而不是 5433 —— 说明该客户端显式指定了 5433，身份却留给默认值。

### 6.3 崩溃恢复窗口是否受影响（只读判断）

- 两次崩溃恢复都在对应 FATAL 之前结束：r70 redo 完成于 `04:14:55`（首条 FATAL `04:17:20`，距用户 `pg_ctl start` 04:14:13 约 187s）；r70b redo 完成于 `04:19:11`（同会话 FATAL `04:21:43`，距 postmaster 37308 起始 04:18:35 约 152s）。恢复过程只读 WAL，不依赖客户端连接。
- 失败认证发生在后端进程建立之后、**执行任何查询之前**即退出，不可能产生写入；该连接也进不到业务 SQL 路径。
- 旁证：`jlmedaios.audit.events` 全程 `max_seq=3703 / count=3703`，12-16 当日新增 0 行（自 12-15 23:21 起零增长）。
- 结论：**恢复窗口未被该 FATAL 影响；该行是身份回落的信号，不是数据风险。**

### 6.4 代码不变式：缺 user 即 fail-closed

| 位置 | 行为 |
| --- | --- |
| `scripts/ci/pgClientTarget.ts`（新） | `parseConnTarget` 解析 URI / keyword 两种形态且**不保留口令**；`resolveExplicitUser` 认 显式 `--user` → 连接串 userinfo → 非空 `PGUSER`；三者皆无抛 `PgClientTargetError`（判定码闭集 3 个、`missing=['user']`、文案点名字段且**不回显整串凭据**） |
| `scripts/ci/auditWatchdog.ts` | `readMaxSeq` 前置身份守卫：DSN 缺 user 直接返回 `WATCH_UNAVAILABLE`，detail 写明"看门狗目标缺少 user"，把**配置缺失**与**环境故障**分开 |
| `scripts/ci/ddl-drift-probe.ts` | `parseArgs` 不再回落 `'postgres'`：缺 user 即 `exit 2` 并点名字段，参数阶段退出**不建立任何连接** |
| `scripts/ci/auditWriteScan.ts` | 文档/脚本里"像命令的行"扫面：缺 `-U` 的客户端命令即判违规（`sudo -u <账号>` 视为显式身份） |

用例：`tests/unit/pgClientTarget.test.ts`（21 例：解析/口令不落返回值/三分支/命令守卫/文档扫面/仓库零违规 + 临时目录植入反证）、`tests/unit/pgClientTargetWiring.test.ts`（5 例：看门狗缺 user 判 `WATCH_UNAVAILABLE`、ddl CLI exit 2 且 stderr 无"取数失败"字样，各配一条"给账号就照旧工作"的正向对照）。

机检命令（人工/巡检取证用）：

```powershell
& bun run scripts/ci/pgClientTarget.ts --root=docs:docs --root=scripts:scripts --root=deploy:deploy --root=tests:tests
```

### 6.5 未确认项（如实登记，不编造归属）

`05:11:27.542` 那条在可读记录里找不到对应命令（本轮直到 05:13 才跑首个不带 `-U` 的探针），登记为"一次性 libpq 默认身份探测，归属未确认"；不推测主人。
---

## 7. Python venv 基础解释器被清理（r76 / S57-C2）

### 7.1 现象与口径（这是**环境坏了**，不是代码坏了）

r75 门禁里 `pytest` 出现过一次 `exit=103`，当时的形态是：

```
python.exe: did not find executable at '...\sandbox_runtime\bases\fa694f517e5995233c80a9a8db5212c2\python\python.exe'
```

根因：`services-python/.venv/pyvenv.cfg` 的 `home` / `executable` / `command` 三项都指向一个**已被清理的 sandbox 基础目录**
（`bases/fa694f51…`）。venv 的 `python.exe` 本身还在，但它要去找的基础解释器没了 —— 所以 pytest 一行都没跑起来。

**口径（必须照此记）：**

| 形态 | 正确标注 | 不许写成 |
| --- | --- | --- |
| 基础解释器目录被清理（上式） | `blocked:env`（`pyPytestStep.ts` exit 3，编排器 `status=blocked / blockedReason=env`） | `fail` / `tests failed` / 「代码有问题」 |
| 解释器在但 `-m` 探测失败 | `blocked:env`（`PY_INTERPRETER_UNUSABLE`） | 同上 |
| `.venv` 根本没建 | `blocked:env`（`PY_VENV_MISSING`） | 同上 |
| `pyvenv.cfg` 无 `home` 行 | `blocked:env`（`PY_CFG_MALFORMED`） | 同上 |
| 预检通过后 pytest 真失败 | `fail`（退出码原样透传，可能是 1/2，也可能是 5 = 无用例） | 不许被预检吞成 blocked |

实现：`scripts/ci/pyPytestStep.ts`（预检 + 真跑两段，`judgePyEnv` / `parseVenvHome` 为纯函数，可单测）；
策略接线：`scripts/ci/ciWorkflowPolicy.ts` 的 `pytest` 步 `run='bun run scripts/ci/pyPytestStep.ts'`、`blockedExitCodes:[3]`。
**不允许伪造 exit 码**：预检不通过时脚本自己 `exit 3`，绝不返回 `0`，也绝不把 pytest 的失败改写成 3。

### 7.2 自愈步骤（**只许用本机已有 base，禁止联网拉包**）

1. 看现在的指向：

```powershell
Get-Content -LiteralPath 'D:\jianlan-repos\JLAIharnessos\services-python\.venv\pyvenv.cfg'
```

2. 在本机 sandbox 运行时目录里找一个**仍存在**的 base（判据是目录里有 `python.exe`，且版本与 `services-python/pyproject.toml` 要求相容）：

```powershell
Get-ChildItem -LiteralPath 'C:\Users\lenovo\AppData\Local\DoubaoWork\User Data\sandbox_runtime\bases' -Directory |
  ForEach-Object { $p = Join-Path $_.FullName 'python\python.exe'; if (Test-Path -LiteralPath $p) { "$($_.Name) -> $p" } }
```

3. 备份原 cfg（逐字节），再改三处指向（`home` / `executable` / `command`）到第 2 步选中的 base：

```powershell
$cfg = 'D:\jianlan-repos\JLAIharnessos\services-python\.venv\pyvenv.cfg'
Copy-Item -LiteralPath $cfg -Destination "$env:TEMP\_pyvenv-backup.cfg" -Force
(Get-FileHash -LiteralPath $cfg -Algorithm SHA256).Hash   # 记录改前 sha，便于逐字节还原
```

4. 判据（三道，缺一不可）：

```powershell
& 'C:\Users\lenovo\.bun\bin\bun.exe' run scripts/ci/pyPytestStep.ts --precheck      # 必须 exit 0，打印"预检通过"
& 'D:\jianlan-repos\JLAIharnessos\services-python\.venv\Scripts\python.exe' -V       # 必须打印 3.13.x
& 'D:\jianlan-repos\JLAIharnessos\services-python\.venv\Scripts\python.exe' -m pytest 'D:\jianlan-repos\JLAIharnessos\services-python\tests' -q
```

- 三条都过才算解封；只要预检回 exit 3，就仍是 `blocked:env`，**不许**把「预检通过」当成「测试通过」。
- `pyvenv.cfg` 是 gitignored 文件，不进提交；改动属本机环境修复，不构成仓库变更。

### 7.3 风险：这个 base 被清理 → 立刻再红

sandbox 运行时目录是**会被回收的**：`bases/<hash>/` 一旦被清理，venv 立刻退回到 7.1 的形态，pytest 再次 `blocked:env`。
所以：

- 每次门禁前 `pyPytestStep` 都会先做一次预检（`--precheck` 同款判定），**不会**把「起不来」误记成测试失败；
- 长期解药（未做，待拍板）：把 `services-python/.venv` 重建到一个**不随 sandbox 回收**的本机解释器（如 `C:\Python314` 或 JDK 侧同口径的固定安装目录）下，或在 CI 侧用 setup-python（CI 现在就是 `cd services-python && pytest tests/ -v`，本来不依赖这个 sandbox base）；
- **禁止**用联网 `pip install` / `python -m venv` 拉包来"修"这个 venv —— 本轮红线是零真实出网。

### 7.4 反证记录（r76 实测，不是推测）

| 步骤 | 动作 | 期望 | 实测 |
| --- | --- | --- | --- |
| 1 | 备份 `pyvenv.cfg`，记录改前 sha256 | — | `1231A92782150FC37AF4ACDFCE26782D9FAA31D6DF945881EDE2FAFDCC20BB15` |
| 2 | 把 `home` 改成不存在的 `C:\__r76_does_not_exist__\python` | — | 已改（`executable`/`command` 未动） |
| 3 | `bun run scripts/ci/pyPytestStep.ts --precheck` | exit **3** + `PY_BASE_CLEANED` | exit=3，打印「基础解释器目录已被清理（r75 事故同型），不是代码问题」 |
| 4 | `bun run gate:all -- --only=typecheck-root,gate-13,lint-baseline,unit-full,pytest,report-sync` | pytest 步 `status=blocked`、`blocked=env`、`exitCode=null`，整体不因此判红 | **实测**：`pytest status=blocked exit=null blocked=env`，reason 里留痕 `观测到 exit=3`；摘要 `ok=true pass=4 fail=0 blocked=1`（pytest 未计入 pass）；末行 `未跑（blocked:env/context）：pytest`；exit=0 |
| 5 | 逐字节还原 `pyvenv.cfg`，核对 sha256 | 回到改前 sha | **实测**：`1231A927…20BB15` → 还原后同值；随后 `--precheck` exit 0、`pyPytestStep` 真跑 `46 passed`、exit 0 |

> 反证过程中的两个**真实缺陷**（都是判据/接线错，不是被测代码错），已当轮修掉：
> ① `judgeFullRecount` 曾拿 `auditLogs.headHash`（`audit.audit_logs` 的链头）去比登记，当场误红 —— 改为单独只读取 `audit.events` 的链头；
> ② 编排器把 blocked 步的「观测退出码」原样写进 `exitCode`，被摘要自校验 `SUMMARY_EXIT_INVALID` 判成「假装跑过」，
> 把一次**正确的** blocked:env 打成红 —— 改为 `exitCode=null`，观测码只进 `blockedReason`。

## 8. 库清单台账 vs 白名单语义（r78 / S59-C3）

### 8.1 两个概念，不许混用

| 概念 | 出处 | 含义 | 能推出"库存在"吗 |
| --- | --- | --- | --- |
| **允许命名集** | `scripts/ci/envIsolation.ts` 的 `ALLOWED_TEST_DATABASES` | 判定"连的不是院内主库"用的**名字策略**（`jl_s10_it` / `jl_s10_it_shadow` / `jl_test`） | **不能**。名字合规则不代表库已建 |
| **预留名 + 创建入口** | `scripts/audit/db-inventory.ts` 的 `RESERVED_DATABASES` | 当前本机不存在的库名，以及"谁在什么条件下建它" | 不能，但**必须写明入口** |

### 8.2 台账（按机检实测，不按记忆）

- 本机 `pg_database` 实测只应出现：`jlmedaios`（院内主库，零写入）、`jl_s10_it`（白名单测试库）+ 内部库 `postgres` / `template0/1`；
- `jl_s10_it_shadow`、`jl_test`：**当前不存在**，属预留名 —— 创建入口：`psql -d postgres://postgres@127.0.0.1:5433/postgres -c 'CREATE DATABASE <name>'`（不入 `deploy/postgres/init/`，用完 `DROP DATABASE`）；
- `jl_ci_it`：**只存在于 CI**（`.github/workflows/ci.yml` 的 `integration-test` 用 `services: postgres:16`，`POSTGRES_DB=jl_ci_it`），本机永不创建。

### 8.3 机检（只读、只连 loopback）

```powershell
bun run scripts/audit/db-inventory.ts --url='postgres://postgres@127.0.0.1:5433/postgres' --json=reports/audit/db-inventory-<轮次>.json
```

判定码：`DB_INVENTORY_OK` / `DB_INVENTORY_UNDECLARED`（库里有个谁都没登记的库）/ `DB_INVENTORY_GHOST_WHITELIST`（白名单写着、库里没有、又没登记创建入口 —— 即"幽灵条目"）/ `DB_INVENTORY_UNREADABLE`（读不到就报 3，不降级为 OK）。

**规则（文档纪律）**：任何 runbook/白名单里出现的库名，要么在实测清单里，要么在预留表里带**创建入口**。两样都没有就是幽灵条目，机检判红。

### 8.4 零写证据只认这三项（r78 / S59-C4）

`rowCount` + `max(seq)` + `max(occurred_at)`，并与 `reports/audit/chain-baseline.json` 逐项比对；必要时加"当日 `occurred_at` 计数 = 0"。

**`pg_stat_user_tables.n_tup_ins` 不得再当零写证据**：它是自统计代开始以来的累计增量，统计重置后归零（r78 实测已从 810 变 0，而 `audit.events` 仍 3703 行）。它只有在"同一段统计代内屏前屏后对比"时才有一点旁证价值，跨轮引用必然是假证据。
## 9. 简报"冻结"规则（r78 / S59-C2）

门禁 `--report=<简报路径>` 跑完后，摘要里同时记下**简报路径**与**简报字节的 `sha256`**。从此：

1. **简报只许通过"再跑一次门禁"来改** —— 包括改一个字、补一行、**改名**（rename 也算改）；
2. 任何事后改稿/改名都会被 `gateSummaryReportCheck` 判 `REPORT_MUTATED_AFTER_GATE`（路径改了或字节改了），
   路径不存在判 `REPORT_PATH_MISSING`，摘要里没记 sha 判 `REPORT_SHA_MISSING_IN_SUMMARY`（等同红，因为无法证明交付物）；
3. 所以 `--report=` **一次就要给最终路径**：文件名若带时钟戳，它必须等于摘要戳（`REPORT_PATH_STAMP_MISMATCH`），
   而不带时钟戳的 date-only 命名不判戳 —— 这解决了 r77 那种"跑完再改名"的自欺（那一轮就是门禁校验 `0535`、交付 `0551`）；
4. 推送/三端核对这类**门禁之后才产生**的读数，另存证据文件（`reports/gate-runs/<轮次>-three-end.json`），
   **不许回填进简报**。

### 9.1 判据是「仓库相对路径」，不是绝对路径（r79 / S60-C3①）

r78 摘要把 `reportSync.reportPath` 记成了 Windows 绝对路径（`D:\jianlan-repos\...`），判据又拿它逐字比字符串：
换个机器、换个 CI 工作区，这条判据立刻失效 —— 本质是**拿机器路径当交付物身份**。现在：

| 字段 | 角色 | 用途 |
| --- | --- | --- |
| `reportSync.reportPathRepo` | **唯一判据** | 仓库相对路径（POSIX 分隔符），"校验对象 = 交付对象"只按它判 |
| `reportSync.reportPath` | 补充字段 | 本机绝对路径，只供人读与本地复核，**不参与任何相等判定** |
| `reportSync.reportSha256` / `reportBytes` | 字节判据 | 内容是否被改过（改名也会被抓） |

* 历史摘要（r78 及更早）没有 `reportPathRepo`：校验器按「绝对路径 → 相对路径」推导后比对，
  等价于旧行为，**不误伤历史**（不因此把 r75–r78 的旧摘要判红）。
* 反证（`tests/unit/gateReportLatestSelection.test.ts`）：
  ① 摘要里的绝对路径指向**别的机器**、相对路径正确 → 仍然 PASS（证明可移植，判据不再依赖机器路径）；
  ② 绝对路径"看起来正确"、`reportPathRepo` 被改成别的文件 → `REPORT_MUTATED_AFTER_GATE`。

### 9.2 三端证据文件不许"看起来像最终值"（r79 / S60-C3②）

`r78-three-end.json` 原来把 `firstPush` 记成 `1a925e76`，而文件自身所在的提交是 `aa30ca2f`，
`commitsAfterGate` 又漏了这一条 —— 读者会把 `1a925e76` 当最终三端值。修正后的口径（也是今后格式）：

1. **任何文件都不能自证"自己所在的提交"**（内容在提交对象生成之前就固定了）。所以证据文件必须显式写
   `selfProof.canThisFileCertifyItsOwnCommit=false`，并把**外部核对**（`git rev-parse HEAD` 与
   `git ls-remote origin|mirror`）的**核对时间 + 原始输出**一起记下；
2. 门禁后的提交必须**列全**（`headDeltaVsGate.commitChainAfterGate`）+ 单独给 `finalHead`，
   中间任一提交不得被省略成"最终值"；
3. 三端读数必须带 `asOf` 与 `scope`：只对这一轮收口时刻成立，之后 HEAD 前进以各轮自己的证据文件为准。
