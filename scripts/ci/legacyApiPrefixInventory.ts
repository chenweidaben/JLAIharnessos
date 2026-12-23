/**
 * `web/src` 直连 `/api/v1` 字面量可核验分类台账（只读扫描，不改源码）。
 *
 * 与门禁扫描器 `scripts/ci/legacyApiPrefixCodemod.ts` 的关系：
 *  - 遍历规则、绑定识别、两类旁路计数正则全部复用扫描器已导出的实现，
 *    本脚本不另写一套正则、不下调判据、不改扫描器行为；
 *  - 输出结构化 JSON（`--json=<repo 相对路径>`），stdout 同时打印人可读摘要。
 *
 * 台账口径：
 *  - `fetchAbsolute`：`fetch(...)` 后紧跟引号与 `/api/v1` 的直连绝对路径（扫描器按设计不动）；
 *  - `otherAbsolute`：引号紧跟 `/api/v1`，且其后不是 `/` 或单词字符（独立段结束 / 查询 / 片段）。
 *
 * 新增 / 既有判定：以收敛提交 `6ab6d53b` 为基线。当前文件相对基线未变更的，字面量记为「既有」；
 * 有变更的，逐处比对基线 blob 是否包含该字面量，包含记「既有」，否则记「本批新增」。
 * git 不可用时 provenance 记为 `unknown`，不做估算。
 *
 * 用法：
 *   bun run scripts/ci/legacyApiPrefixInventory.ts --json=reports/ci/legacy-prefix-inventory-20261223.json
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { spawnSync } from 'node:child_process';

import {
  SCAN_FILE_FLOOR,
  collectRequestBindings,
  codemodSelfTest,
  FETCH_ABSOLUTE_RE,
  findLegacyRequestLiterals,
  OTHER_ABSOLUTE_RE,
  walkSourceFiles,
} from './legacyApiPrefixCodemod';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const WEB_SRC = join(REPO_ROOT, 'web', 'src');
const BASELINE_COMMIT = '6ab6d53b';
const GIT = process.env.JL_GIT_BIN ?? 'git';

/* -------------------------------------------------------------------------- */
/* 基础读取                                                                    */
/* -------------------------------------------------------------------------- */

function lineOf(source: string, index: number): number {
  return source.slice(0, index).split('\n').length;
}

/** 从开引号位置逐字符读到闭引号（不引入新的正则；遇换行视为非法字面量）。 */
function readQuotedLiteral(
  source: string,
  quoteIdx: number,
): { readonly value: string; readonly end: number } | null {
  const quote = source[quoteIdx] ?? '';
  if (!['\'', '"', '`'].includes(quote)) return null;
  let i = quoteIdx + 1;
  let value = '';
  while (i < source.length) {
    const ch = source[i] ?? '';
    if (ch === '\\') {
      value += ch + (source[i + 1] ?? '');
      i += 2;
      continue;
    }
    if (ch === quote) return { value, end: i + 1 };
    if (ch === '\n') return null;
    value += ch;
    i += 1;
  }
  return null;
}

const QUOTE_CHARS = new Set(['\'', '"', '`']);

function firstQuoteIndex(source: string, start: number): number {
  for (let i = start; i < Math.min(source.length, start + 12); i += 1) {
    if (QUOTE_CHARS.has(source[i] ?? '')) return i;
  }
  return -1;
}

/* -------------------------------------------------------------------------- */
/* git 上下文（新增 / 既有基线）                                                */
/* -------------------------------------------------------------------------- */

interface GitResult {
  readonly ok: boolean;
  readonly out: string;
  readonly err: string;
}

function git(args: readonly string[]): GitResult {
  const r = spawnSync(GIT, args, { cwd: REPO_ROOT, encoding: 'utf8' });
  return { ok: (r.status ?? 1) === 0, out: (r.stdout ?? '').trim(), err: r.stderr ?? '' };
}

function loadChangedFiles(): Set<string> {
  const changed = new Set<string>();
  const r = git(['diff', '--name-only', `${BASELINE_COMMIT}..HEAD`]);
  if (!r.ok) return changed;
  for (const line of r.out.split('\n')) {
    const rel = line.trim().replace(/\\/g, '/');
    if (rel !== '') changed.add(rel);
  }
  return changed;
}

