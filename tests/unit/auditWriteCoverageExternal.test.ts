/**
 * r71 / S52-C3：审计写入口覆盖机检的**跨仓**用例
 *
 * r70 的 `auditWriteCoverage.test.ts` 只看主仓。本文件用共享扫描器
 * `scripts/ci/auditWriteScan.ts` 把同一套规则压到另外两个仓与部署/迁移目录，
 * 并逐条钉住"扫不到不等于没有"的三种伪绿形态：
 *   - 根不存在却不说明理由；
 *   - 扫到的文件数低于下限（根被过滤坏 / 路径写错）；
 *   - 台账登记过期（登记了却扫不到）。
 *
 * 反证一律在临时目录里做，不在仓库里留探针文件。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  BAILING_CLI_SPEC,
  DEFAULT_SPECS,
  JLMEDAIOS_WORK_SPEC,
  MAIN_REPO_SPEC,
  evaluateSpecs,
  formatReport,
  scanRoot,
  type ScanRootSpec,
} from '../../scripts/ci/auditWriteScan';

/** 造一个最小的临时"仓"：files 是 相对路径 → 内容 */
function makeRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'r71-audit-scan-'));
  for (const [rel, body] of Object.entries(files)) {
    const parts = rel.split('/');
    const parent = parts.length > 1 ? join(dir, ...parts.slice(0, -1)) : dir;
    mkdirSync(parent, { recursive: true });
    writeFileSync(join(dir, ...parts), body, 'utf8');
  }
  return dir;
}

const emptyPolicy = (): Pick<ScanRootSpec, 'guarded' | 'exemptions' | 'findings'> => ({ guarded: [], exemptions: [], findings: [] });

describe('主仓：规则不变，命中全部可解释', () => {
  it('零漏网、零策略问题、零过期台账，且扫到的文件数是"真的扫了"的证据', () => {
    const verdict = scanRoot(MAIN_REPO_SPEC);
    expect(verdict.scanned).toBeGreaterThan(10000);
    expect(verdict.offenders).toEqual([]);
    expect(verdict.problems).toEqual([]);
    expect(verdict.staleFindings).toEqual([]);
    // 已接闸四条必须各至少命中一次；否则登记过期，scanRoot 会记 problem（这里同时钉住数量）
    expect(verdict.guardedHits.length).toBeGreaterThanOrEqual(4);
    for (const g of MAIN_REPO_SPEC.guarded) {
      expect(verdict.guardedHits.some((h) => h.file.startsWith(g.prefix))).toBe(true);
    }
  });
});

describe('外部仓：bailing-cli / jlmedaios-work 与部署迁移目录', () => {
  it('bailing-cli：扫到足够文件数、零漏网（"0 命中"必须带着扫描规模才可信）', () => {
    const verdict = scanRoot(BAILING_CLI_SPEC);
    expect(verdict.scanned).toBeGreaterThanOrEqual(BAILING_CLI_SPEC.minFiles);
    expect(verdict.offenders).toEqual([]);
    expect(verdict.problems).toEqual([]);
  });

  it('jlmedaios-work：迁移命中落豁免、写路径已接闸（带自证标记），漏网仍为 0', () => {
    const verdict = scanRoot(JLMEDAIOS_WORK_SPEC);
    expect(verdict.scanned).toBeGreaterThanOrEqual(JLMEDAIOS_WORK_SPEC.minFiles);
    expect(verdict.offenders).toEqual([]);
    expect(verdict.staleFindings).toEqual([]);
    // 迁移里的建表落豁免前缀（带理由）
    expect(verdict.exemptedHits.some((h) => h.file.startsWith('deploy/postgres/init'))).toBe(true);
    // r73 该仓已补闸：审计写路径从"可见台账（未接闸）"转为"接闸命中"，且必须命中该仓的 INSERT 行
    const guarded = verdict.guardedHits.find((h) => h.file === 'src/db/repositories/auditRepo.ts');
    expect(guarded).toBeDefined();
    expect(guarded?.text).toContain('INSERT INTO audit.audit_log');
    // 台账里不再留"未接闸"的旧登记（留了就是过期台账，会被 staleFindings 咬）
    expect(verdict.visibleHits.some((h) => h.file === 'src/db/repositories/auditRepo.ts')).toBe(false);
    expect(verdict.problems).toEqual([]);
  });

  it('三个根合起来的汇总判定为 PASS，且摘要逐根都有读数', () => {
    const report = evaluateSpecs(DEFAULT_SPECS);
    expect(report.ok).toBe(true);
    const lines = formatReport(report);
    for (const spec of DEFAULT_SPECS) {
      expect(lines.some((l) => l.startsWith(`[${spec.label}] 文件=`))).toBe(true);
    }
    expect(lines[lines.length - 1]).toBe('overall=PASS');
  });
});

