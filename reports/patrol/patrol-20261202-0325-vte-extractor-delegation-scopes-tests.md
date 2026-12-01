# 巡检简报 2026-12-02 03:25 轮（门禁回归留证 · VTE 因素抽取白名单/防御解析专项 + 家属代办授权范围规范化纯函数专项）

## 概要
本轮长期待机唤醒（自 r16 收口 `ec9cb609` 约 214 分钟无新提交），起点 HEAD `ec9cb609`（23:30:28 收口，data-quality checkRule 装配专项 + config 深合并纯函数专项 17 例 / 64 expect，3 文件 +361）。先复核现场基线（HEAD、三远端 SHA、工作区改动面、工具链、PG 状态、门禁进程残留），再在仓库内**实跑**本轮全部门禁（后端 tsc、web typecheck、BFF、orchestrator、python pytest、Java 聚合、web 全量 vitest、kp / data-platform / config / medical-tools bun:test 回归）取真实退出码与计数，未沿用旧基线数值充当本轮结果。

本轮甄别落到两个此前无直测覆盖的确定性逻辑面：
- `src/medical-tools/vte/vteFactorExtract.ts`：VTE/出血危险因素抽取的字典白名单过滤、防御性 JSON 解析、非数组兜底、待确认标记与原文透传；LLM 传输边界由注入的 fake fetch 承接，不连真实网络。
- `src/knowledge/rules/delegationScopes.ts`：家属代办授权范围规范化（合法编码去重、非法编码归 invalid、按字典固定顺序输出）、高风险识别、非空校验与字典自洽；纯函数、无 I/O。

本轮新增 2 个 bun:test 测试文件，合计 **15 用例 / 40 expect**。HybridRetriever 三路融合 / RRF / rerank 编排仍耦合图谱与术语库夹具，继续挂起；其余依赖上层夹具 / DB / 网络 / 门面装配的模块维持原状。

## 一、基线与现场
- 起点 HEAD：`ec9cb6094527f554fd307ac17519e2dced45f826`；分支 `consult-agent-m86`；提交前本地 HEAD 与 origin / gitcode / mirror 三远端 `ls-remote refs/heads/consult-agent-m86` 逐字一致（三端 MATCH）。
- tracked 工作区：本轮开始前干净（tracked 修改 **0**）；新增 2 个 bun:test 测试文件（见第三节）；其余 untracked 均为约定不入库的探针 / 台账 / 历史简报 / 构建产物（`target/`、`_rep*`、`_probe_*`、`_seed_*`、`schema-backup-*.sql`、本轮 `_rep_*_r17.txt`、`web/vitest_out_r17.txt` 等）。
- 工具链：Node v22.23.2 / npm 10.9.8 / Bun 1.2.0（`C:\Users\lenovo\.bun\bin\bun.exe`）/ ESLint 9 + typescript-eslint 8.71.2 / Vitest 2.1.9 + jsdom 25.0.1 / JDK 17.0.19.10 hotspot / Maven 3.9.9 / python `.venv` pytest 9.2.0。
- PG16 5432 在监听（listen count=2，当前无应用 Established 连接）；无 bun / java / mvn / python / pytest 门禁进程残留。

## 二、门禁与回归取证（真实退出码）
| 门禁 / 批次 | 结果 | 退出码 |
|---|---|---:|
| 后端根 `tsc --noEmit`（4096 堆） | 0 error | **0** |
| 前端 web `bun run --cwd web typecheck` | 0 error | **0** |
| BFF 全目录单测 | **545 pass / 0 fail / 1979 expect / 47 文件** | **0** |
| orchestrator 全目录单测 | **262 pass / 0 fail / 793 expect / 27 文件** | **0** |
| services-python pytest 全量（`services-python` 目录） | **28 passed / 1 warning** | **0** |
| Java 聚合 `mvn -f services-java/pom.xml test` | **BUILD SUCCESS**，Reactor 15 项；14 个 HIS 子模块 `No tests`（无测试源码，非测试通过）；`[ERROR]` 计数 **0**、BUILD FAILURE **0** | **0** |
| web 全量 vitest（`--maxWorkers=2 --minWorkers=1`） | **182 Test Files / 1466 Tests 全部 passed**，Failures **0**、Errors **0**，Duration 1200.64s | **0** |
| kp 全目录 bun:test 回归 | **199 pass / 0 fail / 576 expect / 15 文件** | **0** |
| data-platform 全目录 bun:test 回归 | **17 pass / 0 fail / 39 expect / 2 文件** | **0** |
| config 目录 bun:test 回归 | **12 pass / 0 fail / 44 expect / 2 文件** | **0** |
| vteRisk 既有单测回归 | **28 pass / 0 fail / 127 expect / 1 文件** | **0** |
| medical-tools 目录 bun:test 回归 | **107 pass / 0 fail / 281 expect / 16 文件** | **0** |

