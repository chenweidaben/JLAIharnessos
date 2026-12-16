/**
 * r71 / S52-C3：`audit.*` 写入口的跨仓扫描器（主仓 + 外部仓 + 部署/迁移目录共用一个实现）
 *
 * 背景：r70 的 `auditWriteCoverage` 用例只覆盖主仓。但"审计写"不止发生在主仓：
 *  `bailing-cli`、`jlmedaios-work` 这些同机仓库各自带着迁移与仓储代码，一处未接闸的
 *  `INSERT INTO audit.*` 就足以绕开主仓的守卫。本模块把扫描与判定抽成可复用的纯逻辑，
 *  让"扫哪里、命中算不算过、扫不到算什么"三件事都变成显式登记的数据，而不是各写一份正则。
 *
 * 判定口径（与主仓一致，不放松）：
 *  - 命中落在「已接闸清单」（guarded，前缀 + 理由必填）→ 过；
 *  - 命中落在「豁免前缀」（exemptions，理由必填且 >8 字）→ 过；
 *  - 命中落在「已知可见台账」（findings，精确 file:line + 说明）→ 不算过，但**必须**在报告里
 *    以 `visible` 显式列出（"已知但未堵"要看得见，不许被豁免悄悄吃掉）；
 *  - 其余一律 offender → 红。
 *
 * 另外两条"别把扫不到当成没有"的机制：
 *  1) 每个根都带 `minFiles` 下限；扫到的文件数低于下限按红（根被过滤坏/路径写错时不许静默通过）；
 *  2) 根不存在时必须在 `absentReason` 里写明理由，否则红（缺一个仓是事实，不是"没有违规"）。
 *
 * CLI（供人工/巡检取证）：
 *   bun run scripts/ci/auditWriteScan.ts --json=C:\Users\lenovo\AppData\Local\Temp\_r71_audit_scan.json
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** 指向 audit schema 的写语句（字面 schema 名） */
export const LITERAL_AUDIT_WRITE =
  /\b(?:insert\s+into|create\s+or\s+replace\s+table|create\s+table(?:\s+if\s+not\s+exists)?|alter\s+table|truncate(?:\s+table)?|delete\s+from|update)\s+(?:"audit"\s*\.|audit\.)/iu;

/** 动态表名写：表名由变量拼出来（`INSERT INTO ${…}`，实例见 src/bff/aggregators/auditEventStore.ts） */
export const DYNAMIC_AUDIT_WRITE =
  /\b(?:insert\s+into|alter\s+table|create\s+table)\s+\$\{(?:this\.)?qualifiedTable\}/iu;

export const SCAN_EXT = /\.(?:ts|tsx|js|mjs|cjs|sql|java|py)$/u;
export const SKIP_DIR = /^(?:node_modules|\.venv|venv|dist|build|target|__pycache__|web|\.git)$/u;

/** 前缀式登记项：理由必填（豁免/接闸都要能说清"为什么"） */
export interface PolicyEntry {
  prefix: string;
  reason: string;
  /**
   * r73：接闸登记的**自证标记**（正则）。登记"这文件已接闸"时，必须在该文件里
   * 真的找到守卫调用；找不到 → problem（红）。
   *
   * 因为"已接闸"是前缀式登记，光有登记不能证明代码里还有守卫——守卫被顺手删掉
   * 时扫描仍会绿，这就是登记与代码脱节。要求标记把这条缝堵上：删守卫必红。
   */
  requiresMarker?: RegExp;
}

/** 已知可见台账项：精确到行，说明必填 */
export interface FindingEntry {
  file: string;
  line: number;
  note: string;
}

export interface ScanRootSpec {
  label: string;
  /** 绝对路径；不存在时置 null 并在 absentReason 写明理由 */
  abs: string | null;
  minFiles: number;
  guarded: PolicyEntry[];
  exemptions: PolicyEntry[];
  findings: FindingEntry[];
  absentReason?: string;
}

export interface Hit {
  file: string;
  line: number;
  text: string;
}

