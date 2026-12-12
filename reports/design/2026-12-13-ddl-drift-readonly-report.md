# 四套漂移 DDL 只读一致性比对报告（S17-C4）

> **红线声明：本报告全程只读，未执行任何 CREATE / ALTER / DROP / INSERT / UPDATE / DELETE / TRUNCATE，未创建数据库，未写入 `audit.*`，未改动 `.env`，未对院内主库写入任何数据。**
> **选型待用户拍板，本报告不改库。** 所有差异结论均可由迁移文件原文行号与 `pg_catalog` / `information_schema` 实况逐条对上；探针脚本不包含任何写语句。

## 1. 元信息

| 项 | 值 |
| --- | --- |
| 仓库根目录 | `D:\jianlan-repos\JLAIharnessos` |
| 分支 | `consult-agent-m86` |
| HEAD | `b53c6b8a7265c724f572c5bd3cba0a1a31facb8b` |
| 取数时间 | 2026-12-13（UTC+8），探针输出自带 ISO 时间戳 |
| 集群 | `127.0.0.1:5433`，用户 `postgres` |
| 比对库 | `jl_s10_it`（集成库）、`jlmedaios`（院内主库，仅只读） |
| 取数方式 | `psql.exe` 只读查询 + 可复现探针 `scripts/ci/ddl-drift-probe.ts`（Bun 运行，连接层 `default_transaction_read_only = on`） |
| 门禁状态 | 本次未跑 tsc / lint / 单测 / 集成测试（按要求由主流程统一跑）；未 `git add/commit/push` |

### 1.1 文件号口径校正（重要）

任务书点名的迁移文件 `256 / 339 / 349 / 350 / 369` 在仓库内**确实存在**，但它们声明的是随访、数字孪生、满意度、数据治理、运营分析等模块；任务书要求比对的四个锚定对象（`anchor_review_queue` / `anchor_review_events` / `anchor_gap_metrics_live` / `anchor_alert_ledger`）实际由以下文件定义：

| 锚定对象 | 实际声明文件 | 仓库预检口径（`tests/integration/_preflight.ts` L26-31） |
| --- | --- | --- |
| `medmuse.anchor_review_queue` | `388-evidence-anchor-review-queue.sql`（+ `389` 加列） | 映射 `388` |
| `medmuse.anchor_review_events` | `388-evidence-anchor-review-queue.sql` | 映射 `388` |
| `medmuse.anchor_gap_metrics_live`（视图） | `388` 初版 → `389` 重定义 | 映射 `388` |
| `medmuse.anchor_alert_ledger` | `390-anchor-alert-ledger.sql` | 映射 `390` |

本报告对两组文件**都做了清单解析与实况核对**：锚定四对象为核心比对组，其余五套为「声明了但落地情况待核」的旁证组。

## 2. 迁移文件 DDL 声明清单（声明侧基线）

### 2.1 锚定闭环（388 / 389 / 390）

#### 2.1.1 `medmuse.anchor_review_queue`（复核队列主表）— 388 L42-100，389 L28-29、L52-66

- **列（声明 26 个）**：`id` uuid PK 默认 `gen_random_uuid()`；`dedupe_key` text NOT NULL UNIQUE；`fingerprint` char(16) NOT NULL；`department` text 可空；`priority` text NOT NULL；`status` text NOT NULL 默认 `'OPEN'`；`reason_codes` text[] NOT NULL 默认 `'{}'`；`locators` jsonb NOT NULL 默认 `'[]'`；`gap_count` integer NOT NULL 默认 0；`refusal_snapshot` text 可空；`occurrence_count` integer NOT NULL 默认 1；`first_seen_at` / `last_seen_at` timestamptz NOT NULL 默认 `now()`；`claimed_by` / `claimed_at` 可空；`reviewed_by` / `reviewed_at` / `review_outcome` / `review_note` 可空；`closed_by` / `closed_at` / `close_reason` 可空；`version` integer NOT NULL 默认 0；`created_at` / `updated_at` timestamptz NOT NULL 默认 `now()`；**`status_since` timestamptz（389 新增，先可空回填后收紧为 NOT NULL DEFAULT `now()`）**。
- **约束（声明 11 个）**：PK(id)；UNIQUE(dedupe_key)；CHECK `priority ∈ {P0,P1,P2}`；CHECK `status ∈ {OPEN,CLAIMED,REVIEWED,CLOSED}`；CHECK `gap_count ≥ 0`；CHECK `occurrence_count ≥ 1`；CHECK `review_outcome IS NULL OR ∈ {ACCEPTED,REMEDIATED,ESCALATED,WAIVED}`；CHECK `close_reason IS NULL OR ∈ {REMEDIATED,ESCALATED,DUPLICATE,SUPERSEDED,WAIVED}`；`ck_anchor_queue_claim`；`ck_anchor_queue_review`；`ck_anchor_queue_close`。
- **索引（声明 5 个二级索引）**：`idx_anchor_queue_pick(status, priority, first_seen_at)`；`idx_anchor_queue_fingerprint(fingerprint)`；`idx_anchor_queue_dept(department, status)`；`idx_anchor_queue_claim(claimed_by, status) WHERE claimed_by IS NOT NULL`；`idx_anchor_queue_status_since(status, status_since)`（389）。
- **触发器（条件性声明）**：`trg_anchor_queue_updated_at`，388 L126-136 的 `DO` 块仅当 `public.set_updated_at()` 存在时才创建；函数缺失时降级为「应用层显式写 `updated_at`」。

