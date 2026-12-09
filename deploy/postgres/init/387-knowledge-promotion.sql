-- ============================================================================
-- 健澜科技 jlmedaios - S3 知识晋升与后继者持久化（个人 → 科室 → 医院）
-- 387-knowledge-promotion.sql
--
-- 背景（AI 原生生效度审计结论）：
--   225 号迁移只建了科室层知识表（medmuse.dept_knowledge），hospitalKnowledgeAggregator
--   的 promoteToHospital / loadHospitalBaseline 是纯函数、从未被任何路由调用，
--   医院层根本没有表——于是「个人经验 → 科室经验 → 全院组织记忆」这条链路
--   停在纯函数层：看板能看，接生产链路接不上，出处不可追。
--
-- 本迁移补三件事：
--   1. medmuse.dept_knowledge 增补四列（幂等 ALTER）：
--      - source_role      来源岗位角色（doctor/nurse/pharmacist/admin）
--      - is_lesson        是否失败经验（教训），晋升医院层时置顶
--      - origin_entry_id  个人层来源（medmuse.staff_decision_memory.id），使
--                         「个人 → 科室」这一跳可追溯
--      - author_id        科室层作者 uuid（仅科室层保留，医院层不落个人标识符）
--   2. medmuse.hospital_knowledge：医院层全院共享组织记忆（已脱敏，按标题合并）
--   3. medmuse.knowledge_promotion_lineage：晋升留痕（append-only），
--      记录每条科室条目回流医院层的动作（promoted/merged/skipped）与操作者
--
-- 医疗安全（依据宪法第七章）：
--   - 医院层不落任何个人标识符：作者 uuid / 姓名只保留在科室层；
--   - 失败经验（is_lesson=true）置顶，避免同类错误在全院重复发生；
--   - 晋升只影响推荐与经验展示，不改变医嘱、不强制改派诊疗方案。
--
-- 幂等：CREATE TABLE / INDEX IF NOT EXISTS；ALTER TABLE ADD COLUMN IF NOT EXISTS；
--       权限种子 ON CONFLICT DO NOTHING，可重入。
--
-- Copyright (c) 2026 杭州健澜科技有限公司
-- ============================================================================

CREATE SCHEMA IF NOT EXISTS medmuse;

-- ---------------------------------------------------------------------------
-- 1. 科室层知识增补：来源角色 / 教训标记 / 个人层溯源 / 作者
-- ---------------------------------------------------------------------------
ALTER TABLE medmuse.dept_knowledge
  ADD COLUMN IF NOT EXISTS source_role text
    CHECK (source_role IS NULL OR source_role IN ('doctor', 'nurse', 'pharmacist', 'admin'));

ALTER TABLE medmuse.dept_knowledge
  ADD COLUMN IF NOT EXISTS is_lesson boolean NOT NULL DEFAULT false;

ALTER TABLE medmuse.dept_knowledge
  ADD COLUMN IF NOT EXISTS origin_entry_id uuid;

ALTER TABLE medmuse.dept_knowledge
  ADD COLUMN IF NOT EXISTS author_id uuid;

COMMENT ON COLUMN medmuse.dept_knowledge.source_role IS
  'S3：来源岗位角色（doctor/nurse/pharmacist/admin），晋升医院层时随条目标注';

COMMENT ON COLUMN medmuse.dept_knowledge.is_lesson IS
  'S3：是否失败经验（教训）；true 时晋升医院层后置顶';

COMMENT ON COLUMN medmuse.dept_knowledge.origin_entry_id IS
  'S3：个人层来源（medmuse.staff_decision_memory.id），用于个人→科室链路追溯';

COMMENT ON COLUMN medmuse.dept_knowledge.author_id IS
  'S3：科室层作者 uuid；个人标识符严禁上行至医院层';

-- 晋升扫描：按科室取可回流条目（教训优先）
CREATE INDEX IF NOT EXISTS idx_dept_knowledge_promotable
  ON medmuse.dept_knowledge (dept_code, is_lesson DESC, success_rate DESC, usage_count DESC);

