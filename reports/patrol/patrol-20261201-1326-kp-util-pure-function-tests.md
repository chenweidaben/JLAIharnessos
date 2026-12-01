# 巡检简报 2026-12-01 13:26 轮（门禁回归留证 · 知识中台 util 纯函数补测）

## 概要
本轮长期待机唤醒（自 r10 收口约 89 分钟无新提交），起点 HEAD `bf9db292`（11:33:04 收口，dq 标识符转义纯函数补测，2 文件 +126）。先复核现场基线（HEAD、三远端 SHA、工作区改动面、工具链、PG 状态、门禁进程残留），再在仓库内**实跑**本轮全部门禁（后端 tsc、web typecheck、BFF、orchestrator、python pytest、Java 聚合、web 全量 vitest）取真实退出码与计数，未沿用旧基线数值充当本轮结果。

本轮在既有覆盖基础上补扫 src 一级目录与 `tests/unit` 对照，定位到 `src/knowledge-platform/util.ts` 整文件此前未被任何单测引用；其顶部无运行时 IO 依赖，导出一组零 IO 确定性纯函数（FNV-1a 哈希、中文友好分词、哈希嵌入编码器、令牌启发式计数、内容指纹）。为其补齐内存样本断言 16 例。其余未测模块经甄别为 DB 事务 / 外部供应商装配 / 浏览器 SDK / React 组件 / 纯静态字典 / 类型定义，不纳入纯单测。

## 一、基线与现场
- 起点 HEAD：`bf9db2927e18fa704a2ab5d0b07a0652b53cb025`；分支 `consult-agent-m86`；提交前本地 HEAD 与 origin / gitcode / mirror 三远端 `ls-remote refs/heads/consult-agent-m86` 逐字一致（三端 MATCH）。
- tracked 工作区：本轮开始前干净；新增 1 个 bun:test 测试文件（见第三节）；其余 untracked 均为约定不入库的探针 / 台账 / 历史简报 / 构建产物（`target/`、`_rep*`、`_probe_*`、`_seed_*`、`schema-backup-*.sql`、本轮 `_rep_*_r11.txt/.ps1`、`web/vitest_out_r11.txt` 等）。
- 工具链：Node v22.23.2 / npm 10.9.8 / Bun 1.2.0（`C:\Users\lenovo\.bun\bin\bun.exe`）/ ESLint 9 + typescript-eslint 8.71.2 / Vitest 2.1.9 + jsdom 25.0.1 / JDK 17.0.19.10 hotspot / Maven 3.9.9 / python `.venv` pytest 9.2.0。
- PG16 5432 在监听（count=2）；无 bun / java / mvn / python / pytest 门禁进程残留。

## 二、门禁与回归取证（真实退出码）
| 门禁 / 批次 | 结果 | 退出码 |
|---|---|---:|
| 后端根 `tsc --noEmit`（4096 堆） | 0 error | **0** |
| 前端 web `bun run --cwd web typecheck` | 0 error | **0** |
| BFF 全目录单测 | **545 pass / 0 fail / 1979 expect / 47 文件** | **0** |
| orchestrator 全目录单测 | **262 pass / 0 fail / 793 expect / 27 文件** | **0** |
| services-python pytest 全量（`services-python` 目录） | **28 passed / 1 warning** | **0** |
| Java 聚合 `mvn -f services-java/pom.xml test` | **BUILD SUCCESS**，Reactor 15 项全 SUCCESS；14 个 HIS 子模块 `No tests to run.`（无测试源码，非测试通过）；`[ERROR]` 计数 **0**；Failures **0** | **0** |
| web 全量 vitest（`--maxWorkers=2 --minWorkers=1`） | **182 Test Files / 1466 Tests 全部 passed**，Duration 1139.43s | **0** |

- BFF 对账：**545 / 1979 / 47**，与上轮收口持平；本轮未并入 BFF 新用例。
- orchestrator 对账：**262 / 793 / 27** 持平；本轮未并入 orch 新用例。
- python 对账：**28 passed** 持平；残留 1 条为 starlette/httpx 测试客户端 `StarletteDeprecationWarning`，非业务告警。
- Java 取证：本机 JDK17；monolith 独立 parent（java.version=21）不在根聚合内，其 117 个 `@SpringBootTest` 仍待 JDK21 工具链 + PG 可达后复跑，本轮未跑、未伪造通过。
- web 对账：**182 文件 / 1466 测试**通过；本轮新增 bun:test 位于 `tests/unit/knowledge-platform`，不在 web vitest 扫描范围，web 计数与上轮持平；web 侧未新增测试。
- 本轮新增 bun:test 单文件串行（`bun test tests/unit/knowledge-platform/util.test.ts`）：**16 pass / 0 fail / 25 expect / 1 文件**，退出码 **0**；文件级 eslint **0 error / 0 warning**。

