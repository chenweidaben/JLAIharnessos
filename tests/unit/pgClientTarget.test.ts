/**
 * r71 / S52-C1：PG 客户端连接目标身份守卫的用例（纯函数 + 目录扫描 + 反证）
 *
 * 覆盖三件事：
 *  1) 连接串解析：URI / keyword 两种形态；**口令不进返回值**；
 *  2) 缺 user 一律 fail-closed：判定码闭集、`missing=['user']`、文案点名字段且不回显连接串；
 *  3) 命令行与文档扫面：`psql` / `pg_isready` 这类命令不带 `-U` 即判违规（含反证：植入一条就红）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  PG_CLIENT_TOOLS,
  PG_TARGET_ERROR_CODES,
  PgClientTargetError,
  assertProbeArgs,
  findProbeViolationsInText,
  hasExplicitUserInArgs,
  parseConnTarget,
  resolveExplicitUser,
  scanProbeFiles,
} from '../../scripts/ci/pgClientTarget';

const ROOT = join(import.meta.dir, '..', '..');

describe('连接目标解析（口令不落返回值）', () => {
  it('URI 带账号与口令：只取账号，返回值里没有口令字段', () => {
    const target = parseConnTarget('postgres://postgres:s3cret@127.0.0.1:5433/jlmedaios');
    expect(target.user).toBe('postgres');
    expect(target.host).toBe('127.0.0.1');
    expect(target.port).toBe(5433);
    expect(target.database).toBe('jlmedaios');
    expect(target.scheme).toBe('postgres');
    // 返回值里不许出现口令：既没有 password 字段，序列化后也搜不到口令字面
    expect(Object.keys(target)).not.toContain('password');
    expect(JSON.stringify(target)).not.toContain('s3cret');
  });

  it('URI 不带 userinfo：user 为 null（这就是会回落 OS 用户名的那种写法）', () => {
    const target = parseConnTarget('postgres://127.0.0.1:5433/jlmedaios');
    expect(target.user).toBeNull();
    expect(target.host).toBe('127.0.0.1');
    expect(target.database).toBe('jlmedaios');
  });

  it('URI 的 query 里带 user= 也算显式身份', () => {
    expect(parseConnTarget('postgres://127.0.0.1:5433/jlmedaios?user=postgres').user).toBe('postgres');
  });

  it('keyword 形态：user/host/port/dbname 都能取到', () => {
    const target = parseConnTarget("host=127.0.0.1 port=5433 user=postgres dbname=jl_s10_it");
    expect(target.user).toBe('postgres');
    expect(target.host).toBe('127.0.0.1');
    expect(target.port).toBe(5433);
    expect(target.database).toBe('jl_s10_it');
    expect(target.scheme).toBeNull();
  });

  it('形态非法（scheme 不是 postgres 系列）→ PG_TARGET_UNPARSABLE，且不回显连接串', () => {
    let error: unknown = null;
    try {
      parseConnTarget('mysql://u@127.0.0.1:3306/db');
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(PgClientTargetError);
    const typed = error as PgClientTargetError;
    expect(typed.code).toBe('PG_TARGET_UNPARSABLE');
    expect(typed.message).not.toContain('127.0.0.1');
  });
});

describe('缺 user 一律 fail-closed（判定码闭集 + 不回显连接串）', () => {
  it('判定码在闭集内', () => {
    for (const code of ['PG_TARGET_USER_MISSING', 'PG_TARGET_USER_EMPTY', 'PG_TARGET_UNPARSABLE'] as const) {
      expect(PG_TARGET_ERROR_CODES as readonly string[]).toContain(code);
    }
    expect(PG_TARGET_ERROR_CODES.length).toBe(3);
  });

  it('连接串无 user、无显式账号、PGUSER 为空 → 抛 MISSING，missing=[user]', () => {
    let error: unknown = null;
    try {
      resolveExplicitUser({ conninfo: 'postgres://127.0.0.1:5433/jlmedaios', env: {} });
    } catch (err) {
      error = err;
    }
    const typed = error as PgClientTargetError;
    expect(typed).toBeInstanceOf(PgClientTargetError);
    expect(typed.code).toBe('PG_TARGET_USER_MISSING');
    expect(typed.missing).toEqual(['user']);
    // 点名字段 + 说清后果，但绝不回显连接串（主机/库名都不许出现）
    expect(typed.message).toContain('user');
    expect(typed.message).toContain('lenovo');
    expect(typed.message).not.toContain('127.0.0.1');
    expect(typed.message).not.toContain('jlmedaios');
  });

  it('PGUSER 为空白等价于未提供 → EMPTY/MISSING 之一，仍是 fail-closed', () => {
    let error: unknown = null;
    try {
      resolveExplicitUser({ conninfo: 'postgres://127.0.0.1:5433/jlmedaios', env: { PGUSER: '   ' } });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(PgClientTargetError);
    expect((error as PgClientTargetError).missing).toEqual(['user']);
  });

  it('三种显式来源都能通过：--user 显式值 / 连接串 userinfo / 非空 PGUSER', () => {
    expect(resolveExplicitUser({ username: 'postgres', env: {} })).toBe('postgres');
    expect(resolveExplicitUser({ conninfo: 'postgres://postgres@127.0.0.1:5433/jlmedaios', env: {} })).toBe(
      'postgres',
    );
    expect(resolveExplicitUser({ conninfo: 'postgres://127.0.0.1:5433/jlmedaios', env: { PGUSER: 'postgres' } })).toBe(
      'postgres',
    );
  });

  it('显式 username 优先于连接串里的 userinfo', () => {
    expect(
      resolveExplicitUser({ conninfo: 'postgres://someone@127.0.0.1:5433/jlmedaios', username: 'postgres' }),
    ).toBe('postgres');
  });

  it('r71 的原始事故形态：只给 host/port（无账号）→ 直接抛错，不再交给 libpq 猜', () => {
    expect(() => resolveExplicitUser({ conninfo: null, env: {} })).toThrow(PgClientTargetError);
    expect(() => resolveExplicitUser({ conninfo: '  ', env: {} })).toThrow(PgClientTargetError);
  });
});

describe('客户端命令行守卫（有引号也不许漏判）', () => {
  it('pg_isready 只给 -h/-p → 抛错（这就是 r70 日志里那条 角色 lenovo 不存在的来源）', () => {
    expect(() => assertProbeArgs('pg_isready', ['-h', '127.0.0.1', '-p', '5433'], {})).toThrow(
      PgClientTargetError,
    );
  });

  it('显式 -U / --username= / 含 userinfo 的连接串 / user= 都能通过', () => {
    expect(hasExplicitUserInArgs(['-h', '127.0.0.1', '-p', '5433', '-U', 'postgres'])).toBe(true);
    expect(hasExplicitUserInArgs(['--username=postgres'])).toBe(true);
    expect(hasExplicitUserInArgs(['-d', 'postgres://postgres@127.0.0.1:5433/jlmedaios'])).toBe(true);
    expect(hasExplicitUserInArgs(['-d', 'host=127.0.0.1 port=5433 user=postgres dbname=jlmedaios'])).toBe(true);
    expect(() => assertProbeArgs('psql', ['-U', 'postgres', '-d', 'jlmedaios'], {})).not.toThrow();
  });

  it('连接串里没有 userinfo → 判没有显式身份（即使带了 -d）', () => {
    expect(hasExplicitUserInArgs(['-d', 'postgres://127.0.0.1:5433/jlmedaios'])).toBe(false);
  });

  it('PGUSER 非空时命令行可不带 -U；PGUSER 空白不算', () => {
    expect(() => assertProbeArgs('psql', ['-d', 'jlmedaios'], { PGUSER: 'postgres' })).not.toThrow();
    expect(() => assertProbeArgs('psql', ['-d', 'jlmedaios'], { PGUSER: '  ' })).toThrow(PgClientTargetError);
  });

  it('PG_CLIENT_TOOLS 覆盖 psql / pg_isready / pg_dump / pg_restore（新增工具必须进闭集）', () => {
    for (const tool of ['psql', 'pg_isready', 'pg_dump', 'pg_restore'] as const) {
      expect(PG_CLIENT_TOOLS as readonly string[]).toContain(tool);
    }
  });
});

describe('文档/脚本里的命令写法（手册里一条缺 -U 的示例就是下一次事故的模板）', () => {
  it('散文里提到 pg_isready（没有 flag）不算违规', () => {
    const text = '数据库连通性、连接池是否打满、`pg_isready` 是否回 accepting connections';
    expect(findProbeViolationsInText(text, 'docs/x.md')).toEqual([]);
  });

  it('命令缺 -U → 记一条违规，行号可定位', () => {
    const text = ['# 说明', '', "& 'C:\\postgres\\pgsql\\bin\\pg_isready.exe' -h 127.0.0.1 -p 5433"].join('\n');
    const violations = findProbeViolationsInText(text, 'docs/x.md');
    expect(violations.length).toBe(1);
    expect(violations[0].line).toBe(3);
    expect(violations[0].file).toBe('docs/x.md');
  });

  it('命令带 -U → 不违规；`sudo -u 账号` 视为显式 OS 身份', () => {
    const ok = ["& 'C:\\postgres\\pgsql\\bin\\pg_isready.exe' -h 127.0.0.1 -p 5433 -U postgres -d jlmedaios"];
    expect(findProbeViolationsInText(ok.join('\n'), 'docs/x.md')).toEqual([]);
    expect(findProbeViolationsInText('sudo -u postgres psql -d jlmedaios', 'docs/x.md')).toEqual([]);
  });
});

describe('仓库扫面：docs / scripts / deploy / tests 零违规（扫不到不等于没有）', () => {
  /**
   * 扫面自身的反例夹具：本用例文件里刻意留着"缺 -U"的字符串（用来证明扫描真的会咬），
   * 它们是数据不是可执行命令，所以在这里显式登记理由；新增豁免必须改这里。
   */
  const EXEMPT_FIXTURES: { prefix: string; reason: string }[] = [
    {
      prefix: 'tests/unit/pgClientTarget.test.ts',
      reason: '本用例自身构造的反例字符串（被扫到才证明扫描有效），不是可执行命令',
    },
  ];

  it('四个根都扫到，且缺账号的客户端命令只出现在登记过的反例夹具里', () => {
    const result = scanProbeFiles([
      { abs: join(ROOT, 'docs'), label: 'docs' },
      { abs: join(ROOT, 'scripts'), label: 'scripts' },
      { abs: join(ROOT, 'deploy'), label: 'deploy' },
      { abs: join(ROOT, 'tests'), label: 'tests' },
    ]);
    // 文件数是"扫到了"的证据；低于这个量说明根被跳过/过滤坏了，不许当"没有违规"
    expect(result.filesScanned).toBeGreaterThan(3000);

    const offenders = result.violations.filter(
      (v) => !EXEMPT_FIXTURES.some((e) => v.file.startsWith(e.prefix)),
    );
    expect(offenders).toEqual([]);
    for (const e of EXEMPT_FIXTURES) expect(e.reason.length).toBeGreaterThan(8);
  });

  it('反证：临时目录里植一条缺 -U 的命令 → 扫描必须红（证明"扫面真的能咬到"）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'r71-pgprobe-'));
    try {
      writeFileSync(
        join(dir, 'planted.md'),
        ["```powershell", "& 'C:\\postgres\\pgsql\\bin\\pg_isready.exe' -h 127.0.0.1 -p 5433", '```'].join('\n'),
        'utf8',
      );
      const result = scanProbeFiles([{ abs: dir, label: 'tmp' }]);
      expect(result.filesScanned).toBe(1);
      expect(result.violations.length).toBe(1);
      expect(result.violations[0].file).toBe('tmp/planted.md');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
