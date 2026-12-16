/**
 * 健澜AI原生医院操作系统OS - r75 / S56-C2：审计链完整性门禁的**反证**
 *
 * 「门禁上了」不等于「门禁会红」。本脚本对第 16 条（`scripts/ci/auditChainIntegrityGate.ts`）
 * 逐一喂三个坏样本，每个都必须落在**预期的失败码**上，且跑完必须把仓库恢复成逐字节一致：
 *
 *  1. `DB_UNREACHABLE`：DSN 指向关闭端口 → 必须 `exit 3`（blocked:env），**绝不许是 0（pass）**；
 *  2. `BASELINE_SHRUNK`：把基线 `rowCount` 3703 → 3000 → 必须 `exit 1`（"把基线改小换绿"这条路必须红）；
 *  3. `GUARD_MISSING`：登记文件缺失 → 必须 `exit 2`（前置缺失，不允许"没有登记就算过"）。
 *
 * 恢复后用 sha256 逐字节复核：任何一个字节不同即本脚本自身失败（不掩盖动手痕迹）。
 * 全程不连院内库（第 1 个样本连的就是关闭端口），只碰 `reports/audit/` 下两份**仓库内文件**。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';

const REPO_ROOT = resolve(process.cwd());
const BASELINE = 'reports/audit/chain-baseline.json';
const GUARD = 'reports/audit/chain-baseline-guard.json';
const GATE = 'scripts/ci/auditChainIntegrityGate.ts';
const REPORT = 'reports/audit/chain-gate-negative-r75.json';
const BUN = existsSync('C:\\Users\\lenovo\\.bun\\bin\\bun.exe') ? 'C:\\Users\\lenovo\\.bun\\bin\\bun.exe' : 'bun';

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

interface Case { id: string; expectExit: number; detail: string; actualExit: number; ok: boolean; tail: string[] }

function runGate(env: Record<string, string>): { code: number; tail: string[] } {
  const r = spawnSync(BUN, ['run', GATE, '--gate'], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 180_000,
  });
  const lines = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim().split(/\r?\n/);
  return { code: typeof r.status === 'number' ? r.status : -1, tail: lines.slice(-4) };
}

function main(): void {
  const baselinePath = join(REPO_ROOT, BASELINE);
  const guardPath = join(REPO_ROOT, GUARD);
  const original = readFileSync(baselinePath);
  const originalSha = sha256(original);
  const cases: Case[] = [];

  try {
    // 样本 1：库不可达 → blocked:env（exit 3），不许 pass
    const r1 = runGate({ AUDIT_CHAIN_GATE_DB: '1', GATE_AUDIT_WATCH_DSN: 'postgres://postgres@127.0.0.1:5499/jlmedaios' });
    cases.push({ id: 'db-unreachable-blocked-env', expectExit: 3, actualExit: r1.code, ok: r1.code === 3, detail: '运行态段开启 + 关闭端口 → 必须 blocked:env(3)，不许 0', tail: r1.tail });

    // 样本 2：基线被改小 → 红（exit 1）
    const shrunk = readFileSync(baselinePath, 'utf8').replace('"rowCount": 3703', '"rowCount": 3000');
    writeFileSync(baselinePath, shrunk, 'utf8');
    const r2 = runGate({});
    cases.push({ id: 'baseline-shrunk-red', expectExit: 1, actualExit: r2.code, ok: r2.code === 1, detail: 'rowCount 3703→3000 → 必须 exit 1（不许被"改小基线"换绿）', tail: r2.tail });
    writeFileSync(baselinePath, original);

    // 样本 3：登记文件缺失 → 前置缺失（exit 2）
    copyFileSync(guardPath, `${guardPath}.bak`);
    unlinkSync(guardPath);
    const r3 = runGate({});
    renameSync(`${guardPath}.bak`, guardPath);
    cases.push({ id: 'guard-missing-exit2', expectExit: 2, actualExit: r3.code, ok: r3.code === 2, detail: '缺登记文件 → 必须 exit 2（不许"没登记就算过"）', tail: r3.tail });
  } finally {
    // 无条件恢复 + 逐字节复核
    writeFileSync(baselinePath, original);
    if (!existsSync(baselinePath)) throw new Error('基线恢复失败：文件不存在');
  }

  const restored = sha256(readFileSync(baselinePath));
  const restoreOk = restored === originalSha;
  const allOk = cases.every((c) => c.ok) && restoreOk;
  const report = {
    schema: 'audit-chain-gate-negative/v1',
    generatedAt: new Date().toISOString(),
    gate: GATE,
    baseline: { path: BASELINE, sha256Before: originalSha, sha256After: restored, restored: restoreOk },
    cases,
    verdict: allOk ? 'PASS' : 'FAIL',
  };
  writeFileSync(join(REPO_ROOT, REPORT), `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  for (const c of cases) {
    console.log(`  [${c.ok ? 'PASS' : 'FAIL'}] ${c.id} — expect exit=${c.expectExit} actual=${c.actualExit}｜${c.detail}`);
    for (const line of c.tail) console.log(`           ${line}`);
  }
  console.log(`  [${restoreOk ? 'PASS' : 'FAIL'}] baseline-restored-byte-identical — ${originalSha.slice(0, 12)}… → ${restored.slice(0, 12)}…`);
  console.log(`报告：${REPORT}｜verdict=${report.verdict}`);
  process.exit(allOk ? 0 : 1);
}

main();
