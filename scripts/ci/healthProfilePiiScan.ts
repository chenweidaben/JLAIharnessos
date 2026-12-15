/**
 * scripts/ci/healthProfilePiiScan.ts — 画像域「敏感字面扫描」门禁（CI 第 10 条，防回归）
 *
 * 守什么：响应构造 / 日志 / 错误消息路径上，不得出现下列敏感字面（逐文件扫描，目标缺失即 FAIL）：
 *  1) `diagnostic`：OperationOutcome 的 diagnostic 原文直出；
 *  2) `details.text`：OperationOutcome 的 details.text 原文直出；
 *  3) `Authorization`：请求头进入响应 / 日志 / 错误消息；
 *  4) `Bearer `（含尾随空格）：令牌前缀进入响应 / 日志 / 错误消息（注释里裸 `Bearer` 不误报）；
 *  5) `patientRef` 明文拼接进 message：同一行模板 / 拼接里同时出现入参引用与错误文本
 *     （`message` / `reason` / `detail` / `throw new Error(` / `new HealthProfileSourceError(` 等）；
 *  6) `token` 直出：把令牌值塞进响应 / 日志 / 错误消息（同行判定）。
 *
 * 白名单机制（本门禁核心设计）：
 *  - 行内注释（行注释或块注释均可）前缀 `pii-scan-allow: [category] <reason>`；
 *    `reason` 必须非空、≥8 个字符，且不得是占位词（`ok` / `todo` / `later` / `-` / `allow` / `whitelist`）。
 *  - 合法类别只有三类（注释前缀显式标注，或由路径 / 代码形态推断）：
 *      `type`             类型定义 / 接口字段 / 形参 / 契约键名 / 局部变量声明（不输出取值）；
 *      `outbound-header`  出站 FHIR 请求头构造（`Authorization` / `Bearer` 仅用于发起上游调用）；
 *      `test`             测试断言与 mock 数据（`__tests__` / `*.test.ts(x)`）。
 *  - 脚本内 `ALLOW_BASELINE` 为白名单计数基线，双向棘轮：实际条数 > 基线（新增白名单未同步基线）
 *    或 < 基线（删了白名单未同步下调）都判 FAIL；每条 reason / 类别不合规也判 FAIL。
 *
 * 用法：
 *   bun run scripts/ci/healthProfilePiiScan.ts --check   # 默认；门禁校验，FAIL 退出 1
 *   bun run scripts/ci/healthProfilePiiScan.ts --list     # 打印全部命中与白名单明细，供人工核对
 *
 * 边界：不连 PG、不出网、不读写 `.env`、不动任何开关默认值。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import type { Dirent } from 'node:fs';
import { extname, join, relative, sep } from 'node:path';

// ---------------------------------------------------------------------------
// 类别集合与基线计数（双向棘轮）
// ---------------------------------------------------------------------------

/** 允许的白名单类别（唯一三类；新增类别必须先改这里与规则文档） */
const ALLOW_CATEGORIES = ['type', 'outbound-header', 'test'] as const;
type AllowCategory = (typeof ALLOW_CATEGORIES)[number];

/** 占位 reason 词（小写比对；命中即判不合规） */
const PLACEHOLDER_REASONS = new Set(['ok', 'todo', 'later', '-', 'allow', 'whitelist']);

/**
 * 白名单基线计数。
 *
 * 棘轮口径：扫描范围内实际解析到的 `pii-scan-allow` 条目数必须与本基线**逐条相等**——
 * 总数相等、且每个类别计数相等。新增一条合法白名单时，必须同步上调 `total` 与
 * `byCategory` 对应类别，并在此处注释写明理由；删除一条白名单时同步下调。
 * 实际 > 基线 → 提示「新增白名单条目必须同步修改 ALLOW_BASELINE 并说明理由」；
 * 实际 < 基线 → 提示「有人删了 allow，必须同步下调基线」（避免基线虚高）。
 *
 * 当前基线：仓库扫描范围内尚无显式白名单条目；现有合法用法全部由类别推断覆盖
 * （类型定义 / 出站请求头 / 测试）。
 */
const ALLOW_BASELINE = {
  total: 0,
  byCategory: {
    type: 0,
    'outbound-header': 0,
    test: 0,
  } as const satisfies Record<AllowCategory, number>,
} as const;

