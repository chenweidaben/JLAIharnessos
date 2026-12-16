/**
 * 健澜AI原生医院操作系统OS - r76 / S57-C2：`pytest` 步骤的解释器可用性预检
 *
 * 为什么要有这一层：r75 的首次门禁实跑在 `pytest` 处 `exit=103`，根因是
 * `services-python/.venv/pyvenv.cfg` 指向**已被清理**的 sandbox base（`home` 目录整棵不见了），
 * 解释器根本起不来。那是**环境坏了，不是代码坏了**；把它记成 `fail=1` 会让人误判代码有问题。
 *
 * 本步骤把两件事分开：
 *   1. **先判环境**：`.venv/Scripts/python.exe` 在不在、`pyvenv.cfg` 的 `home/python.exe` 在不在、
 *      真跑一次 `python -c "import sys"` 能不能过。任何一项不成立 → `exit 3`（编排器记 `blocked:env`，
 *      **不计通过、不伪造 exit 码**），并打印自愈指引（见 docs/ops/env-unblock-runbook.md）。
 *   2. **再跑测试**：环境成立才 `python -m pytest tests/ -q`，退出码原样透传（测试真红就是 red）。
 *
 * 用法：`bun run scripts/ci/pyPytestStep.ts`（`--precheck` 只做第 1 步，供自检/反证）
 * 退出码：0 通过｜1 测试失败｜3 环境不可用（blocked:env）｜2 前置缺失（不在仓库根）
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';

const REPO_ROOT = resolve(process.cwd());
const SERVICES = join(REPO_ROOT, 'services-python');
const VENV = join(SERVICES, '.venv');
const PY = join(VENV, 'Scripts', 'python.exe');
const CFG = join(VENV, 'pyvenv.cfg');
const BLOCKED_EXIT = 3;

export type PyEnvVerdict = 'ok' | 'blocked';

export interface PyEnvInput {
  /** `.venv/pyvenv.cfg` 原文；不存在传 null */
  cfgText: string | null;
  /** `.venv/Scripts/python.exe` 是否存在 */
  pythonExists: boolean;
  /** `home` 目录里的 python.exe 是否存在（home 解析不出来传 null） */
  homePythonExists: boolean | null;
  /** 真跑一次 `-c "import sys"` 是否成功 */
  probeOk: boolean;
  /** 探测输出（失败时的报错原文，用于取证） */
  probeOut?: string;
}

export interface PyEnvJudgement {
  verdict: PyEnvVerdict;
  code: 'PY_OK' | 'PY_VENV_MISSING' | 'PY_BASE_CLEANED' | 'PY_INTERPRETER_UNUSABLE' | 'PY_CFG_MALFORMED';
  detail: string;
  home: string | null;
}

/** 从 pyvenv.cfg 里取 `home`（唯一可信来源；取不到即 null） */
export function parseVenvHome(cfgText: string | null): string | null {
  if (!cfgText) return null;
  for (const rawLine of cfgText.split(/\r?\n/)) {
    const line = rawLine.trim();
    const match = /^home\s*=\s*(.+)$/.exec(line);
    if (match) return match[1]!.trim();
  }
  return null;
}

/**
 * 纯判定（不碰文件系统，单测直接喂）：
 * 顺序很重要 —— 先把"解释器/基础目录没了"和"解释器在但起不来"分成两个码，
 * 因为前者是缓存被清理（自愈=重指 home），后者才是真·运行故障。
 */
export function judgePyEnv(input: PyEnvInput): PyEnvJudgement {
  const home = parseVenvHome(input.cfgText);
  if (input.cfgText !== null && home === null) {
    return { verdict: 'blocked', code: 'PY_CFG_MALFORMED', detail: 'pyvenv.cfg 里没有 home= 行（venv 已损坏）', home: null };
  }
  if (!input.pythonExists) {
    return { verdict: 'blocked', code: 'PY_VENV_MISSING', detail: 'services-python/.venv/Scripts/python.exe 不存在（venv 未创建或被删）', home };
  }
  if (input.homePythonExists === false) {
    return {
      verdict: 'blocked',
      code: 'PY_BASE_CLEANED',
      detail: `pyvenv.cfg 的 home=${home ?? '（未知）'} 里没有 python.exe —— 基础解释器目录已被清理（r75 事故同型），不是代码问题`,
      home,
    };
  }
  if (!input.probeOk) {
    return {
      verdict: 'blocked',
      code: 'PY_INTERPRETER_UNUSABLE',
      detail: `python.exe 在但起不来：${(input.probeOut ?? '').trim().slice(0, 160) || '无输出'}`,
      home,
    };
  }
  return { verdict: 'ok', code: 'PY_OK', detail: `解释器可用（home=${home ?? '未声明'}）`, home };
}

function probe(): { ok: boolean; out: string } {
  const r = spawnSync(PY, ['-c', 'import sys;print(sys.version)'], { encoding: 'utf8', timeout: 30_000 });
  return { ok: (r.status ?? 1) === 0, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

function main(): void {
  const argv = process.argv.slice(2);
  const precheckOnly = argv.includes('--precheck');
  if (!existsSync(join(REPO_ROOT, 'package.json')) || !existsSync(SERVICES)) {
    console.error(`[py-pytest] 不在仓库根或缺 services-python：cwd=${REPO_ROOT}`);
    process.exit(2);
  }

  const cfgText = existsSync(CFG) ? readFileSync(CFG, 'utf8') : null;
  const home = parseVenvHome(cfgText);
  const homePythonExists = home === null ? null : existsSync(join(home, 'python.exe'));
  const pythonExists = existsSync(PY);
  const probeResult = pythonExists && homePythonExists !== false ? probe() : { ok: false, out: '（未探测：前置不成立）' };
  const judgement = judgePyEnv({ cfgText, pythonExists, homePythonExists, probeOk: probeResult.ok, probeOut: probeResult.out });

  if (judgement.verdict === 'blocked') {
    console.error(`[py-pytest] BLOCKED(env) ${judgement.code}：${judgement.detail}`);
    console.error('[py-pytest] 这是环境不可用，不是测试失败 —— 编排器记 blocked:env（不计通过、不伪造 exit）');
    console.error('[py-pytest] 自愈：见 docs/ops/env-unblock-runbook.md「Python venv 基础解释器被清理」一节');
    process.exit(BLOCKED_EXIT);
  }
  console.log(`[py-pytest] 预检通过：${judgement.detail}`);
  if (precheckOnly) {
    process.exit(0);
  }

  const tests = spawnSync(PY, ['-m', 'pytest', 'tests/', '-q'], { cwd: SERVICES, stdio: 'inherit' });
  const code = tests.status === null ? 1 : tests.status;
  console.log(`[py-pytest] pytest exit=${code}（测试结果的真实退出码，不做任何改写）`);
  process.exit(code);
}

if (import.meta.main) main();
