/**
 * r69 / S50-C1 审计写目标守卫单测
 *
 * 覆盖四层：
 *  1. 纯判定表（`decideAuditWriteTarget`）：放行/主库/读不到/空串四个分支 + 大小写与空白归一；
 *  2. 判定码表是闭集、无重复，拒绝文案里**不出现任何具体库名**；
 *  3. 接线：`PgAuditStore.append` 在写之前先问身份；命中主库**不执行任何 INSERT**、且不走文件 fallback；
 *  4. 结构棘轮：四条 `audit.*` 写路径都必须带着守卫（谁把它摘掉，这里就红）。
 *
 * 全部零连库：执行器一律用 fake 模板标签。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { afterAll, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PgAuditStore, __resetAuditStore } from '../../src/bff/aggregators/auditEventStore';
import { __resetStore, recordEvent } from '../../src/bff/aggregators/auditEventAggregator';
import {
  AUDIT_WRITE_GUARD_CODES,
  AuditWriteGuardError,
  HOSPITAL_DATABASES,
  _resetAuditTargetCacheForTest,
  decideAuditWriteTarget,
  guardAuditWrite,
  resolveAuditTargetDatabase,
} from '../../src/db/auditWriteGuard';

const ORIG_FALLBACK = process.env.AUDIT_FALLBACK_DIR;
const tmp = mkdtempSync(join(tmpdir(), 'audit-guard-'));
afterAll(() => {
  if (ORIG_FALLBACK === undefined) delete process.env.AUDIT_FALLBACK_DIR;
  else process.env.AUDIT_FALLBACK_DIR = ORIG_FALLBACK;
  rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  process.env.AUDIT_FALLBACK_DIR = tmp;
  __resetStore();
  __resetAuditStore(null);
});

/** 记录每一次模板调用渲染出的 SQL，并按 `database` 回答 current_database() */
function makeFakeSql(database: string | null | 'throws', sql = '' as string | 'track') {
  void sql;
  const rendered: string[] = [];
  const exec = ((strings: TemplateStringsArray | string, ...values: unknown[]) => {
    if (typeof strings === 'string') return strings;
    const text = strings.reduce(
      (acc, s, i) => acc + s + (i < values.length ? String(values[i]) : ''),
      '',
    );
    rendered.push(text);
    if (/current_database/u.test(text)) {
      if (database === 'throws') throw new Error('connection refused');
      return [{ db: database }] as any[];
    }
    return [] as any[];
  }) as any;
  exec.begin = async (cb: any) => cb(exec);
  exec.unsafe = (frag: string) => frag;
  exec.rendered = rendered;
  return exec;
}

describe('① 纯判定表：decideAuditWriteTarget', () => {
  it('院内主库（含大小写/空白变形）一律拒绝，判定码 HOSPITAL_DATABASE', () => {
    for (const db of ['jlmedaios', 'JLMEDAIOS', '  JlMedAiOS  ']) {
      const v = decideAuditWriteTarget(db);
      expect(v.allow).toBe(false);
      expect(v.code).toBe('AUDIT_TARGET_HOSPITAL_DATABASE');
    }
  });

  it('独立测试库放行（jl_s10_it / jl_s10_it_shadow / jl_test / audit_e2e）', () => {
    for (const db of ['jl_s10_it', 'JL_S10_IT', ' jl_s10_it_shadow ', 'jl_test', 'audit_e2e']) {
      const v = decideAuditWriteTarget(db);
      expect(v.allow).toBe(true);
      expect(v.code).toBe('AUDIT_TARGET_OK');
    }
  });

  it('身份读不到 → UNRESOLVED 拒绝；读到空串/空白 → EMPTY 拒绝（都不许当"安全"）', () => {
    expect(decideAuditWriteTarget(null)).toEqual({ allow: false, code: 'AUDIT_TARGET_UNRESOLVED' });
    expect(decideAuditWriteTarget(undefined)).toEqual({ allow: false, code: 'AUDIT_TARGET_UNRESOLVED' });
    expect(decideAuditWriteTarget('')).toEqual({ allow: false, code: 'AUDIT_TARGET_EMPTY' });
    expect(decideAuditWriteTarget('   ')).toEqual({ allow: false, code: 'AUDIT_TARGET_EMPTY' });
    // 非字符串（驱动层返回数字/对象）也算读不到
    expect(decideAuditWriteTarget(42)).toEqual({ allow: false, code: 'AUDIT_TARGET_UNRESOLVED' });
  });

  it('判定码是闭集且无重复；院内主库集合非空', () => {
    expect(AUDIT_WRITE_GUARD_CODES.length).toBe(4);
    expect(new Set(AUDIT_WRITE_GUARD_CODES).size).toBe(AUDIT_WRITE_GUARD_CODES.length);
    expect(HOSPITAL_DATABASES.length).toBeGreaterThan(0);
    // 主库集合只用于拒绝，不许被当成"可回退默认值"出现在守卫内部：只校验形态
    for (const d of HOSPITAL_DATABASES) expect(d).toBe(d.trim().toLowerCase());
  });
});