export interface RootVerdict {
  label: string;
  /** 扫到的文件数（"扫到了"的证据） */
  scanned: number;
  /** 落在已接闸清单的命中 */
  guardedHits: Hit[];
  /** 落在豁免前缀的命中 */
  exemptedHits: Hit[];
  /** 落在已知可见台账的命中（未接闸，但已登记可见） */
  visibleHits: Hit[];
  /** 台账里登记却扫不到的项（过期台账同样是问题） */
  staleFindings: FindingEntry[];
  /** 真正漏网的写入口 */
  offenders: Hit[];
  /** 策略问题：理由过短 / 缺仓未说明 / 扫面不足 */
  problems: string[];
}

/** 递归收集待扫文件（相对路径用 `/` 归一，便于登记前缀比对） */
export function collectFiles(abs: string, out: string[] = []): string[] {
  for (const name of readdirSync(abs)) {
    if (SKIP_DIR.test(name)) continue;
    const full = join(abs, name);
    const st = statSync(full);
    if (st.isDirectory()) collectFiles(full, out);
    else if (SCAN_EXT.test(name)) out.push(full);
  }
  return out;
}

/** 注释行不算写入口（`// INSERT INTO audit.events 由守卫接管` 很常见） */
export function isCommentLine(trimmed: string): boolean {
  return /^(?:\/\/|#|\*|--|\/\*)/u.test(trimmed);
}

/** 逐行判定：返回该文件的 audit.* 写命中 */
export function auditWriteHits(file: string, abs: string): Hit[] {
  const hits: Hit[] = [];
  const lines = readFileSync(abs, 'utf8').split(/\r?\n/u);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (trimmed === '' || isCommentLine(trimmed)) continue;
    if (LITERAL_AUDIT_WRITE.test(trimmed) || DYNAMIC_AUDIT_WRITE.test(trimmed)) {
      hits.push({ file, line: i + 1, text: trimmed.slice(0, 160) });
    }
  }
  return hits;
}

/** 同一进程内按 `label|abs` 记忆化：全仓扫描 ~15k 文件，重复扫没有新信息 */
const SCAN_CACHE = new Map<string, RootVerdict>();

/** 清缓存（换仓/换工作区后需要重扫时用；测试也可用） */
export function clearScanCache(): void {
  SCAN_CACHE.clear();
}

/** 扫一个根并按政策判定（纯逻辑，不读环境变量） */
export function scanRoot(spec: ScanRootSpec, absoluteFallback?: (abs: string) => string[]): RootVerdict {
  const key = `${spec.label}|${spec.abs ?? 'null'}|${spec.minFiles}|${spec.guarded.length}|${spec.exemptions.length}|${spec.findings.length}`;
  const cached = SCAN_CACHE.get(key);
  if (cached) return cached;
  const verdict = scanRootUncached(spec, absoluteFallback);
  SCAN_CACHE.set(key, verdict);
  return verdict;
}

