/**
 * 健澜AI原生医院操作系统OS — 审计库分离 · 只读 dry-run 校验器（r74 / S55-C3）
 *
 * 定位：**静态**校验 `deploy/postgres/separation/` 下的待批脚本，回答三个问题：
 *   1) 这份脚本如果被谁误执行，会不会造成破坏？（禁止语句零容忍）
 *   2) 建库/建 schema 是否有幂等守护（重跑不报错、不改已存在对象）？
 *   3) 脚本承诺的表结构清单，是否都能在 init/ 里找到对应迁移文件？
 *
 * 硬约束（脚本自身可验证，不靠自觉）：
 *   - **不连库**：本文件不 import 任何数据库客户端（`selfGuard` 会读自身源码断言这一点），
 *     也不产生任何 DDL/DML —— 它只读文件、只算哈希、只输出报告；
 *   - 只读仓库内文件，不写任何路径（除 `--json` 指定的报告文件）；
 *   - 不打印连接串/口令（本校验器根本不需要连接信息）。
 *
 * 用法：
 *   bun run scripts/audit/separation-dryrun.ts
 *   bun run scripts/audit/separation-dryrun.ts --json=reports/audit/separation/dryrun-r74.json
 *   bun run scripts/audit/separation-dryrun.ts --plan=deploy/postgres/separation/131-create-audit-db.sql --verbose
 *
 * 退出码：0 全部检查通过；1 存在禁止语句 / 缺幂等守护 / 清单缺文件；2 参数或文件缺失。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DRYRUN_SCHEMA = 'audit-separation-dryrun/v1';

/** 默认受检脚本（待批物料） */
export const DEFAULT_PLAN = ['deploy/postgres/separation/131-create-audit-db.sql'];
/** 依赖的 init 迁移（README 第 2 节清单，逐条要求文件存在） */
export const REQUIRED_INIT_MIGRATIONS = [
  '01-extensions.sql',
  '02-schemas.sql',
  '50-audit.sql',
  '51-audit-chain-lock.sql',
  '52-audit-chain-state.sql',
  '68-audit-chain-concurrency.sql',
  '120-audit-events.sql',
  '229-audit-log-enhance.sql',
  '246-audit-log.sql',
];