describe('反证：四种"伪绿"形态必须被判红', () => {
  it('植入一条未登记的 audit.* 写 → offender', () => {
    const dir = makeRepo({ 'src/foo.ts': 'await sql`INSERT INTO audit.events (seq) VALUES (1)`;' });
    try {
      const spec: ScanRootSpec = { label: 'tmp', abs: dir, minFiles: 1, ...emptyPolicy() };
      const verdict = scanRoot(spec);
      expect(verdict.offenders.length).toBe(1);
      expect(verdict.offenders[0].file).toBe('src/foo.ts');
      expect(verdict.offenders[0].line).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('扫面文件数低于下限 → problem（根被过滤坏时不许静默通过）', () => {
    const dir = makeRepo({ 'a.sql': 'select 1;', 'b.sql': 'select 2;' });
    try {
      const spec: ScanRootSpec = { label: 'tmp', abs: dir, minFiles: 50, ...emptyPolicy() };
      const verdict = scanRoot(spec);
      expect(verdict.scanned).toBe(2);
      expect(verdict.problems.some((p) => p.includes('低于下限'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('根不存在且没写理由 → problem；写了理由 → 只登记、不红', () => {
    const silent: ScanRootSpec = {
      label: 'absent-silent',
      abs: null,
      minFiles: 1,
      ...emptyPolicy(),
    };
    expect(scanRoot(silent).problems.some((p) => p.includes('未说明理由'))).toBe(true);

    const declared: ScanRootSpec = {
      label: 'absent-declared',
      abs: null,
      minFiles: 1,
      ...emptyPolicy(),
      absentReason: '本机未克隆该仓，事实登记：无法判定，不当作零违规',
    };
    const verdict = scanRoot(declared);
    expect(verdict.problems).toEqual([]);
    expect(verdict.scanned).toBe(0);
  });

  it('豁免理由为空或过短 → problem（带理由的豁免是纪律，不是开关）', () => {
    const dir = makeRepo({ 'deploy/init/50-audit.sql': 'CREATE TABLE audit.audit_logs (id int);' });
    try {
      const shortReason: ScanRootSpec = {
        label: 'tmp',
        abs: dir,
        minFiles: 1,
        guarded: [],
        exemptions: [{ prefix: 'deploy/init', reason: '迁移' }],
        findings: [],
      };
      const verdict = scanRoot(shortReason);
      expect(verdict.problems.some((p) => p.includes('理由过短'))).toBe(true);
      expect(verdict.exemptedHits.length).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('台账登记了却不存在的行 → staleFindings（过期台账同样算问题）', () => {
    const dir = makeRepo({ 'src/x.ts': '// 注释：这里提到 INSERT INTO audit.events 但只是注释' });
    try {
      const spec: ScanRootSpec = {
        label: 'tmp',
        abs: dir,
        minFiles: 1,
        guarded: [],
        exemptions: [],
        findings: [{ file: 'src/x.ts', line: 99, note: '登记了一个根本不存在的命中行，用于反证过期台账' }],
      };
      const verdict = scanRoot(spec);
      expect(verdict.staleFindings.length).toBe(1);
      expect(verdict.offenders).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('r73：接闸登记带自证标记，守卫被删 → problem（登记不能替代码背书）', () => {
    const withGuard = makeRepo({
      'src/db/repositories/auditRepo.ts':
        'export async function w(db: any) {\n  await guardAuditWrite(db);\n  await db`INSERT INTO audit.audit_log (id) VALUES (1)`;\n}\n',
    });
    const withoutGuard = makeRepo({
      'src/db/repositories/auditRepo.ts': 'export async function w(db: any) {\n  await db`INSERT INTO audit.audit_log (id) VALUES (1)`;\n}\n',
    });
    const specFor = (abs: string): ScanRootSpec => ({
      label: 'tmp-marker',
      abs,
      minFiles: 1,
      guarded: [{ prefix: 'src/db/repositories/auditRepo.ts', reason: '反证用：登记为已接闸，并声明守卫标记', requiresMarker: /guardAuditWrite\(/u }],
      exemptions: [],
      findings: [],
    });
    try {
      // 守卫在 → 登记成立，无问题
      const ok = scanRoot(specFor(withGuard));
      expect(ok.offenders).toEqual([]);
      expect(ok.problems).toEqual([]);
      expect(ok.guardedHits.length).toBe(1);
      // 守卫被删（登记还在）→ 必须红，而不是"登记了就绿"
      const bad = scanRoot(specFor(withoutGuard), undefined);
      expect(bad.offenders).toEqual([]);
      expect(bad.problems.some((p) => p.includes('守卫标记') && p.includes('找不到该调用'))).toBe(true);
    } finally {
      rmSync(withGuard, { recursive: true, force: true });
      rmSync(withoutGuard, { recursive: true, force: true });
    }
  });
});

describe('r74：外部仓"定向校验入口 + 无全量门禁"的双向登记必须与代码同真', () => {
  const repoAbs = JLMEDAIOS_WORK_SPEC.abs;
  const present = repoAbs !== null && existsSync(repoAbs);

  it('该仓存在时：check:audit 入口与"无全量门禁"登记必须同时成立（缺一个就红）', () => {
    if (!present || repoAbs === null) {
      // 仓不在本机 → 不假装判定；登记口径见 docs/ops/audit-write-coverage-cross-repo.md
      expect(present).toBe(false);
      return;
    }
    const pkg = JSON.parse(readFileSync(join(repoAbs, 'package.json'), 'utf8')) as { scripts?: Record<string, string> };
    expect(pkg.scripts?.['check:audit']).toBeDefined();
    expect(pkg.scripts?.['check:audit']).toContain('audit-subset-check');
    // 入口脚本本体必须在
    expect(existsSync(join(repoAbs, 'scripts', 'ci', 'audit-subset-check.ts'))).toBe(true);
    // 该仓自己的边界登记必须在，且必须写明"无全量门禁"与未取得结论的既有挂起
    const scopeDoc = join(repoAbs, 'docs', 'operations', 'audit-write-guard-scope.md');
    expect(existsSync(scopeDoc)).toBe(true);
    const body = readFileSync(scopeDoc, 'utf8');
    expect(body.includes('没有全量门禁') || body.includes('无全量门禁') || body.includes('本仓门禁现状')).toBe(true);
    expect(body).toContain('DeepSeekProvider');
    expect(body).toContain('待用户拍板');
    // 主仓侧也必须有自己的登记（双向，不是单边自说自话）
    const mainDoc = join('docs', 'ops', 'audit-write-coverage-cross-repo.md');
    expect(existsSync(mainDoc)).toBe(true);
    const mainBody = readFileSync(mainDoc, 'utf8');
    expect(mainBody).toContain('check:audit');
    expect(mainBody).toContain('全量 `bun test` 未取得结论');
    expect(mainBody).toContain('待用户拍板');
  });
});