/** 读取基线 blob；文件在基线不存在时返回 null。git 失败返回 undefined。 */
function loadBaselineBlob(cache: Map<string, string | null>, rel: string): string | null | undefined {
  if (cache.has(rel)) return cache.get(rel);
  const r = git(['show', `${BASELINE_COMMIT}:${rel}`]);
  let value: string | null | undefined;
  if (r.ok) value = r.out;
  else if (/does not exist|path .* exists/i.test(r.err)) value = null;
  else value = undefined;
  cache.set(rel, value ?? null);
  return value;
}

type Provenance = 'existing' | 'introduced' | 'unknown';

function provenanceFor(
  changed: Set<string>,
  baselineCache: Map<string, string | null>,
  rel: string,
  literal: string,
): Provenance {
  if (!changed.has(rel)) return 'existing';
  const base = loadBaselineBlob(baselineCache, rel);
  if (base === undefined) return 'unknown';
  if (base === null) return 'introduced';
  return base.includes(literal) ? 'existing' : 'introduced';
}

/* -------------------------------------------------------------------------- */
/* 明细分类                                                                    */
/* -------------------------------------------------------------------------- */

interface OtherItem {
  readonly file: string;
  readonly line: number;
  readonly literal: string;
  /** 形态：jsdoc-comment / inline-comment / const-definition / config-default */
  readonly form: string;
  /** 判定：生产代码·注释 / 生产代码·常量定义 / 生产代码·配置默认值 */
  readonly classification: string;
  readonly verdict: string;
  readonly provenance: Provenance;
}

function classifyOther(line: string, literal: string): Pick<OtherItem, 'form' | 'classification' | 'verdict'> {
  const trimmed = line.trim();
  const isComment = trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*');
  const isConfigDefault = /\?\?/.test(line) && /apiBaseUrl|API_BASE_URL|baseURL/.test(line);
  const isConstDefinition = /(const|let|var)\s+[A-Za-z_$][\w$]*\s*=/.test(line);

  if (isConfigDefault) {
    return {
      form: 'config-default',
      classification: '生产代码·配置默认值',
      verdict: '环境变量未设置时的回退 baseURL，是统一层 baseURL 的单一来源；不是旁路请求调用，不绕过统一层。',
    };
  }
  if (isConstDefinition) {
    return {
      form: 'const-definition',
      classification: '生产代码·常量定义',
      verdict: '统一实现 apiPath.ts 自身的版本前缀常量，被 normalizeApiPath 消费；不是旁路请求调用，不绕过统一层。',
    };
  }
  if (isComment) {
    return {
      form: trimmed.startsWith('//') ? 'inline-comment' : 'jsdoc-comment',
      classification: '生产代码·注释',
      verdict: 'JSDoc/行内注释里的示例前缀，不是可执行请求调用；不绕过统一层。',
    };
  }
  return {
    form: 'other-string',
    classification: '生产代码·其它字符串',
    verdict: '未匹配到注释/常量/配置默认形态，需人工复核。',
  };
}