## 三、本轮补测：知识中台 util 纯函数工具集
- 被测源码：`src/knowledge-platform/util.ts`。模块顶部无外部运行时导入，纯本地零 IO；导出函数均为内存确定性逻辑。`shortId` 依赖 `Date.now()` 与 `Math.random()`，按口径排除不测。
- 新增测试：`tests/unit/knowledge-platform/util.test.ts`（bun:test，16 例 / 25 expect）：
  1. **`fnv1a`（FNV-1a 32 位哈希）**：空串返回偏移基数 `2166136261`；同串稳定、`abc` ≠ `abd`；结果落在 `0 .. 0xffffffff` 无符号范围。
  2. **`tokenize`（中文友好分词）**：空串与纯空白 → `[]`；`Hello-2 World` → `['hello-2','world']`（小写归一，保留连字符）；`高血压` → `['高','血','压','高血','血压']`（单字 + 相邻二元组）；混合文本拉丁词在前、CJK 单字与二元组在后。
  3. **`HashingEncoder`（特征哈希嵌入）**：dimension 透传；空文本返回全零向量；非空文本向量固定维度、L2 范数 ≈ 1、同文本确定性；`cosine` 维度不一致返回 0，自相似度 ≈ 1。
  4. **`estimateTokens`（启发式计数）**：空串 → 0；纯 CJK `你好世界` → 4；非空文本计数下限 ≥ 1（含纯空白归一后）。
  5. **`contentFingerprint`（djb2 双哈希指纹）**：同串稳定、长度 16 位十六进制；不同串不同；空串确定指纹 `000015050000cde7`。
- 实测数值由探针在本机实采后写入断言，非臆造；断言仅覆盖内存样本，不连接数据库、不发起网络请求。

## 四、测试覆盖甄别结论
按既有口径扫描 web `src/utils`、`src/knowledge`、`src/services`、`src/pages/builder`、`src/monitoring`、`src/hooks`，BFF 顶层 / agents / utils / view，orchestrator engine / nodes / pack / trigger，python `app/core` 与 `app/api`，`src/core`、`src/resilience`、`src/cache`、`src/medical-tools`、`src/security`、`src/saga`、`src/db`、`src/data-platform`、`src/internet-hospital`、`src/knowledge-platform`，逐一读源码判定。

- **knowledge-platform**：`util.ts` 本轮已闭合；`retrieval/hybrid.ts` 的 `KeywordIndex`（BM25-lite 内存索引）与 `VectorIndex`（内存余弦）为纯内存可测单元，但 `HybridRetriever` 主体耦合 `KnowledgeGraph` 实例与术语库注入，夹具成本较高，列入下一轮专项甄别（先读 `types.ts` 与 `KnowledgeGraph` 构造方式再补）；其余 KnowledgeGraph / pipeline / hybrid 服务 / KnowledgeService / connectors / FileStore / TenantManager / TerminologyService / VersionManager 多为服务装配、DB 或文件 IO、外部供应商路径，不纳入纯单测。
- **saga 编排器**：`src/saga/saga.ts` 五分支已由 `tests/unit/saga.test.ts` 全覆盖。
- **db 行值工具**：`src/db/rowText.ts` 的 `toText` / `toTextOrNull` 已由 `tests/unit/db/rowText.test.ts` 全覆盖。
- **data-platform**：除 r10 已补的 `qi` 外，`checkRule` 与湖仓 ETL 全链路为 DB 事务路径，不纳入纯单测。
- **internet-hospital**：实名 / 微信登录 Provider 为外部供应商 / IO 装配，`types.ts` 为纯类型定义，不纳入纯单测。
- **web 一级目录对照**：`api` / `services` 为 HTTP 请求封装；`assets` / `styles` 为静态资源；`mock` 为 mock 数据；`router` 为路由装配；`types` 为纯类型定义；`components` / `pages` 为 React 组件 / DOM 事件耦合；`monitoring` 为浏览器单例 SDK；`hooks` 三个 Hook 与 `knowledge/templateCatalog` 均已有测试。
- **web utils 未测项**：系列 `LABEL` / `COLOR` 纯静态字典、React Hook + web-vitals 耦合、`formatMoney` 重复实现待拍板、纯字段透传映射维持不补。
- **medical-tools / security / orchestrator / python / BFF / core / resilience / cache**：覆盖结论沿用前轮——规则与聚合器为工具链装配 / mock 耦合，安全哈希 / 脱敏 / 信号量 / 缓存 / 纯判定已测，剩余为 DB / WebSocket / 真实供应商 / 台账 / 端到端驱动。

