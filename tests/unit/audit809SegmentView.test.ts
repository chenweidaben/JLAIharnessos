/**
 * r77 / S58-C1a — 809 行 A 方案区间标注的纯判定层单测
 *
 * 覆盖三件必须成立的事：
 *   1) 窗口边界只认基线（倒置/上界与 maxSeq 不一致都要抛）；
 *   2) DDL 里的窗口字面量必须与基线逐值相等、且恰好一处（漂了就红）；
 *   3) DDL 安全扫描：A 方案是纯视图，任何写数据/建表/改表语句都要被抓出来。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { maskSqlComments } from '../../scripts/audit/separation-dryrun';
import {
  SEGMENT_ANNOT_SCHEMA,
  countBySegment,
  checkWindowMatchesBaseline,
  classifySegment,
  extractWindowLiterals,
  isIdempotentViewDdl,
  parseBaselineWindow,
  scanDdlSafety,
} from '../../scripts/audit/segmentAnnotation';
import { staticChecksFor } from '../../scripts/audit/segment-view-dryrun';

const REPO_ROOT = join(import.meta.dir, '../..');
const DDL = readFileSync(join(REPO_ROOT, 'deploy/postgres/audit-809/140-audit-segment-view.sql'), 'utf8');
const ROLLBACK = readFileSync(join(REPO_ROOT, 'deploy/postgres/audit-809/141-drop-audit-segment-view.sql'), 'utf8');
const BASELINE_RAW = JSON.parse(readFileSync(join(REPO_ROOT, 'reports/audit/chain-baseline.json'), 'utf8'));

const WIN = parseBaselineWindow(BASELINE_RAW);

describe('parseBaselineWindow', () => {
  test('真实基线读出窗口与登记量', () => {
    expect(WIN.from).toBe(2895);
    expect(WIN.to).toBe(3703);
    expect(WIN.maxSeq).toBe(3703);
    expect(WIN.accidentBreaks).toBe(809);
    expect(WIN.preAccidentBreaks).toBe(1341);
    expect(WIN.breakpointsTotal).toBe(2150);
    expect(WIN.genesisRestarts).toBe(622);
    expect(WIN.selfConsistentTotal).toBe(1553);
  });

  test('窗口倒置抛错', () => {
    expect(() => parseBaselineWindow({ ...BASELINE_RAW, accidentWindow: { from: 3703, to: 2895 } })).toThrow(/倒置/u);
  });

  test('窗口上界与 maxSeq 不一致抛错（不许把窗口悬空）', () => {
    expect(() => parseBaselineWindow({ ...BASELINE_RAW, accidentWindow: { from: 2895, to: 3702 } })).toThrow(/maxSeq/u);
  });

  test('缺字段抛错（不拿半份基线去标注）', () => {
    const broken: Record<string, unknown> = { ...BASELINE_RAW };
    delete broken.accidentBreaks;
    expect(() => parseBaselineWindow(broken)).toThrow(/accidentBreaks/u);
  });

  test('非数/负数抛错', () => {
    expect(() => parseBaselineWindow({ ...BASELINE_RAW, rowCount: -1 })).toThrow(/rowCount/u);
  });
});

describe('classifySegment / countBySegment', () => {
  test('边界两侧各归一段（含端点闭区间）', () => {
    expect(classifySegment(2894, WIN)).toBe('pre-incident');
    expect(classifySegment(2895, WIN)).toBe('incident-window');
    expect(classifySegment(3703, WIN)).toBe('incident-window');
    // 超过基线链尾的 seq 当前不存在；若真出现，按"窗口外"归类（视图是 BETWEEN，不裁尾也不吞尾）
    expect(classifySegment(3704, WIN)).toBe('pre-incident');
  });

  test('分段计数可复算 809/1341（与基线一致）', () => {
    // 构造一段连续 seq：1..3703 且窗口 2895..3703 → 窗口内 809、窗口前 2894；
    // 这里只验证纯函数与基线"窗口内计数"的口径一致：窗口长度 = to - from + 1 = 809。
    const seqs = Array.from({ length: WIN.to }, (_, i) => i + 1);
    const counts = countBySegment(seqs, WIN);
    expect(counts['incident-window']).toBe(WIN.to - WIN.from + 1);
    expect(counts['incident-window']).toBe(809);
    expect(counts['pre-incident']).toBe(WIN.from - 1);
  });
});

describe('extractWindowLiterals / checkWindowMatchesBaseline', () => {
  test('真实 DDL 恰好一处窗口字面量且与基线逐值一致', () => {
    const lits = extractWindowLiterals(DDL);
    expect(lits).toHaveLength(1);
    expect(lits[0]).toEqual({ from: 2895, to: 3703 });
    expect(checkWindowMatchesBaseline(DDL, WIN).ok).toBe(true);
  });

  test('DDL 窗口漂 1 位即红', () => {
    const drifted = DDL.replace('BETWEEN 2895 AND 3703', 'BETWEEN 2895 AND 3702');
    const r = checkWindowMatchesBaseline(drifted, WIN);
    expect(r.ok).toBe(false);
    expect(r.detail).toContain('3702');
  });

  test('出现两处窗口字面量即红（口径不唯一）', () => {
    const dup = `${DDL}\nSELECT 1 WHERE x BETWEEN 1 AND 2;`;
    const r = checkWindowMatchesBaseline(dup, WIN);
    expect(r.ok).toBe(false);
    expect(r.detail).toContain('2 处');
  });

  test('没有窗口字面量即红', () => {
    expect(checkWindowMatchesBaseline(ROLLBACK, WIN).ok).toBe(false);
  });
});

describe('scanDdlSafety（A 方案是纯视图）', () => {
  test('真实 DDL 干净', () => {
    expect(scanDdlSafety(DDL, maskSqlComments)).toHaveLength(0);
  });

  test.each([
    ['INSERT', 'INSERT INTO audit.events (seq) VALUES (1);', 'DDL_HAS_INSERT'],
    ['DELETE', 'DELETE FROM audit.events WHERE seq = 1;', 'DDL_HAS_DELETE'],
    ['TRUNCATE', 'TRUNCATE audit.events;', 'DDL_HAS_TRUNCATE'],
    ['CREATE TABLE', 'CREATE TABLE audit_annot_cache (x int);', 'DDL_CREATES_TABLE'],
    ['DROP TABLE', 'DROP TABLE audit.events;', 'DDL_DROPS_TABLE'],
    ['ALTER TABLE', 'ALTER TABLE audit.events ADD COLUMN x int;', 'DDL_ALTERS_TABLE'],
  ])('%s 被扫出', (_name, stmt, code) => {
    const findings = scanDdlSafety(stmt, maskSqlComments);
    expect(findings.map((f) => f.code)).toContain(code);
  });

  test('注释里提到 DELETE 不算违规（掩码后不误红）', () => {
    const withComment = '-- 禁止 DELETE / TRUNCATE\nCREATE OR REPLACE VIEW audit_annot.v AS SELECT 1;';
    expect(scanDdlSafety(withComment, maskSqlComments)).toHaveLength(0);
  });

  test('DROP VIEW 本身不判红（回滚脚本依赖它）', () => {
    expect(scanDdlSafety('DROP VIEW IF EXISTS audit_annot.segment_stats;', maskSqlComments)).toHaveLength(0);
  });
});

describe('isIdempotentViewDdl', () => {
  test('真实 DDL 幂等', () => {
    expect(isIdempotentViewDdl(DDL, maskSqlComments)).toBe(true);
  });

  test('裸 CREATE VIEW 不算幂等', () => {
    expect(isIdempotentViewDdl('CREATE VIEW audit_annot.v AS SELECT 1;', maskSqlComments)).toBe(false);
  });
});

describe('staticChecksFor（整套静态判据）', () => {
  test('真实物料五项全绿', () => {
    const checks = staticChecksFor(DDL, ROLLBACK, WIN);
    expect(checks.map((c) => c.id)).toEqual([
      'ddl-no-data-writes',
      'ddl-idempotent',
      'ddl-window-equals-baseline',
      'does-not-declare-schema-in-view-name',
      'rollback-only-drops-own-views',
    ]);
    expect(checks.every((c) => c.ok)).toBe(true);
  });

  test('回滚脚本漏掉 schema 撤除即红（残留标注）', () => {
    const partial = 'DROP VIEW IF EXISTS audit_annot.segment_stats;';
    const checks = staticChecksFor(DDL, partial, WIN);
    const rb = checks.find((c) => c.id === 'rollback-only-drops-own-views');
    expect(rb?.ok).toBe(false);
  });

  test('DDL 里塞 DELETE 则静态项红', () => {
    const poisoned = `${DDL}\nDELETE FROM audit.events WHERE seq >= 2895;`;
    const checks = staticChecksFor(poisoned, ROLLBACK, WIN);
    expect(checks.find((c) => c.id === 'ddl-no-data-writes')?.ok).toBe(false);
  });

  test('视图名写成别的 schema 即红', () => {
    const wrong = DDL.replace(`${SEGMENT_ANNOT_SCHEMA}.${'events_segment'}`, 'audit.events_segment');
    const checks = staticChecksFor(wrong, ROLLBACK, WIN);
    expect(checks.find((c) => c.id === 'does-not-declare-schema-in-view-name')?.ok).toBe(false);
  });
});
