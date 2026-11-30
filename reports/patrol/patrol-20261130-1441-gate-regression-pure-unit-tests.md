# 巡检简报 2026-11-30 14:41 轮（门禁回归留证 · BFF/orchestrator 纯模块补测 · web a11y 回归用例适配）

## 概要
本轮长期待机唤醒，先对 10:46 以来五轮提交（`be039e7f` 网关 JWT 验签/限流降级/ddl-auto 外部化/CI 门禁、`93d139a7` web any 收敛/console 清理/主题、`f6df4abf` web eslint 硬错误/按钮语义化、`68339859` Python lifespan 替换 on_event、`6c818a99` a11y 键盘可达/标签语义化）触达的 web / python / Java / gateway 改动**在仓库内实跑** typecheck / vitest / pytest / eslint / Java 编译取真实退出码与计数，未沿用 `e29e8540` 旧基线数值充当本轮结果。随后为 4 个零 IO、可确定性断言的纯模块补测用例；并定位修复 1 个由 a11y 标签语义化改造引出的确定性 web 测试回归。本轮**未改动任何业务源码**，交付物为 3 个新增 BFF 测试、1 个新增 orchestrator 测试、1 个既有 web 测试用例适配，及本简报。

## 一、基线与现场
- 起点 HEAD：`6c818a9961dab113a2be459efa3caa3752ab4cfa`；分支 `consult-agent-m86`；提交前本地 HEAD 与 origin / gitcode / mirror 三远端 `ls-remote refs/heads/consult-agent-m86` 逐字一致（均为 `6c818a99…`）。
- tracked 工作区：本轮开始前干净；本轮仅 modified 1 个既有 web 测试文件，其余 untracked 均为约定不入库的探针 / 台账 / 历史简报 / 构建产物（`target/`、`_rep*`、`_probe_*`、`_seed_*`、`schema-backup-*.sql` 等）。
- 工具链：Node v22.23.2 / npm 10.9.8 / Bun 1.2.0（`C:\Users\lenovo\.bun\bin\bun.exe`）/ ESLint 9 + typescript-eslint 8.71.2 / Vitest 2.1.8 + jsdom 25.0.1 / JDK 17.0.19.10 / Maven 3.9.9（`C:\Users\lenovo\Tools\apache-maven-3.9.9\bin\mvn.cmd`）/ python `.venv` pytest 9.2.0。
- PG16 5432 在监听；无 bun/java/mvn/python/pytest 门禁进程残留。

## 二、门禁与回归取证（真实退出码）
| 门禁 / 批次 | 结果 | 退出码 |
|---|---|---:|
| 后端根 `tsc --noEmit`（4096 堆） | 0 error | **0** |
| 前端 web `bun run --cwd web typecheck` | 0 error | **0** |
| BFF 全目录单测（含本轮 3 个新文件） | **545 pass / 0 fail / 1979 expect / 47 文件** | **0** |
| orchestrator 全目录单测（含本轮 1 个新文件） | **262 pass / 0 fail / 793 expect / 27 文件** | **0** |
| services-python pytest 全量（`services-python` 目录） | **28 passed / 1 warning** | **0** |
| Java 聚合 `mvn -f services-java/pom.xml test` | **BUILD SUCCESS**，Reactor 15 项全 SUCCESS，gateway 编译通过；14 个 HIS 子模块 `No tests to run.`（无测试源码，非测试通过）；`[ERROR]` 计数 0 | **0** |
| web 全量 vitest（`--maxWorkers=2 --minWorkers=1`） | 171 Test Files / 1397 Tests：首跑 **1 failed / 1396 passed**（失败定位见第三节）；适配后单文件串行 **19/19 passed** | 见下 |

- BFF 对账：上轮收口 521 / 1879 / 44 → 本轮 **545 / 1979 / 47**，净增 24 用例 / 100 expect / 3 文件。
- orchestrator 对账：上轮收口 253 / 777 / 26 → 本轮 **262 / 793 / 27**，净增 9 用例 / 16 expect / 1 文件。
- python 对账：28 passed 持平；`on_event` DeprecationWarning 由前期 3 条降至 1 条（`68339859` lifespan 替换后），本轮残留 1 条为 starlette/httpx 测试客户端 `StarletteDeprecationWarning`，非业务告警。
- Java 取证：本机 JDK17；monolith 独立 parent（java.version=21）不在根聚合内，其 117 个 `@SpringBootTest` 仍待 JDK21 工具链 + PG 可达后复跑，本轮未跑、未伪造通过。

