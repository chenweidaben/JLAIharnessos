/**
 * 健澜AI原生医院操作系统OS — 接入器注册表与数据库只读守卫单测
 *
 * 覆盖 `src/knowledge-platform/sources/connectors.ts` 中零 IO 可断言部分：
 *  - `ConnectorRegistry`：内存 Map 的接入器注册与查找，未注册类型抛错；
 *  - `DatabaseConnector`：SQL 只读 SELECT 白名单守卫，执行器由测试注入（fake runner），
 *    非法写语句 / 多语句在触达执行器前被拦截。
 *
 * File / Api / Crawler 接入器的分页、队列与 HTML 解析留待注入 fake 后的专项批次；
 * 本文件不读本地文件、不发真实 HTTP、不连数据库。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import { ConnectorRegistry, DatabaseConnector } from '@/knowledge-platform/sources/connectors.js';
import type { ConnectorConfig, ConnectorKind, SourceProvenance } from '@/knowledge-platform/types.js';

const provenance: SourceProvenance = {
  sourceId: 'probe-conn',
  sourceName: '单测接入',
  license: 'internal',
  fetchedAt: '2026-12-01T00:00:00.000Z',
};

function dbConfig(sql: string): ConnectorConfig {
  return { id: 'c-db', name: 'db', kind: 'database', target: 'probe', enabled: true, sql };
}

describe('ConnectorRegistry 接入器注册表', () => {
  it('未注册的接入器类型查找时抛错', () => {
    const reg = new ConnectorRegistry();
    expect(() => reg.get('file')).toThrow('未注册的接入器类型: file');
  });

  it('register 后可按 kind 查回同一接入器实例', () => {
    const reg = new ConnectorRegistry();
    const db = new DatabaseConnector();
    reg.register(db);
    expect(reg.get('database')).toBe(db);
  });

  it('withDefaults 预置 file/api/database/crawler/terminology 五类', () => {
    const reg = ConnectorRegistry.withDefaults();
    for (const kind of ['file', 'api', 'database', 'crawler', 'terminology'] as ConnectorKind[]) {
      expect(() => reg.get(kind)).not.toThrow();
    }
  });
});

describe('DatabaseConnector 只读 SELECT 守卫', () => {
  it('合法单条 SELECT 放行并经注入执行器取回记录', async () => {
    const calls: string[] = [];
    const runner = async (sql: string): Promise<Record<string, unknown>[]> => {
      calls.push(sql);
      return [{ a: 1 }, { b: 2 }];
    };
    const db = new DatabaseConnector(runner);

    const docs = await db.fetch(dbConfig('SELECT * FROM t'), provenance, 'kb1');

    expect(calls).toEqual(['SELECT * FROM t']);
    expect(docs).toHaveLength(2);
    expect(docs[0].format).toBe('json');
  });

  it('未注入执行器时直接抛错，不触达任何 SQL', async () => {
    const db = new DatabaseConnector();
    let caught: unknown;
    try {
      await db.fetch(dbConfig('SELECT 1'), provenance, 'kb1');
    } catch (err) {
      caught = err;
    }
    expect(caught instanceof Error ? caught.message : String(caught)).toContain('未注入数据库执行器');
  });

  it.each([
    'insert into t values (1)',
    'update t set a=1',
    'delete from t',
    'drop table t',
    'alter table t add c int',
    'truncate table t',
    'select 1; drop table t',
  ])('非法语句被拦截且不调用执行器：%s', async (sql) => {
    const calls: string[] = [];
    const runner = async (s: string): Promise<Record<string, unknown>[]> => {
      calls.push(s);
      return [];
    };
    const db = new DatabaseConnector(runner);

    let caught: unknown;
    try {
      await db.fetch(dbConfig(sql), provenance, 'kb1');
    } catch (err) {
      caught = err;
    }
    expect(caught instanceof Error ? caught.message : String(caught)).toContain('仅允许单条只读 SELECT');
    expect(calls).toEqual([]);
  });
});
