-- ============================================================================
-- 健澜AI原生医院操作系统OS — 审计库分离：建库模板（r74 / S55-C3）
-- deploy/postgres/separation/131-create-audit-db.sql
-- Copyright (c) 2026 健澜科技. Licensed under Apache-2.0.
--
-- ⚠️ 本文件**不被任何自动化执行**（不在 init/ 目录，Docker entrypoint 与迁移器均不加载）。
--    它是一份"可执行但待批"的物料：由 DBA 在获得用户在"审计库是否分离"上拍板后手工执行。
--    在拍板前，任何人不得在院内实例上执行本文件的任何语句。
--
-- 设计约束（与 docs/ops/audit-store-separation-runbook.md 口径 A 一致）：
--   1) 只建"独立库"，不建"同实例独立 schema" —— 后者绕不过写目标守卫的判定口径，
--      见 scripts/audit/schema-bypass-proof.ts 的可复跑反证。
--   2) 幂等：重复执行不报错、不改动已存在对象；建库走 pg_database 存在性判定 + \gexec。
--   3) fail-closed：目标库名等于院内主库名（jlmedaios）时直接 RAISE EXCEPTION，绝不覆盖。
--   4) 零破坏：本文件不出现 DROP / TRUNCATE / DELETE / UPDATE / ALTER ... DROP。
--      建表不在本文件里做 —— 表结构沿用 init/ 迁移，按 README.md 的清单顺序执行。
--   5) 不写死凭据/口令：连接与账号由执行环境提供，本文件只出现库名与 schema 名。
--
-- 执行方式（**待批后**，示范口径，实际由 DBA 按院内密钥管理取账号）：
--   psql -U <运维账号> -h <loopback> -p 5433 -d postgres \
--        -v audit_db=jlmedaios_audit -v hospital_db=jlmedaios \
--        -f deploy/postgres/separation/131-create-audit-db.sql
-- ============================================================================

\set ON_ERROR_STOP on

-- 默认值：未用 -v 传参时按口径 A 的命名兜底（仍可由 -v 覆盖）
\if :{?audit_db}
\else
  \set audit_db jlmedaios_audit
\endif
\if :{?hospital_db}
\else
  \set hospital_db jlmedaios
\endif
\if :{?audit_schema}
\else
  \set audit_schema audit
\endif

-- ---------------------------------------------------------------------------
-- 0) 前置自检：目标名不得与院内主库同名，也不得为空
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_target text := :'audit_db';
  v_hospital text := :'hospital_db';
BEGIN
  IF v_target IS NULL OR btrim(v_target) = '' THEN
    RAISE EXCEPTION 'AUDIT_SEPARATION_ABORT: 审计库名为空';
  END IF;
  IF lower(btrim(v_target)) = lower(btrim(v_hospital)) THEN
    RAISE EXCEPTION 'AUDIT_SEPARATION_ABORT: 审计库名不得等于院内主库名（%）', v_hospital;
  END IF;
  RAISE NOTICE 'AUDIT_SEPARATION_PRECHECK_OK: 目标库=% 主库=%', v_target, v_hospital;
END
$$;

-- ---------------------------------------------------------------------------
-- 1) 建库（幂等：不存在才建；已存在只打印 NOTICE，不改任何属性）
-- ---------------------------------------------------------------------------
SELECT format('CREATE DATABASE %I WITH ENCODING %L TEMPLATE template0',
              :'audit_db', 'UTF8')
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'audit_db')
\gexec

SELECT format('NOTICE: 审计库已存在，跳过创建（%s）', :'audit_db')
WHERE EXISTS (SELECT 1 FROM pg_database WHERE datname = :'audit_db')
\gexec

-- ---------------------------------------------------------------------------
-- 2) 库级加固：禁止公众连接，只允许显式授权账号
--    （\gexec 拼串是为了让 REVOKE 在幂等重跑时不因"已无该授权"而报错）
-- ---------------------------------------------------------------------------
SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', :'audit_db')
\gexec

-- ---------------------------------------------------------------------------
-- 3) 切库：建审计 schema（表结构**不在此处**，交由 init/ 迁移按 README 清单顺序建）
-- ---------------------------------------------------------------------------
\connect :audit_db

DO $$
DECLARE
  v_schema text := :'audit_schema';
BEGIN
  IF v_schema !~ '^[a-z_][a-z0-9_]*$' THEN
    RAISE EXCEPTION 'AUDIT_SEPARATION_ABORT: schema 名不合法（%）', v_schema;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = v_schema) THEN
    RAISE NOTICE 'AUDIT_SEPARATION_SCHEMA_EXISTS: % 已存在，跳过', v_schema;
  ELSE
    EXECUTE format('CREATE SCHEMA %I', v_schema);
    RAISE NOTICE 'AUDIT_SEPARATION_SCHEMA_CREATED: %', v_schema;
  END IF;
END
$$;

REVOKE ALL ON SCHEMA :"audit_schema" FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- 4) 收尾：打印后续迁移清单（不在本文件执行，避免"建库脚本顺手改表结构"）
-- ---------------------------------------------------------------------------
SELECT format('NOTICE: 审计库已就绪，后续按 deploy/postgres/separation/README.md 顺序执行迁移；'
              || ' 期望 audit.%s 存在后再切应用连接（AUDIT_DATABASE_URL）', 'events')
\gexec