## 三、web vitest 唯一失败甄别与用例适配
- **现象**：全量首跑 `tests/pages/agentBuilder-property.test.tsx > tool 节点：切换三个开关` 失败，`expect(cfg?.readOnly).toBe(true)` 收到 `undefined`；串行 `--maxWorkers=1 --minWorkers=1` 复跑仍失败，**定性为确定性问题，非低资源并行 flaky**。
- **根因**：`6c818a99`（a11y 标签语义化）将属性面板中包裹 Switch 的 `<label>` 改为 `<span>`。旧用例点击标签文字依赖 `<label>` 对内部控件的隐式点击联动；改为 `<span>` 后点击文字不再触发 Switch `onChange`，三个开关未切换，`readOnly / requireConfirmation / requireDoubleConfirm` 保持未定义。
- **处置**：未回退源码 a11y 改造（提交意图为"独立字段小标题 label→span，消除 label-has-associated-control 报错"）。antd Switch 本身为可聚焦 `button[role=switch]`，键盘/鼠标直点控件可达；将该用例改为直接操作三个 Switch 控件，去除对标签文字隐式联动的脆弱依赖。适配后该文件 **19/19 passed**，web typecheck 0 error。
- **取证限制**：修复面隔离于该单文件（仅改点击目标，未触达 store / 夹具 / 其他用例），全量其余 1396 用例已在首跑实测通过；未重跑约 40 分钟的全量 vitest。
- **遗留观察项**：Switch 行由 `<label>` 改 `<span>` 后，"点击开关说明文字联动切换"的便捷交互一并移除；是否恢复文字联动（如 Switch `checkedChildren` 或规范 `label htmlFor`）属产品/交互拍板项，本轮不在主干改回，挂起待评。

## 四、测试覆盖补强：4 个零 IO 纯模块
扫描 BFF / orchestrator 导出与既有测试导入对照，逐一读源码判定；装配 / DB / WebSocket / 真实供应商 / 台账 / 端到端驱动类维持不补。

| 测试文件 | 被测模块 | 用例 / 断言 | 覆盖分支 |
|---|---|---:|---|
| `tests/unit/orchestrator/dslLoader.test.ts`（新） | `orchestrator/dsl/loader.ts` `parseDslText` / `serializeDsl` / `DslLoadError` | 9 / 16 | JSON 对象/数组自动探测、YAML 映射解析、显式 format 提示、JSON 子集经 YAML 解析、非法 JSON 包装 DslLoadError 且错误信息含解析失败；JSON 两级缩进序列化、默认/显式 YAML 序列化往返；`DslLoadError` 派生 Error、命名与可选 zodIssues。`loadWorkflowFile` 走 `node:fs/promises` 动态导入，属 IO 未覆盖 |
| `tests/unit/bff/config/env.test.ts`（新） | `bff/config/env.ts` 纯函数 `parseEnv` | 9 / 46 | 空记录安全默认与端点去尾斜杠；新旧变量名回退优先级（LLM_API_ENDPOINT/LLM_BASE_URL/MEDMUSE_MODEL_BASE_URL；LLM_API_KEY/MEDMUSE_MODEL_API_KEY；LLM_MODEL/MEDMUSE_MODEL_NAME）；RADAR_* 优先于 LLM_*、缺省回退 LLM；TIMEOUT_MS/MAX_RETRIES 合法/非法/非正回退；PORT 优先 HTTP_PORT、越界与非数回退 8080；DEMO_MODE 真值识别与假值；DATABASE_URL/NODE_ENV 透传 |
| `tests/unit/bff/agents/modelProvider.test.ts`（新） | `bff/agents/modelProvider.ts` 模板兜底映射 / 构造器回显 / 熔断初始快照 | 6 / 18 | `TemplateFallbackProvider` 无 user 消息无回声、短消息原样回声、超 60 字截断加省略号、多消息取最后 user；`OpenAICompatibleModelProvider` 端点去尾斜杠与超时/重试/模型名回显；熔断器复位后 closed、计数与时间戳为 0。重试/熔断打开/上游报文解析路径走 fetch，未覆盖 |
| `tests/unit/bff/alertBus.test.ts`（新） | `bff/alertBus.ts` `buildCriticalAlertPayload` / sink 注入与容错 | 9 / 36 | 完整输入值带单位与双侧参考范围、固定契约字段；value 为 null 回退项目名、双侧参考范围为空不输出范围段；仅 refHigh 非空缺侧补 `-`；缺省 patientName 为 undefined；注入 sink 后 `critical:alert` 透传稳定 id；未注入 sink 静默丢弃；sink 抛错静默吞掉；`critical:status` 广播字段与 ISO 时间戳存在性、缺省 extra  actedBy/note 为 null |

