/**
 * 健澜科技数智医院智能体
 * Copyright (c) 2026 杭州健澜科技有限公司. All Rights Reserved.
 *
 * 可判定豁免清单守门：raw fetch 保留点（Blob 下载 / rawBody 透传等）必须在
 * `reports/ci/api-client-exemptions.json` 中逐条登记（文件 + 锚点指纹 + 理由码 + 备注），
 * 注释说明不再充当豁免依据。
 *
 * 判红规则：
 *  - `EXPIRED`：清单条目文件缺失，或锚点（去空白后片段指纹）在源码中已不命中（被改即失效）；
 *  - `BAD_REASON_CODE`：理由码不在固定枚举内；
 *  - `COUNT_MISMATCH`：同一保留文件内 raw fetch 点位数与清单条数不一致（防重复豁免、防漏登）；
 *  - `UNEXEMPTED_RAW_FETCH`：已接入统一层（`@/api/client`）的文件里存在未登记豁免的 raw fetch 直连；
 *  - `EMPTY_WITHOUT_RETIREMENT`：清单被清空但没写退役说明（`retirement` 缺失/理由为空/证据文件不存在）；
 *  - `RETIREMENT_MISMATCH`：清单非空却仍挂着退役说明（说明与事实不符，需删掉）。
 *
 * 「清单为空」是可以出现的合法终态（能力补齐后无保留点），但**不允许静默清空**：
 * 必须在文档里留下 `retirement`（时间 + 理由 + 证据文件路径，证据文件必须真实存在）。
 *
 * 本模块被 `scripts/ci/legacyApiPrefixCodemod.ts --gate` 尾部调用并合并退出码；
 * 不新增门禁步骤（planned 仍为 35）。
 */

import { existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import { FETCH_ABSOLUTE_RE, walkSourceFiles } from './legacyApiPrefixCodemod';

export const API_CLIENT_EXEMPTION_PATH = 'reports/ci/api-client-exemptions.json';
export const EXEMPTION_SCHEMA = 'api-client-exemption@1';

export const REASON_CODES = ['BLOB_DOWNLOAD', 'RAW_BODY_PASSTHROUGH'] as const;
export type ReasonCode = (typeof REASON_CODES)[number];

export const EXEMPTION_REASON_CODES: readonly ReasonCode[] = [...REASON_CODES];

export interface ApiClientExemption {
  readonly file: string;
  readonly lineHint: number;
  readonly anchor: string;
  readonly reasonCode: ReasonCode;
  readonly note: string;
}

interface ExemptionRetirement {
  /** 清空时间（ISO 8601）。 */
  readonly retiredAt: string;
  /** 为什么不再需要豁免。 */
  readonly reason: string;
  /** 证据文件（仓库相对路径，必须存在）。 */
  readonly evidence: string;
}

interface ExemptionDoc {
  readonly schema: string;
  readonly generatedAt: string;
  readonly reasonCodes: readonly string[];
  readonly exemptions: readonly ApiClientExemption[];
  /** 仅在清单被清空时出现；空清单必须携带，非空清单不得携带。 */
  readonly retirement?: ExemptionRetirement;
}

export interface ExemptionProblem {
  readonly code:
    | 'EXPIRED'
    | 'BAD_REASON_CODE'
    | 'COUNT_MISMATCH'
    | 'UNEXEMPTED_RAW_FETCH'
    | 'EMPTY_WITHOUT_RETIREMENT'
    | 'RETIREMENT_MISMATCH'
    | 'SCHEMA';
  readonly message: string;
}

export interface ExemptionCheckResult {
  readonly ok: boolean;
  readonly problems: readonly ExemptionProblem[];
  readonly stats: {
    readonly listed: number;
    readonly matched: number;
    readonly drift: number;
    readonly retainedFiles: number;
  };
}

/** 去空白指纹：锚点与源码均删除全部空白字符后包含匹配。 */
function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, '');
}

function loadDoc(exemptionPath: string): { doc: ExemptionDoc | null; problems: ExemptionProblem[] } {
  const problems: ExemptionProblem[] = [];
  if (!existsSync(exemptionPath)) {
    problems.push({ code: 'SCHEMA', message: `豁免清单缺失：${exemptionPath}` });
    return { doc: null, problems };
  }
  let raw: string;
  try {
    raw = readFileSync(exemptionPath, 'utf8');
  } catch {
    problems.push({ code: 'SCHEMA', message: '豁免清单不可读' });
    return { doc: null, problems };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    problems.push({ code: 'SCHEMA', message: '豁免清单不是合法 JSON' });
    return { doc: null, problems };
  }
  const doc = parsed as ExemptionDoc;
  if (doc.schema !== EXEMPTION_SCHEMA) {
    problems.push({ code: 'SCHEMA', message: `schema 不符：期望 ${EXEMPTION_SCHEMA}` });
  }
  if (!Array.isArray(doc.exemptions)) {
    problems.push({ code: 'SCHEMA', message: 'exemptions 不是数组' });
  }
  return { doc, problems };
}