#### 2.1.2 `medmuse.anchor_review_events`（迁移事件表，append-only）— 388 L141-152

- **列（声明 9 个）**：`seq` bigint GENERATED ALWAYS AS IDENTITY PK；`queue_id` uuid NOT NULL FK → `anchor_review_queue(id)` ON DELETE RESTRICT；`event` text NOT NULL；`from_status` text 可空；`to_status` text NOT NULL；`actor_id` text NOT NULL；`note` text 可空；`payload` jsonb NOT NULL 默认 `'{}'`；`at` timestamptz NOT NULL 默认 `now()`。
- **约束（声明 3 个）**：PK(seq)；FK(queue_id) RESTRICT；CHECK `event ∈ {ENQUEUED,CLAIMED,RELEASED,REVIEWED,REOPENED,CLOSED}`。
- **索引（声明 2 个）**：`idx_anchor_events_queue(queue_id, seq)`；`idx_anchor_events_at(at DESC)`。

#### 2.1.3 `medmuse.anchor_gap_metrics_daily`（看板日快照表）— 388 L168-183

- **列（声明 13 个）**：`snapshot_date` date NOT NULL；`scope` text NOT NULL；`department` text NOT NULL 默认 `'-'`；`priority` text NOT NULL；`open_count` / `claimed_count` / `reviewed_count` / `closed_count` / `new_count` / `occurrences` integer NOT NULL 默认 0；`avg_age_hours` / `median_age_hours` numeric(10,2) 可空；`snapshot_at` timestamptz NOT NULL 默认 `now()`。
- **约束（声明 3 个）**：PK(snapshot_date, scope, department, priority)；CHECK `scope ∈ {hospital,dept}`；CHECK `priority ∈ {P0,P1,P2,ALL}`。

#### 2.1.4 `medmuse.anchor_gap_metrics_live`（全院实时视图）— 388 L191-214 初版，389 L76-99 重定义

- 输出列 12 个：`snapshot_date, scope, department, priority, open_count, claimed_count, reviewed_count, closed_count, new_count, occurrences, avg_age_hours, median_age_hours`。
- **口径演进（冲突点 C-1）**：388 初版滞留时长按 `first_seen_at` 计算；389 重定义改为按 `status_since` 计算（修正「复核后重开」高估滞留的 SLA 缺陷）。

#### 2.1.5 `medmuse.anchor_gap_metrics_dept_live`（科室维度实时视图）— 389 L105-130

- 输出列 12 个，口径同 389 版全院视图；过滤 `department IS NOT NULL AND department <> '-'`。

#### 2.1.6 `medmuse.anchor_alert_ledger`（告警留痕台账）— 390 L21-59、L62-76

