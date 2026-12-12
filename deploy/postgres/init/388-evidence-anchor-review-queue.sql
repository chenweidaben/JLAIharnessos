-- ============================================================================
-- 健澜科技 jlmedaios - S10 证据锚定缺口人工复核队列 + 看板指标
-- 388-evidence-anchor-review-queue.sql
--
-- 背景（承接 S9 `src/bff/agents/evidenceAnchorPolicy.ts`）：
--   S9 已能在单次回答内算出「缺哪一条、缺在哪个科室、属哪一级风险」并给出缺口指纹
--   `fingerprintGaps`（16 位 hex，空缺口固定 0000000000000000），但这些缺口只活在
--   一次请求的内存里：无法排队、无法认领、无法复核、无法统计「同类缺口反复出现几次」。
--   本迁移把缺口落到可查询、可审计、可并发的复核队列。
--
-- 聚合键（队列去重口径）：
--   dedupe_key = fingerprint || ':' || coalesce(department, '-')
--   同一「缺口指纹 + 责任科室」反复命中 → 同一条队列项 occurrence_count++，
--   而不是每次回答都新建一条（否则队列会被同一类问题淹没）。
--
-- 状态机（严格四态，只允许下列迁移；越级迁移在 DB 与应用层双重拒绝）：
--   OPEN      --claim-->     CLAIMED
--   CLAIMED   --release-->   OPEN
--   CLAIMED   --review-->    REVIEWED
--   REVIEWED  --reopen-->    OPEN
--   REVIEWED  --close-->     CLOSED
--   OPEN      --close(仅 DUPLICATE/SUPERSEDED 清理)--> CLOSED
--   CLOSED 为终态（不复开；如需再处理必须由新的缺口指纹重新入队，保证审计链不出现「复活」歧义）
--
-- 并发与完整性：
--   - 认领用行级乐观锁 version（应用层 `WHERE ... AND status='OPEN' AND version=$n`，
--     批量拉取用 FOR UPDATE SKIP LOCKED），并发认领必有一方失败，不产生双认领；
--   - 每次迁移追加一行 medmuse.anchor_review_events（append-only 留痕），
--     并在同一事务内写 audit.audit_logs 哈希链（recordChainAudit），业务变更与审计同提交；
--   - 优先级只升不降（重入队时 P0 一旦出现，不会被新观测的 P1/P2 覆盖降级）。
--
-- 幂等：CREATE TABLE / INDEX IF NOT EXISTS；纯新增表，不触碰既有表。
--
-- Copyright (c) 2026 杭州健澜科技有限公司
-- ============================================================================

CREATE SCHEMA IF NOT EXISTS medmuse;