// ---------------------------------------------------------------------------
// 扫描范围（仅这些路径；逐文件扫描，目标缺失即 FAIL，不得静默跳过）
// ---------------------------------------------------------------------------

interface ScopeEntry {
  /** 扫描根目录（相对仓库根） */
  dir: string;
  /** 文件名 / 目录名前缀 */
  prefix: string;
  /** 是否递归子目录 */
  recursive: boolean;
  /** 人类可读的条目名（缺失报错用） */
  label: string;
}

const SCOPE: readonly ScopeEntry[] = [
  { dir: 'src/bff/agents', prefix: 'healthProfile', recursive: false, label: 'src/bff/agents/healthProfile*' },
  { dir: 'src/bff/routes', prefix: 'healthProfile', recursive: false, label: 'src/bff/routes/healthProfile*' },
  { dir: 'web/src/api', prefix: 'healthProfile', recursive: false, label: 'web/src/api/healthProfile*' },
  { dir: 'web/src/pages', prefix: 'patient-profile', recursive: true, label: 'web/src/pages/patient-profile*' },
  { dir: 'web/src/components', prefix: 'healthProfile', recursive: true, label: 'web/src/components/healthProfile*' },
];

const SCAN_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.mjs']);

// ---------------------------------------------------------------------------
// 规则匹配
// ---------------------------------------------------------------------------

