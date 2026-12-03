# 巡检简报 2026-12-03 15:24 轮（磁盘受限 · 安全清空间后仍低于阈值，暂停开发登记阻塞）

## 概要
本轮 r23 定时唤醒（自 r22 收口 `20613fcb` 空闲待机后恢复）。按本轮既定顺序：先只读复核现场基线，再做**安全清空间**（仅可重建缓存与陈旧 Temp 散件），复量 Free 后按阈值决定是否开工。

基线复核闭合：HEAD `20613fcb`，origin / gitcode / mirror 三端 ls-remote 逐字 MATCH；tracked 干净，untracked 80 项留痕不入库；PG 5433 在线（audit.events=2894）；16 个 node 为外部常驻，无活跃 bun / java / mvn / 门禁 tsc 进程。

清理后 C 盘 Free 由起点 **0.19GB（实测 177.93MB）** 回升至收口 **0.58GB（592.36MB）**，净释放约 **414MB**，但仍低于本轮约定的安全阈值 **≥1GB**。按纪律：**本轮暂停开发**——未新增测试、未改动业务源码 / 默认值 / 契约 / 既有断言，**未跑任何门禁批次**（含轻量 bun:test / tsc / pytest），亦未沿用 r22 既有计数冒充本轮结果。Java 聚合 `mvn -B test` 与 web 全量 vitest 继续顺延；knowledge 3 例 templateCatalog 漂移、HybridRetriever 夹具、monolith `@SpringBootTest`、审计链 seq1647 及各待拍板项维持挂起。

## 一、基线与现场（只读复核，如实采信）
- 起点 HEAD：`20613fcb073c5179075e7f40066632b8da1646d4`；分支 `consult-agent-m86`；origin / gitcode / mirror 三远端 `ls-remote refs/heads/consult-agent-m86` 逐字 **MATCH**，凭据可用（SSH 偶有 post-quantum key exchange WARNING，不影响成功）。
- tracked 工作区：修改 **0**；untracked **80** 项，均为约定不入库的探针 / 台账 / 历史简报 / 构建产物（`_rep*`、`_probe_*`、`_seed_*`、`schema-backup-*.sql`、`services-java/*/target/` 等）。
- 工具链（基线记录，本轮未实跑）：Node v22.23.2 / npm 10.9.8 / Bun 1.2.0 / ESLint 9 + typescript-eslint 8.71.2 / Vitest 2.1.9 + jsdom 25.0.1 / JDK 17.0.19.10 hotspot / Maven 3.9.9 / python `.venv`（Python 3.13.18，pytest 9.2.0）。
- PG16：5433 在线，psql 探活 `audit.events=2894`，与历史基线吻合；未拉错旧集群（`C:\Users\lenovo\pgsql16\data`、仓库内 `pgdata`、Temp `jlai\pgdata` 均非当前服务集群）。
- 残留进程：16 个 node 为桌面 / IDE 外部常驻，未擅杀；未见活跃 bun / java / mvn / 门禁 tsc。

## 二、安全清空间动作与保留项
清理范围严格限定可重建缓存与 12/2 及更早陈旧散件；占用中自动跳过；今日（12/3）在用 `.tmp`、源码、运行时数据、用户数据一律保留。

| 清理项 | 处置 | 释放 / 说明 |
|---|---|---|
| 陈旧 GUID `.tmp`（LastWriteTime < 2026-12-03） | 删除 553 个 | 合计约 329.33MB |
| 陈旧 Setup Log / `*.log`（< 12/3） | 删除 280 个 | 合计约 22.42MB |
| 陈旧浏览器临时目录 `HeadlessEdge*` / `msedge_url_fetcher_*` / `msedge_chrome_Unpacker_*` / `is-*.tmp`（< 12/3） | 删除 704 个，**1 个占用中跳过** | 约 47.53MB |
| `logs/.eslintcache`（可重建 eslint 缓存） | 删除 | 8.69MB |
| r21 旧留痕 `_rep_java_r21.txt` / `_rep_web_r21.txt` | 删除 | 约 0.16MB |
| bun / npm 缓存目录 | 清空残留 | bun cache 1.11MB、npm cache 0.01MB |
| node-compile-cache / jiti / `web/.vite` 预构建缓存 | 复核均 absent / 0MB | 无可清 |

- 实测磁盘：删陈旧文件前 Free 177.93MB → 删文件后 575.74MB → 删目录后 622.68MB → 删 eslintcache / 留痕后收口 **592.36MB（Used 213.16GB）**；本轮删除文件 833 个、目录 704 个，文件侧实测释放 351.75MB，目录侧约 47.53MB。
- **保留（未删，已复核存在）**：`jlai`（771.68MB，另一 PG 实例运行时，含 pgsql symbols/dll/pg_wal）、`workbuddy-editor-sdk-sandbox`（113.37MB）、`Tencent`（30.25MB，进程锁定）、`UNID46E.tmp`（15.81MB）、`devicecenter`（10.22MB）、`images`（6.85MB）、`LibScanGame`（6.65MB）、`Lenovo`（2.76MB）、`kfastpic_sogou`（2.08MB）、今日 12/3 在用 GUID `.tmp`、各 tar.gz / tgz 归档、`eslint_full.json`、`tree.json`、`shell32.dll`、`gac-runtime-cell-*.png`、node_modules、仓库源码与运行时数据。

## 三、门禁与回归取证
**本轮因磁盘 Free 0.58GB 低于 ≥1GB 安全阈值，按纪律未启动任何门禁批次**，以下均为"未跑"状态，非通过、非失败；r22 及更早的计数 / 退出码不沿用、不冒充本轮结果。