- BFF 对账：**545 / 1979 / 47**，与上轮收口持平；本轮未并入 BFF 新用例。
- orchestrator 对账：**262 / 793 / 27** 持平；本轮未并入 orch 新用例。
- python 对账：**28 passed** 持平；残留 1 条为 starlette/httpx 测试客户端 `StarletteDeprecationWarning`，非业务告警。
- Java 取证：本机 JDK17；monolith 独立 parent（java.version=21）不在根聚合内，其 117 个 `@SpringBootTest` 仍待 JDK21 工具链 + PG 可达后复跑，本轮未跑、未伪造通过。
- web 对账：**182 文件 / 1466 测试**通过；本轮新增 bun:test 位于 `tests/unit` 根级，不在 web vitest 扫描范围，web 计数与上轮持平；web 侧未新增测试。
- kp 对账：**199 pass / 576 expect / 15 文件**，与 r16 收口持平；本轮未改 kp 源码与既有测试。
- data-platform 对账：**17 pass / 39 expect / 2 文件** 持平；config 目录级批次 **12 / 44 / 2 文件** 持平（Bun 1.2.0 filter 子串匹配混入根级 config 相关既有用例，口径同前轮）。
- 本轮新增 bun:test 串行取证（`bun test <file>`）：
  - `tests/unit/vteFactorExtract.test.ts`：**6 pass / 0 fail / 17 expect / 1 文件**，退出码 **0**。
  - `tests/unit/delegationScopes.test.ts`：**9 pass / 0 fail / 23 expect / 1 文件**，退出码 **0**。
- env 隔离：vteFactorExtract 用例在文件内显式设置 / 删除 `LLM_API_KEY`，模块级保存原值并在 `afterAll` 还原（原值未设则删除）；回归确认既有 vteRisk（28/127）与 medical-tools（107/281）未受 env 残留污染。

## 三、本轮补测

### 3.1 VTE 危险因素抽取 · 白名单过滤与防御解析专项（vteFactorExtract.ts）
被测签名：`extractVteFactors(scale, text, opts: { fetchImpl? })`。源码经 `chatCompletionJson` 取模型原文，再做防御性 JSON 解析与字典白名单过滤；测试注入 fake fetch（固定返回 `choices[0].message.content`，仅记录调用次数），不发真实网络。未配置 `LLM_API_KEY` 时透传 `LlmNotConfiguredError`，不触达 fetch。

新增 6 例 / 17 expect：

- **未配置凭证**：删除 `LLM_API_KEY` 后抛 `LlmNotConfiguredError`，fake fetch 零调用。
- **caprini 白名单过滤**：合法外科 key（`age_61_74`、`prior_vte`）保留，字典外 VTE key（`unknown_factor`）与字典外出血 key（`bogus_bleed`）均被过滤；`pendingConfirmation` 恒为 true，`raw` 原样回传模型原文。
- **padua 字典隔离**：按内科字典过滤，外科专属 key（`minor_surgery`）在 Padua 下不被采纳，`active_cancer` / `coagulopathy` 保留。
- **非 JSON 兜底**：模型返回纯文本说明时两数组兜底为空，不抛错，`raw` 回传原文。
- **非数组字段兜底**：`vteFactorKeys` 为对象、`bleedingFactorKeys` 为字符串时逐项兜底为空数组。
- **前后缀包裹解析**：JSON 被说明文字前后包裹时截取首尾花括号解析，命中合法 key。

