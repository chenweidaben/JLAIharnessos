/**
 * 历史 `/api/v1` 前缀字面量一次性收敛（codemod）
 *
 * 背景：`web/src` 大量历史页面把完整路径 `'/api/v1/xxx'` 传给请求层
 * （`@/services/request` 的 axios 实例、`@/api/client` 的 fetch 封装），
 * 而两层都以 `env.apiBaseUrl`（默认 `/api/v1`）为 baseURL，运行时由
 * `web/src/api/apiPath.ts` 的 `normalizeApiPath` 幂等剥离兜住。
 * 本轮把**字面量**收敛成资源路径，让单一实现不再承担历史写法，且
 * 以后新增页面无法再写出双前缀。
 *
 * 判据（保守，只碰「确定走请求层」的调用点）：
 *  - 文件必须 import 了请求层的具名函数（get/post/put/patch/del/delete/request）
 *    或默认实例（axios instance，形如 `request.get(...)`）；
 *  - 字面量必须是该调用的第一个实参，且形如 `/api/v1`（其后为 `/`、`?`、`#` 或结束）；
 *  - 不改 `fetch('/api/v1/...')`（直连绝对路径，本来就是对的）、不改 `href`、
 *    不改测试目录（测试里的历史字面量是「反证材料」，必须保留）。
 *
 * 用法：
 *   bun run scripts/ci/legacyApiPrefixCodemod.ts                 # 干跑：只出清单，有残留 exit 1
 *   bun run scripts/ci/legacyApiPrefixCodemod.ts --apply         # 落盘改写
 *   bun run scripts/ci/legacyApiPrefixCodemod.ts --json=<path>   # 清单落盘
 *   bun run scripts/ci/legacyApiPrefixCodemod.ts --gate          # 门禁模式（自检 + 扫面下限 + 候选即红）
 */

import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import { evaluateFetchAbsoluteRatchet, loadFetchAbsoluteBaseline } from './fetchAbsoluteRatchet';
import { checkApiClientExemptions } from './apiClientExemptionCheck';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const WEB_SRC = join(REPO_ROOT, 'web', 'src');

const REQUEST_MODULES = ['@/services/request', '@/api/client'] as const;
const VERBS = ['get', 'post', 'put', 'patch', 'del', 'delete', 'head', 'request'] as const;

/**
 * 直连 fetch 绝对路径计数（按设计不动）。
 * 导出仅为让台账脚本复用同一判据，禁止另立正则；判定语义未改。
 */
