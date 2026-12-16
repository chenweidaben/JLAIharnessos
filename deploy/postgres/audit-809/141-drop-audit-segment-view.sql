-- ============================================================================
-- 健澜AI原生医院操作系统OS — 809 行处置 A 方案：回滚（撤除区间标注）
-- 141-drop-audit-segment-view.sql
-- Copyright (c) 2026 杭州健澜科技有限公司
--
-- 只撤本方案自己建的两个视图与 `audit_annot` schema：`IF EXISTS` 幂等，
-- 不触碰 `audit.events` / `audit.chain_state` / 任何既有表（出现这类语句即为方案漂移）。
-- 回滚后 `audit` schema 里的数据与链状态保持原样：本方案从不写它们。
-- ============================================================================

DROP VIEW IF EXISTS audit_annot.segment_stats;
DROP VIEW IF EXISTS audit_annot.events_segment;
DROP SCHEMA IF EXISTS audit_annot;