- **列（声明 21 个）**：`id` uuid PK 默认 `gen_random_uuid()`；`kind` text NOT NULL；`priority` text NOT NULL；`department` text NOT NULL 默认 `'-'`；`window_start` timestamptz NOT NULL；`window_hours` integer NOT NULL 默认 24；`trigger_count` integer NOT NULL；`sample_ids` text[] NOT NULL 默认 `'{}'`；`status` text NOT NULL 默认 `'OPEN'`；`escalation_level` integer NOT NULL 默认 0；`first_detected_at` / `last_detected_at` timestamptz NOT NULL；`detections` integer NOT NULL 默认 1；`acked_by` / `acked_at` / `resolved_by` / `resolved_at` / `note` 可空；`version` integer NOT NULL 默认 0；`created_at` / `updated_at` timestamptz NOT NULL 默认 `now()`。
- **约束（声明 9 个）**：PK(id)；CHECK `kind ∈ {SLA_OVERDUE,P0_BACKLOG}`；CHECK `priority ∈ {P0,P1,P2,ALL}`；CHECK `status ∈ {OPEN,ACKED,ESCALATED,RESOLVED}`；CHECK `window_hours BETWEEN 1 AND 720`；CHECK `trigger_count ≥ 0 AND detections ≥ 1 AND escalation_level ≥ 0`；CHECK `status <> 'ACKED' OR (acked_by/acked_at 非空)`；CHECK `status <> 'RESOLVED' OR (resolved_by/resolved_at 非空)`；UNIQUE(kind, priority, department, window_start, window_hours)。
- **索引（声明 2 个二级索引）**：`idx_anchor_alert_ledger_window(window_start DESC)`；`idx_anchor_alert_ledger_status(status, window_start DESC)`。
- **函数 + 触发器**：`medmuse.touch_anchor_alert_ledger()` plpgsql 函数（390 L62-71）；`trg_anchor_alert_ledger_updated_at` BEFORE UPDATE 触发器（390 L73-76），仅在内容真变化时推进 `updated_at`。

### 2.2 任务书点名的其余五套（旁证组）

| 迁移文件 | 声明对象 | 关键声明 |
| --- | --- | --- |
| `256-follow-up.sql` | `clinical.follow_up_plans`（L9-29，14 列，3 索引）、`clinical.follow_up_reminders`（L36-45，8 列，1 索引） | 随访计划 / 提醒记录，含 FK 到 visits / patients / plans |
| `339-twin-deep.sql` | `meta.room_layout` 扩展 4 列（L33-37）：`building_kind`、`zone_type`、`crowd_baseline`、`route_weight`；4 个 CHECK（L40-52）；索引 `idx_room_layout_kind`（L55-56） | 基座表 `meta.room_layout` 需先存在，本迁移只做 ALTER + 种子 |
| `349-satisfaction-deep.sql` | `clinical.satisfaction_surveys` 扩展 9 列（L97-106）：`channel`、`emotion_label`、`emotion_score`、`five_why_chain`、`root_cause_code`、`pdca_phase`、`nps_score`、`nps_category`、`benchmark_dept`；4 个枚举类型（L42-92）；4 个索引（L119-134） | 基座表需先存在；枚举 `satisfaction_channel / emotion_label / pdca_phase / nps_category` |
| `350-data-governance.sql` | `meta.data_quality_rule`（L28-56，16 列，PK `rule_code`，3 CHECK，4 索引 L58-65） | 治理制度规则库，含种子规则 upsert（L70-165） |
| `369-ops-analysis.sql` | `medmuse.ops_metric` 扩展 5 列（L26-31）：`mom_value`、`yoy_value`、`forecast_value`、`forecast_confidence`、`benchmark_rank`；索引 `ops_metric_dept_metric_period_idx`（L40-41）；视图 `medmuse.v_ops_trend`（L46-65）；表 `medmuse.ops_forecast`（L72-93，16 列，1 UNIQUE，2 索引 L95-98） | 基座 `ops_metric` 需先存在 |

## 3. 线上实况快照（只读取数）

### 3.1 锚定对象存在性与行数

| 对象 | 类型 | `jl_s10_it` 存在 | 行数 | `jlmedaios` 存在 | 行数 |
| --- | --- | --- | --- | --- | --- |
| `medmuse.anchor_review_queue` | 表 | 是 | 0 | 是 | 0 |
| `medmuse.anchor_review_events` | 表 | 是 | 0 | 是 | 0 |
| `medmuse.anchor_gap_metrics_daily` | 表 | 是 | 2 | 是 | 0 |
| `medmuse.anchor_gap_metrics_live` | 视图 | 是 | — | 是 | — |
| `medmuse.anchor_gap_metrics_dept_live` | 视图 | 是 | — | 是 | — |
| `medmuse.anchor_alert_ledger` | 表 | 是 | 3 | 是 | 0 |

- 两库 6 个锚定关系**全部存在**；未发现声明外的多余锚定表/视图（集成库 `medmuse` 仅这 4 张锚定表；院内库为既有遗留表 + 4 张锚定表）。
- 行数差异属**数据落地差异，不是 DDL 漂移**：集成库有 2 条日快照、3 条台账；院内主库四表均为 0（遵守院内库零写入红线）。

