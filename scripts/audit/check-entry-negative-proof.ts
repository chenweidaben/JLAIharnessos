/**
 * r75 / S56-C3 反证：`jlmedaios-work` 的 `check:audit` 定向入口是否**真的不可静默跳过**
 *
 * 做法：直接对**真实** `jlmedaios-work` 作业仓动手（该仓本地未推送、仅本地提交），
 * 每种退化都真改一次，跑 `scripts/ci/auditCheckEntryGuard.ts --gate`，记录退出码，
 * 然后按动手前读到的字节原样写回，并把写回后的 sha256 与动手前比对（不等就是反证本身失败）。
 *
 * 三个样本（全部必须 exit=1，不许 0、不许 3）：
 *   1. 改 script 目标：`check:audit` → `echo ok`
 *   2. 删脚本文件：`scripts/ci/audit-subset-check.ts` 移走
 *   3. 退化成只打印：脚本内容换成 `console.log('ok')`
 *
 * 附带一条对照：还原后的**原样**必须 exit=0（否则说明这道闸是"永远红"，同样不可信）。
 * 备份只放系统临时目录（`os.tmpdir()`），**不**在目标仓留任何临时文件。
 *
 * 用法：`bun run scripts/audit/check-entry-negative-proof.ts`
 * 报告：`reports/audit/check-entry-negative-r75.json`
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(process.cwd());
const GUARD = join(ROOT, 'scripts', 'ci', 'auditCheckEntryGuard.ts');
const BUN = process.execPath;
const REPO = resolve((process.env.AUDIT_CHECK_ENTRY_REPO ?? '').trim() || 'D:\\jianlan-repos\\jlmedaios-work');
const PKG = join(REPO, 'package.json');
const SCRIPT = join(REPO, 'scripts', 'ci', 'audit-subset-check.ts');
const REPORT = join(ROOT, 'reports', 'audit', 'check-entry-negative-r75.json');

const sha = (buf: Buffer): string => createHash('sha256').update(buf).digest('hex').toUpperCase();
const shaFile = (p: string): string => sha(readFileSync(p));

interface Row {
  name: string;
  expect: string;
  actualExit: number | null;
  actualCodes: string[];
  pass: boolean;
}

function runGuard(): { exit: number; codes: string[] } {
  const r = spawnSync(BUN, [GUARD, '--gate'], {
    cwd: ROOT,
    encoding: 'utf8',
    shell: false,
    env: { ...process.env, AUDIT_CHECK_ENTRY_REPO: REPO },
  });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  const codes = [...out.matchAll(/\[FAIL\]\s+([A-Z_]+)/g)].map((m) => m[1]);
  return { exit: r.status ?? -1, codes: [...new Set(codes)] };
}

function main(): void {
  if (!existsSync(PKG) || !existsSync(SCRIPT)) {
    console.error(`[check-entry-proof] BLOCKED(env)：目标仓文件缺失（${REPO}）`);
    process.exit(3);
  }
  const pkgBytes = readFileSync(PKG);
  const scriptBytes = readFileSync(SCRIPT);
  const beforePkg = sha(pkgBytes);
  const beforeScript = sha(scriptBytes);
  const backupDir = mkdtempSync(join(tmpdir(), 'check-entry-proof-'));
  const rows: Row[] = [];

  // 还原：按原始字节写回；脚本被删掉时直接重建（不用 rename，避免路径拼接错误）
  const restore = (): void => {
    writeFileSync(join(backupDir, 'package.json'), pkgBytes);
    writeFileSync(join(backupDir, 'audit-subset-check.ts'), scriptBytes);
    writeFileSync(PKG, pkgBytes);
    writeFileSync(SCRIPT, scriptBytes);
  };

  try {
    const ctl = runGuard();
    rows.push({
      name: 'control-as-is',
      expect: 'exit=0（否则是"永远红"，闸不可信）',
      actualExit: ctl.exit,
      actualCodes: ctl.codes,
      pass: ctl.exit === 0 && ctl.codes.length === 0,
    });

    // 样本 1：script 目标改成 echo
    const pkg = JSON.parse(pkgBytes.toString('utf8')) as { scripts: Record<string, string> };
    pkg.scripts['check:audit'] = 'echo ok';
    writeFileSync(PKG, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
    const s1 = runGuard();
    rows.push({
      name: 'script-target-to-echo',
      expect: 'exit=1 + ENTRY_TARGET_MISMATCH',
      actualExit: s1.exit,
      actualCodes: s1.codes,
      pass: s1.exit === 1 && s1.codes.includes('ENTRY_TARGET_MISMATCH'),
    });
    restore();

    // 样本 2：删脚本文件
    rmSync(SCRIPT, { force: true });
    const s2 = runGuard();
    rows.push({
      name: 'script-file-deleted',
      expect: 'exit=1 + SCRIPT_FILE_MISSING',
      actualExit: s2.exit,
      actualCodes: s2.codes,
      pass: s2.exit === 1 && s2.codes.includes('SCRIPT_FILE_MISSING'),
    });
    restore();

    // 样本 3：脚本退化成只打印
    writeFileSync(SCRIPT, "console.log('check:audit ok');\n", 'utf8');
    const s3 = runGuard();
    rows.push({
      name: 'script-degraded-to-print',
      expect: 'exit=1 + NO_COMMAND / NO_VERDICT / NO_TYPECHECK / NO_TESTS',
      actualExit: s3.exit,
      actualCodes: s3.codes,
      pass:
        s3.exit === 1 &&
        s3.codes.includes('SCRIPT_DEGRADED_NO_COMMAND') &&
        s3.codes.includes('SCRIPT_DEGRADED_NO_VERDICT') &&
        s3.codes.includes('SCRIPT_NO_TYPECHECK') &&
        s3.codes.includes('SCRIPT_NO_TESTS'),
    });
  } finally {
    restore();
    rmSync(backupDir, { recursive: true, force: true });
  }

  const afterPkg = shaFile(PKG);
  const afterScript = shaFile(SCRIPT);
  const restored = afterPkg === beforePkg && afterScript === beforeScript;
  const verdict = rows.every((r) => r.pass) && restored ? 'PASS' : 'FAIL';
  writeFileSync(
    REPORT,
    `${JSON.stringify(
      {
        schema: 'check-entry-negative/v1',
        capturedAt: new Date().toISOString(),
        targetRepo: REPO,
        verdict,
        restored,
        hashes: { beforePkg, afterPkg, beforeScript, afterScript },
        rows,
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  for (const r of rows) {
    console.log(
      `${r.pass ? '[PASS]' : '[FAIL]'} ${r.name}｜期望 ${r.expect}｜实测 exit=${r.actualExit} codes=${r.actualCodes.join(',') || '(none)'}`,
    );
  }
  console.log(
    `${restored ? '[PASS]' : '[FAIL]'} restore-byte-identical｜pkg ${beforePkg === afterPkg ? '==' : '!='}｜script ${beforeScript === afterScript ? '==' : '!='}`,
  );
  console.log(`[check-entry-proof] verdict=${verdict} → ${REPORT}`);
  process.exitCode = verdict === 'PASS' ? 0 : 1;
}

main();