| 门禁 / 批次 | 本轮状态 | 退出码 |
|---|---|---:|
| 后端根 `tsc --noEmit` | 未跑（磁盘阻塞，未冒险启动） | — |
| 前端 web `tsc --noEmit` | 未跑（磁盘阻塞） | — |
| core / ui / logging / BFF / orchestrator / knowledge-platform / data-platform / config / vteRisk / vteFactorExtract / medical-tools bun:test | 未跑（磁盘阻塞） | — |
| knowledge 子串批次 | 未跑（磁盘阻塞）；既有 3 例 templateCatalog 污染观察项维持原状，未定位根因前不动源码与断言 | — |
| services-python pytest | 未跑（磁盘阻塞） | — |
| Java 聚合 `mvn -B test`（services-java） | **继续顺延**：磁盘不足，未跑；待空间释放后补跑，取真实 Test Files / Tests / Failures / Errors / Duration / 退出码 | — |
| web 全量 vitest | **继续顺延**：磁盘不足，未跑；未沿用历史 182 文件 / 1466 测试数字 | — |

## 四、磁盘阻塞与可释放空间（需外部决策）
可安全自动清理的 Temp 陈旧散件与可重建缓存本轮已基本清空；当前 Free 仍卡在 0.58GB。剩余大头中，以下两类**属用户数据 / 不可逆操作，本轮未自行删除，需用户明确授权后再清理**：

- **回收站（`C:\$Recycle.Bin`）约 5.68GB**：清空回收站为永久删除、不可恢复，需用户确认其中无待还原文件后再执行。
- **Downloads 旧安装包约 2.8GB**（`C:\Users\lenovo\Downloads`，均为 2026/8–9 月遗留）：
  - `doubao_work_desktop_..._v2030005_...exe` 981.43MB（2026/9/21）
  - `VALORANT_CN_installer_v2.14.3.409_...exe` 456.45MB ×3（2026/8/7，重复副本）
  - `kimi_3.2.6.exe` 442.02MB ×2（2026/9/8，重复副本）
- 其余保留大头为运行时与应用数据：`jlai` PG 运行时 771.68MB、workbuddy 沙箱 113.37MB、Tencent 30.25MB，不属可清理范围。

> 输入需求：若需快速解除磁盘阻塞，请授权清空回收站、或确认删除 Downloads 内上述旧安装包（尤其两个 VALORANT 重复副本与两个 kimi 重复副本）；释放后下一轮即可按阈值恢复轻量补测与门禁取证。

## 五、源码 / 测试改动说明
- 本轮**未改动任何业务源码 / 默认值 / 契约 / 返回形态**；未改动既有测试断言与等待时长。
- 本轮**未新增测试文件**；暂存区为空，无代码侧提交内容。
- 未放宽断言、未跳过用例、未伪造通过；未在空间不足时冒险跑门禁导致 EPIPE / OOM。

## 六、红线复核
- 未升级 Bun/Node/依赖版本，未切 TS6 试点；未改四套漂移 DDL（256/349/350/369）与 339 选型、role_permissions 事实来源、medical-qc 契约、369 快照回写、350 旧表、限流选项 B。
- 未 ALTER/DROP 表、未回填、未改上线契约、未放松生产限流；推送与日志未回显 token / 口令 / 密钥。
- monolith 117 个 `@SpringBootTest` 待 JDK21 工具链 + PG 可达；审计链 seq1647 待测试库授权与备份——具备条件前不动，未伪造测试通过。
- BFF `modelHealthProbe` 定时器 flaky 仅作观察项，未放宽断言、未改等待时长、未改业务源码。

## 七、遗留阻塞与下一步
- **首要阻塞：磁盘空间**。Free 0.58GB < 1GB 阈值；待回收站 / Downloads 旧安装包经授权释放，或外部清理非本仓库数据后，下一轮先复量 Free，达标再恢复轻量纯函数甄别补测与单文件 / 轻量 bun 批次实跑。
- **顺延门禁待补跑**：Java `mvn -B test`、web 全量 vitest；空间达标后从落盘 tee 尾部或任务结束输出取真实 Test Files / Tests / Failures / Errors / Duration / 退出码，禁止沿用历史数字。
- **既有 templateCatalog 漂移专项**：源码模板 id 已换代（`OUTPATIENT_LITE` / `CARDIOLOGY_INPATIENT` / `GENERAL_SURGERY_INPATIENT` / `ICU_INPATIENT` / `AI_GENERATED`），既有测试断言仍为旧 id；`fields` 模块级共享引用未深拷贝。待专项对齐模板契约与深拷贝口径后再改测试或源码，本轮不擅动。
- **HybridRetriever 编排专项**：三路召回 + RRF 融合 + rerank 耦合 `KnowledgeGraph` 与术语库注入，分数断言脆弱，继续挂起；待空 graph + 空 termsProvider 注入夹具充分后再评估，RRF/rerank 分数不写死绝对值。
- **其余挂起（维持原状）**：`parseDocument` 多格式分派 / 降级占位、`RuleBasedExtractor`、`buildChunks` 依赖上层夹具；`KnowledgeService` 门面装配、`JsonFileStore` 文件 IO；`lakehouseEtl` 全程 DB 事务；connectors 私有 helper 仅经接入器间接覆盖；python app/api AI 路由耦合 LLM/DB；`ConfigManager` 单例耦合 process.env / zod / 审计通道；`clinicalData` 门面耦合 env/Repository；`outpatientCatalog.searchIcd` 与 BFF aggregator 重复实现绑定静态字典。
- **待拍板项维持挂起**：Bun 升级版本与隔离模型、web TS6 试点 D1–D6、四套 DDL + 339 选型、role_permissions 镜像、medical-qc 契约与权限口径、限流选项 B、`patientBilling.formatMoney` 与 `bill.formatMoney` 是否抽取共享、Switch 文字联动 UX 是否恢复。