-- ---------------------------------------------------------------------------
-- 2. 医院层组织记忆（已脱敏；同名条目合并为一行）
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS medmuse.hospital_knowledge (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title            text NOT NULL,
  content          text NOT NULL DEFAULT '',
  knowledge_type   text NOT NULL DEFAULT 'pathway'
                     CHECK (knowledge_type IN ('pathway', 'drug', 'diagnosis')),
  source_role      text NOT NULL DEFAULT 'doctor'
                     CHECK (source_role IN ('doctor', 'nurse', 'pharmacist', 'admin')),
  is_lesson        boolean NOT NULL DEFAULT false,
  -- 教训=1（更高，置顶），常规=2；与 hospitalKnowledgeAggregator 口径一致
  priority         int NOT NULL DEFAULT 2 CHECK (priority IN (1, 2)),
  success_rate     numeric NOT NULL DEFAULT 0,
  usage_count      integer NOT NULL DEFAULT 0,
  -- 溯源：首个贡献该条目的科室层条目
  source_dept_code text,
  source_entry_id  uuid,
  promoted_by      uuid,
  promoted_at      timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE medmuse.hospital_knowledge IS
  'S3：医院层全院共享组织记忆（个人→科室→医院第三级，已脱敏，不含个人标识符）';

COMMENT ON COLUMN medmuse.hospital_knowledge.priority IS
  '教训=1（置顶优先），常规=2；数值越小越靠前';

-- 同名标题合并为一行：晋升即「合并进已有条目」
CREATE UNIQUE INDEX IF NOT EXISTS uq_hospital_knowledge_title
  ON medmuse.hospital_knowledge (title);

-- 岗位基线加载：按来源角色 + 教训优先扫描
CREATE INDEX IF NOT EXISTS idx_hospital_knowledge_role_lesson
  ON medmuse.hospital_knowledge (source_role, is_lesson DESC, success_rate DESC, usage_count DESC);

-- 全院通用扫描（教训置顶列表）
CREATE INDEX IF NOT EXISTS idx_hospital_knowledge_priority
  ON medmuse.hospital_knowledge (priority, success_rate DESC, usage_count DESC);

-- ---------------------------------------------------------------------------
-- 3. 晋升留痕（append-only）：个人 → 科室 → 医院 每一跳都可追
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS medmuse.knowledge_promotion_lineage (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dept_code        text NOT NULL,
  -- 来源层级：dept=科室层条目（其 origin_entry_id 再指向个人层）
  source_tier      text NOT NULL DEFAULT 'dept'
                     CHECK (source_tier IN ('dept')),
  source_entry_id  uuid NOT NULL,
  source_title     text NOT NULL DEFAULT '',
  hospital_entry_id uuid,
  hospital_title   text NOT NULL DEFAULT '',
  -- 动作：promoted=新建医院层条目；merged=合并进同名既有条目；skipped=不合规跳过
  action           text NOT NULL
                     CHECK (action IN ('promoted', 'merged', 'skipped')),
  actor_id         uuid,
  -- 只留操作者角色，不留姓名：晋升链路对外可追溯，但不指认到具体个人
  actor_role       text,
  note             text,
  promoted_at      timestamptz NOT NULL DEFAULT now(),
  detail           jsonb NOT NULL DEFAULT '{}'::jsonb
);

COMMENT ON TABLE medmuse.knowledge_promotion_lineage IS
  'S3：知识晋升留痕（append-only），用于个人→科室→医院链路追溯与晋升审计';

-- 链路追溯：按科室 + 时间倒序
CREATE INDEX IF NOT EXISTS idx_knowledge_promotion_lineage_dept
  ON medmuse.knowledge_promotion_lineage (dept_code, promoted_at DESC);

-- 全局晋升流水
CREATE INDEX IF NOT EXISTS idx_knowledge_promotion_lineage_time
  ON medmuse.knowledge_promotion_lineage (promoted_at DESC);

-- ---------------------------------------------------------------------------
-- 4. 权限：晋升（写）只授管理员；读取沿用全院通用读权限
-- ---------------------------------------------------------------------------
INSERT INTO iam.permissions (code, name, module) VALUES
  ('medmuse:knowledge:promote', '科室知识晋升至医院层', 'medmuse')
ON CONFLICT (code) DO NOTHING;

INSERT INTO iam.role_permissions (role_code, permission_code) VALUES
  ('admin', 'medmuse:knowledge:promote')
ON CONFLICT DO NOTHING;