function scanRootUncached(spec: ScanRootSpec, absoluteFallback?: (abs: string) => string[]): RootVerdict {
  const verdict: RootVerdict = {
    label: spec.label,
    scanned: 0,
    guardedHits: [],
    exemptedHits: [],
    visibleHits: [],
    staleFindings: [],
    offenders: [],
    problems: [],
  };

  for (const e of spec.guarded) if (e.reason.length <= 8) verdict.problems.push(`${spec.label}: 接闸登记 ${e.prefix} 理由过短`);
  for (const e of spec.exemptions) if (e.reason.length <= 8) verdict.problems.push(`${spec.label}: 豁免 ${e.prefix} 理由过短或为空`);

  if (!spec.abs) {
    if (!spec.absentReason || spec.absentReason.length <= 8) {
      verdict.problems.push(`${spec.label}: 根不存在且未说明理由（"扫不到"不等于"没有"）`);
    }
    return verdict;
  }

  let files: string[];
  try {
    files = (absoluteFallback ?? collectFiles)(spec.abs);
  } catch {
    verdict.problems.push(`${spec.label}: 根存在但不可读（${spec.abs}）`);
    return verdict;
  }

  verdict.scanned = files.length;
  if (files.length < spec.minFiles) {
    verdict.problems.push(`${spec.label}: 仅扫到 ${files.length} 个文件，低于下限 ${spec.minFiles}（扫面可能被过滤坏）`);
  }

  const seenFindings = new Set<string>();
  for (const abs of files) {
    const rel = abs.slice(spec.abs.length + 1).split('\\').join('/');
    for (const hit of auditWriteHits(rel, abs)) {
      const key = `${hit.file}:${hit.line}`;
      const finding = spec.findings.find((f) => `${f.file}:${f.line}` === key);
      if (finding) {
        seenFindings.add(key);
        verdict.visibleHits.push(hit);
        continue;
      }
      if (spec.guarded.some((g) => rel.startsWith(g.prefix))) {
        verdict.guardedHits.push(hit);
        continue;
      }
      if (spec.exemptions.some((x) => rel.startsWith(x.prefix))) {
        verdict.exemptedHits.push(hit);
        continue;
      }
      verdict.offenders.push(hit);
    }
  }

  for (const f of spec.findings) {
    if (!seenFindings.has(`${f.file}:${f.line}`)) verdict.staleFindings.push(f);
  }
  for (const f of spec.findings) if (f.note.length <= 8) verdict.problems.push(`${spec.label}: 台账 ${f.file}:${f.line} 说明过短`);
  // 接闸登记必须真的命中写语句，否则就是"清单在撒谎"（登记过期同样要红）
  for (const g of spec.guarded) {
    if (!verdict.guardedHits.some((h) => h.file.startsWith(g.prefix))) {
      verdict.problems.push(`${spec.label}: 接闸登记 ${g.prefix} 未命中任何 audit.* 写语句（登记过期或写路径已迁走）`);
    }
  }
  // r73：带自证标记的接闸登记，必须在命中的文件里真的看到守卫调用；否则登记与代码脱节，红
  for (const g of spec.guarded) {
    if (!g.requiresMarker || !spec.abs) continue;
    const marker = g.requiresMarker;
    const hitFiles = [...new Set(verdict.guardedHits.filter((h) => h.file.startsWith(g.prefix)).map((h) => h.file))];
    if (hitFiles.length === 0) continue; // 上面那条未命中规则已经红了
    let allHaveMarker = true;
    for (const rel of hitFiles) {
      try {
        const body = readFileSync(join(spec.abs, ...rel.split('/')), 'utf8');
        if (!marker.test(body)) allHaveMarker = false;
      } catch {
        allHaveMarker = false;
      }
    }
    if (!allHaveMarker) {
      verdict.problems.push(
        `${spec.label}: 接闸登记 ${g.prefix} 声明了守卫标记 ${String(marker)}，但命中的文件里找不到该调用（登记与代码不符：守卫可能已被删除）`,
      );
    }
  }
  return verdict;
}

/* -------------------------------------------------------------------------- */
/* 登记：主仓 + 两个外部仓                                                      */
/* -------------------------------------------------------------------------- */

const REPO = 'D:\\jianlan-repos';

/** 主仓（与 r70 用例同一口径：已接闸四条 + 四类豁免） */
export const MAIN_REPO_SPEC: ScanRootSpec = {
  label: 'JLAIharnessos',
  abs: 'D:\\jianlan-repos\\JLAIharnessos',
  minFiles: 1000,
  guarded: [
    { prefix: 'src/bff/aggregators/auditEventStore.ts', reason: 'PgAuditStore.append：守卫在 try 之外，先判库再写' },
    { prefix: 'src/db/repositories/auditRepo.ts', reason: 'writeAuditLog：写前 guardAuditWrite，四码判定' },
    { prefix: 'src/db/repositories/auditChainRepo.ts', reason: 'recordChainAudit：tx ?? getDb，同走守卫' },
    { prefix: 'src/bff/middleware/audit.ts', reason: 'ensureOperationLogTable DDL + recordOperationLog，均先判库' },
  ],
  exemptions: [
    { prefix: 'deploy/postgres/init', reason: '迁移脚本：迁移工具执行，不在应用运行期写路径上' },
    { prefix: 'scripts/audit', reason: '运维脚本：人工在场执行，不进入应用运行期' },
    { prefix: 'tests', reason: '测试夹具：只写测试库，且受 _guard.ts 拦主库' },
    { prefix: 'docs', reason: '文档示例 SQL，不执行' },
    {
      prefix: '_s10_it_setup.sql',
      reason: '集成测试库 jl_s10_it 的一次性建表脚本（长期未跟踪），只对测试库执行，不进入应用运行期',
    },
  ],
  findings: [],
};

