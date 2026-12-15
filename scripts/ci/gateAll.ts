/**
 * `gate:all` 门禁流水线编排器（S47-C1）
 *
 * 一条命令跑完全部门禁，产出机器可读摘要供简报引用（C3），并提供反证友好的计划校验（C2）。
 *
 * 设计约束（与 S47 用户口径一致）：
 *  - **步骤清单只有一份**：计划从 `ciWorkflowPolicy.ts` 的 `GATE_PIPELINE_STEPS` 生成（13 条门禁再派生自 `GATE_STEPS`）；
 *  - **第 9 条区间自动取**：`git merge-base <upstream> HEAD`，取不到退 `HEAD~1`，再取不到就标 `blocked:context` 并拒绝用假区间；
 *  - **任一条红即整体非 0 且立刻停**（`--keep-going` 仅用于调试，会把整体结论仍记为 FAIL）；
 *  - **环境阻塞显式标注**：JDK21 / SAC 拦 plpgsql 的批次记 `blocked:env`，不静默跳过、不写成通过；
 *  - **摘要先自校验再回写**：伪造 exit 码/状态不一致的摘要无法落盘。
 *
 * 用法：
 *   bun run scripts/ci/gateAll.ts [--keep-going] [--only=id,id] [--skip=id,id] [--dry-run] [--report=<path>] [--base=<ref>]
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { CI_YML, GATE_PIPELINE_STEPS } from './ciWorkflowPolicy';
import {
  buildGatePlan,
  planAnnotations,
  validateGatePlan,
  type GateContext,
  type GatePlan,
  type PlannedStep,
} from './gatePlan';
import {
  computeOverall,
  computeTotals,
  GATE_SUMMARY_SCHEMA,
  syncReportBlock,
  summaryFileName,
  validateGateSummary,
  type GateStepRecord,
  type GateSummary,
} from './gateSummary';

const REPO_ROOT = resolve(process.cwd());
const GATE_RUNS_DIR = join(REPO_ROOT, 'reports', 'gate-runs');
const BUN_BIN_DIR = 'C:\\Users\\lenovo\\.bun\\bin';
const REPORT_SYNC_STEP_ID = 'report-sync';

interface CliOptions {
  keepGoing: boolean;
  only: string[];
  skip: string[];
  dryRun: boolean;
  reportPath: string | null;
  baseRef: string | null;
  timeoutMs: number;
  outDir: string;
}

function parseArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = {
    keepGoing: false,
    only: [],
    skip: [],
    dryRun: false,
    reportPath: null,
    baseRef: null,
    timeoutMs: 0,
    outDir: GATE_RUNS_DIR,
  };
  for (const arg of argv) {
    if (arg === '--keep-going') options.keepGoing = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg.startsWith('--only=')) options.only = arg.slice('--only='.length).split(',').filter(Boolean);
    else if (arg.startsWith('--skip=')) options.skip = arg.slice('--skip='.length).split(',').filter(Boolean);
    else if (arg.startsWith('--report=')) options.reportPath = resolve(REPO_ROOT, arg.slice('--report='.length));
    else if (arg.startsWith('--base=')) options.baseRef = arg.slice('--base='.length);
    else if (arg.startsWith('--timeout=')) options.timeoutMs = Number(arg.slice('--timeout='.length));
    else if (arg.startsWith('--out=')) options.outDir = resolve(REPO_ROOT, arg.slice('--out='.length));
    else if (arg === '--help' || arg === '-h') {
      console.log(
        '用法：bun run scripts/ci/gateAll.ts [--keep-going] [--only=id,id] [--skip=id,id] [--dry-run] [--report=<path>] [--base=<ref>]',
      );
      process.exit(0);
    } else {
      console.error(`[gate-all] 未知参数：${arg}`);
      process.exit(2);
    }
  }
  return options;
}

function git(args: readonly string[]): { ok: boolean; out: string } {
  const result = spawnSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8' });
  return { ok: result.status === 0, out: (result.stdout ?? '').trim() };
}

function readContext(explicitBase: string | null): GateContext {
  const head = git(['rev-parse', 'HEAD']).out;
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']).out || 'unknown';
  const statusRaw = spawnSync('git', ['status', '--porcelain'], { cwd: REPO_ROOT, encoding: 'utf8' });
  const dirtyLines = (statusRaw.stdout ?? '').split('\n').filter((line) => line.trim().length > 0);

  let rangeBase: string | null = null;
  const candidates = explicitBase ? [explicitBase] : [`origin/${branch}`, 'HEAD~1', 'HEAD~2'];
  for (const ref of candidates) {
    const verify = git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    if (!verify.ok) continue;
    const mergeBase = git(['merge-base', ref, 'HEAD']);
    if (mergeBase.ok && mergeBase.out.length > 0) {
      rangeBase = mergeBase.out;
      break;
    }
  }

  return { head, branch, rangeBase, dirty: dirtyLines.length > 0 };
}

interface ExecOutcome {
  exitCode: number | null;
  durationMs: number;
}

function executeStep(step: PlannedStep, timeoutMs: number): ExecOutcome {
  const startedAt = process.hrtime.bigint();
  const cwd = step.cwd ? join(REPO_ROOT, step.cwd) : REPO_ROOT;
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    ...(step.env ?? {}),
  };
  // bun 不在系统 PATH 里：显式前置，避免「本机跑绿、换机跑红」
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
  env[pathKey] = `${BUN_BIN_DIR};${env[pathKey] ?? ''}`;

  const result = spawnSync(step.run, {
    cwd,
    env,
    shell: true,
    stdio: 'inherit',
    timeout: timeoutMs > 0 ? timeoutMs : undefined,
  });
  const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
  const exitCode = typeof result.status === 'number' ? result.status : 1;
  return { exitCode, durationMs };
}

function executePlanSteps(
  plan: GatePlan,
  options: { keepGoing: boolean; timeoutMs: number },
  deps: {
    execute?: (step: PlannedStep, timeoutMs: number) => ExecOutcome;
    log?: (line: string) => void;
    logError?: (line: string) => void;
  } = {},
): GateStepRecord[] {
  const execute = deps.execute ?? executeStep;
  const log = deps.log ?? ((line: string) => console.log(line));
  const logError = deps.logError ?? ((line: string) => console.error(line));

  const records: GateStepRecord[] = [];
  let failFastTriggered = false;

  for (const step of plan.steps) {
    // report-sync 由 main 在摘要写出后单独执行（它要读本次刚落盘的摘要）
    if (step.id === REPORT_SYNC_STEP_ID) continue;

    if (step.filteredOut) {
      records.push({
        id: step.id,
        kind: step.kind,
        name: step.name,
        run: step.run,
        exitCode: null,
        durationMs: 0,
        status: 'skipped',
        blockedReason: '调试过滤（--only/--skip）',
        filteredOut: true,
        inReport: step.inReport,
      });
      continue;
    }
    if (step.blocked) {
      records.push({
        id: step.id,
        kind: step.kind,
        name: step.name,
        run: step.run,
        exitCode: null,
        durationMs: 0,
        status: 'blocked',
        blocked: step.blocked,
        blockedReason: step.blockedReason,
        inReport: step.inReport,
      });
      log(`[gate-all] ${step.id.padEnd(24)} BLOCKED(${step.blocked})：${step.blockedReason}`);
      continue;
    }
    if (failFastTriggered) {
      records.push({
        id: step.id,
        kind: step.kind,
        name: step.name,
        run: step.run,
        exitCode: null,
        durationMs: 0,
        status: 'skipped',
        blockedReason: 'fail-fast：前序门禁已红，按策略立即停止',
        inReport: step.inReport,
      });
      continue;
    }

    log(`[gate-all] ▶ ${step.id}：${step.name}`);
    const outcome = execute(step, options.timeoutMs);
    const status: GateStepRecord['status'] = outcome.exitCode === 0 ? 'pass' : 'fail';
    records.push({
      id: step.id,
      kind: step.kind,
      name: step.name,
      run: step.run,
      exitCode: outcome.exitCode,
      durationMs: outcome.durationMs,
      status,
      inReport: step.inReport,
    });
    log(
      `[gate-all] ${step.id.padEnd(24)} ${status.toUpperCase()} exit=${outcome.exitCode} ${(outcome.durationMs / 1000).toFixed(1)}s`,
    );
    if (status === 'fail' && !options.keepGoing) {
      failFastTriggered = true;
      logError(`[gate-all] 门禁红：${step.id}（fail-fast，后续步骤不再执行；--keep-going 仅用于调试）`);
    }
  }

  return records;
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));

  if (!existsSync(join(REPO_ROOT, CI_YML))) {
    console.error(`[gate-all] 不在仓库根运行：找不到 ${CI_YML}（cwd=${REPO_ROOT}）`);
    process.exit(2);
  }

  const context = readContext(options.baseRef);
  const plan: GatePlan = buildGatePlan({ context, only: options.only, skip: options.skip });
  const problems = validateGatePlan(plan);

  const annotations = planAnnotations(plan);
  const gateCount = plan.steps.filter((step) => step.kind === 'gate' && !step.filteredOut).length;
  console.log(
    `[gate-all] HEAD=${context.head.slice(0, 8)} branch=${context.branch} dirty=${context.dirty} ` +
      `区间=${plan.range ?? 'n/a'}｜计划 ${plan.steps.length} 步（门禁 ${gateCount}、阻塞 ${annotations.blocked.length}、过滤 ${annotations.filtered.length}）`,
  );

  if (problems.length > 0) {
    for (const problem of problems) console.error(`[gate-all] 拒绝执行 ${problem.code}：${problem.message}`);
    console.error('[gate-all] 计划校验未通过，未执行任何步骤（exit=2）');
    process.exit(2);
  }

  if (options.dryRun) {
    for (const step of plan.steps) {
      const tag = step.filteredOut
        ? 'FILTERED'
        : step.blocked
          ? `BLOCKED(${step.blocked})`
          : 'RUN';
      console.log(
        `[gate-all] ${String(step.order + 1).padStart(2, '0')} ${step.id.padEnd(24)} ${tag.padEnd(12)} ${step.run}` +
          (step.cwd ? `  (cwd=${step.cwd})` : ''),
      );
      if (step.blockedReason) console.log(`            └ 阻塞原因：${step.blockedReason}`);
    }
    console.log('[gate-all] --dry-run：只打印计划，不执行');
    process.exit(0);
  }

  const generatedAt = new Date().toISOString();
  const records = executePlanSteps(plan, { keepGoing: options.keepGoing, timeoutMs: options.timeoutMs });

  // 摘要第一次落盘（report-sync 记为 pending）
  const buildSummary = (reportSync?: GateSummary['reportSync']): GateSummary => {
    const totals = computeTotals(records);
    const overall = computeOverall(records);
    return {
      schemaVersion: GATE_SUMMARY_SCHEMA,
      generatedAt,
      head: context.head,
      branch: context.branch,
      dirty: context.dirty,
      range: plan.range,
      partial: annotations.filtered.length > 0,
      keepGoing: options.keepGoing,
      steps: records,
      ok: overall.ok,
      failed: overall.failed,
      blocked: overall.blocked,
      totals,
      reportSync,
    };
  };

  const outDir = options.outDir;
  mkdirSync(outDir, { recursive: true });
  let summary = buildSummary({ reportPath: options.reportPath ?? '', status: 'skipped' });
  const summaryFileNameValue = summaryFileName(generatedAt);
  let summaryPath = join(outDir, summaryFileNameValue);

  const persist = (): void => {
    // 先自校验再落盘：伪造/自相矛盾的摘要不许进 reports/
    const check = validateGateSummary(summary);
    if (!check.ok) {
      for (const problem of check.problems) console.error(`[gate-all] 摘要自校验失败 ${problem.code}：${problem.message}`);
      process.exit(2);
    }
    writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  };
  persist();

  // 简报同步 + report-sync 步骤（仅在给了 --report 时执行；否则按 blocked:context 留痕，绝不静默跳过）
  const reportSyncStep = plan.steps.find((step) => step.id === REPORT_SYNC_STEP_ID);
  if (reportSyncStep) {
    if (!options.reportPath) {
      records.push({
        id: reportSyncStep.id,
        kind: reportSyncStep.kind,
        name: reportSyncStep.name,
        run: `${reportSyncStep.run} --report=（未提供）`,
        exitCode: null,
        durationMs: 0,
        status: 'blocked',
        blocked: 'context',
        blockedReason: '未提供 --report=<简报路径>：本轮无从校验简报与摘要一致性',
        inReport: false,
      } as GateStepRecord);
      summary = buildSummary({ reportPath: '', status: 'skipped' });
      persist();
    } else {
      const sync = syncReportBlock(
        options.reportPath,
        summary,
        {
          read: (path) => (existsSync(path) ? readFileSync(path, 'utf8') : null),
          write: (path, text) => writeFileSync(path, text, 'utf8'),
        },
        `reports/gate-runs/${summaryFileName(generatedAt)}`,
      );
      console.log(
        `[gate-all] 简报摘要区块已${sync.appended ? '追加' : '刷新'}：${options.reportPath}`,
      );
      const startedAt = process.hrtime.bigint();
      const outcome = executeStep(
        { ...reportSyncStep, run: `${reportSyncStep.run} --report=${options.reportPath}` },
        options.timeoutMs,
      );
      const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
      records.push({
        id: reportSyncStep.id,
        kind: reportSyncStep.kind,
        name: reportSyncStep.name,
        run: `${reportSyncStep.run} --report=${options.reportPath}`,
        exitCode: outcome.exitCode,
        durationMs,
        status: outcome.exitCode === 0 ? 'pass' : 'fail',
        inReport: false,
      } as GateStepRecord);
      console.log(`[gate-all] ${reportSyncStep.id.padEnd(24)} exit=${outcome.exitCode} ${(durationMs / 1000).toFixed(1)}s`);
      summary = buildSummary({
        reportPath: options.reportPath,
        status: outcome.exitCode === 0 ? 'ok' : 'fail',
        message: outcome.exitCode === 0 ? undefined : `report-sync exit=${outcome.exitCode}`,
      });
      persist();
    }
  }

  const finalSummary = JSON.parse(readFileSync(summaryPath, 'utf8')) as GateSummary;
  console.log(
    `[gate-all] 摘要：${summaryPath}\n` +
      `[gate-all] 结果：${finalSummary.ok ? 'PASS' : 'FAIL'}｜steps=${finalSummary.totals.steps} pass=${finalSummary.totals.pass} ` +
      `fail=${finalSummary.totals.fail} blocked=${finalSummary.totals.blocked} skipped=${finalSummary.totals.skipped} ` +
      `耗时=${(finalSummary.totals.durationMs / 1000).toFixed(1)}s`,
  );
  if (finalSummary.blocked.length > 0) {
    console.log(`[gate-all] 未跑（blocked:env/context）：${finalSummary.blocked.join('、')}`);
  }
  process.exit(finalSummary.ok ? 0 : 1);
}

if (import.meta.main) {
  main();
}

export { main as runGateAll };

/** 供单测复用：计划执行器（可注入假执行器，用于「故意让某步红」的反证） */
export { executePlanSteps };

/** 供单测复用：注册表条目数（计划必须覆盖全部注册步骤） */
export const REGISTRY_STEP_COUNT = GATE_PIPELINE_STEPS.length;