### 3.2 锚定对象结构核对结果（声明 vs 实况）

| 核对维度 | `jl_s10_it` | `jlmedaios` | 说明 |
| --- | --- | --- | --- |
| 列数量 / 类型 / 可空 / 默认值 | 队列 26、事件 9、日快照 13、台账 21，与声明一致 | 同左，逐项一致 | 含 `fingerprint bpchar(16)`、`avg/median_age_hours numeric(10,2)`、数组/jsonb 默认值等；未发现列缺失、类型漂移、可空性反转或默认值不符 |
| 约束 | 队列 11、事件 3、日快照 3、台账 9，定义原文与声明一致 | 同左，逐项一致 | PK / FK(RESTRICT) / UNIQUE / 全部 CHECK 定义原文均对齐，无缺失、无多余约束 |
| 索引 | 队列 5 二级索引、事件 2、台账 2，定义原文一致 | 同左，逐项一致 | 含部分索引 `idx_anchor_queue_claim` 与 389 新增 `idx_anchor_queue_status_since`；无缺失、无多余二级索引 |
| 视图定义 | 两视图均为 **389 口径**（滞留按 `status_since`） | 同左 | 未回退到 388 初版 `first_seen_at` 口径；两库视图定义空白归一化后一致 |
| 台账函数 / 触发器 | `touch_anchor_alert_ledger` 函数在；`trg_anchor_alert_ledger_updated_at` 在 | 同左 | 390 独立函数路径在两库都落地 |
| 队列 `updated_at` 触发器 | **缺失**（条件性降级） | 在（`trg_anchor_queue_updated_at`，已启用，执行 `set_updated_at()`） | 根因见 D-1 |

### 3.3 环境基座旁证（非目标对象，仅作根因说明）

| 项 | `jl_s10_it` | `jlmedaios` |
| --- | --- | --- |
| `public.set_updated_at()` | 不存在（`public` 模式无用户自定义函数） | 存在（另有 `bind_updated_at`） |
| `audit.audit_logs` 行数 | 719 | 10 |
| `audit.events` | 关系不存在 | 2894 行 |

> 审计链计数仅为环境背景；本次未对 `audit.*` 做任何写入。审计链挂钩在未获授权前保持断开（与 390 文件头设计一致）。

## 4. 逐项差异清单（可溯源）

### 4.1 锚定闭环核心组

| 编号 | 级别 | 差异 | 集成库实况 | 院内库实况 | 声明侧依据 | 溯源 |
| --- | --- | --- | --- | --- | --- | --- |
| D-1 | 低（L1，条件性） | 队列 `updated_at` 触发器仅在公共函数存在时创建；集成库缺函数 → 触发器未建，院内库函数在 → 触发器在 | 触发器 0 个；`set_updated_at()` 不存在 | 触发器 1 个 `trg_anchor_queue_updated_at`；函数存在 | 388 L126-136 `DO` 块条件创建；代码层所有队列 UPDATE 均显式 `SET updated_at = now()`（`src/db/repositories/anchorReviewRepo.ts` L351/379/407/441/484/515） | `pg_trigger` / `pg_proc` 实况 |
| D-2 | 提示（数据态，非 DDL） | 日快照 2 行、台账 3 行仅在集成库；院内库四表全 0 | daily=2、ledger=3 | daily=0、ledger=0 | 388 L168 / 390 L21 为结构声明，不含种子 | `count(*)` 只读统计 |
| D-3 | 提示（环境基座） | 两库公共函数基座、`audit.events` 关系不对齐 | 无 `audit.events`；`public` 无自定义函数 | 有 `audit.events`；`public.set_updated_at()` 在 | 非锚定对象，仅记录分叉事实 | `pg_proc` / `pg_class` |

**锚定组差异计数（声明 DDL → 两库实况）**

| 维度 | `jl_s10_it` | `jlmedaios` |
| --- | --- | --- |
| 对象缺失 | 0 | 0 |
| 多出对象 | 0 | 0 |
| 列差异 | 0 | 0 |
| 索引差异 | 0 | 0 |
| 约束差异 | 0 | 0 |
| 触发器条件性差异 | 1（D-1） | 0 |
| 视图口径差异 | 0（均为 389 口径） | 0 |

### 4.2 旁证组（256 / 339 / 349 / 350 / 369）落地情况