/** 消息 / 错误 / 日志 / 响应构造的「出口」关键词（同行判定） */
const SINK_RE =
  /throw new Error\(|new HealthProfileSourceError\(|\bmessage\s*:|\breason\s*:|\bdetail\s*:|console\.(?:log|info|warn|error)\b|\bfail\s*\(/;

/** 裸入参插值：`${patientRef}`（经 JSON.stringify / encodeURIComponent 等编码包装的不算明文直出） */
const PATIENT_REF_BARE_INTERP_RE = /\$\{\s*patientRef\s*\}/;
/** 裸令牌插值：`${token}` / `${this.token}` */
const TOKEN_BARE_INTERP_RE = /\$\{\s*(?:this\.)?token\s*\}/;

type RuleId =
  | 'diagnostic'
  | 'details.text'
  | 'authorization'
  | 'bearer-scheme'
  | 'patientRef-leak'
  | 'token-leak';

interface RuleHit {
  rule: RuleId;
  label: string;
}

/** 单行代码文本上的命中检测（注释已在前置步骤剥离） */
function detectCodeHits(code: string): RuleHit[] {
  const hits: RuleHit[] = [];
  if (/diagnostic/.test(code)) {
    hits.push({ rule: 'diagnostic', label: 'OperationOutcome diagnostic 原文直出' });
  }
  if (/details\.text/.test(code)) {
    hits.push({ rule: 'details.text', label: 'OperationOutcome details.text 原文直出' });
  }
  if (/Authorization/.test(code)) {
    hits.push({ rule: 'authorization', label: '请求头 Authorization 进入响应 / 日志 / 错误路径' });
  }
  if (/Bearer\s/.test(code)) {
    hits.push({ rule: 'bearer-scheme', label: 'Bearer 令牌前缀进入响应 / 日志 / 错误路径' });
  }
  if (SINK_RE.test(code) && PATIENT_REF_BARE_INTERP_RE.test(code)) {
    hits.push({ rule: 'patientRef-leak', label: 'patientRef 明文拼接进错误消息 / 响应' });
  }
  if (SINK_RE.test(code) && TOKEN_BARE_INTERP_RE.test(code)) {
    hits.push({ rule: 'token-leak', label: 'token 值直出到响应 / 日志 / 错误消息' });
  }
  return hits;
}

// ---------------------------------------------------------------------------
// 类别推断
// ---------------------------------------------------------------------------

function isTestFile(rel: string): boolean {
  return rel.includes('/__tests__/') || /\.(test|spec)\.(ts|tsx|js|mjs)$/.test(rel);
}

/** 出站请求头构造行（请求头名 / 方案作为对象字面量值出现；类型注解行不算） */
function isOutboundHeaderLine(code: string): boolean {
  return (
    /\bAuthorization\s*:\s*[`'"]/.test(code) ||
    /\bauthHeader\s*:/.test(code) ||
    /\bauthScheme\s*:/.test(code)
  );
}

/** 类型 / 字段 / 形参 / 局部变量 / 契约键名等「不输出取值」的声明形态 */
function isDeclarationLine(code: string): boolean {
  const t = code.trim();
  if (t === '') return false;
  if (/^(export\s+)?(type|interface|class)\s+/.test(t)) return true;
  if (/readonly\s+\w+\s*\??\s*:/.test(t)) return true;
  if (/^(?:const|let|var)\s+\w+\s*(?::|=)/.test(t)) return true;
  // 接口 / 对象字段：`identifier: type`（无赋值、无函数调用）
  if (/^\w+\s*\??\s*:\s*/.test(t) && !/\=\s*/.test(t) && !/\(/.test(t)) return true;
  // 简写属性：`patientRef,`
  if (/^\w+\s*,\s*$/.test(t)) return true;
  // 形参：`(patientRef: string`
  if (/^\([^)]*\w+\s*\??\s*:/.test(t)) return true;
  // 契约键名字面量
  if (/['"][^'"]*patientRef[^'"]*['"]/.test(t)) return true;
  if (/['"]token[A-Za-z-]*['"]/.test(t)) return true;
  return false;
}

/** 由路径 / 代码形态推断类别；无法归入三类时返回 null（即视为违规） */
function inferCategory(rel: string, code: string): AllowCategory | null {
  if (isTestFile(rel)) return 'test';
  if (isOutboundHeaderLine(code)) return 'outbound-header';
  if (isDeclarationLine(code)) return 'type';
  return null;
}

// ---------------------------------------------------------------------------
// 白名单注释解析
// ---------------------------------------------------------------------------

interface ParsedAllow {
  /** 注释显式标注的类别；null 表示由路径 / 形态推断 */
  category: AllowCategory | null;
  reason: string;
  /** 解析是否失败（类别非法 / reason 不合规） */
  invalid: string | null;
}

const ALLOW_MARKER_RE = /pii-scan-allow(?:\s*:\s*(?:\[([^\]]+)\])?\s*(.*))?/;

function validateReason(reason: string): string | null {
  if (reason.length === 0) return 'reason 为空（格式：pii-scan-allow: [category] <reason>）';
  if (reason.length < 8) return `reason 长度不足 8 字符（当前 ${reason.length}）`;
  if (PLACEHOLDER_REASONS.has(reason.toLowerCase())) return 'reason 是占位词，必须写明具体理由';
  return null;
}

function parseAllowAnnotation(comment: string): ParsedAllow | null {
  const match = ALLOW_MARKER_RE.exec(comment);
  if (match === null) return null;
  const prefix = (match[1] ?? '').trim().toLowerCase();
  const reason = (match[2] ?? '').trim().replace(/\*\/$/, '').trim();

  let category: AllowCategory | null = null;
  if (prefix !== '') {
    if (!(ALLOW_CATEGORIES as readonly string[]).includes(prefix)) {
      return { category: null, reason, invalid: `类别「${prefix}」不在白名单集合（${ALLOW_CATEGORIES.join(' / ')}）` };
    }
    category = prefix as AllowCategory;
  }
  const reasonError = validateReason(reason);
  if (reasonError !== null) return { category, reason, invalid: reasonError };
  return { category, reason, invalid: null };
}

// ---------------------------------------------------------------------------
// 注释剥离（块注释状态机）
// ---------------------------------------------------------------------------

interface CommentState {
  inBlock: boolean;
}

interface SplitLine {
  code: string;
  comment: string;
  /** 剥离注释后代码为空（整行是注释） */
  commentOnly: boolean;
}

function splitCodeComment(line: string, state: CommentState): SplitLine {
  let code = '';
  let comment = '';
  let inLine = false;
  let inBlock = state.inBlock;
  let i = 0;
  while (i < line.length) {
    const two = line.slice(i, i + 2);
    if (inBlock) {
      if (two === '*/') {
        inBlock = false;
        i += 2;
        continue;
      }
      comment += line[i];
      i += 1;
      continue;
    }
    if (two === '//') {
      inLine = true;
      comment += two;
      i += 2;
      continue;
    }
    if (two === '/*') {
      inBlock = true;
      comment += two;
      i += 2;
      continue;
    }
    if (inLine) {
      comment += line[i];
      i += 1;
      continue;
    }
    code += line[i];
    i += 1;
  }
  state.inBlock = inBlock;
  return { code, comment, commentOnly: code.trim() === '' };
}

// ---------------------------------------------------------------------------
// 数据结构
// ---------------------------------------------------------------------------

interface AllowEntry {
  file: string;
  line: number;
  category: AllowCategory;
  reason: string;
}

interface Finding {
  file: string;
  line: number;
  rule: RuleId;
  label: string;
  /** 命中行最终归入的类别；null 表示无法归入三类（违规） */
  category: AllowCategory | null;
  /** 行内白名单注释（若有） */
  annotation: ParsedAllow | null;
}

interface ScanProblem {
  file: string;
  line: number;
  kind: 'violation' | 'invalid-allow' | 'missing-target' | 'baseline';
  detail: string;
}

// ---------------------------------------------------------------------------
// 文件枚举
// ---------------------------------------------------------------------------

function pushIfExt(full: string, out: string[]): void {
  if (SCAN_EXTENSIONS.has(extname(full))) out.push(full);
}

function walkDir(dir: string, out: string[]): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true }) as Dirent[];
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkDir(full, out);
    else pushIfExt(full, out);
  }
}

function listScopeFiles(root: string, scope: ScopeEntry): { files: string[]; missing: string | null } {
  const dirAbs = join(root, scope.dir);
  if (!existsSync(dirAbs)) return { files: [], missing: `目录不存在：${scope.label}` };
  const out: string[] = [];
  const top = readdirSync(dirAbs, { withFileTypes: true }) as Dirent[];
  for (const dirent of top) {
    const full = join(dirAbs, dirent.name);
    if (dirent.isDirectory()) {
      if (scope.recursive && dirent.name.startsWith(scope.prefix)) walkDir(full, out);
      continue;
    }
    if (dirent.name.startsWith(scope.prefix)) pushIfExt(full, out);
  }
  if (out.length === 0) return { files: [], missing: `未匹配到文件：${scope.label}` };
  return { files: out, missing: null };
}

// ---------------------------------------------------------------------------
// 单文件扫描（纯函数，便于反证与单测）
// ---------------------------------------------------------------------------

export interface FileScanResult {
  findings: Finding[];
  allows: AllowEntry[];
  problems: ScanProblem[];
}

export function scanFileText(rel: string, text: string): FileScanResult {
  const findings: Finding[] = [];
  const allows: AllowEntry[] = [];
  const problems: ScanProblem[] = [];
  const state: CommentState = { inBlock: false };
  const lines = text.split('\n');

  lines.forEach((rawLine, index) => {
    const lineNo = index + 1;
    const { code, comment, commentOnly } = splitCodeComment(rawLine, state);
    const annotation = parseAllowAnnotation(comment);

    // 行内显式白名单：先校验注释合法性（空 reason / 占位词 / 非法类别都判 FAIL），
    // 再覆盖该行全部命中；注释行上的非法 allow 同样上报。
    if (annotation !== null) {
      if (annotation.invalid !== null) {
        problems.push({
          file: rel,
          line: lineNo,
          kind: 'invalid-allow',
          detail: annotation.invalid,
        });
      } else {
        const inferred = inferCategory(rel, code);
        const category = annotation.category ?? inferred;
        if (category === null) {
          problems.push({
            file: rel,
            line: lineNo,
            kind: 'invalid-allow',
            detail: '无法归入白名单类别（类型定义 / 出站请求头 / 测试）',
          });
        } else {
          allows.push({ file: rel, line: lineNo, category, reason: annotation.reason });
        }
      }
    }

    // 整行注释：不参与代码命中（文档说明不在响应 / 日志 / 错误路径上）
    if (commentOnly) return;

    const hits = detectCodeHits(code);
    for (const hit of hits) {
      const category = annotation !== null
        ? (annotation.category ?? inferCategory(rel, code))
        : inferCategory(rel, code);
      findings.push({
        file: rel,
        line: lineNo,
        rule: hit.rule,
        label: hit.label,
        category,
        annotation,
      });
    }
  });

  // 违规：类别无法归入三类（类型 / 出站头 / 测试），或行内白名单注释本身不合规
  for (const finding of findings) {
    const annotationBroken = finding.annotation !== null && finding.annotation.invalid !== null;
    const covered = finding.category !== null && !annotationBroken;
    if (!covered) {
      problems.push({
        file: rel,
        line: finding.line,
        kind: 'violation',
        detail: `[${finding.rule}] ${finding.label}`,
      });
    }
  }

  return { findings, allows, problems };
}

// ---------------------------------------------------------------------------
// 全量扫描
// ---------------------------------------------------------------------------

export interface ScanResult {
  ok: boolean;
  scannedFiles: number;
  findings: Finding[];
  allows: AllowEntry[];
  problems: ScanProblem[];
}

export function runPiiScan(root: string): ScanResult {
  const findings: Finding[] = [];
  const allows: AllowEntry[] = [];
  const problems: ScanProblem[] = [];
  let scannedFiles = 0;

  for (const entry of SCOPE) {
    const { files, missing } = listScopeFiles(root, entry);
    if (missing !== null) {
      problems.push({ file: entry.label, line: 0, kind: 'missing-target', detail: missing });
      continue;
    }
    for (const file of files) {
      const rel = relative(root, file).split(sep).join('/');
      scannedFiles += 1;
      const text = readFileSync(file, 'utf8');
      const result = scanFileText(rel, text);
      findings.push(...result.findings);
      allows.push(...result.allows);
      problems.push(...result.problems);
    }
  }

  // ---- 基线双向棘轮：总数 + 分类别计数都必须与 ALLOW_BASELINE 逐条相等 ----
  const actualByCategory = allows.reduce(
    (acc, entry) => {
      acc[entry.category] += 1;
      return acc;
    },
    { type: 0, 'outbound-header': 0, test: 0 } as Record<AllowCategory, number>,
  );

  if (allows.length !== ALLOW_BASELINE.total) {
    const direction = allows.length > ALLOW_BASELINE.total
      ? '新增白名单条目必须同步修改 ALLOW_BASELINE 并说明理由'
      : '有人删了 allow，必须同步下调基线（避免基线虚高）';
    problems.push({
      file: '<baseline>',
      line: 0,
      kind: 'baseline',
      detail: `白名单实际 ${allows.length} 条 ≠ 基线 ${ALLOW_BASELINE.total} 条：${direction}`,
    });
  }
  for (const category of ALLOW_CATEGORIES) {
    const baselineCount = ALLOW_BASELINE.byCategory[category];
    const actualCount = actualByCategory[category];
    if (actualCount !== baselineCount) {
      problems.push({
        file: '<baseline>',
        line: 0,
        kind: 'baseline',
        detail: `类别「${category}」实际 ${actualCount} 条 ≠ 基线 ${baselineCount} 条，需同步调整 ALLOW_BASELINE`,
      });
    }
  }

  return { ok: problems.length === 0, scannedFiles, findings, allows, problems };
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

function printList(result: ScanResult): void {
  console.log(`[pii-scan] 扫描 ${result.scannedFiles} 个文件：命中 ${result.findings.length} 处，白名单 ${result.allows.length} 条`);
  if (result.findings.length > 0) {
    console.log('\n— 命中明细（规则 / 文件:行 / 归入类别）—');
    for (const f of result.findings) {
      const category = f.category ?? '未归类（违规）';
      console.log(`  [${f.rule}] ${f.file}:${f.line}  [${category}]  ${f.label}`);
    }
  }
  if (result.allows.length > 0) {
    console.log('\n— 白名单明细（文件:行 / 类别 / reason）—');
    for (const a of result.allows) {
      console.log(`  ${a.file}:${a.line}  [${a.category}]  ${a.reason}`);
    }
  }
  if (result.problems.length > 0) {
    console.log('\n— 问题明细 —');
    for (const p of result.problems) {
      console.log(`  [${p.kind}] ${p.file}${p.line > 0 ? `:${p.line}` : ''}  ${p.detail}`);
    }
  }
}

function main(): number {
  const argv = process.argv.slice(2);
  const mode = argv.includes('--list') ? 'list' : 'check';

  const root = join(import.meta.dir, '..', '..');
  const result = runPiiScan(root);

  if (mode === 'list') {
    printList(result);
    return result.ok ? 0 : 1;
  }

  if (result.ok) {
    console.log(
      `[pii-scan] PASS 扫描 ${result.scannedFiles} 个文件：敏感字面违规 0，白名单 ${result.allows.length} 条（基线 ${ALLOW_BASELINE.total}）`,
    );
    return 0;
  }

  console.error(`[pii-scan] FAIL ${result.problems.length} 个问题`);
  for (const problem of result.problems) {
    console.error(`  [${problem.kind}] ${problem.file}${problem.line > 0 ? `:${problem.line}` : ''}  ${problem.detail}`);
  }
  return 1;
}

if (import.meta.main) {
  process.exitCode = main();
}
