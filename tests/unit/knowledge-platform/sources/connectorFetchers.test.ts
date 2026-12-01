/**
 * 健澜AI原生医院操作系统OS — 接入器抓取链路 fake 注入单测
 *
 * 覆盖 `src/knowledge-platform/sources/connectors.ts` 中除注册表 / DB 守卫外的四个接入器，
 * 文件读取与 HTTP 依赖全部由测试注入 fake，不读本地文件、不发真实请求、不连数据库：
 *  - `FileConnector`：单文件 / glob 分派、标题取路径 basename、扩展名→格式映射、读取错误包装；
 *  - `ApiConnector`：分页终止、dataPath 嵌套取值、标题字段回退、非 2xx 抛错、查询参数拼装；
 *  - `CrawlerConnector`：标题抽取、HTML 正文清洗、域名白名单、限深入队与去重；
 *  - `TerminologyConnector`：术语包单文档落库与标签挂载。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import { ApiConnector, CrawlerConnector, FileConnector, TerminologyConnector } from '@/knowledge-platform/sources/connectors.js';
import type { ConnectorConfig, SourceProvenance } from '@/knowledge-platform/types.js';

const provenance: SourceProvenance = {
  sourceId: 'probe-fetch',
  sourceName: '单测接入',
  license: 'internal',
  fetchedAt: '2026-12-01T00:00:00.000Z',
};

function cfg(kind: ConnectorConfig['kind'], target: string, overrides: Partial<ConnectorConfig> = {}): ConnectorConfig {
  return { id: 'c', name: 'probe', kind, target, enabled: true, ...overrides };
}

interface FakeResponse {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
  text: () => Promise<string>;
}

function jsonResponse(payload: unknown, ok = true, status = 200): FakeResponse {
  return { ok, status, json: async () => payload, text: async () => '' };
}

function htmlResponse(html: string, ok = true, status = 200): FakeResponse {
  return { ok, status, json: async () => ({}), text: async () => html };
}

describe('FileConnector 文件接入（fake readFile/listFiles）', () => {
  it('单文件不触发 glob 列举，标题取 basename、格式按扩展名映射', async () => {
    const listed: string[] = [];
    const readFile = async (p: string) => `content-${p}`;
    const listFiles = async (g: string) => {
      listed.push(g);
      return [];
    };
    const fc = new FileConnector(readFile, listFiles);

    const docs = await fc.fetch(cfg('file', '/docs/note.txt'), provenance, 'kb1');

    expect(docs).toHaveLength(1);
    expect(docs[0].title).toBe('note.txt');
    expect(docs[0].format).toBe('txt');
    expect(docs[0].sourceUrl).toBe('/docs/note.txt');
    expect(docs[0].content).toBe('content-/docs/note.txt');
    expect(listed).toEqual([]);
  });

  it('glob 目标走 listFiles 列举，逐文件读取并按扩展名定格式', async () => {
    const readFile = async (p: string) => `c-${p}`;
    const listFiles = async () => ['/docs/a/note.md', '/docs/b/report.pdf'];
    const fc = new FileConnector(readFile, listFiles);

    const docs = await fc.fetch(cfg('file', '/docs/*.md'), provenance, 'kb1');

    expect(docs.map((d) => d.title)).toEqual(['note.md', 'report.pdf']);
    expect(docs.map((d) => d.format)).toEqual(['md', 'pdf']);
  });

  it('读取失败包装为「文件接入失败」并携带原始错误信息', async () => {
    const readFile = async () => {
      throw new Error('ENOENT');
    };
    const fc = new FileConnector(readFile);

    let caught: unknown;
    try {
      await fc.fetch(cfg('file', '/missing.txt'), provenance, 'kb1');
    } catch (err) {
      caught = err;
    }
    expect(caught instanceof Error ? caught.message : String(caught)).toContain('文件接入失败 /missing.txt: ENOENT');
  });
});

describe('ApiConnector HTTP 接入（fake fetch）', () => {
  it('单行记录按 name / drugName 回退标题，内容为行 JSON、格式 json', async () => {
    const impl = async () => jsonResponse({ data: [{ name: '阿司匹林' }, { drugName: '二甲双胍' }] });
    const api = new ApiConnector(impl as unknown as typeof fetch);

    const docs = await api.fetch(cfg('api', 'https://api.test/items'), provenance, 'kb1');

    expect(docs.map((d) => d.title)).toEqual(['阿司匹林', '二甲双胍']);
    expect(docs.every((d) => d.format === 'json')).toBe(true);
    expect(docs[0].content).toBe(JSON.stringify({ name: '阿司匹林' }));
  });

  it('按 metadata.dataPath 取嵌套数组', async () => {
    const impl = async () => jsonResponse({ result: { rows: [{ diagnosisName: '肺炎' }] } });
    const api = new ApiConnector(impl as unknown as typeof fetch);

    const docs = await api.fetch(cfg('api', 'https://api.test/nested', { metadata: { dataPath: 'result.rows' } }), provenance, 'kb1');

    expect(docs.map((d) => d.title)).toEqual(['肺炎']);
  });

  it('记录无标题字段时回退为 API记录-N 序号标题', async () => {
    const impl = async () => jsonResponse({ data: [{ x: 1 }, { y: 2 }] });
    const api = new ApiConnector(impl as unknown as typeof fetch);

    const docs = await api.fetch(cfg('api', 'https://api.test/rows'), provenance, 'kb1');

    expect(docs.map((d) => d.title)).toEqual(['API记录-1', 'API记录-2']);
  });

  it('分页：末页返回空数组即终止，不产生重复文档', async () => {
    const seenPages: string[] = [];
    const impl = async (url: string) => {
      const page = new URL(url).searchParams.get('page') ?? '1';
      seenPages.push(page);
      const rows = page === '1' ? [{ name: '阿司匹林' }] : [];
      return jsonResponse({ data: rows });
    };
    const api = new ApiConnector(impl as unknown as typeof fetch);

    const docs = await api.fetch(cfg('api', 'https://api.test/paged', { pageSize: 1 }), provenance, 'kb1');

    expect(docs).toHaveLength(1);
    expect(seenPages).toEqual(['1', '2']);
  });

  it('查询参数拼入请求 URL', async () => {
    const seen: string[] = [];
    const impl = async (url: string) => {
      seen.push(url);
      return jsonResponse({ data: [] });
    };
    const api = new ApiConnector(impl as unknown as typeof fetch);

    await api.fetch(cfg('api', 'https://api.test/search', { queryParams: { q: '高血压', cat: 'drug' } }), provenance, 'kb1');

    expect(decodeURIComponent(seen[0])).toContain('q=高血压');
    expect(seen[0]).toContain('cat=drug');
  });

  it('非 2xx 响应抛错并携带 HTTP 状态', async () => {
    const impl = async () => jsonResponse({}, false, 500);
    const api = new ApiConnector(impl as unknown as typeof fetch);

    let caught: unknown;
    try {
      await api.fetch(cfg('api', 'https://api.test/boom'), provenance, 'kb1');
    } catch (err) {
      caught = err;
    }
    expect(caught instanceof Error ? caught.message : String(caught)).toContain('HTTP 500');
  });
});

describe('CrawlerConnector 网页抓取（fake fetch）', () => {
  it('抽取 title 与正文，清洗脚本 / 标签后落为 html 文档', async () => {
    const html = '<html><head><title> 首页 </title></head><body><p>正文 <b>加粗</b></p><script>alert(1)</script></body></html>';
    const impl = async () => htmlResponse(html);
    const cr = new CrawlerConnector(impl as unknown as typeof fetch);

    const docs = await cr.fetch(cfg('crawler', 'https://a.com/'), provenance, 'kb1');

    expect(docs).toHaveLength(1);
    expect(docs[0].title).toBe('首页');
    expect(docs[0].format).toBe('html');
    expect(docs[0].content).not.toContain('<');
    expect(docs[0].content).not.toContain('alert');
    expect(docs[0].content).toContain('加粗');
    expect(docs[0].provenance.url).toBe('https://a.com/');
  });

  it('域名不在白名单内直接跳过，不产出文档', async () => {
    const called: string[] = [];
    const impl = async (url: string) => {
      called.push(url);
      return htmlResponse('<title>o</title>');
    };
    const cr = new CrawlerConnector(impl as unknown as typeof fetch);

    const docs = await cr.fetch(cfg('crawler', 'https://evil.com/', { allowedDomains: ['a.com'] }), provenance, 'kb1');

    expect(docs).toHaveLength(0);
    expect(called).toEqual([]);
  });

  it('限深内抽取同域链接并入队抓取子页', async () => {
    const pages: Record<string, string> = {
      'https://a.com/': '<title>首页</title><p>父</p><a href="/x">x</a>',
      'https://a.com/x': '<title>子页</title><p>子</p>',
    };
    const impl = async (url: string) => htmlResponse(pages[url] ?? '');
    const cr = new CrawlerConnector(impl as unknown as typeof fetch);

    const docs = await cr.fetch(cfg('crawler', 'https://a.com/', { allowedDomains: ['a.com'], maxDepth: 1 }), provenance, 'kb1');

    expect(docs.map((d) => d.title)).toEqual(['首页', '子页']);
  });
});

describe('TerminologyConnector 术语包接入（fake readFile）', () => {
  it('单文档落库，标题取配置名，挂载 terminology 与来源标签', async () => {
    const readFile = async () => '{"entries":[]}';
    const tc = new TerminologyConnector(readFile);

    const docs = await tc.fetch(
      cfg('terminology', '/pkg.json', { name: '基本药物目录', metadata: { sourceId: 'essential-drug-cn' } }),
      provenance,
      'kb1',
    );

    expect(docs).toHaveLength(1);
    expect(docs[0].title).toBe('基本药物目录');
    expect(docs[0].format).toBe('json');
    expect(docs[0].tags).toEqual(['terminology', 'essential-drug-cn']);
  });
});
