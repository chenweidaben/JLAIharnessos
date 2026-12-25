/**
 * 健澜科技数智医院智能体
 * Copyright (c) 2026 杭州健澜科技有限公司. All Rights Reserved.
 *
 * `web/src/pages` 下 raw fetch 直连的可判定清单（只读扫描，不改源码）。
 *
 * 口径与门禁扫描器 `scripts/ci/legacyApiPrefixCodemod.ts` 保持同一套遍历规则与
 * `FETCH_ABSOLUTE_RE`，本脚本不另立正则；额外逐文件记录：
 *  - 调用点数（fetch( 字面量/模板实参）；
 *  - 目标路径集合与前缀分类（`/api/v1/…` / `/api/…` / 其它 / 动态变量）；
 *  - 是否手工补 Authorization / Bearer（重复实现统一层职责）；
 *  - 方法集合；
 *  - 特殊语义标记（Blob 下载 / rawBody 透传 / 流式 SSE / 文件上传），供批次迁移选点判据。
 *
 * 用法：
 *   bun run scripts/ci/fetchAbsoluteInventory.ts --json=reports/ci/fetch-absolute-inventory-20261223.json
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import { FETCH_ABSOLUTE_RE, walkSourceFiles } from './legacyApiPrefixCodemod';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const PAGES_DIR = join(REPO_ROOT, 'web', 'src', 'pages');

/** fetch( 实参为引号/模板字面量时抓取其内容；动态变量记为 dynamic。 */
const FETCH_LITERAL_RE = /fetch\s*\(\s*([`'"])([^`'"\n]*)\1/g;

const METHOD_RE = /method\s*:\s*['"](GET|POST|PUT|DELETE|PATCH)['"]/gi;

/** 手工鉴权头注入（Authorization 字面量或取 tokenStorage）。 */
const MANUAL_AUTH_RE = /Authorization\s*:|tokenStorage\s*\.\s*getAccessToken\(/;

const BLOB_RE = /\.blob\(\)|content-disposition/i;
const RAW_BODY_RE = /rawBody|body\s*:\s*text\b/;
const STREAM_SSE_RE = /getReader\(\)|EventSource|text\/event-stream/;
const UPLOAD_RE = /FormData|new File\(|file\.text\(\)/;

type PrefixKind = '/api/v1' | '/api' | 'other' | 'dynamic';

function classifyPrefix(literal: string | null): PrefixKind {
  if (literal === null) return 'dynamic';
  if (literal.startsWith('/api/v1')) return '/api/v1';
  if (literal.startsWith('/api/') || literal === '/api') return '/api';
  return 'other';
}

interface TargetRecord {
  readonly literal: string | null;
  readonly prefix: PrefixKind;
}

interface FileRecord {
  readonly file: string;
  readonly calls: number;
  readonly targets: readonly TargetRecord[];
  readonly methods: readonly string[];
  readonly manualAuthHeader: boolean;
  readonly flags: {
    readonly blobDownload: boolean;
    readonly rawBodyPassthrough: boolean;
    readonly streamSse: boolean;
    readonly upload: boolean;
  };
}

function scanFile(abs: string): FileRecord {
  const source = readFileSync(abs, 'utf8');

  const targets: TargetRecord[] = [];
  const methods = new Set<string>();

  for (const m of source.matchAll(FETCH_LITERAL_RE)) {
    const literal = (m[2] ?? '').trim();
    targets.push({ literal: literal === '' ? null : literal, prefix: classifyPrefix(literal === '' ? null : literal) });
  }
  // 动态变量调用（fetch(url)）：计入点数但无字面量目标。
  const dynamicCalls = [...source.matchAll(/fetch\s*\(\s*[A-Za-z_$][\w$]*\s*[,)]/g)].length;
  for (let i = 0; i < dynamicCalls; i += 1) targets.push({ literal: null, prefix: 'dynamic' });

  for (const m of source.matchAll(METHOD_RE)) {
    methods.add((m[1] ?? '').toUpperCase());
  }
  if (methods.size === 0) methods.add('GET');

  const rel = relative(REPO_ROOT, abs).replace(/\\/g, '/');
  return {
    file: rel,
    calls: targets.length,
    targets,
    methods: [...methods].sort(),
    manualAuthHeader: MANUAL_AUTH_RE.test(source),
    flags: {
      blobDownload: BLOB_RE.test(source),
      rawBodyPassthrough: RAW_BODY_RE.test(source),
      streamSse: STREAM_SSE_RE.test(source),
      upload: UPLOAD_RE.test(source),
    },
  };
}

function main(argv: readonly string[]): void {
  const jsonArg = argv.find((a) => a.startsWith('--json='));
  const reportRel =
    jsonArg === undefined
      ? 'reports/ci/fetch-absolute-inventory-20261223.json'
      : jsonArg.slice('--json='.length);

  const files: string[] = [];
  walkSourceFiles(PAGES_DIR, files);

  const records: FileRecord[] = [];
  let absoluteLiteralHits = 0;
  let manualAuthFiles = 0;
  let manualAuthCalls = 0;
  const byPrefix: Record<PrefixKind, number> = { '/api/v1': 0, '/api': 0, other: 0, dynamic: 0 };

  for (const abs of files) {
    const rec = scanFile(abs);
    if (rec.calls === 0) continue;
    records.push(rec);
    absoluteLiteralHits += [...readFileSync(abs, 'utf8').matchAll(FETCH_ABSOLUTE_RE)].length;
    for (const t of rec.targets) byPrefix[t.prefix] += 1;
    if (rec.manualAuthHeader) {
      manualAuthFiles += 1;
      manualAuthCalls += rec.calls;
    }
  }

  const special = {
    blobDownload: records.filter((r) => r.flags.blobDownload).length,
    rawBodyPassthrough: records.filter((r) => r.flags.rawBodyPassthrough).length,
    streamSse: records.filter((r) => r.flags.streamSse).length,
    upload: records.filter((r) => r.flags.upload).length,
  };

  const manifest = {
    schema: 'fetch-absolute-inventory@1',
    generatedAt: new Date().toISOString(),
    scope: {
      root: 'web/src/pages',
      scannedFiles: files.length,
      note: '遍历规则复用 legacyApiPrefixCodemod.walkSourceFiles；FETCH_ABSOLUTE_RE 为门禁同一正则。',
    },
    totals: {
      files: records.length,
      calls: records.reduce((n, r) => n + r.calls, 0),
      absoluteLiteralHits,
      byPrefix,
      manualAuthHeader: { files: manualAuthFiles, calls: manualAuthCalls },
      special,
    },
    files: records.sort((a, b) => b.calls - a.calls || a.file.localeCompare(b.file)),
  };

  const outPath = join(REPO_ROOT, reportRel);
  writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  console.log(
    `[inventory] 扫描 ${files.length} 个页面文件｜含直连 ${records.length} 个文件｜调用点 ${manifest.totals.calls}` +
      `｜门禁正则绝对路径=${absoluteLiteralHits}｜手工鉴权 ${manualAuthFiles} 文件/${manualAuthCalls} 点`,
  );
  console.log(`[inventory] 前缀分类：${JSON.stringify(byPrefix)}`);
  console.log(`[inventory] 特殊语义：${JSON.stringify(special)}`);
  console.log(`[inventory] 清单已落盘：${outPath}`);
}

if (import.meta.main) main(process.argv.slice(2));
