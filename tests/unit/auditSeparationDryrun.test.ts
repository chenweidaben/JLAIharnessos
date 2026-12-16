/**
 * 审计库分离 · 只读 dry-run 校验器的自测（r74 / S55-C3）
 *
 * 钉住三件事：
 *   1) 校验器**不连库**、不产生 DDL/DML（只读文件 + 算哈希）；
 *   2) 注释里的文档性提及（"本文件不出现 TRUNCATE"）不算违规，但真正会执行的破坏语句必须判红；
 *   3) 待批脚本 131 必须"建库幂等 + 建 schema 幂等 + 依赖迁移齐全"，否则该物料不应被视为可批。
 */

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'bun:test';

import {
  DEFAULT_PLAN,
  maskSqlComments,
  runDryRun,
} from '../../scripts/audit/separation-dryrun';
import { inspectGuardSource } from '../../scripts/audit/schema-bypass-proof';

const REPO_ROOT = resolve(join(import.meta.dir, '../..'));

describe('r74：注释掩码只掩注释，不掩代码', () => {
  it('行注释里的破坏性词被掩成空格，行号与长度保持不变', () => {
    const sql = '-- 本文件不出现 TRUNCATE / DELETE FROM\nSELECT 1;\n';
    const masked = maskSqlComments(sql);
    expect(masked.split('\n').length).toBe(sql.split('\n').length);
    expect(masked.length).toBe(sql.length);
    expect(masked).not.toContain('TRUNCATE');
    expect(masked).toContain('SELECT 1;');
  });

  it('块注释同理；注释外的真实语句原样保留', () => {
    const sql = '/* TRUNCATE TABLE audit.events */\nTRUNCATE TABLE audit.events;\n';
    const masked = maskSqlComments(sql);
    // 第一行被掩，第二行保留 → 掩码后用同一正则仍能命中"会执行的那条"
    expect(masked.split('TRUNCATE').length - 1).toBe(1);
    expect(masked.split('\n')[1]).toContain('TRUNCATE TABLE audit.events;');
  });
});

describe('r74：待批物料 131 的 dry-run 判定', () => {
  it('真实脚本：无禁止语句 / 建库与建 schema 都有幂等守护 / 依赖迁移齐全 → PASS', () => {
    const report = runDryRun({ repoRoot: REPO_ROOT });
    expect(report.offline).toBe(true);
    expect(report.verdict).toBe('PASS');
    const ids = report.checks.map((c) => c.id);
    expect(ids).toContain('checker-offline-self-guard');
    const v = report.plan.find((p) => p.file === DEFAULT_PLAN[0]);
    expect(v).toBeDefined();
    expect(v!.createDatabaseGuarded).toBe(true);
    expect(v!.createSchemaGuarded).toBe(true);
    expect(v!.findings.length).toBe(0);
  });

  it('反证：故意写坏的脚本（无守护建库/建 schema + TRUNCATE + 注释里的 DSN）→ FAIL 且逐项点名', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sep-dryrun-'));
    try {
      writeFileSync(
        join(dir, 'bad.sql'),
        [
          'CREATE DATABASE jlmedaios_audit;',
          'CREATE SCHEMA audit;',
          'TRUNCATE TABLE audit.events;',
          '-- con: postgres://postgres:secret@127.0.0.1:5433/jlmedaios',
          '',
        ].join('\n'),
        'utf8',
      );
      // 用一个只含该样本的假仓库根，避免依赖真实 init/ 目录
      mkdirSync(join(dir, 'scripts/audit'), { recursive: true });
      writeFileSync(join(dir, 'scripts/audit/separation-dryrun.ts'), '// 假根：self-guard 读的是"无客户端导入"的文件\n', 'utf8');
      const report = runDryRun({ repoRoot: dir, plan: ['bad.sql'] });
      expect(report.verdict).toBe('FAIL');
      const byId = new Map(report.checks.map((c) => [c.id, c]));
      expect(byId.get('no-destructive-statements')!.ok).toBe(false);
      expect(byId.get('no-credential-literal')!.ok).toBe(false);
      expect(byId.get('create-database-idempotent')!.ok).toBe(false);
      expect(byId.get('create-schema-idempotent')!.ok).toBe(false);
      // 凭据在注释里也照样咬（注释不是挡箭牌）
      expect(byId.get('no-credential-literal')!.detail).toContain('bad.sql:4');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('r74：守卫源码口径（schema 绕不过反证的静态半边）', () => {
  it('守卫只读 current_database()，源码里不出现 schema 概念', () => {
    const g = inspectGuardSource(REPO_ROOT);
    expect(g.usesCurrentDatabase).toBe(true);
    expect(g.mentionsSchema).toBe(false);
    expect(g.sqlSnippet.toLowerCase()).toContain('current_database()');
  });
});
