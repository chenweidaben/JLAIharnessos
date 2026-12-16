/**
 * 健澜AI原生医院操作系统OS - r75 / S56-C3：`jlmedaios-work` 定向入口「不可静默跳过」守卫
 *
 * 背景：`jlmedaios-work` 没有全量门禁（既有 `DeepSeekProvider.test.ts` 挂起），只能给"审计写闸子集"入口
 * `bun run check:audit`。而**只登记一个 script 名**不是闸——删脚本、把 script 目标改成别的命令、
 * 或把脚本内容退化成 `echo / exit 0`，都会让"这条入口存在"变成一句空话。
 *
 * 本守卫只看**能不能静默退化**，不看跑不跑得通（跑不跑得通由 `check:audit` 自己白/红）：
 *
 *  1. `package.json` 必须有 `scripts["check:audit"]`，且**逐字等于** `bun run scripts/ci/audit-subset-check.ts`（改目标即红）；
 *  2. 该目标文件必须存在（删脚本即红）；
 *  3. 脚本内容必须真的跑两关：`tsc` 类型检查 + `bun test` 单元测试子集（README 式减配即红）；
 *  4. 脚本不得退化成空转：出现 `echo` / `exit 0` / `|| true` / 无 `process.exitCode` 判定一律红；
 *  5. 子集必须点名审计写闸的守卫用例目录（`tests/unit/db`），否则"跑了一堆与审计无关的测试也算过"。
 *
 * 退出码：0 = 入口在位且不可静默退化｜1 = 红（退化/缺失/减配）｜2 = 前置缺失（不在仓库根）｜3 = blocked:env（目标仓不可达，**不算 pass**）
 *
 * 用法：`bun run scripts/ci/auditCheckEntryGuard.ts --gate`
 *      仓库路径可用 `AUDIT_CHECK_ENTRY_REPO` 覆盖（默认 `D:\jianlan-repos\jlmedaios-work`）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const REPO_ROOT = resolve(process.cwd());
const EXPECTED_ENTRY = 'bun run scripts/ci/audit-subset-check.ts';
const EXPECTED_SCRIPT_PATH = 'scripts/ci/audit-subset-check.ts';
const ENTRY_NAME = 'check:audit';
const TARGET_REPO = (process.env.AUDIT_CHECK_ENTRY_REPO ?? '').trim() || 'D:\\jianlan-repos\\jlmedaios-work';
const BLOCKED_EXIT = 3;

export interface EntryGuardInput {
  /** `package.json` 原文（不可读时传 null） */
  packageJsonText: string | null;
  /** 目标脚本是否存在 */
  scriptExists: boolean;
  /** 目标脚本原文（不存在时传 null） */
  scriptText: string | null;
}

export interface EntryGuardProblem {
  code: string;
  detail: string;
}

export interface EntryGuardVerdict {
  ok: boolean;
  problems: EntryGuardProblem[];
}

