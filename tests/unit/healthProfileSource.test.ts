/**
 * S24-C1 健康画像只读数据源适配器：fail-closed 与零写入
 *
 * 目的：把「不许接院内主库、不许写、不许悄悄降级」写成可执行断言。
 * 全部用例注入假执行器（零 IO、零真实连接），真实 PG 版在
 * tests/integration/profile-e2e.test.ts 里跑。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, it } from 'bun:test';

import { buildHealthProfile, missingCodesFor } from '../../src/bff/agents/healthProfile';
import {
  HealthProfileSourceError,
  type HealthProfileSourceErrorCode,
  MemoryHealthProfileSource,
  PROFILE_BUNDLE_TABLE,
  TestDbReadOnlyHealthProfileSource,
  type ReadOnlyExecutor,
  assertNoWriteStatements,
  assertReadOnlyStatement,
  parseTestDatabaseUrl,
  readEnvDatabaseUrl,
  resolveHealthProfileSource,
} from '../../src/bff/agents/healthProfileSource';

const ENV_WITH_OPS_DB = 'PORT=8080\nDATABASE_URL=postgres://postgres:postgres@127.0.0.1:5433/jlmedaios\n';

function expectCode(fn: () => unknown, code: HealthProfileSourceErrorCode): void {
  try {
    fn();
    throw new Error('期望抛错但没有抛');
  } catch (e) {
    expect(e).toBeInstanceOf(HealthProfileSourceError);
    expect((e as HealthProfileSourceError).code).toBe(code);
  }
}

type Handler = (text: string, params?: readonly unknown[]) => Promise<unknown[]>;

function fakeExecutor(handler: Handler, sink?: string[]): ReadOnlyExecutor {
  return {
    async beginReadOnly<T>(fn: (q: (text: string, params?: readonly unknown[]) => Promise<unknown[]>) => Promise<T>) {
      const q = async (text: string, params?: readonly unknown[]): Promise<unknown[]> => {
        assertReadOnlyStatement(text);
        sink?.push(text);
        return handler(text, params);
      };
      return fn(q);
    },
    async close() {
      /* no-op */
    },
  };
}

describe('S24-C1 连接串铁律（fail-closed）', () => {
  it('未显式设置 TEST_DATABASE_URL → 拒绝（不接受 .env 回落）', () => {
    expectCode(() => parseTestDatabaseUrl(undefined, ENV_WITH_OPS_DB), 'TEST_DATABASE_URL_MISSING');
    expectCode(() => parseTestDatabaseUrl('   ', ENV_WITH_OPS_DB), 'TEST_DATABASE_URL_MISSING');
  });

  it('院内主库 jlmedaios → 拒绝（既不可写也不可读）', () => {
    expectCode(
      () => parseTestDatabaseUrl('postgres://postgres:postgres@127.0.0.1:5433/jlmedaios', null),
      'FORBIDDEN_DATABASE',
    );
  });

  it('其它数据库（含 jl_s10 主库变体）→ 拒绝', () => {
    expectCode(
      () => parseTestDatabaseUrl('postgres://postgres@127.0.0.1:5433/jl_s10', null),
      'TEST_DATABASE_MUST_BE_JL_S10_IT',
    );
    expectCode(
      () => parseTestDatabaseUrl('postgres://postgres@127.0.0.1:5433/', null),
      'FORBIDDEN_DATABASE',
    );
  });

  it('非 loopback 主机 → 拒绝（防止误连院内网段）', () => {
    expectCode(
      () => parseTestDatabaseUrl('postgres://postgres@10.0.0.12:5432/jl_s10_it', null),
      'NON_LOOPBACK_HOST',
    );
  });

  it('与 .env 的 DATABASE_URL 逐字相同 → 拒绝', () => {
    const url = 'postgres://postgres:postgres@127.0.0.1:5433/jl_s10_it';
    expectCode(
      () => parseTestDatabaseUrl(url, `DATABASE_URL=${url}\n`),
      'ENV_IDENTICAL_TO_TEST_URL',
    );
  });

  it('非 postgres 协议 → 拒绝', () => {
    expectCode(
      () => parseTestDatabaseUrl('mysql://root@127.0.0.1:3306/jl_s10_it', null),
      'INVALID_CONNECTION_STRING',
    );
  });

  it('合法：jl_s10_it + loopback + 与 .env 不同 → 通过并回带库名/主机', () => {
    const target = parseTestDatabaseUrl(
      'postgres://postgres@127.0.0.1:5433/jl_s10_it',
      ENV_WITH_OPS_DB,
    );
    expect(target.database).toBe('jl_s10_it');
    expect(target.host).toBe('127.0.0.1');
  });

  it('readEnvDatabaseUrl 支持引号与 export 前缀', () => {
    expect(readEnvDatabaseUrl('export DATABASE_URL="postgres://x/dev"\n')).toBe('postgres://x/dev');
    expect(readEnvDatabaseUrl("DATABASE_URL='postgres://x/dev'\n")).toBe('postgres://x/dev');
    expect(readEnvDatabaseUrl('PGURL=postgres://x/dev\n')).toBeNull();
  });
});