| 声明对象 | `jl_s10_it` | `jlmedaios` | 差异性质 |
| --- | --- | --- | --- |
| `clinical.follow_up_plans`（256） | 缺失 | 缺失 | 对象未迁移 |
| `clinical.follow_up_reminders`（256） | 缺失 | 缺失 | 对象未迁移 |
| `meta.room_layout`（339 基座 + 4 深化列 + 1 索引） | 基座缺失（`meta` 模式 0 张表） | 基座缺失（`meta` 下 7 张表：data_lineage / dq_results / dq_rules / dq_runs / etl_job_runs / etl_jobs / field_classification，无 room_layout） | 基座未迁移，ALTER 与索引无从落地 |
| `clinical.satisfaction_surveys` 基座（349 前提） | 缺失 | 基座在（21 个基础列、16 个约束、7 个旧索引） | 仅院内库有旧基座 |
| 349 深化 9 列 + 4 枚举 + 4 深化索引 | 基座缺失，列/枚举/索引无从落地 | 9 个深化列全部缺失；4 个枚举类型全部缺失；`idx_satisfaction_channel_time / emotion / nps / pdca` 4 个深化索引缺失 | 部分基座上的增量迁移未执行 |
| `meta.data_quality_rule`（350） | 缺失 | 缺失 | 对象未迁移 |
| `medmuse.ops_metric` 基座 + 5 深化列（369） | 基座缺失 | 基座缺失（`medmuse` 36 张表无 ops_metric） | 基座未迁移 |
| `medmuse.ops_forecast`（369） | 缺失 | 缺失 | 对象未迁移 |
| `medmuse.v_ops_trend` 视图（369） | 缺失 | 缺失 | 对象未迁移 |

**旁证组计数**：集成库缺失声明对象 8 个；院内库缺失声明对象 7 个 + 1 个部分落地（问卷旧基座在、深化层缺 9 列 / 4 枚举 / 4 索引）。旁证组列差异仅在院内库问卷表可量化：缺 9 个深化列；索引差异：缺 4 个深化索引；约束差异：0（旧基座自带约束与 349 声明不冲突）。

## 5. 四套（锚定对象）相互冲突点与跨迁移耦合点

- **C-1 视图口径两代定义并存于迁移历史**：388 用 `first_seen_at` 算滞留，389 用 `status_since` 重定义同一视图。两库实况均为 389 口径，说明 389 已执行；风险在于**迁移顺序**：若某环境只跑到 388 未跑 389，视图会回退到高估滞留的旧口径，队列状态机重开场景下 SLA 判定失真。
- **C-2 389 加列 → 回填 → 收紧的三段式耦合**：先 `ADD COLUMN IF NOT EXISTS status_since`（可空），再 `UPDATE` 回填，最后 `DO` 块内 `SET DEFAULT now()` + `SET NOT NULL`。回填未完成就收紧会触碰 NULL 行；两库实况 `status_since` 均为 NOT NULL DEFAULT `now()`，且队列为 0 行，未复现该风险，但重放到有历史行的环境时需关注。
- **C-3 同一迁移文件在不同基座上产生不同触发器结构**：388 队列触发器依赖 `public.set_updated_at()`，函数有无决定触发器建不建；这正是 D-1 两库分叉的根因。同一份幂等 SQL 在两类基座上结构不一致，属于环境条件分支，而非脚本缺陷。
- **C-4 两种 `updated_at` 维护写法并存**：388 队列走公共 `set_updated_at()` 触发器（条件性），390 台账走 `medmuse.touch_anchor_alert_ledger()` 独立函数（内容变化才推进）。两条路径口径不统一，属低优先级技术债，不影响当前正确性。
- **C-5 任务书文件号与对象映射漂移**：任务书按 256/339/349/350/369 点名，锚定对象实际落在 388/389/390；`_preflight.ts` 已按 388/390 映射。后续巡检口径应以仓库 SQL 正文 + `_preflight.ts` 为准，避免按旧编号找空文件。

## 6. 风险分级

| 级别 | 编号 | 事项 | 影响判断 |
| --- | --- | --- | --- |
| 高（H） | — | 未发现 | 锚定四对象无列/约束/索引损坏，无孤儿外键，视图引用有效，未见约束被绕过 |
| 中（M1） | — | 旁证组 256/339/350/369 整套对象未在两库落地；349 深化层在院内库旧基座上未执行 | 若应用代码引用这些表/列，运行期会报 relation/column 缺失；需先确认这些模块是否在当前发布范围 |
| 中（M2） | D-3 | 两库基座不对齐（公共函数、`audit.events` 有无） | 同一份迁移重放可能产出分叉结构；环境基线需先归一 |
| 低（L1） | D-1 | 集成库队列触发器条件性缺失 | `updated_at` 由应用层显式写入兜底；仅当绕过仓储层直接 SQL 改队列时，`updated_at` 可能不自动刷新 |
| 低（L2） | C-4 | 两种 updated_at 触发器写法并存 | 技术债，当前行为正确 |
| 提示 | D-2 | 院内库锚定表零数据 | 符合零写入红线；非结构问题 |