/** 纯判定：不看文件系统，只吃三份文本，便于单测直接喂坏样本 */
export function judgeCheckAuditEntry(input: EntryGuardInput): EntryGuardVerdict {
  const problems: EntryGuardProblem[] = [];

  if (input.packageJsonText === null) {
    problems.push({ code: 'PACKAGE_UNREADABLE', detail: 'package.json 不可读：入口是否存在无从判定（不许当作在位）' });
    return { ok: false, problems };
  }
  let pkg: Record<string, unknown> | null = null;
  try {
    pkg = JSON.parse(input.packageJsonText) as Record<string, unknown>;
  } catch {
    problems.push({ code: 'PACKAGE_MALFORMED', detail: 'package.json 不是合法 JSON' });
    return { ok: false, problems };
  }
  const scripts = (pkg.scripts ?? {}) as Record<string, unknown>;
  const entry = scripts[ENTRY_NAME];
  if (typeof entry !== 'string') {
    problems.push({ code: 'ENTRY_MISSING', detail: `scripts["${ENTRY_NAME}"] 不存在（入口被删）` });
  } else if (entry.trim() !== EXPECTED_ENTRY) {
    problems.push({ code: 'ENTRY_TARGET_MISMATCH', detail: `scripts["${ENTRY_NAME}"]="${entry}" ≠ "${EXPECTED_ENTRY}"（目标被改指向别的命令）` });
  }

  if (!input.scriptExists || input.scriptText === null) {
    problems.push({ code: 'SCRIPT_FILE_MISSING', detail: `${EXPECTED_SCRIPT_PATH} 不存在（脚本被删，入口只剩一个空名字）` });
    return { ok: problems.length === 0, problems };
  }

  const text = input.scriptText;
  // 退化成空转：任何一条出现即红（"看起来接了其实没跑"）
  if (/\bconsole\.log\(/.test(text) && !/process\.exitCode/.test(text) && !/process\.exit\(/.test(text)) {
    problems.push({ code: 'SCRIPT_DEGRADED_NO_VERDICT', detail: '脚本只打印、没有 process.exitCode/exit 判定（跑完永远 0）' });
  }
  if (/['"`]echo\b/.test(text) || /\|\|\s*true\b/.test(text)) {
    problems.push({ code: 'SCRIPT_DEGRADED_ECHO', detail: '脚本出现 echo 或 `|| true`（失败会被吞掉）' });
  }
  // 不真正起子进程就等于空转：没有 spawnSync/execSync/spawn，脚本只能是"打印一个 PASS"
  if (!/\b(spawnSync|execSync|spawn)\s*\(/.test(text)) {
    problems.push({ code: 'SCRIPT_DEGRADED_NO_COMMAND', detail: '脚本不起任何子进程（spawnSync/execSync 都没有），两关根本没跑' });
  }
  if (/process\.exit\(\s*0\s*\)\s*;?\s*$/m.test(text) && !/process\.exitCode/.test(text)) {
    problems.push({ code: 'SCRIPT_DEGRADED_EXIT0', detail: '脚本无条件 process.exit(0)（恒绿）' });
  }
  // 两关必须真跑
  if (!/--noEmit/.test(text) || !/tsc/.test(text)) {
    problems.push({ code: 'SCRIPT_NO_TYPECHECK', detail: '脚本不再跑 tsc --noEmit（类型关被减配）' });
  }
  if (!/['"`]test['"`]/.test(text)) {
    problems.push({ code: 'SCRIPT_NO_TESTS', detail: '脚本不再跑 bun test（测试关被减配）' });
  }
  if (!/tests\/unit\/db/.test(text)) {
    problems.push({ code: 'SCRIPT_SUBSET_NOT_AUDIT', detail: '脚本子集未点名 tests/unit/db（审计写闸守卫用例不在子集里）' });
  }
  return { ok: problems.length === 0, problems };
}

function main(): void {
  if (!existsSync(join(REPO_ROOT, 'package.json'))) {
    console.error(`[audit-check-entry] 不在仓库根：cwd=${REPO_ROOT}`);
    process.exit(2);
  }
  const repoDir = resolve(TARGET_REPO);
  const pkgPath = join(repoDir, 'package.json');
  if (!existsSync(repoDir) || !existsSync(pkgPath)) {
    // 目标仓不可达：blocked:env，不许当成"没有退化"
    console.error(`[audit-check-entry] BLOCKED(env)：目标仓不可达（${TARGET_REPO}）—— 本步不计通过`);
    process.exit(BLOCKED_EXIT);
  }
  const scriptPath = join(repoDir, EXPECTED_SCRIPT_PATH);
  const verdict = judgeCheckAuditEntry({
    packageJsonText: readFileSync(pkgPath, 'utf8'),
    scriptExists: existsSync(scriptPath),
    scriptText: existsSync(scriptPath) ? readFileSync(scriptPath, 'utf8') : null,
  });

  for (const problem of verdict.problems) console.log(`  [FAIL] ${problem.code} — ${problem.detail}`);
  if (!verdict.ok) {
    console.error(`[audit-check-entry] 红：${verdict.problems.map((p) => p.code).join('、')}（入口可被静默跳过，等于没有闸）`);
    process.exit(1);
  }
  console.log(
    `[audit-check-entry] 通过：scripts["${ENTRY_NAME}"]="${EXPECTED_ENTRY}"｜文件在位｜两关（tsc + test 子集 tests/unit/db）在位｜无 echo/exit0/|| true 退化`,
  );
  process.exit(0);
}

if (import.meta.main) main();
