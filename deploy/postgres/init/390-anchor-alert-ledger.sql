-- ---------------------------------------------------------------------------
-- 390: S12-C3 告警留痕台账（不依赖审计链）
--
-- 背景：
--   S11 的 /alerts/scan 只写进程内事件总线，重启即失；本项目审计链
--   （audit.audit_logs + compute_chain_hash 触发器）在本机被 Application Control 拦截
--   （pgcrypto 58P01），且「审计链 seq1647 备份授权」尚未拍板，因此台账**不得**写入审计链。
--
-- 设计要点（全部幂等）：
--   * 独立表，与队列/事件表解耦：审计链不可用时告警仍然可留痕、可追溯；
--   * 幂等键 = (kind, priority, department, window_start, window_hours)：
--     同一去重窗口内重复扫描只累加 detections/trigger_count，不新增行；
--   * 升级状态机：OPEN → ACKED / ESCALATED / RESOLVED；ESCALATED 可继续升级（level+1），
--     RESOLVED 会被新的同一窗口扫描「重开」为 OPEN（说明该窗口内告警仍在）；
--   * version 列做行级乐观锁，动作请求必须带 version（与队列动作同一口径）；
--   * 不写任何 audit.* 表、不触发外部通知。
--
-- Copyright (c) 2026 杭州健澜科技有限公司
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS medmuse.anchor_alert_ledger (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind              text NOT NULL,
  priority          text NOT NULL,
  department        text NOT NULL DEFAULT '-',
  window_start      timestamptz NOT NULL,
  window_hours      integer NOT NULL DEFAULT 24,
  trigger_count     integer NOT NULL,
  sample_ids        text[] NOT NULL DEFAULT '{}',
  status            text NOT NULL DEFAULT 'OPEN',
  escalation_level  integer NOT NULL DEFAULT 0,
  first_detected_at timestamptz NOT NULL,
  last_detected_at  timestamptz NOT NULL,
  detections        integer NOT NULL DEFAULT 1,
  acked_by          text,
  acked_at          timestamptz,
  resolved_by       text,
  resolved_at       timestamptz,
  note              text,
  version           integer NOT NULL DEFAULT 0,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ck_anchor_alert_kind CHECK (kind IN ('SLA_OVERDUE', 'P0_BACKLOG')),
  CONSTRAINT ck_anchor_alert_priority CHECK (priority IN ('P0', 'P1', 'P2', 'ALL')),
  CONSTRAINT ck_anchor_alert_status CHECK (status IN ('OPEN', 'ACKED', 'ESCALATED', 'RESOLVED')),
  CONSTRAINT ck_anchor_alert_window CHECK (window_hours BETWEEN 1 AND 720),
  CONSTRAINT ck_anchor_alert_count CHECK (trigger_count >= 0 AND detections >= 1 AND escalation_level >= 0),
  CONSTRAINT ck_anchor_alert_acked CHECK (status <> 'ACKED' OR (acked_by IS NOT NULL AND acked_at IS NOT NULL)),
  CONSTRAINT ck_anchor_alert_resolved CHECK (status <> 'RESOLVED' OR (resolved_by IS NOT NULL AND resolved_at IS NOT NULL)),
  CONSTRAINT uq_anchor_alert_window UNIQUE (kind, priority, department, window_start, window_hours)
);

COMMENT ON TABLE medmuse.anchor_alert_ledger IS
  'S12-C3 告警留痕台账：幂等键 (kind,priority,department,window_start,window_hours)；不写审计链，审计挂钩待授权后再接';

CREATE INDEX IF NOT EXISTS idx_anchor_alert_ledger_window
  ON medmuse.anchor_alert_ledger (window_start DESC);
CREATE INDEX IF NOT EXISTS idx_anchor_alert_ledger_status
  ON medmuse.anchor_alert_ledger (status, window_start DESC);

-- 条件触发器：只有内容真的变化时才推进 updated_at（与 388 队列表同一写法，避免 UPDATE 空转）
CREATE OR REPLACE FUNCTION medmuse.touch_anchor_alert_ledger() RETURNS trigger AS $$
BEGIN
  IF (NEW.trigger_count, NEW.status, NEW.escalation_level, NEW.detections, NEW.note)
     IS DISTINCT FROM
     (OLD.trigger_count, OLD.status, OLD.escalation_level, OLD.detections, OLD.note) THEN
    NEW.updated_at := now();
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_anchor_alert_ledger_updated_at ON medmuse.anchor_alert_ledger;
CREATE TRIGGER trg_anchor_alert_ledger_updated_at
  BEFORE UPDATE ON medmuse.anchor_alert_ledger
  FOR EACH ROW EXECUTE FUNCTION medmuse.touch_anchor_alert_ledger();