## 五、eslint 取证
- 本轮新增测试文件单文件 eslint：首次检出 1 条 `simple-import-sort/imports` 可自动修复 warning（0 error）；单文件 `eslint --fix` 排序后复核 **0 error / 0 warning**（`npx eslint tests/unit/knowledge-platform/util.test.ts --format json`，退出码 0）。
- 本机全量 `eslint .` 与大目录在小堆内存下退出码 134（堆/原生内存 OOM），本轮未重跑全量；残留位置沿用历史快照明细只读复核，不凭旧快照新增全量计数结论。
- 全量快照基线对照：**1291 errors / 3289 warnings** 持平；`no-explicit-any` 残留 **0**。

## 六、源码改动说明
- 本轮**未改动任何业务源码 / 默认值 / 契约 / 返回形态**，也未改动既有测试断言与等待时长；仅新增 1 个纯函数单测文件并完成门禁实跑与甄别。
- 未放宽断言、未跳过用例、未伪造通过；全部门禁均在本机实跑并取到真实退出码。

## 七、红线复核
- 未升级 Bun/Node/依赖版本，未切 TS6 试点；未改四套漂移 DDL（256/349/350/369）与 339 选型、role_permissions 事实来源、medical-qc 契约、369 快照回写、350 旧表、限流选项 B。
- `patientBilling.formatMoney` 与 `bill.formatMoney` 重复实现是否抽取共享，属生产重构决策，未获拍板前不擅合并；Switch 文字联动 UX 未获决策前不回退。
- monolith 117 个 `@SpringBootTest` 待 JDK21 工具链 + PG 可达；审计链 seq 1647 待测试库授权与备份——具备条件前不动，未伪造测试通过。
- CI Actions 并行/超时/缓存基线本地取不到，未改并发数/超时/缓存策略结论。
- 未 ALTER/DROP 表、未回填、未改上线契约、未放松生产限流；推送与日志未回显 token / 口令 / 密钥。
- BFF `modelHealthProbe` 定时器 flaky 仅作观察项：本轮未放宽断言、未改等待时长、未改业务源码。

## 八、遗留阻塞与下一步
- **BFF 定时循环 flaky**：`modelHealthProbe` 20ms 间隔 + 短 sleep 用例在并行高负载下存在抖动空间；待专项稳定性批次评估 fake timer 注入 / 等待余量，或在 CI 串行 worker 下运行该批次。
- **下一轮甄别候选**：`src/knowledge-platform/retrieval/hybrid.ts` 的 `KeywordIndex` / `VectorIndex` 纯内存索引（BM25-lite 评分排序、空库与无命中守卫、向量余弦召回）；补测前先读 `types.ts` 的 `KnowledgeChunk` 必填字段与 `KnowledgeGraph` 构造方式，再决定是否连同 `HybridRetriever` 注入式编排一并覆盖。
- **测试覆盖**：BFF/orchestrator/core 剩余未直测项经甄别为装配 / DB / WebSocket / 真实供应商 / 台账 / 端到端驱动；web 剩余未测项为请求封装、store 装配、mock 数据、浏览器耦合 SDK、纯静态字典与纯透传映射；data-platform 其余为 DB 事务路径；大体量入口聚合器集成路径待 DB/网络环境可达后补真实缺口。
- **web Switch 文字联动**：a11y 改造后点说明文字不联动开关，是否恢复交互联动待产品/设计拍板，未获决策前不回退源码改造。
- **eslint 残留**：动态 `import()` 类型注解、type-only 混合块、no-duplicates、newline、import/first 等维持分级；随 simple-import-sort 独立分支或专项安全批次统一处理。
- **全量 eslint OOM**：本机单进程跑全量 SIGABRT，后续可评估分目录聚合或拆进程。
- **外部阻塞维持原状、不伪造通过**：monolith 117 个 `@SpringBootTest`、审计链 seq 1647；待拍板项维持 Bun 升级版本与隔离模型、web TS6 试点 D1–D6、四套 DDL + 339 选型、role_permissions 镜像、medical-qc 契约与权限口径、限流选项 B。
