-- ============================================================================
-- 健澜AI原生医院操作系统OS — 809 行处置 A 方案：审计链区间标注（只读视图）
-- 140-audit-segment-view.sql
-- Copyright (c) 2026 杭州健澜科技有限公司
--
-- 定位：**只读**。只建 schema + 两个视图，不写、不改、不删任何既有数据与既有表。
-- 适用：需要单独批准的存量债标注（A 方案）。B 方案（清理 809 行）永不批准，本脚本不含任何清理语句。
--
-- 单一来源：窗口边界 2895..3703 与 `reports/audit/chain-baseline.json` 的
-- `accidentWindow` 逐值一致；改窗口必须先动基线（`--refresh-pin` + 显式声明），
-- 再改本文件 —— 两者不一致时 `scripts/audit/segment-view-dryrun.ts` 直接判红（DDL_WINDOW_MISMATCH）。
--
-- 幂等：`CREATE SCHEMA IF NOT EXISTS` + `CREATE OR REPLACE VIEW`，重跑不报错、不改已存在视图之外的东西。
-- ============================================================================

CREATE SCHEMA IF NOT EXISTS audit_annot;

COMMENT ON SCHEMA audit_annot IS
  '审计链存量债区间标注（只读）：本 schema 只放视图，不放表、不存数据；口径见 docs/ops/audit-809-plan-a.md';

-- 逐行标注：把审计事件按事故窗口切成两段，供值班/报表直接查询，不必各自记边界。
-- 注意：窗口字面量**只出现一处**（内层只算 segment，外层由 segment 派生 debt_label）——
-- 这是"边界只有一个来源"的写法保证：脚本里第二个窗口口径不可能悄悄出现。
CREATE OR REPLACE VIEW audit_annot.events_segment AS
SELECT
  base.seq,
  base.event_id,
  base.occurred_at,
  base.actor_id,
  base.actor_role,
  base.action,
  base.module,
  base.resource_type,
  base.resource_id,
  base.result,
  base.error_code,
  base.tenant_id,
  base.segment,
  CASE
    WHEN base.segment = 'incident-window' THEN '事故窗口存量债（45 天"每次起进程另起一链"形态）'
    ELSE '事故前存量债（更早的同类断链）'
  END AS debt_label
FROM (
  SELECT
    e.seq,
    e.event_id,
    e.occurred_at,
    e.actor_id,
    e.actor_role,
    e.action,
    e.module,
    e.resource_type,
    e.resource_id,
    e.result,
    e.error_code,
    e.tenant_id,
    CASE WHEN e.seq BETWEEN 2895 AND 3703 THEN 'incident-window' ELSE 'pre-incident' END AS segment
  FROM audit.events AS e
) AS base;

COMMENT ON VIEW audit_annot.events_segment IS
  '只读区间标注：segment ∈ {pre-incident, incident-window}；不含任何修复动作，标注不等于修链';

-- 分段汇总：一行一段，数字用于报表引用，避免人工抄数。
CREATE OR REPLACE VIEW audit_annot.segment_stats AS
SELECT
  s.segment,
  count(*)::bigint AS row_count,
  min(s.seq)::bigint AS min_seq,
  max(s.seq)::bigint AS max_seq
FROM audit_annot.events_segment AS s
GROUP BY s.segment;

COMMENT ON VIEW audit_annot.segment_stats IS
  '只读分段汇总：与 reports/audit/chain-baseline.json 的 rowCount/accidentWindow 对账用';