export function checkApiClientExemptions(repoRoot: string): ExemptionCheckResult {
  const exemptionPath = join(repoRoot, API_CLIENT_EXEMPTION_PATH);
  const { doc, problems: loadProblems } = loadDoc(exemptionPath);
  const problems: ExemptionProblem[] = [...loadProblems];

  const listed = doc?.exemptions.length ?? 0;
  let matched = 0;
  const retainedFiles = new Set<string>();

  if (doc !== null) {
    // 空清单必须留退役说明；非空清单不得留（防止用退役说明掩盖又长出来的豁免）。
    const retirement = doc.retirement;
    if (listed === 0) {
      if (!retirement) {
        problems.push({
          code: 'EMPTY_WITHOUT_RETIREMENT',
          message: '清单已清空但没有 retirement 退役说明（时间 + 理由 + 证据文件路径）',
        });
      } else {
        if (!retirement.reason || !retirement.reason.trim()) {
          problems.push({ code: 'EMPTY_WITHOUT_RETIREMENT', message: 'retirement.reason 为空' });
        }
        if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(retirement.retiredAt)) {
          problems.push({
            code: 'EMPTY_WITHOUT_RETIREMENT',
            message: `retirement.retiredAt 不是 ISO 时间：${String(retirement.retiredAt)}`,
          });
        }
        if (!retirement.evidence || !existsSync(join(repoRoot, retirement.evidence))) {
          problems.push({
            code: 'EMPTY_WITHOUT_RETIREMENT',
            message: `retirement.evidence 证据文件不存在：${String(retirement.evidence)}`,
          });
        }
      }
    } else if (retirement) {
      problems.push({
        code: 'RETIREMENT_MISMATCH',
        message: `清单仍有 ${listed} 条却挂着 retirement 退役说明（${retirement.retiredAt}），说明与事实不符`,
      });
    }

    // 按文件归集条目，供条数一致性与未登记直连判定。
    const byFile = new Map<string, ApiClientExemption[]>();
    for (const entry of doc.exemptions) {
      const list = byFile.get(entry.file) ?? [];
      list.push(entry);
      byFile.set(entry.file, list);
    }

    for (const entry of doc.exemptions) {
      if (!REASON_CODES.includes(entry.reasonCode)) {
        problems.push({
          code: 'BAD_REASON_CODE',
          message: `${entry.file} 理由码非法：${String(entry.reasonCode)}（枚举：${REASON_CODES.join(' / ')}）`,
        });
        continue;
      }
      const abs = join(repoRoot, entry.file);
      if (!existsSync(abs)) {
        problems.push({ code: 'EXPIRED', message: `${entry.file} 文件不存在（条目已失效）` });
        continue;
      }
      const source = normalizeWhitespace(readFileSync(abs, 'utf8'));
      const anchor = normalizeWhitespace(entry.anchor);
      if (!source.includes(anchor)) {
        problems.push({
          code: 'EXPIRED',
          message: `${entry.file}:${entry.lineHint} 锚点已漂移：${entry.anchor.slice(0, 48)}…`,
        });
        continue;
      }
      matched += 1;
      retainedFiles.add(entry.file);
    }

    // 条数一致性：保留文件内 raw fetch 点位数必须与清单条数一致。
    const sourceCache = new Map<string, string>();
    for (const [file, entries] of byFile) {
      const abs = join(repoRoot, file);
      if (!existsSync(abs)) continue;
      const source = readFileSync(abs, 'utf8');
      sourceCache.set(file, source);
      const rawSites = [...source.matchAll(FETCH_ABSOLUTE_RE)].length;
      if (rawSites !== entries.length) {
        problems.push({
          code: 'COUNT_MISMATCH',
          message: `${file} raw fetch 点位 ${rawSites} 处，清单 ${entries.length} 条（重复豁免或漏登）`,
        });
      }
    }

    // UNEXEMPTED_RAW_FETCH：已接入统一层的文件里，清单外的 raw fetch 直连判红。
    const pageRoot = join(repoRoot, 'web', 'src', 'pages');
    const files: string[] = [];
    walkSourceFiles(pageRoot, files);
    for (const abs of files) {
      const source = readFileSync(abs, 'utf8');
      if (!source.includes("@/api/client")) continue;
      const rel = relative(repoRoot, abs).replace(/\\/g, '/');
      const listedAnchors = (byFile.get(rel) ?? []).map((e) => normalizeWhitespace(e.anchor));
      const normSource = normalizeWhitespace(source);
      const sites = [...source.matchAll(FETCH_ABSOLUTE_RE)];
      for (const site of sites) {
        const anchorHit = listedAnchors.some((a) => normSource.includes(a));
        if (!anchorHit) {
          problems.push({
            code: 'UNEXEMPTED_RAW_FETCH',
            message: `${rel} 存在未登记豁免的 raw fetch 直连：${site[0].slice(0, 48)}`,
          });
        }
      }
    }
  }

  return {
    ok: problems.length === 0,
    problems,
    stats: { listed, matched, drift: problems.length, retainedFiles: retainedFiles.size },
  };
}

/** CLI 入口：供 `legacyApiPrefixCodemod.ts --gate` 尾部同构调用，也可独立运行。 */
function main(): void {
  const root = process.argv[2] ?? join(import.meta.dir, '..', '..');
  const result = checkApiClientExemptions(root);
  for (const p of result.problems) console.error(`[exempt] ${p.code}: ${p.message}`);
  console.log(
    `[exempt] 清单 ${result.stats.listed} 条｜命中 ${result.stats.matched}｜漂移 ${result.stats.drift}｜` +
      `${result.ok ? 'PASS' : 'FAIL'}`,
  );
  process.exit(result.ok ? 0 : 1);
}

if (import.meta.main) main();
