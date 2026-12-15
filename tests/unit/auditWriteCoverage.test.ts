/**
 * r70 / S51-C3：`audit.*` 写入口覆盖机检（源码扫描 + 用例，不靠记忆）
 *
 * 目的：r69 只给四条已知写路径接了守卫。本用例把"还有没有漏网写入口"变成机检：
 *  1) 扫全仓源码/脚本/迁移里的 `audit.*` 写语句（INSERT / CREATE TABLE / ALTER TABLE /
 *     TRUNCATE / DELETE / UPDATE）与动态表名写（`INSERT INTO ${this.qualifiedTable}`）；
 *  2) `src/` 下任何命中都必须出现在「已接闸清单」里，且该文件必须真的调用 `guardAuditWrite(`；
 *  3) `src/` 之外（迁移 / 运维脚本 / 测试夹具）命中必须落在显式豁免前缀内，否则红；
 *  4) 新增一个写 audit 的源文件而不接闸 → 本用例直接红（这就是"漏网入口"的探测器）。
 *
 * 扫描范围与豁免都在本文件里显式登记，新增豁免必须改这里并写明理由（可审计）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..', '..');

/** 允许出现 audit.* 写语句、且必须显式接闸的源文件（新增写路径必须登记到这里） */
const GUARDED_WRITE_PATHS = [
  'src/bff/aggregators/auditEventStore.ts', // PgAuditStore.append（守卫在 try 之外）
  'src/db/repositories/auditRepo.ts', // writeAuditLog
  'src/db/repositories/auditChainRepo.ts', // recordChainAudit（tx ?? getDb）
  'src/bff/middleware/audit.ts', // ensureOperationLogTable 的 DDL + recordOperationLog
] as const;

/** 源码之外的豁免前缀：写 audit 但不在应用运行期写路径上，逐条写明理由 */
const EXEMPTIONS: { prefix: string; reason: string }[] = [
  {
    prefix: 'deploy/postgres/init/',
    reason: '迁移脚本：建表/索引/触发器 DDL 由迁移工具在目标库执行，不是运行期写路径',
  },
  {
    prefix: 'scripts/audit/',
    reason: '运维脚本（relink-audit-chain.sql 等）：人工在场执行，不进入应用运行期',
  },
  {
    prefix: 'tests/',
    reason: '测试夹具：只对测试库（jl_s10_it 等）写，且受 tests/integration/_guard.ts 拦主库',
  },
  {
    prefix: 'docs/',
    reason: '文档示例 SQL，不执行',
  },
];

const SCAN_ROOTS = ['src', 'scripts', 'deploy', 'services-java', 'services-python'];
const SCAN_EXT = /\.(?:ts|tsx|js|mjs|cjs|sql|java|py)$/u;
const SKIP_DIR = /^(?:node_modules|\.venv|venv|dist|build|target|__pycache__|web|\.git)$/u;

/** 指向 audit schema 的写语句（字面 schema 名） */
const LITERAL_AUDIT_WRITE =
  /\b(?:insert\s+into|create\s+or\s+replace\s+table|create\s+table(?:\s+if\s+not\s+exists)?|alter\s+table|truncate(?:\s+table)?|delete\s+from|update)\s+(?:"audit"\s*\.|audit\.)/iu;
/** 动态表名写：表名由变量拼出来（auditEventStore 的 ${this.qualifiedTable}） */
const DYNAMIC_AUDIT_WRITE =
  /\b(?:insert\s+into|alter\s+table|create\s+table)\s+\$\{(?:this\.)?qualifiedTable\}/iu;

function walk(dir: string, out: string[]): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIR.test(name)) continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, out);
    else if (SCAN_EXT.test(name)) out.push(full);
  }
  return out;
}

const files = SCAN_ROOTS.flatMap((root) => {
  const abs = join(ROOT, root);
  try {
    return walk(abs, []).map((f) => f.slice(ROOT.length + 1).split('\\').join('/'));
  } catch {
    return [] as string[];
  }
});

/** 注释行不算写入口（文档/注释里提到 `INSERT INTO "audit"."events"` 很常见） */
function isCommentLine(trimmed: string): boolean {
  return (
    trimmed.startsWith('//') ||
    trimmed.startsWith('*') ||
    trimmed.startsWith('/*') ||
    trimmed.startsWith('--') ||
    trimmed.startsWith('#') ||
    trimmed.startsWith('"""')
  );
}

function auditWriteHits(rel: string): string[] {
  const src = readFileSync(join(ROOT, rel), 'utf8');
  const hits: string[] = [];
  for (const line of src.split('\n')) {
    const trimmed = line.trim();
    if (isCommentLine(trimmed)) continue;
    if (LITERAL_AUDIT_WRITE.test(line) || DYNAMIC_AUDIT_WRITE.test(line)) hits.push(trimmed);
  }
  return hits;
}

describe('audit.* 写入口覆盖机检', () => {
  it(`扫描面已建立（${files.length} 个源码/脚本/迁移文件）`, () => {
    expect(files.length).toBeGreaterThan(1000);
    // 四个根都在扫描面内
    for (const root of SCAN_ROOTS) {
      expect(files.some((f) => f.startsWith(`${root}/`))).toBe(true);
    }
  });

  it('src 下的 audit 写语句只出现在已接闸清单内（新增未接闸文件即红）', () => {
    const offenders: string[] = [];
    for (const rel of files) {
      if (!rel.startsWith('src/')) continue;
      if (auditWriteHits(rel).length === 0) continue;
      if (!(GUARDED_WRITE_PATHS as readonly string[]).includes(rel)) offenders.push(rel);
    }
    expect(offenders).toEqual([]);
  });

  it('已接闸清单里的文件都真的调用了 guardAuditWrite(（摘掉守卫即红）', () => {
    for (const rel of GUARDED_WRITE_PATHS) {
      const src = readFileSync(join(ROOT, rel), 'utf8');
      expect(src.includes('guardAuditWrite(')).toBe(true);
      expect(auditWriteHits(rel).length).toBeGreaterThan(0);
    }
  });

  it('src 之外的命中全部落在登记过的豁免前缀内（新增豁免必须登记理由）', () => {
    const offenders: string[] = [];
    for (const rel of files) {
      if (rel.startsWith('src/')) continue;
      if (auditWriteHits(rel).length === 0) continue;
      const ok = EXEMPTIONS.some((e) => rel.startsWith(e.prefix));
      if (!ok) offenders.push(rel);
    }
    expect(offenders).toEqual([]);
    expect(EXEMPTIONS.length).toBeGreaterThan(0);
    for (const e of EXEMPTIONS) expect(e.reason.length).toBeGreaterThan(8);
  });

  it('动态表名写（${qualifiedTable}）由 PgAuditStore 独占，且守卫在其之前', () => {
    const dynamicWriters = files.filter((rel) => {
      const src = readFileSync(join(ROOT, rel), 'utf8');
      return DYNAMIC_AUDIT_WRITE.test(src);
    });
    expect(dynamicWriters).toEqual(['src/bff/aggregators/auditEventStore.ts']);
    const store = readFileSync(join(ROOT, 'src/bff/aggregators/auditEventStore.ts'), 'utf8');
    const append = store.slice(store.lastIndexOf('async append('), store.lastIndexOf('async maxSeq('));
    const guardIdx = append.indexOf('await guardAuditWrite(this.sql');
    const dynamicIdx = append.search(DYNAMIC_AUDIT_WRITE);
    expect(guardIdx).toBeGreaterThan(-1);
    expect(dynamicIdx).toBeGreaterThan(-1);
    expect(guardIdx).toBeLessThan(dynamicIdx);
  });
});