### 3.2 家属代办授权范围规范化纯函数专项（delegationScopes.ts）
被测导出：`normalizeScopes(input)`、`hasHighRiskScope(scopes)`、`assertNonEmpty(scopes)`、`DELEGATION_SCOPES`、`VALID_SCOPE_CODES`。纯函数、无 I/O、无时钟与随机依赖。

新增 9 例 / 23 expect：

- **规范化去重排序**：合法编码去重后按 `VALID_SCOPE_CODES` 固定顺序输出；非法编码归入 `invalid`，合法项仍按固定顺序保留。
- **非数组兜底**：`null` / `undefined` / 字符串 / 对象 / 数值输入均兜底空结果，不抛错。
- **重复处理**：重复合法项只保留一次，重复非法项逐条记录。
- **高风险识别**：含支付/退费（`payment`）判高风险；仅低/中风险授权与空数组判否。
- **非空校验**：非空返回 true，空返回 false。
- **字典自洽**：`VALID_SCOPE_CODES` 与 `DELEGATION_SCOPES` 编码一一对应且顺序一致；高风险项仅 `payment`。

## 四、测试覆盖甄别结论
按既有口径扫描 web `src/utils`、`src/knowledge`、`src/services`、`src/pages/builder`、`src/monitoring`、`src/hooks`，BFF 顶层 / agents / utils / view，orchestrator engine / nodes / pack / trigger，python `app/core` 与 `app/api`，`src/core`、`src/resilience`、`src/cache`、`src/medical-tools`、`src/security`、`src/saga`、`src/db`、`src/data-platform`、`src/internet-hospital`、`src/knowledge-platform`、`src/knowledge/rules`，逐一读源码判定。

- **medical-tools 本轮补面**：VTE 评分引擎 `vteRisk`（Caprini/Padua/出血/预防建议/mismatch/质控指标）既有 28 例覆盖；本轮补同目录 LLM 抽取侧 `vteFactorExtract` 的白名单过滤与防御解析。
- **knowledge/rules 本轮闭合**：`delegationScopes` 授权规范化；`departmentTriageRules`、`preliminaryReportBuilder` 既有测试沿用前轮结论。
- **knowledge-platform 沿用前轮结论**：r11–r16 已闭合 util / 内存索引 / 图谱 / 流水线 / 版本评分 / 增量去重 / MemoryStore / TenantManager / TerminologyService / ConnectorRegistry / DB 只读守卫 / 四接入器 / checkRule / config 深合并；citation 三件、isolation、lifecycle/knowledgeRegistry 既有测试沿用。
- **继续挂起（耦合 IO / 夹具 / 装配）**：`HybridRetriever` 三路召回 + RRF 融合 + rerank 编排，耦合 `KnowledgeGraph` 与术语库注入，分数断言脆弱；`parseDocument` 多格式分派与降级占位、`RuleBasedExtractor`、`buildChunks` 依赖上层夹具；`KnowledgeService` 门面装配、`JsonFileStore` 文件 IO；Api/Crawler 真实限流 sleep、robots 约定与 cookie 会话路径未在 fake 覆盖。
- **其余域**：saga 五分支、db 行值工具、data-platform `qi` / `checkRule`、internet-hospital Provider、web 一级目录与 utils、medical-tools 其余评分 / 聚合、security / orchestrator / python / BFF / core / resilience / cache 覆盖结论沿用前轮——剩余为 DB / WebSocket / 真实供应商 / 台账 / 端到端驱动 / 请求封装 / store 装配 / mock 数据 / 浏览器耦合 SDK / 静态字典与纯透传映射。