- 测试 lint 约束沿用既有约定：不用非空断言 `!`、不用 `any`、可空/联合类型经 `instanceof` 或收窄、不用 `await expect(promise).resolves/.rejects`、数组类型 `T[]`；两处 import 排序 warning 经单文件 `eslint --fix` 对齐既有风格，未在主干批量重排。

## 五、eslint 取证
本机全量 `eslint .` 与大目录在小堆内存下退出码 134（堆/原生内存 OOM），本轮未重跑全量；残留位置沿用 rep31 快照明细只读复核，不凭旧快照新增全量计数结论。

| 复核范围 | errors | warnings | 备注 |
|---|---:|---:|---|
| 本轮触达 web 源码 53 个 `.ts/.tsx`（分 4 批文件级） | **0** | 4 | consistent-type-imports ×2（AdmissionForm:23、emr-editor/index:11）、react-hooks/exhaustive-deps ×1（InpatientBedMap:34）、空 ruleId ×1（help/Manual:110） |
| `orchestrator/dslLoader.test.ts` | 0 | 0 | — |
| `bff/config/env.test.ts` | 0 | 0 | 未使用类型别名已移除 |
| `bff/agents/modelProvider.test.ts` | 0 | 0 | import 排序 warning 已单文件 `--fix` 清零 |
| `bff/alertBus.test.ts` | 0 | 0 | import 排序 warning 已单文件 `--fix` 清零 |
| `web/tests/pages/agentBuilder-property.test.tsx`（既有，本轮适配 1 用例） | 6（存量） | 1（存量） | 报错行 24/28/32/158/183/261 与 import L15 均不在本轮 diff 内，为该文件既有断言风格残留，纳入快照基线，本轮未批量重构 |

- 全量快照基线对照：**1291 errors / 3289 warnings** 持平；`no-explicit-any` 残留 **0**。

## 六、源码改动说明
- 本轮**未改动任何业务源码 / 默认值 / 契约 / 返回形态**：3 个新增 BFF 测试、1 个新增 orchestrator 测试为纯内存断言；1 个既有 web 测试仅调整点击目标（由标签文字改为 Switch 控件）。
- 测试断言对齐源码现状口径：未放宽断言、未跳过用例、未伪造通过；未改源码迁就测试。

## 七、红线复核
- 未升级 Bun/Node/依赖版本，未切 TS6 试点；未改四套漂移 DDL（256/349/350/369）与 339 选型、role_permissions 事实来源、medical-qc 契约、369 快照回写、350 旧表、限流选项 B。
- monolith 117 个 `@SpringBootTest` 待 JDK21 工具链 + PG 可达；审计链 seq 1647 待测试库授权与备份——具备条件前不动，未伪造测试通过。
- CI Actions 并行/超时/缓存基线本地取不到，未改并发数/超时/缓存策略结论。
- 未 ALTER/DROP 表、未回填、未改上线契约、未放松生产限流；推送与日志未回显 token / 口令 / 密钥。

## 八、遗留阻塞与下一步
- **测试覆盖**：BFF/orchestrator 剩余未直测项经甄别为装配 / DB / WebSocket / 真实供应商 / 台账 / 端到端驱动，维持不补；大体量入口聚合器集成路径待 DB/网络环境可达后补真实缺口。
- **web Switch 文字联动**：label→span 后点说明文字不切换开关，是否恢复交互联动待产品/设计拍板。
- **eslint 残留**：16 处动态 `import()` 类型注解、2 处 type-only 混合块、2 处 no-duplicates、4 处 newline、3 处 import/first 维持分级；随 simple-import-sort 独立分支或专项安全批次统一处理。
- **全量 eslint OOM**：本机单进程跑全量 SIGABRT，后续可评估分目录聚合或拆进程。
- **外部阻塞维持原状、不伪造通过**：monolith 117 个 `@SpringBootTest`、审计链 seq 1647；待拍板项维持 Bun 升级版本与隔离模型、web TS6 试点 D1–D6、四套 DDL + 339 选型、role_permissions 镜像、medical-qc 契约与权限口径、限流选项 B。