describe('S24-C1 只读语句拦截与零写入断言', () => {
  it('允许 SELECT / WITH / SHOW / EXPLAIN（大小写不敏感、带前导空白）', () => {
    for (const ok of [
      'select 1',
      '  SELECT a from t',
      'with x as (select 1) select * from x',
      'show search_path',
      'EXPLAIN select 1',
    ]) {
      expect(() => assertReadOnlyStatement(ok)).not.toThrow();
    }
  });

  it('拦截 INSERT / UPDATE / DELETE / COPY / TRUNCATE / DO / CALL / MERGE', () => {
    for (const bad of [
      'insert into t values (1)',
      'UPDATE t set a = 1',
      'delete from t',
      "copy t from '/tmp/x'",
      'truncate t',
      'do $$ begin end $$',
      'call p()',
      'merge into t using s on true',
      '  ',
    ]) {
      expect(() => assertReadOnlyStatement(bad)).toThrow(HealthProfileSourceError);
    }
  });

  it('assertNoWriteStatements 对任何一条非只读语句抛错', () => {
    expect(() => assertNoWriteStatements(['select 1', 'select 2'])).not.toThrow();
    expect(() => assertNoWriteStatements(['select 1', 'update t set a=1'])).toThrow(HealthProfileSourceError);
  });
});

describe('S24-C1 测试库只读源（假执行器，零 IO）', () => {
  const URL = 'postgres://postgres@127.0.0.1:5433/jl_s10_it';

  it('表不存在 → 返回空 Bundle，语句全为只读，且标记未接真实数据源', async () => {
    const sink: string[] = [];
    const source = new TestDbReadOnlyHealthProfileSource({
      url: URL,
      envFileText: ENV_WITH_OPS_DB,
      executor: fakeExecutor((text) => {
        expect(text).toContain(PROFILE_BUNDLE_TABLE);
        return Promise.resolve([{ reg: null }]);
      }, sink),
    });
    const read = await source.read('Patient/p1');
    expect(read.kind).toBe('test-db-readonly');
    expect(read.realDataSourceConnected).toBe(false);
    expect(read.bundle.resourceType).toBe('Bundle');
    expect((read.bundle.entry as unknown[]).length).toBe(0);
    expect(read.statements.length).toBe(1);
    expect(read.statements.every((s) => s.toLowerCase().startsWith('select'))).toBe(true);
    expect(sink).toEqual([...read.statements]);
    assertNoWriteStatements(read.statements);

    const snapshot = buildHealthProfile(read.bundle, { asOf: '2026-12-13T06:00:00.000Z' });
    for (const dimension of ['demographics', 'diagnoses', 'medications', 'labs', 'followups', 'risk'] as const) {
      expect(missingCodesFor(snapshot, dimension)).toContain('NO_ENTRIES');
    }
  });

  it('表存在且有该患者整包 → 解析 Bundle 并产出画像（仍只 SELECT）', async () => {
    const bundle = {
      resourceType: 'Bundle',
      type: 'collection',
      entry: [
        {
          resource: {
            resourceType: 'Patient',
            id: 'p1',
            birthDate: '1980-02-29',
            gender: 'male',
            name: [{ family: '张' }],
            telecom: [{ value: '13800000000' }],
          },
        },
      ],
    };
    const read = await new TestDbReadOnlyHealthProfileSource({
      url: URL,
      envFileText: null,
      executor: fakeExecutor((text) =>
        Promise.resolve(
          text.includes('to_regclass') ? [{ reg: 'public.health_profile_bundles' }] : [{ bundle }],
        ),
      ),
    }).read('Patient/p1');

    expect(read.statements.length).toBe(2);
    expect(read.statements[1]).toContain('patient_ref = $1');
    assertNoWriteStatements(read.statements);

    const snapshot = buildHealthProfile(read.bundle, { asOf: '2026-12-13T06:00:00.000Z' });
    expect(snapshot.patientRef).toBe('Patient/p1');
    expect(snapshot.demographics?.ageYears).toBe(46);
    // 脱敏：姓名/电话被剥离，不进入快照
    expect(snapshot.redaction.strippedFields).toEqual(['name', 'telecom']);
    expect(JSON.stringify(snapshot)).not.toContain('13800000000');
  });

  it('构造期即拒绝非法目标（不是运行期降级）', () => {
    expect(() => new TestDbReadOnlyHealthProfileSource({
      url: 'postgres://postgres@127.0.0.1:5433/jlmedaios',
      envFileText: null,
      executor: fakeExecutor(() => Promise.resolve([])),
    })).toThrow(HealthProfileSourceError);
  });
});

describe('S24-C1 工厂与内存源', () => {
  it('默认走内存源；未知模式抛错；test-db 模式缺 URL 抛错', async () => {
    const def = resolveHealthProfileSource({ source: undefined, testDatabaseUrl: undefined, envFileText: null });
    expect(def.kind).toBe('memory');
    const read = await def.read('Patient/unknown');
    expect(read.bundle.resourceType).toBe('Bundle');
    expect(read.statements).toEqual([]);

    expectCode(
      () => resolveHealthProfileSource({ source: 'oracle', testDatabaseUrl: undefined, envFileText: null }),
      'INVALID_CONNECTION_STRING',
    );
    expectCode(
      () => resolveHealthProfileSource({ source: 'test-db-readonly', testDatabaseUrl: undefined, envFileText: null }),
      'TEST_DATABASE_URL_MISSING',
    );
  });

  it('显式 test-db-readonly + 合法 URL → 构造真实源（不连库前不读任何数据）', () => {
    const source = resolveHealthProfileSource({
      source: 'test-db-readonly',
      testDatabaseUrl: 'postgres://postgres@127.0.0.1:5433/jl_s10_it',
      envFileText: ENV_WITH_OPS_DB,
    });
    expect(source.kind).toBe('test-db-readonly');
  });

  it('内存源只回已登记 patientRef，未登记一律空 Bundle（缺数不补零）', async () => {
    const bundle = { resourceType: 'Bundle', type: 'collection', entry: [] };
    const source = new MemoryHealthProfileSource(new Map([['Patient/p1', bundle]]));
    expect((await source.read('Patient/p1')).bundle).toEqual(bundle);
    const absent = await source.read('Patient/p2');
    expect((absent.bundle.entry as unknown[]).length).toBe(0);
  });
});