## 7. 选型建议（至少两方案，含代价与回滚）

> 以下方案仅为选项对比，**最终选型待用户拍板；本报告与探针均不改库**。任何对院内主库的写操作都需单独审批，审计链未授权前不写 `audit.*`。

### 方案 A（推荐先行）：冻结只读基线 + 环境/范围核对，暂不动库

- **做法**：以 388/389/390 为锚定结构基线，用探针把两库快照固化为基线清单；逐项核对旁证组（256/339/349/350/369）对象是否属于本期发布范围；把 D-1 触发器条件分支、D-3 基座差异记入环境基线说明；集成库如需队列触发器，先确认是否补 `public.set_updated_at()`，不手工补触发器。
- **代价**：以文档核对与人工确认工作为主，无 DDL、无数据迁移；需要产品/交付侧确认旁证模块范围。
- **回滚方式**：纯文档与基线结论，无需回滚；探针命令可随时重取快照与本报告对照。后续若采纳补齐路径，再按方案 B 执行。

### 方案 B（获批后执行）：基座归一后按迁移号顺序受控重放，集成库先行演练

- **做法**：先在集成库补齐公共函数/审计表等基座依赖，按 388 → 389 → 390 顺序重放锚定迁移并回归；旁证组按发布决策单独排期，遵循「先基座、后 ALTER 增量」的依赖顺序（如 339 先有 `room_layout`、349 先有 `satisfaction_surveys`、369 先有 `ops_metric`）；院内库任何结构变更单独走变更窗口与审批。
- **代价**：需要变更窗口、DBA 授权与迁移回归用例；389 回填三段式在有历史行的环境需验证 NULL 收紧；院内库写操作必须先审批。
- **回滚方式**：现有迁移均为 `IF NOT EXISTS` / 幂等可重入；结构回退需另案编写反向 DROP/ALTER 脚本。院内库当前零写入，结构回退不涉及数据挽回；所有变更先在集成库演练通过再议院内库。

### 方案 C（不推荐）：绕过迁移脚本，在院内库手工补对象/列对齐集成库

- **代价**：仓库 SQL 与库内结构再次脱节，迁移版本不可追溯，审计链无法对账；后续重放迁移会产生冲突。
- **回滚方式**：手工对象缺乏版本记录，回滚困难且易遗留残留。

**一句话结论**：锚定四对象结构在两库与迁移声明上一致（列/索引/约束零差异），唯一结构分叉是集成库条件性缺失队列触发器；建议先走方案 A 冻结基线并核对旁证组范围，基座归一与受控重放留待方案 B 获批后执行。

## 8. 可复现只读取数

探针脚本：`scripts/ci/ddl-drift-probe.ts`（仅 SELECT，连接层 `default_transaction_read_only = on`，代码内对写语句前缀二次拦截；不解析、不执行任何 DDL/DML）。

```powershell
# Bun 绝对路径（不在 PATH 时）
$bun = "C:\Users\lenovo\.bun\bin\bun.exe"
$env:PGPASSWORD = "postgres"

# 集成库 — JSON 快照
& $bun run scripts/ci/ddl-drift-probe.ts --database jl_s10_it --format json

# 院内主库 — 只读 Markdown 片段
& $bun run scripts/ci/ddl-drift-probe.ts --database jlmedaios --format markdown
```

可选连接参数：`--url <连接串>`（优先）、`--host`、`--port`、`--user`、`--password`；默认 `127.0.0.1:5433` / `postgres` / `postgres`。退出码：0 正常取数；2 参数或连接错误。

本报告引用的快照由上述命令于取数当日生成；重跑即可复现同口径对照。

## 9. 附：本次未做事项（合规留痕）

- 未执行任何 DDL / DML，未建库，未写 `audit.*`，未改 `.env`；
- 未 `git add` / `commit` / `push`；
- 未运行 tsc / lint / 单测 / 集成测试门禁（由主流程统一执行）；
- 院内主库全程只读，未写入任何业务或审计数据。