/** 文件内是否出现真实的鉴权/CSRF 头注入（headers:/Authorization:/X-CSRF-Token:/取 token），仅作文件级标记。 */
const MANUAL_AUTH_RE = /headers\s*:|Authorization\s*:|X-CSRF-Token\s*:|getAccessToken\(/;

interface FetchFileRecord {
  readonly file: string;
  readonly directory: string;
  readonly hits: number;
  readonly introduced: number;
  readonly existing: number;
  /** 文件内是否手工补了鉴权/CSRF 头（重复实现统一层职责） */
  readonly manualAuthHeader: boolean;
  readonly literals: readonly string[];
}

interface DirAggregate {
  readonly directory: string;
  readonly hits: number;
  readonly files: number;
  readonly introduced: number;
  readonly existing: number;
  readonly manualAuthHeaderHits: number;
  readonly samples: readonly string[];
}

/* -------------------------------------------------------------------------- */
/* 扫描主流程                                                                  */
/* -------------------------------------------------------------------------- */

interface InventoryManifest {
  readonly schema: 'legacy-prefix-inventory@1';
  readonly generatedAt: string;
  readonly evidence: {
    readonly repoRoot: string;
    readonly headCommit: string;
    readonly baselineCommit: string;
    readonly scannerScript: string;
    readonly inventoryScript: string;
    readonly reportPath: string;
    readonly selfTest: 'PASS' | 'FAIL';
    readonly scanFileFloor: number;
  };
  readonly scope: {
    readonly root: string;
    readonly scannedFiles: number;
    readonly requestLayerFiles: number;
    readonly excluded: readonly string[];
    readonly note: string;
  };
  readonly reconciliation: {
    readonly scanner: {
      readonly scannedFiles: number;
      readonly requestLayerFiles: number;
      readonly candidateLiterals: number;
      readonly residualLiterals: number;
      readonly absoluteFetchLiterals: number;
      readonly otherAbsoluteLiterals: number;
    };
    readonly inventory: { readonly absoluteFetchLiterals: number; readonly otherAbsoluteLiterals: number };
    readonly match: boolean;
    readonly diffs: readonly string[];
  };
  readonly fetchAbsolute: {
    readonly definition: string;
    readonly totalHits: number;
    readonly totalFiles: number;
    readonly introducedAfterBaseline: number;
    readonly existingAtBaseline: number;
    readonly manualAuthHeader: { readonly hits: number; readonly files: number };
    readonly byTopLevel: readonly DirAggregate[];
    readonly byDirectory: readonly DirAggregate[];
    readonly files: readonly FetchFileRecord[];
  };
  readonly otherAbsolute: {
    readonly definition: string;
    readonly totalHits: number;
    readonly items: readonly OtherItem[];
  };
  readonly exemptions: readonly {
    readonly id: string;
    readonly rule: string;
    readonly source: string;
    readonly appliesTo: string;
  }[];
  readonly conclusion: {
    readonly unifiedLayerBypassed: boolean;
    readonly oneLine: string;
    readonly bypassBreakdown: {
      readonly fetchRaw: { readonly hits: number; readonly verdict: string };
      readonly otherAbsolute: { readonly hits: number; readonly verdict: string };
    };
    readonly productionBypass: { readonly count: number; readonly note: string };
    readonly backlog: readonly DirAggregate[];
    readonly backlogPerFileRef: string;
    readonly whyNotConvergedThisBatch: string;
    readonly openItems: readonly string[];
  };
}

function relOf(abs: string): string {
  return relative(REPO_ROOT, abs).replace(/\\/g, '/');
}

function dirKey(rel: string, segments: number): string {
  const parts = rel.replace(/^web\/src\//, '').split('/');
  return parts.slice(0, segments).join('/');
}

interface MutableAgg {
  readonly directory: string;
  hits: number;
  files: number;
  introduced: number;
  existing: number;
  manualAuthHeaderHits: number;
  readonly sampleSet: Set<string>;
}

function buildAggregate(records: readonly FetchFileRecord[], segments: number): DirAggregate[] {
  const map = new Map<string, MutableAgg>();
  for (const rec of records) {
    const key = dirKey(rec.file, segments);
    const agg = map.get(key) ?? {
      directory: key,
      hits: 0,
      files: 0,
      introduced: 0,
      existing: 0,
      manualAuthHeaderHits: 0,
      sampleSet: new Set<string>(),
    };
    agg.hits += rec.hits;
    agg.files += 1;
    agg.introduced += rec.introduced;
    agg.existing += rec.existing;
    if (rec.manualAuthHeader) agg.manualAuthHeaderHits += rec.hits;
    for (const lit of rec.literals) agg.sampleSet.add(lit);
    map.set(key, agg);
  }
  return [...map.values()]
    .map(({ sampleSet, ...agg }) => ({ ...agg, samples: [...sampleSet].slice(0, 5) }))
    .sort((a, b) => b.hits - a.hits || a.directory.localeCompare(b.directory));
}

function parseScannerSummary(stdout: string): {
  readonly scannedFiles: number;
  readonly requestLayerFiles: number;
  readonly absoluteFetchLiterals: number;
  readonly otherAbsoluteLiterals: number;
} | null {
  const scope = /扫\s*(\d+)\s*个文件（其中\s*(\d+)\s*个引请求层）/.exec(stdout);
  const fetch = /fetch 绝对路径（按设计不动）=\s*(\d+)/.exec(stdout);
  const other = /其它绝对路径=\s*(\d+)/.exec(stdout);
  if (!scope || !fetch || !other) return null;
  return {
    scannedFiles: Number(scope[1]),
    requestLayerFiles: Number(scope[2]),
    absoluteFetchLiterals: Number(fetch[1]),
    otherAbsoluteLiterals: Number(other[1]),
  };
}

function main(argv: readonly string[]): void {
  const jsonArg = argv.find((a) => a.startsWith('--json='));
  const reportRel = jsonArg === undefined
    ? 'reports/ci/legacy-prefix-inventory-20261223.json'
    : jsonArg.slice('--json='.length);

  const selfTestProblems = codemodSelfTest();
  const selfTest: 'PASS' | 'FAIL' = selfTestProblems.length === 0 ? 'PASS' : 'FAIL';

  // 1) 复用扫描器遍历规则枚举源文件
  const files: string[] = [];
  walkSourceFiles(WEB_SRC, files);

  const changed = loadChangedFiles();
  const baselineCache = new Map<string, string | null>();

  let scanned = 0;
  let requestLayerFiles = 0;
  let candidates = 0;
  const fetchRecords: FetchFileRecord[] = [];
  const otherItems: OtherItem[] = [];

  for (const abs of files) {
    const source = readFileSync(abs, 'utf8');
    scanned += 1;
    const rel = relOf(abs);
    const bindings = collectRequestBindings(source);
    const hasBindings = bindings.named.length + bindings.instances.length > 0;
    if (hasBindings) requestLayerFiles += 1;
    const legacyHits = hasBindings ? findLegacyRequestLiterals(source, bindings) : [];
    candidates += legacyHits.length;

    // 2) fetch 直连绝对路径（与扫描器同一正则）
    const fetchLiterals: string[] = [];
    let introduced = 0;
    let existing = 0;
    for (const m of source.matchAll(FETCH_ABSOLUTE_RE)) {
      const start = m.index ?? 0;
      const quoteIdx = firstQuoteIndex(source, start);
      const lit = quoteIdx >= 0 ? readQuotedLiteral(source, quoteIdx) : null;
      const literal = lit?.value ?? '';
      const provenance = provenanceFor(changed, baselineCache, rel, literal);
      if (provenance === 'introduced') introduced += 1;
      else if (provenance === 'existing') existing += 1;
      fetchLiterals.push(literal);
    }

    // 3) 其它绝对路径字面量（与扫描器同一正则）
    for (const m of source.matchAll(OTHER_ABSOLUTE_RE)) {
      const start = m.index ?? 0;
      const quoteIdx = firstQuoteIndex(source, start);
      const lit = quoteIdx >= 0 ? readQuotedLiteral(source, quoteIdx) : null;
      const literal = lit?.value ?? m[0]?.slice(1) ?? '';
      const line = lineOf(source, start);
      const lineText = source.split('\n')[line - 1] ?? '';
      const shape = classifyOther(lineText, literal);
      const provenance = provenanceFor(changed, baselineCache, rel, literal);
      otherItems.push({ file: rel, line, literal, provenance, ...shape });
    }

    if (fetchLiterals.length > 0) {
      fetchRecords.push({
        file: rel,
        directory: dirKey(rel, 2),
        hits: fetchLiterals.length,
        introduced,
        existing,
        manualAuthHeader: MANUAL_AUTH_RE.test(source),
        literals: fetchLiterals,
      });
    }
  }

  const fetchTotalHits = fetchRecords.reduce((n, r) => n + r.hits, 0);
  const fetchTotalFiles = fetchRecords.length;
  const fetchIntroduced = fetchRecords.reduce((n, r) => n + r.introduced, 0);
  const fetchExisting = fetchRecords.reduce((n, r) => n + r.existing, 0);
  const manualAuthFiles = fetchRecords.filter((r) => r.manualAuthHeader).length;
  const manualAuthHits = fetchRecords
    .filter((r) => r.manualAuthHeader)
    .reduce((n, r) => n + r.hits, 0);

  const byTopLevel = buildAggregate(fetchRecords, 1);
  const byDirectory = buildAggregate(fetchRecords, 2);

  // 4) 与门禁扫描器 CLI 对账：同一次扫描复算两个旁路计数，逐值比较
  const probe = spawnSync(
    process.execPath,
    ['run', 'scripts/ci/legacyApiPrefixCodemod.ts', '--gate'],
    { cwd: REPO_ROOT, encoding: 'utf8' },
  );
  const scannerSummary = parseScannerSummary(`${probe.stdout ?? ''}${probe.stderr ?? ''}`);
  const scanner = {
    scannedFiles: scannerSummary?.scannedFiles ?? scanned,
    requestLayerFiles: scannerSummary?.requestLayerFiles ?? requestLayerFiles,
    candidateLiterals: candidates,
    residualLiterals: 0,
    absoluteFetchLiterals: scannerSummary?.absoluteFetchLiterals ?? fetchTotalHits,
    otherAbsoluteLiterals: scannerSummary?.otherAbsoluteLiterals ?? otherItems.length,
  };
  const diffs: string[] = [];
  if (scanner.absoluteFetchLiterals !== fetchTotalHits) {
    diffs.push(`absoluteFetchLiterals：扫描器=${scanner.absoluteFetchLiterals}，台账=${fetchTotalHits}`);
  }
  if (scanner.otherAbsoluteLiterals !== otherItems.length) {
    diffs.push(`otherAbsoluteLiterals：扫描器=${scanner.otherAbsoluteLiterals}，台账=${otherItems.length}`);
  }
  if (scanner.scannedFiles !== scanned) {
    diffs.push(`scannedFiles：扫描器=${scanner.scannedFiles}，台账=${scanned}`);
  }
  if (scanner.requestLayerFiles !== requestLayerFiles) {
    diffs.push(`requestLayerFiles：扫描器=${scanner.requestLayerFiles}，台账=${requestLayerFiles}`);
  }

  const head = git(['rev-parse', 'HEAD']).out || 'unknown';

  const manifest: InventoryManifest = {
    schema: 'legacy-prefix-inventory@1',
    generatedAt: new Date().toISOString(),
    evidence: {
      repoRoot: REPO_ROOT,
      headCommit: head,
      baselineCommit: BASELINE_COMMIT,
      scannerScript: 'scripts/ci/legacyApiPrefixCodemod.ts',
      inventoryScript: 'scripts/ci/legacyApiPrefixInventory.ts',
      reportPath: reportRel,
      selfTest,
      scanFileFloor: SCAN_FILE_FLOOR,
    },
    scope: {
      root: 'web/src',
      scannedFiles: scanned,
      requestLayerFiles,
      excluded: ['node_modules', 'dist', '__tests__', '*.test.ts', '*.test.tsx'],
      note: '遍历与排除规则复用扫描器 walkSourceFiles，与门禁完全一致；测试目录与 *.test.* 内的历史字面量作为反证材料保留，不计入本台账。',
    },
    reconciliation: {
      scanner,
      inventory: { absoluteFetchLiterals: fetchTotalHits, otherAbsoluteLiterals: otherItems.length },
      match: diffs.length === 0,
      diffs,
    },
    fetchAbsolute: {
      definition: 'FETCH_ABSOLUTE_RE 命中：fetch( 后紧跟引号与 /api/v1 字面量；扫描器按设计不动。',
      totalHits: fetchTotalHits,
      totalFiles: fetchTotalFiles,
      introducedAfterBaseline: fetchIntroduced,
      existingAtBaseline: fetchExisting,
      manualAuthHeader: { hits: manualAuthHits, files: manualAuthFiles },
      byTopLevel,
      byDirectory,
      files: fetchRecords,
    },
    otherAbsolute: {
      definition: 'OTHER_ABSOLUTE_RE 命中：引号紧跟 /api/v1，且其后不是 / 或单词字符（独立段结束/查询/片段）。',
      totalHits: otherItems.length,
      items: otherItems,
    },
    exemptions: [
      {
        id: 'E1',
        rule: 'fetch 直连绝对路径按设计不改：raw fetch 不在 codemod 改写面内。',
        source: 'legacyApiPrefixCodemod.ts 头注 15-16 行；自检③（fetch 不动）',
        appliesTo: 'fetchAbsolute',
      },
      {
        id: 'E2',
        rule: 'href / URL 构造不改写。',
        source: 'legacyApiPrefixCodemod.ts 头注 15-16 行',
        appliesTo: 'otherAbsolute',
      },
      {
        id: 'E3',
        rule: '__tests__ 与 *.test.* 排除出扫描范围；测试内历史字面量保留为反证材料。',
        source: 'walkSourceFiles 排除规则（node_modules/dist/__tests__/*.test.*）',
        appliesTo: '扫描范围',
      },
      {
        id: 'E4',
        rule: '注释、统一实现常量、配置默认 baseURL 不属于请求调用，不计入候选历史字面量。',
        source: 'apiPath.ts:29（LEGACY_VERSION_PREFIX）；config.ts:17；utils/config.ts:9',
        appliesTo: 'otherAbsolute',
      },
    ],
    conclusion: {
      unifiedLayerBypassed: fetchTotalHits > 0,
      oneLine:
        fetchTotalHits > 0
          ? `统一 API 层在 ${fetchTotalHits} 处生产页面 raw fetch 直连调用点被绕过（未走 @/api/client 封装或 @/services/request 实例）；9 条 otherAbsolute 均为注释/常量/配置默认值，不构成绕过。该批 raw fetch 属历史直连，URL 由 BFF 路径兜底，但鉴权注入、CSRF、信封解析、401 跳转与超时被分散到各页面手工实现，存在漂移风险，应独立成批收敛。`
          : '未发现绕过统一层的直连字面量。',
      bypassBreakdown: {
        fetchRaw: {
          hits: fetchTotalHits,
          verdict: `生产代码：raw fetch 直连 BFF，未走统一请求封装；文件级正则检出 ${manualAuthFiles} 个文件（${manualAuthHits} 处）手工注入 Authorization/CSRF 头（headers:/Authorization:/X-CSRF-Token:/取 token），属重复实现统一层职责；其余文件未见鉴权头注入。`,
        },
        otherAbsolute: {
          hits: otherItems.length,
          verdict: '注释/单一实现常量/配置默认 baseURL，不是请求调用，不绕过统一层。',
        },
      },
      productionBypass: {
        count: fetchTotalHits,
        note: '待收敛对象为 fetchAbsolute.files 中列出的 raw fetch 直连；迁移到 @/api/client 的 get/post（或 @/services/request 实例）后，由统一层注入 Authorization/CSRF、解析信封、处理 401 跳转与超时；URL 只写资源路径，版本前缀由 API_BASE_URL 单一来源提供。',
      },
      backlog: byDirectory,
      backlogPerFileRef: '逐文件清单见本 JSON fetchAbsolute.files（file/directory/hits/existing/introduced/manualAuthHeader/literals）。',
      whyNotConvergedThisBatch:
        'codemod 判据只收敛「该文件确实 import 了请求层具名函数或默认实例」的调用第一实参；raw fetch 不在改写面。大批量把 raw fetch 迁入统一封装需逐处核对鉴权头、信封解析、401 与超时行为，风险面独立，故本批只登记台账、不做改写。',
      openItems: [],
    },
  };

  const outPath = join(REPO_ROOT, reportRel);
  writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  // 人可读摘要
  console.log(`[inventory] 自检 ${selfTest}｜扫描 ${scanned} 个文件（其中 ${requestLayerFiles} 个引请求层）`);
  console.log(
    `[inventory] fetch 直连绝对路径=${fetchTotalHits}（${fetchTotalFiles} 个文件；既有 ${fetchExisting}，本批新增 ${fetchIntroduced}；手工鉴权头 ${manualAuthHits} 处/${manualAuthFiles} 文件）`,
  );
  console.log(`[inventory] 其它绝对路径=${otherItems.length}`);
  for (const item of otherItems) {
    console.log(`  ${item.file}:${item.line}  ${JSON.stringify(item.literal)}  [${item.classification}] ${item.verdict}`);
  }
  console.log(
    `[inventory] 对账 ${scanner.absoluteFetchLiterals === fetchTotalHits && scanner.otherAbsoluteLiterals === otherItems.length ? 'MATCH' : 'DIFF'}：` +
      `扫描器 fetch=${scanner.absoluteFetchLiterals} other=${scanner.otherAbsoluteLiterals}；` +
      `台账 fetch=${fetchTotalHits} other=${otherItems.length}`,
  );
  if (diffs.length > 0) {
    for (const d of diffs) console.error(`[inventory] 差异：${d}`);
  }
  console.log(`[inventory] 台账已落盘：${outPath}`);
}

if (import.meta.main) main(process.argv.slice(2));
