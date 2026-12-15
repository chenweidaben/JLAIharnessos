/**
 * r71 / S52-C1：身份守卫的**走线**用例（接线是否真的生效，而不是模块自测自过）
 *
 * 两个被守卫的真实入口：
 *  1) `auditWatchdog.readMaxSeq` —— 门禁逐步读数：DSN 缺 user 时**不许** spawn psql 去猜身份，
 *     必须返回 `WATCH_UNAVAILABLE` 并在 detail 里写明"配置缺失"（与"环境故障"区分开）；
 *  2) `ddl-drift-probe` CLI —— 缺账号时 exit 2 并点名字段，且**不产生任何 DB 连接**（反证：
 *     stderr 里不许出现取数阶段的字样）。
 *
 * 每条断言都配一个正向对照（给了账号就必须照旧工作），防止"为了 fail-closed 把正常路径也堵死"。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

import { DEFAULT_WATCH_DSN, readMaxSeq, resolveWatchConfig } from '../../scripts/ci/auditWatchdog';
import { DEFAULT_PSQL_BIN } from '../../scripts/ci/auditWatchdog';

const ROOT = join(import.meta.dir, '..', '..');
const BUN = process.execPath;

describe('auditWatchdog.readMaxSeq 的身份守卫', () => {
  it('DSN 缺 user → WATCH_UNAVAILABLE + 配置缺失文案，value 仍是 null（不许填 0 冒充读过）', () => {
    const reading = readMaxSeq({
      enabled: true,
      psqlBin: DEFAULT_PSQL_BIN,
      dsn: 'postgres://127.0.0.1:5433/jlmedaios',
      reason: '',
    });
    expect(reading.code).toBe('WATCH_UNAVAILABLE');
    expect(reading.value).toBeNull();
    expect(reading.detail).toContain('缺少 user');
    // 不回显连接串（主机/库名都不许出现在这条 detail 里）
    expect(reading.detail).not.toContain('127.0.0.1');
    expect(reading.detail).not.toContain('jlmedaios');
  });

  it('正向对照：DSN 带 user 时照旧只读取到 max(seq)（守卫没有把正常路径堵死）', () => {
    const reading = readMaxSeq({ enabled: true, psqlBin: DEFAULT_PSQL_BIN, dsn: DEFAULT_WATCH_DSN, reason: '' });
    expect(reading.code).toBe('WATCH_OK');
    expect(typeof reading.value).toBe('number');
    // r69 起审计表只增不减，读数必须是非负整数；这里只钉"读到了数"，不钉具体值
    expect(Number.isInteger(reading.value)).toBe(true);
    expect(reading.value as number).toBeGreaterThan(0);
  });

  it('GATE_AUDIT_WATCH=off 仍然是 WATCH_DISABLED，且守卫不会把它改判成 UNAVAILABLE', () => {
    const config = resolveWatchConfig({ GATE_AUDIT_WATCH: 'off', GATE_AUDIT_WATCH_DSN: '' });
    const reading = readMaxSeq(config);
    expect(reading.code).toBe('WATCH_DISABLED');
    expect(reading.value).toBeNull();
  });
});

describe('ddl-drift-probe CLI 的身份守卫（含"根本没连库"的反证）', () => {
  const cleanEnv = (): Record<string, string> => {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (typeof v === 'string') env[k] = v;
    }
    // 把"可能替我们补全身份"的变量全部删掉，逼出缺 user 的那条路径
    for (const key of ['DATABASE_URL', 'PGUSER', 'PGUSERNAME', 'PGHOST', 'PGDATABASE', 'PGPASSWORD']) delete env[key];
    return env;
  };

  it('连接串无 userinfo → exit 2，stderr 点名字段，且没有取数阶段（未连库）', () => {
    const result = spawnSync(BUN, ['run', 'scripts/ci/ddl-drift-probe.ts', '--url', 'postgres://127.0.0.1:5433/jl_s10_it'], {
      cwd: ROOT,
      env: cleanEnv(),
      encoding: 'utf8',
      timeout: 60_000,
    });
    const stderr = `${result.stdout ?? ''}${result.stderr ?? ''}`;
    expect(result.status).toBe(2);
    expect(stderr).toContain('参数错误');
    expect(stderr).toContain('缺少 user');
    // 反证：参数阶段就退出了，绝不能进到"取数失败"分支（那说明已经尝试连库）
    expect(stderr).not.toContain('取数失败');
  });

  it('正向对照：--url 带 userinfo 时照旧出快照（exit 0，JSON 里有库名）', () => {
    const result = spawnSync(
      BUN,
      [
        'run',
        'scripts/ci/ddl-drift-probe.ts',
        '--url',
        'postgres://postgres@127.0.0.1:5433/jl_s10_it',
        '--format',
        'json',
      ],
      { cwd: ROOT, env: cleanEnv(), encoding: 'utf8', timeout: 120_000 },
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('jl_s10_it');
  });
});