/** 外部仓：bailing-cli（先期扫描 1388 文件、0 命中） */
export const BAILING_CLI_SPEC: ScanRootSpec = {
  label: 'bailing-cli',
  abs: 'D:\\jianlan-repos\\bailing-cli',
  minFiles: 800,
  guarded: [],
  exemptions: [],
  findings: [],
  absentReason: '若本机无该仓（换机器/未克隆）则如实登记缺失，不当作"零违规"',
};

/** 外部仓：jlmedaios-work（先期扫描 1012 文件、2 命中；r73 该仓已补闸） */
export const JLMEDAIOS_WORK_SPEC: ScanRootSpec = {
  label: 'jlmedaios-work',
  abs: 'D:\\jianlan-repos\\jlmedaios-work',
  minFiles: 600,
  guarded: [
    {
      prefix: 'src/db/repositories/auditRepo.ts',
      reason: 'r73 该仓内已补 fail-closed 守卫（auditWriteGuard.ts）：writeAuditLog 在 INSERT 之前 await guardAuditWrite(db)',
      requiresMarker: /guardAuditWrite\(/u,
    },
  ],
  exemptions: [
    {
      prefix: 'deploy/postgres/init',
      reason: '迁移脚本：建 audit.audit_logs 由迁移工具在目标库执行，不是运行期写路径',
    },
  ],
  findings: [],
  absentReason: '若本机无该仓则如实登记缺失；缺失时"该仓是否仍有未接闸写路径"为未判定，不当作零违规',
};

export const DEFAULT_SPECS: ScanRootSpec[] = [MAIN_REPO_SPEC, BAILING_CLI_SPEC, JLMEDAIOS_WORK_SPEC];

export interface ScanReport {
  specs: RootVerdict[];
  ok: boolean;
}

/** 汇总判定：无 offender、无策略问题、无过期台账即过 */
export function evaluateSpecs(specs: ScanRootSpec[]): ScanReport {
  const verdicts = specs.map((s) => scanRoot(s));
  const ok = verdicts.every((v) => v.offenders.length === 0 && v.problems.length === 0 && v.staleFindings.length === 0);
  return { specs: verdicts, ok };
}

/** 人工可读摘要（一行一根，便于贴进简报） */
export function formatReport(report: ScanReport): string[] {
  const lines = report.specs.map(
    (v) =>
      `[${v.label}] 文件=${v.scanned} 接闸=${v.guardedHits.length} 豁免=${v.exemptedHits.length} 可见台账=${v.visibleHits.length} 漏网=${v.offenders.length} 问题=${v.problems.length}`,
  );
  for (const v of report.specs) for (const o of v.offenders) lines.push(`  OFFENDER ${v.label}/${o.file}:${o.line} ${o.text}`);
  for (const v of report.specs) for (const p of v.problems) lines.push(`  PROBLEM ${p}`);
  lines.push(`overall=${report.ok ? 'PASS' : 'FAIL'}`);
  return lines;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const report = evaluateSpecs(DEFAULT_SPECS);
  for (const line of formatReport(report)) console.log(line);
  const jsonArg = argv.find((a) => a.startsWith('--json='));
  if (jsonArg) {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(jsonArg.slice('--json='.length), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }
  process.exitCode = report.ok ? 0 : 1;
  void REPO;
}
