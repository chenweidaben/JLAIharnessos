/**
 * r75 / S56-C3：`jlmedaios-work` 的 `check:audit` 定向入口「不可静默跳过」棘轮
 *
 * 判据只有一条：**这个入口不能自己变成空话**。
 *   - 删 script 名、改 script 目标、删脚本文件、把脚本退化成 echo/exit0/|| true、
 *     减配掉 tsc 或 test 子集或审计用例目录 —— 每一种都必须红。
 * 反面对拍：**退化样本必须 fail，且在位样本必须 pass**（只测 fail 会漏掉"永远红"这种假闸）。
 */
import { describe, expect, test } from 'bun:test';
import { judgeCheckAuditEntry, type EntryGuardInput } from '../../scripts/ci/auditCheckEntryGuard';

const GOOD_SCRIPT = `import { spawnSync } from 'node:child_process';
const results = [];
function run(name, args) { const r = spawnSync(process.execPath, args); results.push(r.status === 0); }
run('typecheck', ['node_modules/typescript/bin/tsc', '--noEmit']);
run('tests-subset', ['test', 'tests/unit/db', 'tests/unit/security']);
process.exitCode = results.every(Boolean) ? 0 : 1;
`;

const GOOD_PKG = JSON.stringify({ scripts: { 'check:audit': 'bun run scripts/ci/audit-subset-check.ts' } });

function input(over: Partial<EntryGuardInput> = {}): EntryGuardInput {
  return { packageJsonText: GOOD_PKG, scriptExists: true, scriptText: GOOD_SCRIPT, ...over };
}

const codes = (i: EntryGuardInput): string[] => judgeCheckAuditEntry(i).problems.map((p) => p.code);

describe('check:audit 定向入口不可静默跳过', () => {
  test('在位样本必须通过（否则这道闸会变成"永远红"）', () => {
    const v = judgeCheckAuditEntry(input());
    expect(v.problems).toEqual([]);
    expect(v.ok).toBe(true);
  });

  test('删掉 scripts["check:audit"] → ENTRY_MISSING', () => {
    expect(codes(input({ packageJsonText: JSON.stringify({ scripts: { lint: 'eslint .' } }) }))).toContain('ENTRY_MISSING');
  });

  test('把 script 目标改成 echo / 别的命令 → ENTRY_TARGET_MISMATCH', () => {
    expect(codes(input({ packageJsonText: JSON.stringify({ scripts: { 'check:audit': 'echo ok' } }) }))).toContain(
      'ENTRY_TARGET_MISMATCH',
    );
  });

  test('删掉脚本文件 → SCRIPT_FILE_MISSING（只有一个空名字不算闸）', () => {
    expect(codes(input({ scriptExists: false, scriptText: null }))).toContain('SCRIPT_FILE_MISSING');
  });

  test('脚本退化成只打印 → 同时命中 NO_VERDICT 与 NO_COMMAND（两关根本没跑）', () => {
    const c = codes(input({ scriptText: "console.log('check:audit ok');" }));
    expect(c).toContain('SCRIPT_DEGRADED_NO_COMMAND');
    expect(c).toContain('SCRIPT_DEGRADED_NO_VERDICT');
  });

  test('脚本出现 `|| true` 吞失败 → SCRIPT_DEGRADED_ECHO', () => {
    const text = GOOD_SCRIPT.replace('process.exitCode', 'const x = run || true;\nprocess.exitCode');
    expect(codes(input({ scriptText: text }))).toContain('SCRIPT_DEGRADED_ECHO');
  });

  test('脚本无条件 process.exit(0) → SCRIPT_DEGRADED_EXIT0', () => {
    expect(codes(input({ scriptText: 'console.log("pass");\nprocess.exit(0);\n' }))).toContain('SCRIPT_DEGRADED_EXIT0');
  });

  test('减配掉 tsc --noEmit → SCRIPT_NO_TYPECHECK', () => {
    const text = GOOD_SCRIPT.replace("['node_modules/typescript/bin/tsc', '--noEmit']", "['--version']");
    expect(codes(input({ scriptText: text }))).toContain('SCRIPT_NO_TYPECHECK');
  });

  test('减配掉 test 子集 → SCRIPT_NO_TESTS', () => {
    const text = GOOD_SCRIPT.replace("['test', 'tests/unit/db', 'tests/unit/security']", "['--version']");
    expect(codes(input({ scriptText: text }))).toContain('SCRIPT_NO_TESTS');
  });

  test('子集里没有审计守卫用例目录 → SCRIPT_SUBSET_NOT_AUDIT', () => {
    const text = GOOD_SCRIPT.replace("'tests/unit/db', ", '');
    expect(codes(input({ scriptText: text }))).toContain('SCRIPT_SUBSET_NOT_AUDIT');
  });

  test('package.json 不可读 → PACKAGE_UNREADABLE（不许当作在位）', () => {
    expect(codes(input({ packageJsonText: null }))).toContain('PACKAGE_UNREADABLE');
  });

  test('package.json 是坏 JSON → PACKAGE_MALFORMED', () => {
    expect(codes(input({ packageJsonText: '{ scripts: ' }))).toContain('PACKAGE_MALFORMED');
  });
});
