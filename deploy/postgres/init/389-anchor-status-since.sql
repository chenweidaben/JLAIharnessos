-- ---------------------------------------------------------------------------
-- 389: S12-C1 复核队列「进入当前状态时刻」列 + 指标视图口径修正
--
-- 背景（S11 遗留的口径缺陷）：
--   388 的实时视图与 SLA 判定都用 `first_seen_at` 计算滞留时长。对「复核后重开」的条目，
--   这会把「上一次复核之前的时间」也算进当前等待，系统性高估滞留与 SLA 超期。
--
-- 本迁移做三件事（全部幂等，可重复执行）：
--   1) 新增 `status_since timestamptz NOT NULL DEFAULT now()`：每次状态迁移在同一条 UPDATE 里
--      置为 now()，语义是「进入当前状态的时刻」；
--   2) 回填历史行（无法还原真实迁移时刻时的保守策略，见下）；
--   3) `CREATE OR REPLACE VIEW` 重定义 `anchor_gap_metrics_live`（口径改用 status_since），
--      并新增科室维度视图 `anchor_gap_metrics_dept_live`（科室 × 四桶 × 滞留）。
--
-- 回填策略（只对 status_since IS NULL 的行执行一次）：
--   1) 优先取 `anchor_review_events` 中「最近一条 to_status = 当前状态」的事件时刻——精确且能识别重开；
--   2) 次选取行内时间戳：CLAIMED → claimed_at、REVIEWED → reviewed_at、CLOSED → closed_at；
--   3) 兜底 first_seen_at（回填精度不足时的保守下界）。
--   说明：重开会清空 reviewed_at，因此仅凭行内时间戳无法判断 OPEN 行是否重开过；有事件留痕的行用事件，
--   无事件历史行只能用 first_seen_at 近似。回填只影响历史行，新行由状态迁移在同一 UPDATE 内写入 now()。
--
-- 医疗安全：本迁移只改时间口径，不改任何业务状态、不触发通知、不写审计链。
--
-- Copyright (c) 2026 杭州健澜科技有限公司
-- ---------------------------------------------------------------------------

-- 1. 新增列（先可空，回填后再收紧）
ALTER TABLE medmuse.anchor_review_queue
  ADD COLUMN IF NOT EXISTS status_since timestamptz;

-- 2. 回填历史行（幂等：只处理 NULL）
--    首选证据：事件表里「迁移到当前状态」的最后一条事件时刻（REOPENED/CLAIMED/REVIEWED/CLOSED 都有留痕），
--    这也是唯一能识别「重开」的可靠信号（重开会清空 reviewed_at，光看行内时间戳无法区分首次出现与重开）。
--    次选证据：当前状态对应的行内时间戳（claim 用 claimed_at、review 用 reviewed_at、close 用 closed_at）。
--    最后兜底：first_seen_at（回填无法更精确时的保守下界，只影响历史行，不影响新行）。
UPDATE medmuse.anchor_review_queue q
SET status_since = coalesce(
  (
    SELECT max(e.at) FROM medmuse.anchor_review_events e
    WHERE e.queue_id = q.id AND e.to_status = q.status
  ),
  CASE q.status
    WHEN 'CLAIMED'  THEN coalesce(q.claimed_at, q.first_seen_at)
    WHEN 'REVIEWED' THEN coalesce(q.reviewed_at, q.first_seen_at)
    WHEN 'CLOSED'   THEN coalesce(q.closed_at, q.first_seen_at)
    ELSE q.first_seen_at
  END
)
WHERE q.status_since IS NULL;

-- 3. 默认值与 NOT NULL（幂等：列已收紧时跳过）
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'medmuse'
      AND table_name = 'anchor_review_queue'
      AND column_name = 'status_since'
      AND is_nullable = 'YES'
  ) THEN
    ALTER TABLE medmuse.anchor_review_queue
      ALTER COLUMN status_since SET DEFAULT now();
    ALTER TABLE medmuse.anchor_review_queue
      ALTER COLUMN status_since SET NOT NULL;
  END IF;
END $$;

COMMENT ON COLUMN medmuse.anchor_review_queue.status_since IS
  '进入当前状态的时刻：每次迁移在同一 UPDATE 内置 now()；SLA 与滞留时长以此为准';

-- 4. SLA 扫描索引（status + status_since），与 388 的 (status, priority, first_seen_at) 并存
CREATE INDEX IF NOT EXISTS idx_anchor_queue_status_since
  ON medmuse.anchor_review_queue (status, status_since);

-- 5. 实时视图重定义：滞留改 status_since（列与日快照保持一致）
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
  round(avg(EXTRACT(EPOCH FROM (now() - q.status_since)) / 3600)
    FILTER (WHERE q.status <> 'CLOSED')::numeric, 2) AS avg_age_hours,
  round((percentile_cont(0.5) WITHIN GROUP (
    ORDER BY CASE WHEN q.status <> 'CLOSED'
      THEN EXTRACT(EPOCH FROM (now() - q.status_since)) / 3600 END
  ))::numeric, 2) AS median_age_hours
FROM medmuse.anchor_review_queue q
CROSS JOIN (
  SELECT priority FROM (VALUES ('P0'), ('P1'), ('P2'), ('ALL')) AS v(priority)
) p
WHERE p.priority = 'ALL' OR q.priority = p.priority
GROUP BY p.priority;

COMMENT ON VIEW medmuse.anchor_gap_metrics_live IS
  'S12-C1 缺口队列实时指标（全院）：滞留按 status_since 计算，重开不再沿用首次出现时间；closed 不计入滞留';

-- 6. 科室维度实时视图（S12-C2）：科室 × 四桶 × 滞留
CREATE OR REPLACE VIEW medmuse.anchor_gap_metrics_dept_live AS
SELECT
  current_date AS snapshot_date,
  'dept'::text AS scope,
  coalesce(q.department, '-') AS department,
  p.priority,
  count(*) FILTER (WHERE q.status = 'OPEN')     AS open_count,
  count(*) FILTER (WHERE q.status = 'CLAIMED')  AS claimed_count,
  count(*) FILTER (WHERE q.status = 'REVIEWED') AS reviewed_count,
  count(*) FILTER (WHERE q.status = 'CLOSED')   AS closed_count,
  count(*) FILTER (WHERE q.first_seen_at >= date_trunc('day', now())) AS new_count,
  sum(q.occurrence_count)                       AS occurrences,
  round(avg(EXTRACT(EPOCH FROM (now() - q.status_since)) / 3600)
    FILTER (WHERE q.status <> 'CLOSED')::numeric, 2) AS avg_age_hours,
  round((percentile_cont(0.5) WITHIN GROUP (
    ORDER BY CASE WHEN q.status <> 'CLOSED'
      THEN EXTRACT(EPOCH FROM (now() - q.status_since)) / 3600 END
  ))::numeric, 2) AS median_age_hours
FROM medmuse.anchor_review_queue q
CROSS JOIN (
  SELECT priority FROM (VALUES ('P0'), ('P1'), ('P2'), ('ALL')) AS v(priority)
) p
WHERE (p.priority = 'ALL' OR q.priority = p.priority)
  AND q.department IS NOT NULL
  AND q.department <> '-'
GROUP BY coalesce(q.department, '-'), p.priority;

COMMENT ON VIEW medmuse.anchor_gap_metrics_dept_live IS
  'S12-C2 缺口队列实时指标（科室维度）：无科室归属的行不进入科室视图（仍计入全院视图）';