## 五、eslint 取证
- 本轮两个新增测试文件单文件 eslint 复核：均 **0 error / 0 warning**（`npx eslint <file> --format json`，退出码 0）；`delegationScopes.test.ts` 初始 1 条 `simple-import-sort/imports` warning，经单文件 `eslint --fix` 排序后归零。
- 测试 async 抛错统一用 try/catch 捕获 + `instanceof Error` 三元收窄 message；未用非空断言、未用 `any`、未用 `await expect(promise).resolves/.rejects`（本仓库类型定义下会触发 `@typescript-eslint/await-thenable` error）；可空执行器 / fetch 类型经 `as unknown as` 收窄；fake fetch 不做 `String(input)` 默认字符串化，规避 `no-base-to-string`。
- 本机全量 `eslint .` 与大目录在小堆内存下退出码 134（堆/原生内存 OOM），本轮未重跑全量；残留位置沿用历史快照明细只读复核，不凭旧快照新增全量计数结论。
- 全量快照基线对照：**1291 errors / 3289 warnings** 持平；`no-explicit-any` 残留 **0**。

## 六、源码改动说明
- 本轮**未改动任何业务源码 / 默认值 / 契约 / 返回形态**；未改动既有测试的断言与等待时长。
- 唯一新增：`tests/unit/vteFactorExtract.test.ts` 与 `tests/unit/delegationScopes.test.ts` 两个纯逻辑专项用例文件。
- 未放宽断言、未跳过用例、未伪造通过；全部门禁均在本机实跑并取到真实退出码。

## 七、红线复核
- 未升级 Bun/Node/依赖版本，未切 TS6 试点；未改四套漂移 DDL（256/349/350/369）与 339 选型、role_permissions 事实来源、medical-qc 契约、369 快照回写、350 旧表、限流选项 B。
- `patientBilling.formatMoney` 与 `bill.formatMoney` 重复实现是否抽取共享，属生产重构决策，未获拍板前不擅合并；Switch 文字联动 UX 未获决策前不回退。
- monolith 117 个 `@SpringBootTest` 待 JDK21 工具链 + PG 可达；审计链 seq 1647 待测试库授权与备份——具备条件前不动，未伪造测试通过。
- CI Actions 并行/超时/缓存基线本地取不到，未改并发数/超时/缓存策略结论。
- 未 ALTER/DROP 表、未回填、未改上线契约、未放松生产限流；推送与日志未回显 token / 口令 / 密钥。
- BFF `modelHealthProbe` 定时器 flaky 仅作观察项：本轮未放宽断言、未改等待时长、未改业务源码。

## 八、遗留阻塞与下一步
- **HybridRetriever 编排专项**：待 KnowledgeGraph / 术语库夹具充分后，评估空 graph + 空 termsProvider 注入下的 registerKb / addChunk / removeDocumentChunks / debugStats / 基础检索路径断言，RRF/rerank 分数不写死绝对值。
- **接入器未覆盖路径**：Api/Crawler 真实限流 sleep、robots 约定、cookie 会话；Crawler 多轮队列的跨页相对链接归一与异常页降级；待 fake 夹具可稳定复现后再补。
- **BFF 定时循环 flaky**：`modelHealthProbe` 20ms 间隔 + 短 sleep 用例在并行高负载下存在抖动空间；待专项稳定性批次评估 fake timer 注入 / 等待余量，或在 CI 串行 worker 下运行该批次。
- **测试覆盖**：BFF/orchestrator/core 剩余未直测项经甄别为装配 / DB / WebSocket / 真实供应商 / 台账 / 端到端驱动；web 剩余未测项为请求封装、store 装配、mock 数据、浏览器耦合 SDK、纯静态字典与纯透传映射；大体量入口聚合器集成路径待 DB/网络环境可达后补真实缺口。
- **web Switch 文字联动**：a11y 改造后点说明文字不联动开关，是否恢复交互联动待产品/设计拍板，未获决策前不回退源码改造。
- **eslint 残留**：动态 `import()` 类型注解、type-only 混合块、no-duplicates、newline、import/first 等维持分级；随 simple-import-sort 独立分支或专项安全批次统一处理。
- **全量 eslint OOM**：本机单进程跑全量 SIGABRT，后续可评估分目录聚合或拆进程。
- **外部阻塞维持原状、不伪造通过**：monolith 117 个 `@SpringBootTest`、审计链 seq 1647；待拍板项维持 Bun 升级版本与隔离模型、web TS6 试点 D1–D6、四套 DDL + 339 选型、role_permissions 镜像、medical-qc 契约与权限口径、限流选项 B。