export const FETCH_ABSOLUTE_RE = /fetch\s*\(\s*['"`]\/api\/v1/gu;

/**
 * 其它绝对路径字面量计数（非 fetch 形态，按设计不动）。
 * 导出仅为让台账脚本复用同一判据，禁止另立正则；判定语义未改。
 */
export const OTHER_ABSOLUTE_RE = /['"`]\/api\/v1(?![\/\w])/gu;

export interface RequestBindings {
  /** 具名导入的本地绑定名（含 `as` 别名） */
  readonly named: readonly string[];
  /** 默认导入的实例名（axios/自定义实例，调用形态为 `实例.动词(...)`） */
  readonly instances: readonly string[];
}

export interface LegacyHit {
  /** 1-based 行号 */
  readonly line: number;
  /** 改写前字面量内容（不含引号） */
  readonly before: string;
  /** 改写后字面量内容（不含引号） */
  readonly after: string;
}

function escapeRe(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 解析文件里对请求层的导入绑定 */
export function collectRequestBindings(source: string): RequestBindings {
  const named = new Set<string>();
  const instances = new Set<string>();
  const moduleAlt = REQUEST_MODULES.map((m) => escapeRe(m)).join('|');

  const namedImport = new RegExp(
    `(?<![\\w$])import\\s+(?:type\\s+)?\\{([^{}]*)\\}\\s+from\\s+['"](?:${moduleAlt})['"]`,
    'g',
  );
  for (const m of source.matchAll(namedImport)) {
    for (const raw of (m[1] ?? '').split(',')) {
      const piece = raw.trim();
      if (piece === '') continue;
      const parts = piece.split(/\s+as\s+/);
      const imported = (parts[0] ?? '').trim();
      const local = (parts[1] ?? imported).trim();
      if ((VERBS as readonly string[]).includes(imported) && local !== '') named.add(local);
    }
  }

  const defaultImport = new RegExp(
    `import\\s+([A-Za-z_$][\\w$]*)\\s*(?:,\\s*\\{[^}]*\\}\\s*)?from\\s+['"](?:${moduleAlt})['"]`,
    'g',
  );
  for (const m of source.matchAll(defaultImport)) {
    const local = (m[1] ?? '').trim();
    if (local !== '') instances.add(local);
  }

  return { named: [...named], instances: [...instances] };
}

interface HeadMatch {
  readonly literalStart: number;
}

function collectHeads(source: string, bindings: RequestBindings): HeadMatch[] {
  const heads: HeadMatch[] = [];
  const generic = '\\s*(?:<[^<>()]{0,160}>)?\\s*\\(';
  for (const name of bindings.named) {
    const re = new RegExp(`(?<![\\w$.])${escapeRe(name)}${generic}\\s*`, 'g');
    for (const m of source.matchAll(re)) {
      heads.push({ literalStart: (m.index ?? 0) + m[0].length });
    }
  }
  const verbAlt = VERBS.filter((v) => v !== 'request').join('|');
  for (const inst of bindings.instances) {
    const re = new RegExp(`(?<![\\w$])${escapeRe(inst)}\\s*\\.\\s*(?:${verbAlt})${generic}\\s*`, 'g');
    for (const m of source.matchAll(re)) {
      heads.push({ literalStart: (m.index ?? 0) + m[0].length });
    }
  }
  return heads.sort((a, b) => a.literalStart - b.literalStart);
}

const LITERAL_RE = /^(?:'([^'\n]*)'|"([^"\n]*)"|`([^`\n]*)`)/;

function readLiteralAt(source: string, start: number): { value: string; quote: string; end: number } | null {
  const slice = source.slice(start);
  const m = LITERAL_RE.exec(slice);
  if (m === null) return null;
  const quote = slice[0] ?? '';
  const value = m[1] ?? m[2] ?? m[3] ?? '';
  return { value, quote, end: start + m[0].length };
}

/** `/api/v1` 前缀判定：必须是独立段（其后为 `/`、`?`、`#` 或结束），且不是绝对地址 */
export function stripLegacyPrefix(path: string): string | null {
  if (!path.startsWith('/api/v1')) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path)) return null;
  const rest = path.slice('/api/v1'.length);
  if (rest !== '' && !/^[/?#]/.test(rest)) return null;
  if (rest === '') return '/';
  return rest.startsWith('/') ? rest : `/${rest}`;
}

/** 找出该文件里「走请求层且带历史前缀」的字面量（不改写） */
export function findLegacyRequestLiterals(source: string, bindings: RequestBindings): LegacyHit[] {
  const hits: LegacyHit[] = [];
  for (const head of collectHeads(source, bindings)) {
    const lit = readLiteralAt(source, head.literalStart);
    if (lit === null) continue;
    const after = stripLegacyPrefix(lit.value);
    if (after === null) continue;
    const line = source.slice(0, head.literalStart).split('\n').length;
    hits.push({ line, before: lit.value, after });
  }
  return hits;
}

/** 就地改写，返回新源码与命中清单（幂等：再跑一遍命中为 0） */
export function rewriteLegacyRequestLiterals(
  source: string,
  bindings: RequestBindings,
): { readonly text: string; readonly hits: readonly LegacyHit[] } {
  const heads = collectHeads(source, bindings);
  const hits: LegacyHit[] = [];
  let out = '';
  let cursor = 0;
  for (const head of heads) {
    if (head.literalStart < cursor) continue;
    const lit = readLiteralAt(source, head.literalStart);
    if (lit === null) continue;
    const after = stripLegacyPrefix(lit.value);
    if (after === null) continue;
    const line = source.slice(0, head.literalStart).split('\n').length;
    hits.push({ line, before: lit.value, after });
    out += source.slice(cursor, head.literalStart) + lit.quote + after + lit.quote;
    cursor = lit.end;
  }
  out += source.slice(cursor);
  return { text: out, hits };
}

/**
 * 扫面下限（防伪绿）：`web/src` 当前约 4500 个源文件。
 * 若根路径写错 / 目录被移走导致「扫到 0 个文件也零候选」，门禁必须判红而不是绿。
 * 下限取得比实测低一档（留页面增删余量），但足以区分「真零违规」与「没扫到东西」。
 */
export const SCAN_FILE_FLOOR = 4000;

/**
 * 门禁自检（防恒真判据）：用**内存夹具**证明这套判据真的会红、也真的不越界。
 *
 * 为什么必须有：如果哪天正则被改坏成「永远匹配不到」，真实仓库里 candidates 依然是 0，
 * 门禁会一路绿到底，等于没有门禁。自检把四个方向钉死：
 *  ① 走请求层 + 历史前缀 → 必须命中（会红）；
 *  ② 改写后再扫必须为 0（幂等，不误报）；
 *  ③ 同文件里的 `fetch('/api/v1/...')` 一律不动（按设计直连绝对路径）；
 *  ④ 没 import 请求层的同名函数 / 只写 resource 路径 → 一律不命中（不越界）。
 */
export function codemodSelfTest(): string[] {
  const problems: string[] = [];

  const withPrefix = [
    "import { get, post as postJson } from '@/services/request';",
    "export const a = () => get<{ ok: boolean }>('/api/v1/patients');",
    "export const b = () => postJson('/api/v1/patients?x=1', {});",
  ].join('\n');
  const hits1 = findLegacyRequestLiterals(withPrefix, collectRequestBindings(withPrefix));
  if (hits1.length !== 2) {
    problems.push(`自检①失败：走请求层的历史前缀应命中 2 处，实得 ${hits1.length} 处（判据可能失效）`);
  }
  if (!hits1.some((h) => h.before === '/api/v1/patients' && h.after === '/patients')) {
    problems.push('自检①失败：/api/v1/patients 应改写为 /patients');
  }
  if (!hits1.some((h) => h.before === '/api/v1/patients?x=1' && h.after === '/patients?x=1')) {
    problems.push('自检①失败：带查询串的历史前缀应保留查询串');
  }

  const rewritten = rewriteLegacyRequestLiterals(withPrefix, collectRequestBindings(withPrefix));
  const hits2 = findLegacyRequestLiterals(rewritten.text, collectRequestBindings(rewritten.text));
  if (hits2.length !== 0) problems.push(`自检②失败：改写后复扫应 0 处，实得 ${hits2.length} 处（不幂等）`);

  const fetchFile = [
    "import { get } from '@/services/request';",
    "export const c = () => fetch('/api/v1/patients');",
    "export const d = () => get('/patients');",
  ].join('\n');
  const hits3 = findLegacyRequestLiterals(fetchFile, collectRequestBindings(fetchFile));
  if (hits3.length !== 0) {
    problems.push(`自检③失败：fetch 直连绝对路径与已规范路径都不应命中，实得 ${hits3.length} 处（越界）`);
  }

  const foreign = [
    "import { get } from 'react';",
    "export const e = () => get('/api/v1/patients');",
  ].join('\n');
  const hits4 = findLegacyRequestLiterals(foreign, collectRequestBindings(foreign));
  if (hits4.length !== 0) {
    problems.push(`自检④失败：非请求层的同名导入不应命中，实得 ${hits4.length} 处（越界）`);
  }

  const instanceFile = [
    "import request from '@/api/client';",
    "export const f = () => request.get('/api/v1/patients/1');",
  ].join('\n');
  const hits5 = findLegacyRequestLiterals(instanceFile, collectRequestBindings(instanceFile));
  if (hits5.length !== 1) {
    problems.push(`自检⑤失败：默认实例 request.get 的历史前缀应命中 1 处，实得 ${hits5.length} 处`);
  }

  return problems;
}

interface FileResult {
  readonly file: string;
  readonly hits: number;
  readonly samples: readonly string[];
}

export interface CodemodManifest {
  readonly schema: 'legacy-api-prefix-codemod@1';
  readonly generatedAt: string;
  readonly mode: 'check' | 'apply';
  readonly root: string;
  readonly scannedFiles: number;
  readonly requestLayerFiles: number;
  readonly candidateLiterals: number;
  readonly rewrittenLiterals: number;
  readonly residualLiterals: number;
  readonly absoluteFetchLiterals: number;
  readonly otherAbsoluteLiterals: number;
  readonly files: readonly FileResult[];
  readonly residuals: readonly { readonly file: string; readonly line: number; readonly literal: string }[];
}

/** 枚举扫描范围内的 .ts/.tsx（排除 node_modules/dist/__tests__ 与 *.test.*）；导出仅为复用同一遍历规则。 */
export function walkSourceFiles(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    const st = statSync(abs);
    if (st.isDirectory()) {
      if (name === 'node_modules' || name === 'dist') continue;
      if (name === '__tests__') continue;
      walkSourceFiles(abs, out);
      continue;
    }
    if (!/\.(ts|tsx)$/.test(name)) continue;
    if (/\.test\.(ts|tsx)$/.test(name)) continue;
    out.push(abs);
  }
}

function countMatches(source: string, re: RegExp): number {
  return [...source.matchAll(re)].length;
}

function main(argv: readonly string[]): void {
  const gate = argv.includes('--gate');
  const apply = argv.includes('--apply');
  const jsonArg = argv.find((a) => a.startsWith('--json='));
  const rootArg = argv.find((a) => a.startsWith('--root='));
  if (gate && apply) {
    console.error('[codemod] --gate 与 --apply 互斥：门禁只判定，不许在门禁里改写源码');
    process.exit(2);
  }
  const root = rootArg === undefined ? WEB_SRC : join(REPO_ROOT, rootArg.slice('--root='.length));
  if (!existsSync(root)) {
    console.error(`[codemod] 根目录不存在：${root}`);
    process.exit(2);
  }

  if (gate) {
    const problems = codemodSelfTest();
    console.log(
      problems.length === 0
        ? '[codemod] 自检 PASS：①会红 ②幂等 ③fetch 不动 ④不越界 ⑤默认实例会红'
        : `[codemod] 自检 FAIL：${problems.join('；')}`,
    );
    if (problems.length > 0) process.exit(1);
  }

  const files: string[] = [];
  walkSourceFiles(root, files);

  const changed: FileResult[] = [];
  const residuals: { file: string; line: number; literal: string }[] = [];
  let scanned = 0;
  let requestLayerFiles = 0;
  let candidates = 0;
  let rewritten = 0;
  let absoluteFetch = 0;
  let otherAbsolute = 0;

  for (const abs of files) {
    const source = readFileSync(abs, 'utf8');
    scanned += 1;
    const bindings = collectRequestBindings(source);
    const hasBindings = bindings.named.length + bindings.instances.length > 0;
    if (hasBindings) requestLayerFiles += 1;

    const found = hasBindings ? findLegacyRequestLiterals(source, bindings) : [];
    candidates += found.length;

    absoluteFetch += countMatches(source, FETCH_ABSOLUTE_RE);
    otherAbsolute += countMatches(source, OTHER_ABSOLUTE_RE);

    if (found.length > 0 && hasBindings) {
      const rel = relative(REPO_ROOT, abs).replace(/\\/g, '/');
      changed.push({ file: rel, hits: found.length, samples: found.slice(0, 3).map((h) => h.before) });
      if (apply) {
        const { text } = rewriteLegacyRequestLiterals(source, bindings);
        writeFileSync(abs, text, 'utf8');
        rewritten += found.length;
        for (const h of findLegacyRequestLiterals(text, bindings)) {
          residuals.push({ file: rel, line: h.line, literal: h.before });
        }
      }
    }
  }

  const manifest: CodemodManifest = {
    schema: 'legacy-api-prefix-codemod@1',
    generatedAt: new Date().toISOString(),
    mode: apply ? 'apply' : 'check',
    root: relative(REPO_ROOT, root).replace(/\\/g, '/'),
    scannedFiles: scanned,
    requestLayerFiles,
    candidateLiterals: candidates,
    rewrittenLiterals: rewritten,
    residualLiterals: residuals.length,
    absoluteFetchLiterals: absoluteFetch,
    otherAbsoluteLiterals: otherAbsolute,
    files: changed.sort((a, b) => b.hits - a.hits),
    residuals,
  };

  if (jsonArg !== undefined) {
    const outPath = join(REPO_ROOT, jsonArg.slice('--json='.length));
    writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    console.log(`[codemod] 清单已落盘：${outPath}`);
  }

  console.log(
    `[codemod] mode=${manifest.mode} 扫 ${scanned} 个文件（其中 ${requestLayerFiles} 个引请求层）｜` +
      `候选历史字面量=${candidates}｜本轮改写=${rewritten}｜残留=${candidates - rewritten - residuals.length === 0 ? residuals.length : residuals.length}｜` +
      `fetch 绝对路径（按设计不动）=${absoluteFetch}｜其它绝对路径=${otherAbsolute}`,
  );
  if (changed.length > 0) {
    console.log('[codemod] 命中文件清单（按命中数降序，最多列 10 个）：');
    for (const c of changed.slice(0, 10)) console.log(`  ${c.file}  ×${c.hits}  例：${c.samples[0] ?? ''}`);
  }
  if (residuals.length > 0) {
    console.log('[codemod] 残留（必须为 0）：');
    for (const r of residuals.slice(0, 10)) console.log(`  ${r.file}:${r.line}  ${r.literal}`);
  }

  if (gate && scanned < SCAN_FILE_FLOOR) {
    console.error(
      `[codemod] 扫面文件数 ${scanned} 低于下限 ${SCAN_FILE_FLOOR}：疑似根目录/过滤规则坏了，判红` +
        '（不许「没扫到东西」冒充零违规）',
    );
    process.exit(1);
  }

  const remaining = apply ? residuals.length : candidates;
  if (gate && remaining === 0) {
    console.log(`[codemod] 门禁 PASS：零历史前缀直连字面量（自检 PASS + 扫面 ${scanned} ≥ 下限 ${SCAN_FILE_FLOOR}）`);
  }

  // r81/S62 第 8 批 P0-a：fetch 直连字面量的**单调不增**棘轮。
  // 台账只是读数；没有守门的话，下一批谁都能再写一处 raw fetch 且总数悄悄上涨。
  // 判据与基线在 `scripts/ci/fetchAbsoluteRatchet.ts`（基线唯一来源 = reports/ci/fetch-absolute-baseline.json）。
  let ratchetFailed = false;
  if (gate) {
    const loaded = loadFetchAbsoluteBaseline(REPO_ROOT);
    const verdict = evaluateFetchAbsoluteRatchet(absoluteFetch, loaded.baseline, loaded.problems);
    for (const p of loaded.problems) console.error(`[ratchet] ${p}`);
    console.log(
      `[ratchet] fetch 直连基线=${loaded.baseline === null ? '不可用' : loaded.baseline.baseline}` +
        `｜实测=${absoluteFetch}｜差额=${verdict.delta}｜${verdict.ok ? 'PASS' : 'FAIL'}`,
    );
    if (verdict.advice !== null) console.log(`[ratchet] 建议：${verdict.advice}`);
    for (const p of verdict.problems) console.error(`[ratchet] ${p}`);
    ratchetFailed = !verdict.ok;
  }

  // 可判定豁免清单守门：保留点必须逐条登记（锚点指纹 + 理由码），清单外 raw fetch 判红。
  // 与棘轮同属既有 codemod 门禁尾部，不新增门禁步骤（planned 仍为 35）。
  let exemptFailed = false;
  if (gate) {
    const exempt = checkApiClientExemptions(REPO_ROOT);
    for (const p of exempt.problems) console.error(`[exempt] ${p.code}: ${p.message}`);
    console.log(
      `[exempt] 清单 ${exempt.stats.listed} 条｜命中 ${exempt.stats.matched}｜漂移 ${exempt.stats.drift}｜` +
        `${exempt.ok ? 'PASS' : 'FAIL'}`,
    );
    exemptFailed = !exempt.ok;
  }
  process.exit(remaining === 0 && !ratchetFailed && !exemptFailed ? 0 : 1);
}

if (import.meta.main) main(process.argv.slice(2));