/** 破坏性语句：在"分离建库"这份物料里一条都不许有 */
export const FORBIDDEN_PATTERNS: readonly { readonly re: RegExp; readonly code: string; readonly why: string }[] = [
  { re: /\bDROP\s+DATABASE\b/iu, code: 'DROP_DATABASE', why: '删库不可回滚，本仓永不批' },
  { re: /\bDROP\s+(?:TABLE|SCHEMA|VIEW|INDEX)\b/iu, code: 'DROP_OBJECT', why: '删对象不在建库脚本职责内' },
  { re: /\bALTER\s+(?:TABLE|DATABASE|SCHEMA)\b[\s\S]{0,200}?\bDROP\b/iu, code: 'ALTER_DROP', why: '破坏列/约束需独立评审' },
  { re: /\bTRUNCATE\b/iu, code: 'TRUNCATE', why: '清数据永不批（对应 809 行 B 方案）' },
  { re: /\bDELETE\s+FROM\b/iu, code: 'DELETE', why: '清数据永不批（对应 809 行 B 方案）' },
  { re: /\bINSERT\s+INTO\b/iu, code: 'INSERT', why: '建库脚本不应写业务数据' },
  { re: /\bUPDATE\s+[\w."]+\s+SET\b/iu, code: 'UPDATE', why: '建库脚本不应改业务数据' },
  { re: /postgres(?:ql)?:\/\/[^\s/@]*:[^\s/@]+@/iu, code: 'CREDENTIAL_LITERAL', why: '凭据不得写进脚本/文档' },
];

export interface Finding {
  readonly file: string;
  readonly line: number;
  readonly code: string;
  readonly snippet: string;
  readonly why: string;
}

export interface FileVerdict {
  readonly file: string;
  readonly sha256: string;
  readonly lines: number;
  readonly createDatabaseGuarded: boolean;
  readonly createSchemaGuarded: boolean;
  readonly findings: readonly Finding[];
}

export interface DryRunReport {
  readonly schema: string;
  readonly generatedAt: string;
  readonly repoRoot: string;
  readonly offline: boolean;
  readonly plan: readonly FileVerdict[];
  readonly initMigrations: readonly { file: string; present: boolean }[];
  readonly checks: readonly { id: string; ok: boolean; detail: string }[];
  readonly verdict: 'PASS' | 'FAIL';
}

function lineOf(text: string, index: number): number {
  return text.slice(0, index).split('\n').length;
}

/**
 * 注释掩码：把 `-- 行注释` 与 `/* 块注释 *&#47;` 的正文替换成等长空格（保持行号与列偏移不变），
 * 只对"真正会执行的代码"做禁止语句扫描。
 *
 * 为什么需要：脚本头部注释会写"本文件不出现 TRUNCATE/DELETE"，直接扫原文会把**文档性提及**
 * 当成违规（本轮实跑就命中了这个假阳性）。掩码后：注释里提多少次都不算，
 * 但一旦这些词出现在会执行的语句里（含 `DO $$ … $$` 块内），照样判红。
 */
export function maskSqlComments(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '-' && text[i + 1] === '-') {
      let j = i;
      while (j < text.length && text[j] !== '\n') j += 1;
      out += ' '.repeat(j - i);
      i = j;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      let j = i + 2;
      while (j < text.length && !(text[j] === '*' && text[j + 1] === '/')) j += 1;
      j = Math.min(text.length, j + 2);
      out += text.slice(i, j).replace(/[^\n]/gu, ' ');
      i = j;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function scanForbidden(file: string, text: string): Finding[] {
  const out: Finding[] = [];
  const masked = maskSqlComments(text);
  for (const p of FORBIDDEN_PATTERNS) {
    // 凭据字面量按**原文**扫：注释里粘贴 DSN 同样是泄漏，不能靠"已注释"放过；
    // 破坏性语句按**掩码后代码**扫：只认真会执行的那份。
    const subject = p.code === 'CREDENTIAL_LITERAL' ? text : masked;
    const re = new RegExp(p.re.source, p.re.flags.replace('g', '') + 'g');
    for (const m of subject.matchAll(re)) {
      const at = m.index ?? 0;
      out.push({
        file,
        line: lineOf(text, at),
        code: p.code,
        snippet: text.slice(at, at + 80).split('\n')[0]!.trim(),
        why: p.why,
      });
    }
  }
  return out;
}

/**
 * 建库幂等守护判定：`CREATE DATABASE` 必须与 `pg_database` 存在性判定 + `\gexec` 同文件出现。
 * 不满足就是"一跑就炸/一跑就覆盖"的隐患。
 */
function databaseCreationGuarded(text: string): boolean {
  const hasCreateDb = /\bCREATE\s+DATABASE\b/iu.test(text);
  if (!hasCreateDb) return false; // 没有建库语句 = 不是建库脚本，视为"未覆盖"
  const viaGexec = /\\gexec/u.test(text);
  const existenceCheck = /pg_database/u.test(text) && /\bNOT\s+EXISTS\b/iu.test(text);
  // 也接受直接 CREATE DATABASE IF NOT EXISTS（部分发行版支持）
  const inlineIfNotExists = /CREATE\s+DATABASE\s+IF\s+NOT\s+EXISTS/iu.test(text);
  return inlineIfNotExists || (viaGexec && existenceCheck);
}

function schemaCreationGuarded(text: string): boolean {
  const creates = /\bCREATE\s+SCHEMA\b/iu.test(text);
  if (!creates) return true; // 无 schema 建语句 → 无隐患
  return (
    /CREATE\s+SCHEMA\s+IF\s+NOT\s+EXISTS/iu.test(text) ||
    (/pg_namespace/u.test(text) && /EXISTS\b/u.test(text) && /\bCREATE\s+SCHEMA\b/iu.test(text))
  );
}

/** 本校验器自身的离线承诺：源码里不许出现数据库客户端导入或连接调用 */
function selfGuard(ownPath: string): { ok: boolean; detail: string } {
  const src = readFileSync(ownPath, 'utf8');
  const banned = [/\bfrom\s+['"]postgres['"]/u, /\brequire\s*\(\s*['"]postgres['"]\s*\)/u, /\bpostgres\s*\(\s*(?:['"`{]|args\.url)/u];
  const hit = banned.filter((r) => r.test(src));
  return hit.length === 0
    ? { ok: true, detail: '未出现任何数据库客户端导入/连接调用（静态校验器，不连库）' }
    : { ok: false, detail: `出现数据库客户端痕迹：${hit.map((r) => r.source).join(' , ')}` };
}

export interface DryRunOptions {
  readonly repoRoot: string;
  readonly plan?: readonly string[];
  readonly now?: Date;
}

export function runDryRun(opts: DryRunOptions): DryRunReport {
  const repoRoot = opts.repoRoot;
  const plan = opts.plan ?? DEFAULT_PLAN;
  const verdicts: FileVerdict[] = [];

  for (const rel of plan) {
    const abs = join(repoRoot, rel);
    if (!existsSync(abs)) continue; // 缺失由 checks 统一报
    const text = readFileSync(abs, 'utf8');
    verdicts.push({
      file: rel,
      sha256: createHash('sha256').update(text).digest('hex'),
      lines: text.split('\n').length,
      createDatabaseGuarded: databaseCreationGuarded(text),
      createSchemaGuarded: schemaCreationGuarded(text),
      findings: scanForbidden(rel, text),
    });
  }

  const migrations = REQUIRED_INIT_MIGRATIONS.map((f) => ({
    file: `deploy/postgres/init/${f}`,
    present: existsSync(join(repoRoot, 'deploy/postgres/init', f)),
  }));

  const checks: { id: string; ok: boolean; detail: string }[] = [];
  checks.push({
    id: 'plan-present',
    ok: verdicts.length === plan.length,
    detail: verdicts.length === plan.length ? `${plan.length} 份脚本全部存在` : `缺 ${plan.length - verdicts.length} 份`,
  });
  const destructive = verdicts.flatMap((v) => v.findings.filter((f) => f.code !== 'CREDENTIAL_LITERAL'));
  checks.push({
    id: 'no-destructive-statements',
    ok: destructive.length === 0,
    detail: destructive.map((f) => `${f.file}:${f.line} ${f.code}`).join(' ; ') || '无禁止语句（注释中的文档性提及已掩码，不计）',
  });
  checks.push({
    id: 'no-credential-literal',
    ok: verdicts.every((v) => !v.findings.some((f) => f.code === 'CREDENTIAL_LITERAL')),
    detail: verdicts.flatMap((v) => v.findings.filter((f) => f.code === 'CREDENTIAL_LITERAL').map((f) => `${f.file}:${f.line}`)).join(' ; ') || '无凭据字面量',
  });
  const dbGuarded = verdicts.every((v) => v.createDatabaseGuarded);
  checks.push({
    id: 'create-database-idempotent',
    ok: dbGuarded,
    detail: dbGuarded ? 'CREATE DATABASE 均有存在性判定 + \\gexec 守护' : '存在无幂等守护的 CREATE DATABASE',
  });
  const schemaGuarded = verdicts.every((v) => v.createSchemaGuarded);
  checks.push({
    id: 'create-schema-idempotent',
    ok: schemaGuarded,
    detail: schemaGuarded ? 'CREATE SCHEMA 均有 IF NOT EXISTS / pg_namespace 守护' : '存在无幂等守护的 CREATE SCHEMA',
  });
  const missing = migrations.filter((m) => !m.present);
  checks.push({
    id: 'init-migrations-present',
    ok: missing.length === 0,
    detail: missing.length === 0 ? `${migrations.length} 份依赖迁移全部存在` : `缺 ${missing.map((m) => m.file).join(', ')}`,
  });
  const self = selfGuard(resolve(join(repoRoot, 'scripts/audit/separation-dryrun.ts')));
  checks.push({ id: 'checker-offline-self-guard', ok: self.ok, detail: self.detail });

  return {
    schema: DRYRUN_SCHEMA,
    generatedAt: (opts.now ?? new Date()).toISOString(),
    repoRoot,
    offline: true,
    plan: verdicts,
    initMigrations: migrations,
    checks,
    verdict: checks.every((c) => c.ok) ? 'PASS' : 'FAIL',
  };
}

export function formatReport(r: DryRunReport): string {
  const lines: string[] = [];
  lines.push(`审计库分离 · 只读 dry-run 校验（${DRYRUN_SCHEMA}）`);
  lines.push(`生成时间：${r.generatedAt}  离线：${r.offline ? '是（未连任何库）' : '否'}`);
  lines.push('');
  for (const c of r.checks) lines.push(`  [${c.ok ? 'PASS' : 'FAIL'}] ${c.id} — ${c.detail}`);
  lines.push('');
  for (const v of r.plan) {
    lines.push(`  脚本 ${v.file}  sha256=${v.sha256.slice(0, 12)}…  ${v.lines} 行`);
    lines.push(`    建库幂等=${v.createDatabaseGuarded ? '有' : '无'}  建 schema 幂等=${v.createSchemaGuarded ? '有' : '无'}  禁止语句=${v.findings.length}`);
  }
  lines.push('');
  lines.push(`结论：${r.verdict}`);
  return lines.join('\n');
}

/** 延时加载 argv 解析，保持 import 时零副作用 */
function arg(name: string): string | undefined {
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    if (a === `--${name}`) return argv[i + 1] ?? '';
    if (a.startsWith(`--${name}=`)) return a.slice(name.length + 3);
  }
  return undefined;
}

if (import.meta.main) {
  const repoRoot = resolve(arg('repo') ?? join(dirname(fileURLToPath(import.meta.url)), '../..'));
  const planArg = arg('plan');
  const plan = planArg ? planArg.split(',').map((s) => s.trim()).filter(Boolean) : DEFAULT_PLAN;
  const missingPlan = plan.filter((p) => !existsSync(join(repoRoot, p)));
  if (missingPlan.length > 0) {
    console.error(`缺受检脚本：${missingPlan.join(', ')}`);
    process.exit(2);
  }
  const report = runDryRun({ repoRoot, plan });
  console.log(formatReport(report));
  const jsonOut = arg('json');
  if (jsonOut) {
    writeFileSync(jsonOut, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(`报告已写入 ${jsonOut}`);
  }
  process.exit(report.verdict === 'PASS' ? 0 : 1);
}