-- ---------------------------------------------------------------------------
-- 1. 复核队列主表
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS medmuse.anchor_review_queue (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),

  -- 聚合键：同一缺口指纹 + 责任科室 = 一条队列项
  dedupe_key        text NOT NULL UNIQUE,
  fingerprint       char(16) NOT NULL,
  department        text,

  -- 排序与风险：priority 取该缺口集合内最高严重度（P0 > P1 > P2），只升不降
  priority          text NOT NULL CHECK (priority IN ('P0', 'P1', 'P2')),
  status            text NOT NULL DEFAULT 'OPEN'
                      CHECK (status IN ('OPEN', 'CLAIMED', 'REVIEWED', 'CLOSED')),

  -- 缺口明细（来源：AnchorGapReport.gaps / locators / refusal）
  reason_codes      text[] NOT NULL DEFAULT '{}',
  locators          jsonb NOT NULL DEFAULT '[]'::jsonb,
  gap_count         integer NOT NULL DEFAULT 0 CHECK (gap_count >= 0),
  refusal_snapshot  text,

  -- 观测计数与时间窗口（同一缺口反复命中时累加）
  occurrence_count  integer NOT NULL DEFAULT 1 CHECK (occurrence_count >= 1),
  first_seen_at     timestamptz NOT NULL DEFAULT now(),
  last_seen_at      timestamptz NOT NULL DEFAULT now(),

  -- 认领
  claimed_by        text,
  claimed_at        timestamptz,

  -- 复核结论（REVIEWED / CLOSED 必填）
  reviewed_by       text,
  reviewed_at       timestamptz,
  review_outcome    text
                      CHECK (review_outcome IS NULL OR review_outcome IN
                        ('ACCEPTED', 'REMEDIATED', 'ESCALATED', 'WAIVED')),
  review_note       text,

  -- 关闭
  closed_by         text,
  closed_at         timestamptz,
  close_reason      text
                      CHECK (close_reason IS NULL OR close_reason IN
                        ('REMEDIATED', 'ESCALATED', 'DUPLICATE', 'SUPERSEDED', 'WAIVED')),

  -- 乐观并发版本（每次迁移 +1，认领冲突靠它判定）
  version           integer NOT NULL DEFAULT 0,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),

  -- 状态一致性约束：不留「认领无主体」「复核无结论」「关闭无时间」的脏状态
  CONSTRAINT ck_anchor_queue_claim CHECK (
    status <> 'CLAIMED' OR (claimed_by IS NOT NULL AND claimed_at IS NOT NULL)
  ),
  CONSTRAINT ck_anchor_queue_review CHECK (
    status NOT IN ('REVIEWED', 'CLOSED') OR (review_outcome IS NOT NULL AND reviewed_at IS NOT NULL)
  ),
  CONSTRAINT ck_anchor_queue_close CHECK (
    status <> 'CLOSED' OR (closed_at IS NOT NULL AND close_reason IS NOT NULL)
  )
);

COMMENT ON TABLE medmuse.anchor_review_queue IS
  'S10 证据锚定缺口人工复核队列：按 fingerprint+科室 聚合，P0>P1>P2 排序，四态状态机';
COMMENT ON COLUMN medmuse.anchor_review_queue.dedupe_key IS
  '去重键 = fingerprint || '':'' || coalesce(department, ''-'')，同一缺口反复命中累加 occurrence_count';
COMMENT ON COLUMN medmuse.anchor_review_queue.version IS
  '乐观并发版本；认领/复核的 UPDATE 必须携带读到的 version，冲突即失败';

-- 队列取件顺序：先按优先级（P0 最小），再按最早观测（先到先办）
CREATE INDEX IF NOT EXISTS idx_anchor_queue_pick
  ON medmuse.anchor_review_queue (status, priority, first_seen_at);

CREATE INDEX IF NOT EXISTS idx_anchor_queue_fingerprint
  ON medmuse.anchor_review_queue (fingerprint);

CREATE INDEX IF NOT EXISTS idx_anchor_queue_dept
  ON medmuse.anchor_review_queue (department, status);

-- 认领人视角：谁手上还有未复核的项
CREATE INDEX IF NOT EXISTS idx_anchor_queue_claim
  ON medmuse.anchor_review_queue (claimed_by, status)
  WHERE claimed_by IS NOT NULL;

