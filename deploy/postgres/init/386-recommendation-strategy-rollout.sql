-- ============================================================================
-- 健澜科技 jlmedaios - S2 推荐策略发布 / 灰度 / 回滚
-- 386-recommendation-strategy-rollout.sql
--
-- 225 号迁移只建了版本表（一行 = 一个权重快照），但缺三件生产必需能力：
--   1. 灰度状态：哪两个版本在做 A/B、多少流量进实验、分桶盐值是什么；
--   2. 回滚指针：切版本前的生效版本，供「一键回滚」直接回指；
--   3. 发布权限：写接口只允许管理员 / 具 medmuse:strategy:publish 权限者调用。
--
-- 审计不另建表：所有跃迁由 BFF 同事务写 audit.audit_logs 哈希链
-- （action = strategy.*，detail->>'strategyName' 可过滤），防篡改且与业务同提交。
--
-- 幂等：CREATE TABLE / INDEX IF NOT EXISTS；权限种子 ON CONFLICT DO NOTHING。
-- Copyright (c) 2026 杭州健澜科技有限公司
-- ============================================================================

CREATE SCHEMA IF NOT EXISTS medmuse;

CREATE TABLE IF NOT EXISTS medmuse.recommendation_strategy_rollout (
  strategy_name           text PRIMARY KEY,
  active_version          int  NOT NULL CHECK (active_version > 0),
  canary_version          int  CHECK (canary_version IS NULL OR canary_version > 0),
  -- 万分比阈值：与 BFF BUCKET_BASE=10000 对齐，API 仍按 1..99 % 输入
  canary_buckets          int  NOT NULL DEFAULT 0
                            CHECK (canary_buckets >= 0 AND canary_buckets <= 10000),
  salt                    text NOT NULL DEFAULT 'jl-s2-v1',
  status                  text NOT NULL DEFAULT 'stable'
                            CHECK (status IN ('stable', 'canary', 'rolled_back')),
  previous_active_version int,
  updated_at              timestamptz NOT NULL DEFAULT now(),
  updated_by              uuid
);

COMMENT ON TABLE medmuse.recommendation_strategy_rollout IS
  'S2：推荐策略灰度发布状态（基线版本 / 实验版本 / 分桶阈值 / 回滚指针），每策略一行';

COMMENT ON COLUMN medmuse.recommendation_strategy_rollout.canary_buckets IS
  '万分比灰度阈值（0..10000）；主体哈希桶号 < 该值即命中灰度版本，0 表示无灰度';

COMMENT ON COLUMN medmuse.recommendation_strategy_rollout.previous_active_version IS
  '本次切换前的生效版本；一键回滚优先回指该版本';

-- 审计查询固定按 strategyName + 时间倒序过滤
CREATE INDEX IF NOT EXISTS idx_strategy_rollout_updated
  ON medmuse.recommendation_strategy_rollout (updated_at DESC);

-- 版本表补索引：服务层每次发布 / 回滚都按 (strategy_name, version) 精确命中
CREATE UNIQUE INDEX IF NOT EXISTS uq_recommendation_strategy_name_version
  ON medmuse.recommendation_strategy (strategy_name, version);

-- 写权限只授管理员：发布 / 灰度 / 转正 / 回滚属医疗 AI 运营高危操作
INSERT INTO iam.permissions (code, name, module) VALUES
  ('medmuse:strategy:publish', '推荐策略发布、灰度与回滚', 'medmuse')
ON CONFLICT (code) DO NOTHING;

INSERT INTO iam.role_permissions (role_code, permission_code) VALUES
  ('admin', 'medmuse:strategy:publish')
ON CONFLICT DO NOTHING;