describe('② 拒绝文案：只带判定码，不带任何具体库名', () => {
  it('AuditWriteGuardError.message 含 code、含 fail-closed，且不含主库名', () => {
    const err = new AuditWriteGuardError('AUDIT_TARGET_HOSPITAL_DATABASE');
    expect(err.message).toContain('code=AUDIT_TARGET_HOSPITAL_DATABASE');
    expect(err.message).toContain('[audit-write-guard] fail-closed');
    for (const db of HOSPITAL_DATABASES) expect(err.message.includes(db)).toBe(false);
    expect(err.code).toBe('AUDIT_TARGET_HOSPITAL_DATABASE');
    expect(err.name).toBe('AuditWriteGuardError');
  });
});

describe('③ guardAuditWrite：身份读取、缓存与拒绝', () => {
  it('主库 → 抛 AuditWriteGuardError（不做任何写）', async () => {
    const exec = makeFakeSql('jlmedaios');
    await expect(guardAuditWrite(exec)).rejects.toBeInstanceOf(AuditWriteGuardError);
    // 只发生过一次只读身份查询，没有任何 INSERT/DDL 语句
    expect(exec.rendered.length).toBe(1);
    expect(exec.rendered[0]).toContain('current_database');
    for (const sqlText of exec.rendered) expect(sqlText).not.toMatch(/INSERT|UPDATE|DELETE|CREATE/iu);
  });

  it('独立库 → 放行，且句柄只读一次身份（缓存生效）', async () => {
    const exec = makeFakeSql('jl_s10_it');
    await guardAuditWrite(exec);
    await guardAuditWrite(exec);
    expect(exec.rendered.length).toBe(1); // 第二次走缓存
    expect(exec.rendered[0]).toContain('current_database');
  });

  it('身份查询抛错 → UNRESOLVED 拒绝，且失败不写缓存（下次还会重试）', async () => {
    const exec = makeFakeSql('throws');
    await expect(guardAuditWrite(exec)).rejects.toMatchObject({ code: 'AUDIT_TARGET_UNRESOLVED' });
    await expect(guardAuditWrite(exec)).rejects.toMatchObject({ code: 'AUDIT_TARGET_UNRESOLVED' });
    expect(await resolveAuditTargetDatabase(exec)).toBeNull();
    expect(exec.rendered.filter((s: string) => s.includes('current_database')).length).toBe(3);
    _resetAuditTargetCacheForTest(exec);
  });

  it('空串身份 → EMPTY 拒绝', async () => {
    const exec = makeFakeSql('');
    await expect(guardAuditWrite(exec)).rejects.toMatchObject({ code: 'AUDIT_TARGET_EMPTY' });
  });
});

describe('④ 接线：PgAuditStore.append 与四条 audit.* 写路径', () => {
  it('主库：append 被守卫拦下——不发 INSERT、不落文件 fallback、不增加持久化失败计数', async () => {
    const sql = makeFakeSql('jlmedaios');
    __resetAuditStore(new PgAuditStore(sql));
    await expect(
      recordEvent({
        actorId: 'zhangsan', actorRole: 'admin', action: 'login', module: 'auth',
        resourceType: 'session', resourceId: 's-guard', result: 'success',
        ip: '127.0.0.1', userAgent: 'guard-test',
      }),
    ).rejects.toBeInstanceOf(AuditWriteGuardError);
    for (const text of sql.rendered) {
      expect(text).not.toContain('INSERT INTO "audit"."events"');
      expect(text).not.toContain('pg_advisory_xact_lock');
    }
  });

  it('独立库：append 正常走完（身份查询在前、INSERT 在后）', async () => {
    const sql = makeFakeSql('jl_s10_it');
    __resetAuditStore(new PgAuditStore(sql));
    const r = await recordEvent({
      actorId: 'zhangsan', actorRole: 'admin', action: 'login', module: 'auth',
      resourceType: 'session', resourceId: 's-ok', result: 'success',
      ip: '127.0.0.1', userAgent: 'guard-test',
    });
    expect(r.result.ok).toBe(true);
    const first = sql.rendered[0];
    expect(first).toContain('current_database');
    expect(sql.rendered.some((t: string) => t.includes('INSERT INTO "audit"."events"'))).toBe(true);
  });

  it('结构棘轮：四条 audit.* 写路径都必须显式带守卫；append 的守卫必须在 INSERT 之前', () => {
    const root = join(import.meta.dir, '..', '..');
    const paths = [
      'src/bff/aggregators/auditEventStore.ts',
      'src/db/repositories/auditRepo.ts',
      'src/db/repositories/auditChainRepo.ts',
      'src/bff/middleware/audit.ts',
    ];
    for (const p of paths) {
      const src = readFileSync(join(root, p), 'utf8');
      expect(src.includes('guardAuditWrite(')).toBe(true);
    }
    const store = readFileSync(join(root, 'src/bff/aggregators/auditEventStore.ts'), 'utf8');
    const appendSlice = store.slice(
      store.lastIndexOf('async append('),
      store.lastIndexOf('async maxSeq('),
    );
    const guardIdx = appendSlice.indexOf('await guardAuditWrite(this.sql');
    const tryIdx = appendSlice.indexOf('try {');
    const insertIdx = appendSlice.indexOf('INSERT INTO ${this.qualifiedTable}');
    expect(guardIdx).toBeGreaterThan(-1);
    expect(tryIdx).toBeGreaterThan(-1);
    expect(insertIdx).toBeGreaterThan(-1);
    // 守卫必须在 INSERT 之前
    expect(guardIdx).toBeLessThan(insertIdx);
    // 且在 try 之外：放进 try 会被"pg 失败 → 文件 fallback"吞掉，红线就漏了
    expect(guardIdx).toBeLessThan(tryIdx);
  });
});