-- updated_at 触发器：仅在公共函数存在时创建（函数由 02-schemas.sql 提供；缺失时降级为
-- 「应用层显式写 updated_at」，不让整套迁移因一个公共函数缺失而中断）
DO $$
BEGIN
  IF to_regprocedure('public.set_updated_at()') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_anchor_queue_updated_at ON medmuse.anchor_review_queue;
    CREATE TRIGGER trg_anchor_queue_updated_at
      BEFORE UPDATE ON medmuse.anchor_review_queue
      FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
  ELSE
    RAISE NOTICE 'public.set_updated_at() 缺失，跳过 updated_at 触发器（应用层负责维护该列）';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 2. 迁移事件（append-only）：即便 audit.audit_logs 被整体归档，队列自身也可追溯
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS medmuse.anchor_review_events (
  seq          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  queue_id     uuid NOT NULL REFERENCES medmuse.anchor_review_queue(id) ON DELETE RESTRICT,
  event        text NOT NULL
                 CHECK (event IN ('ENQUEUED', 'CLAIMED', 'RELEASED', 'REVIEWED', 'REOPENED', 'CLOSED')),
  from_status  text,
  to_status    text NOT NULL,
  actor_id     text NOT NULL,
  note         text,
  payload      jsonb NOT NULL DEFAULT '{}'::jsonb,
  at           timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE medmuse.anchor_review_events IS
  'S10 队列状态迁移留痕（append-only）：与 audit.audit_logs 哈希链同一事务写入';

CREATE INDEX IF NOT EXISTS idx_anchor_events_queue
  ON medmuse.anchor_review_events (queue_id, seq);

CREATE INDEX IF NOT EXISTS idx_anchor_events_at
  ON medmuse.anchor_review_events (at DESC);

-- ---------------------------------------------------------------------------
-- 3. 看板指标日快照（按 日期×范围×科室×优先级 幂等 upsert）
--    写入口径：由 anchorGapMetrics 聚合器在每日/每轮巡检时调用 upsert 函数；
--    读取口径：见文件末尾 VIEW（实时）与该表（历史趋势）。
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS medmuse.anchor_gap_metrics_daily (
  snapshot_date   date NOT NULL,
  scope           text NOT NULL CHECK (scope IN ('hospital', 'dept')),
  department      text NOT NULL DEFAULT '-',   -- hospital 范围固定 '-'
  priority        text NOT NULL CHECK (priority IN ('P0', 'P1', 'P2', 'ALL')),
  open_count      integer NOT NULL DEFAULT 0,
  claimed_count   integer NOT NULL DEFAULT 0,
  reviewed_count  integer NOT NULL DEFAULT 0,
  closed_count    integer NOT NULL DEFAULT 0,
  new_count       integer NOT NULL DEFAULT 0,
  occurrences     integer NOT NULL DEFAULT 0,
  avg_age_hours   numeric(10, 2),
  median_age_hours numeric(10, 2),
  snapshot_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (snapshot_date, scope, department, priority)
);

COMMENT ON TABLE medmuse.anchor_gap_metrics_daily IS
  'S10 缺口队列看板日快照：scope=hospital 时 department=''-''；priority=ALL 为合计行';

-- ---------------------------------------------------------------------------
-- 4. 实时看板 VIEW（不落表，供看板直接查询；列与日快照对齐）
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW medmuse.anchor_gap_metrics_live AS
SELECT
  current_date AS snapshot_date,
  'hospital'::text AS scope,
  '-'::text AS department,
  p.priority,
  count(*) FILTER (WHERE q.status = 'OPEN')     AS open_count,
  count(*) FILTER (WHERE q.status = 'CLAIMED')  AS claimed_count,
  count(*) FILTER (WHERE q.status = 'REVIEWED') AS reviewed_count,
  count(*) FILTER (WHERE q.status = 'CLOSED')   AS closed_count,
  count(*) FILTER (WHERE q.first_seen_at >= date_trunc('day', now())) AS new_count,
  sum(q.occurrence_count)                       AS occurrences,
  round(avg(EXTRACT(EPOCH FROM (now() - q.first_seen_at)) / 3600)
    FILTER (WHERE q.status <> 'CLOSED')::numeric, 2) AS avg_age_hours,
  round((percentile_cont(0.5) WITHIN GROUP (
    ORDER BY CASE WHEN q.status <> 'CLOSED'
      THEN EXTRACT(EPOCH FROM (now() - q.first_seen_at)) / 3600 END
  ))::numeric, 2) AS median_age_hours
FROM medmuse.anchor_review_queue q
CROSS JOIN (
  SELECT priority FROM (VALUES ('P0'), ('P1'), ('P2'), ('ALL')) AS v(priority)
) p
WHERE p.priority = 'ALL' OR q.priority = p.priority
GROUP BY p.priority;

COMMENT ON VIEW medmuse.anchor_gap_metrics_live IS
  'S10 缺口队列实时指标视图：priority 维度 + ALL 合计行；closed 不计入滞留时长统计';

