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
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import { CI_YML, GATE_PIPELINE_STEPS } from './ciWorkflowPolicy';
import {
  AUDIT_WATCH_SCHEMA,
  evaluateStepWatch,
  readMaxSeq,
  redactDsn,
  resolveWatchConfig,
  type MaxSeqReading,
} from './auditWatchdog';
import { sanitizeChildEnv } from './envIsolation';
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

/** 快照文件名用的时间戳（`2026-12-16T04:22:xx` → `20261216-0422`） */
function stampForFile(iso: string): string {
  return iso.slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
}

interface CliOptions {
  keepGoing: boolean;
  only: string[];
  skip: string[];
  dryRun: boolean;
  reportPath: string | null;
  baseRef: string | null;
  timeoutMs: number;
  outDir: string;
  allowDirty: boolean;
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
    allowDirty: false,
  };
  for (const arg of argv) {
    if (arg === '--keep-going') options.keepGoing = true;
    else if (arg === '--allow-dirty') options.allowDirty = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg.startsWith('--only=')) options.only = arg.slice('--only='.length).split(',').filter(Boolean);
    else if (arg.startsWith('--skip=')) options.skip = arg.slice('--skip='.length).split(',').filter(Boolean);
    else if (arg.startsWith('--report=')) options.reportPath = resolve(REPO_ROOT, arg.slice('--report='.length));
    else if (arg.startsWith('--base=')) options.baseRef = arg.slice('--base='.length);
    else if (arg.startsWith('--timeout=')) options.timeoutMs = Number(arg.slice('--timeout='.length));
    else if (arg.startsWith('--out=')) options.outDir = resolve(REPO_ROOT, arg.slice('--out='.length));
    else if (arg === '--help' || arg === '-h') {
      console.log(
        '用法：bun run scripts/ci/gateAll.ts [--keep-going] [--allow-dirty] [--only=id,id] [--skip=id,id] [--dry-run] [--report=<path>] [--base=<ref>]',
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

/** 每步执行后的审计写入比对结果（看门狗注入点；单测可直接喂假探针） */
export interface StepWatchOutcome {
  hit: boolean;
  code: string;
  range: string | null;
  before: number | null;
  after: number | null;
  detail?: string;
}

/** 看门狗命中后追加的独立记录 id（不伪造步骤 exit，而是单独记一条红） */
export const AUDIT_WATCHDOG_RECORD_ID = 'audit-watchdog';

function executeStep(step: PlannedStep, timeoutMs: number): ExecOutcome {
  const startedAt = process.hrtime.bigint();
  const cwd = step.cwd ? join(REPO_ROOT, step.cwd) : REPO_ROOT;
  // S49-C1（r68）：所有步骤的子进程 env 一律先经 `sanitizeChildEnv()` 清洗，
  // 再叠加步骤自身的显式 env（如 gate-3 的 TEST_DATABASE_URL）。
  // 「继承父进程 .env → 单测连上院内主库」这条路在这里被结构性切断。
  const env: Record<string, string> = {
    ...sanitizeChildEnv(step.id, process.env as Record<string, string>),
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

export function executePlanSteps(
  plan: GatePlan,
  options: { keepGoing: boolean; timeoutMs: number },
  deps: {
    execute?: (step: PlannedStep, timeoutMs: number) => ExecOutcome;
    log?: (line: string) => void;
    logError?: (line: string) => void;
    /** 每步执行后调用；命中（有增量）即整条流水线立即中止 */
    watch?: (stepId: string) => StepWatchOutcome;
  } = {},
): GateStepRecord[] {
  const execute = deps.execute ?? executeStep;
  const log = deps.log ?? ((line: string) => console.log(line));
  const logError = deps.logError ?? ((line: string) => console.error(line));
  const watch = deps.watch;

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
    // r75 / S56-C2：声明的「环境不可用」退出码 → blocked:env（**不计通过、不伪造 exit**）。
    // 只认步骤里显式登记过的码，其它非零一律按 fail 处理，不许拿它当绕过红判据的通道。
    if (step.blockedExitCodes?.includes(outcome.exitCode ?? -1)) {
      // r76 / S57-C2：摘要里 blocked 步骤的 exitCode 必须是 null（「没跑起来」不是「跑出某个码」）。
      // 观测到的那个码只写进 blockedReason 留痕，不进 exitCode —— 否则 SUMMARY_EXIT_INVALID 会把
      // 一次**正确的** blocked:env 判成「假装跑过」，把好判定打成红。
      records.push({
        id: step.id,
        kind: step.kind,
        name: step.name,
        run: step.run,
        exitCode: null,
        durationMs: outcome.durationMs,
        status: 'blocked',
        blocked: 'env',
        blockedReason: `环境不可用（观测到 exit=${outcome.exitCode}，按步骤登记口径记为 blocked:env，不计通过；摘要按 blocked 记 exit=null）`,
        inReport: step.inReport,
      });
      log(
        `[gate-all] ${step.id.padEnd(24)} BLOCKED(env) 观测 exit=${outcome.exitCode} ${(outcome.durationMs / 1000).toFixed(1)}s` +
          `（环境不可用：不计通过、摘要记 exit=null）`,
      );
      if (watch) {
        const verdict = watch(step.id);
        if (verdict.hit) {
          records.push({
            id: AUDIT_WATCHDOG_RECORD_ID,
            kind: 'toolchain',
            name: `审计写入看门狗（命中于 ${step.id}，增量 seq ${verdict.range ?? '未知'}）`,
            run: 'select coalesce(max(seq),0) from audit.events（只读前后比对）',
            exitCode: 1,
            durationMs: 0,
            status: 'fail',
            inReport: true,
          });
          logError(`[gate-all] 看门狗命中：${step.id} 执行期间 audit.events 的 max_seq ${verdict.before} → ${verdict.after}——整条流水线立即中止`);
          failFastTriggered = true;
        }
      }
      continue;
    }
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

    // 审计写入看门狗（S49-C1）：这一步到底有没有写库？只读 max(seq) 前后比对说了算。
    // 命中即**整条流水线立即中止**：不伪造本步 exit，而是另记一条独立红记录（audit-watchdog），
    // 经 computeOverall 让整体 ok=false、exit=1，且满足「fail 必须 exit≠0」的摘要约束。
    if (watch) {
      const verdict = watch(step.id);
      if (verdict.hit) {
        records.push({
          id: AUDIT_WATCHDOG_RECORD_ID,
          kind: 'toolchain',
          name: `审计写入看门狗（命中于 ${step.id}，增量 seq ${verdict.range ?? '未知'}）`,
          run: 'select coalesce(max(seq),0) from audit.events（只读前后比对）',
          exitCode: 1,
          durationMs: 0,
          status: 'fail',
          inReport: true,
        });
        logError(
          `[gate-all] 看门狗命中：${step.id} 执行期间 audit.events 的 max_seq ${verdict.before} → ${verdict.after}` +
            `（新增区间 ${verdict.range ?? '未知'}）—— 整条流水线立即中止，后续步骤一律不执行`,
        );
        failFastTriggered = true;
      } else if (verdict.code === 'WATCH_UNAVAILABLE') {
        logError(`[gate-all] 看门狗不可用（${step.id}）：${verdict.detail ?? '读数失败'}（本轮无运行态零写证据，如实记录）`);
      }
    }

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
  const outDir = options.outDir;
  mkdirSync(outDir, { recursive: true });

  // ── 审计写入看门狗（S49-C1）：开跑前落基线快照，每步后只读比对 max(seq) ──
  const watchConfig = resolveWatchConfig();
  let watchBaseline: MaxSeqReading = { ok: false, value: null, code: 'WATCH_DISABLED', detail: watchConfig.reason };
  let watchLast: MaxSeqReading = watchBaseline;
  const watchHits: { stepId: string; from: number; to: number }[] = [];
  if (watchConfig.enabled) {
    watchBaseline = readMaxSeq(watchConfig);
    watchLast = watchBaseline;
    const snapshotPath = join(outDir, `audit-watch-${stampForFile(generatedAt)}.json`);
    writeFileSync(
      snapshotPath,
      `${JSON.stringify(
        {
          schema: AUDIT_WATCH_SCHEMA,
          generatedAt,
          head: context.head,
          branch: context.branch,
          target: redactDsn(watchConfig.dsn),
          psqlBin: watchConfig.psqlBin,
          baselineSeq: watchBaseline.value,
          baselineOk: watchBaseline.ok,
          baselineDetail: watchBaseline.detail,
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    console.log(
      `[gate-all] 看门狗基线：max_seq=${watchBaseline.value ?? 'n/a'}（${watchBaseline.code}）｜快照=${snapshotPath}`,
    );
  } else {
    console.log(`[gate-all] 看门狗关闭：${watchConfig.reason}`);
  }
  const watchStep = watchConfig.enabled
    ? (stepId: string): StepWatchOutcome => {
        const reading = readMaxSeq(watchConfig);
        watchLast = reading;
        const verdict = evaluateStepWatch(watchBaseline.value, reading.value);
        // r70/S51：逐步读数逐条留痕（不再只在异常时打印）——简报 §7 要能写"哪一步读到多少"
        const mark = verdict.hit ? '命中' : reading.value === null ? '不可用' : '与基线一致';
        console.log(
          `[gate-all] 看门狗读数（${stepId}）：max_seq=${reading.value ?? 'n/a'}（${reading.code}）｜${mark}`,
        );
        if (verdict.hit) watchHits.push({ stepId, from: verdict.before ?? 0, to: verdict.after ?? 0 });
        return { ...verdict, detail: reading.detail };
      }
    : undefined;

  const records = executePlanSteps(
    plan,
    { keepGoing: options.keepGoing, timeoutMs: options.timeoutMs },
    watchStep ? { watch: watchStep } : {},
  );

  // 摘要只在第一次落盘后逐次覆盖；report-sync 的结果记在 reportSync 字段里而**不进 steps**：
  // 若把 report-sync 也当一步，则「渲染区块 → 跑 report-sync → 再落盘」会让摘要的 totals 在区块写入之后变化，
  // 区块必然 STALE（自指环）。所以 report-sync 只影响 ok，不进入明细与 totals。
  const buildSummary = (reportSync?: GateSummary['reportSync']): GateSummary & { auditWatch: unknown } => {
    const totals = computeTotals(records);
    const overall = computeOverall(records);
    // r76 / S57-C1：步数口径一处派生 —— 计划来自 plan.steps（plan 由 GATE_PIPELINE_STEPS 派生），
    // 自指步只有 report-sync 一条，入表 = 明细条数，门禁条数取明细 kind='gate'。
    // 对外文本（区块口径行 / 简报正文 / 聊天回报）只许引用这一处，不许手写。
    const stepCounts = {
      planned: plan.steps.length,
      inReport: totals.steps,
      selfReferential: plan.steps.filter((step) => step.id === REPORT_SYNC_STEP_ID).length,
      gates: records.filter((step) => step.kind === 'gate').length,
      blocked: plan.steps.filter((step) => step.blocked).length,
    };
    return {
      schemaVersion: GATE_SUMMARY_SCHEMA,
      generatedAt,
      head: context.head,
      branch: context.branch,
      dirty: context.dirty,
      // 仅 --allow-dirty 且确为脏树时落豁免标记；干净树不写该字段（undefined 被 JSON.stringify 丢弃）
      dirtyWaiver: options.allowDirty && context.dirty ? true : undefined,
      range: plan.range,
      partial: annotations.filtered.length > 0,
      keepGoing: options.keepGoing,
      steps: records,
      ok: overall.ok && reportSync?.status !== 'fail',
      failed: overall.failed,
      blocked: overall.blocked,
      totals,
      stepCounts,
      reportSync,
      // 运行态零写证据：开跑前基线与最终读数，命中时列出步名与增量区间
      auditWatch: {
        schema: AUDIT_WATCH_SCHEMA,
        enabled: watchConfig.enabled,
        target: watchConfig.enabled ? redactDsn(watchConfig.dsn) : null,
        reason: watchConfig.reason || null,
        baselineSeq: watchBaseline.value,
        baselineCode: watchBaseline.code,
        finalSeq: watchLast.value,
        finalCode: watchLast.code,
        hits: watchHits,
        zeroWrite: watchConfig.enabled && watchBaseline.value !== null && watchLast.value !== null && watchHits.length === 0,
      },
    };
  };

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
      // 不静默跳过：reportSync 字段里记 blocked:context + 原因（不进 steps，见 buildSummary 注释）
      console.log('[gate-all] 未提供 --report=<简报路径>：report-sync 记 blocked:context（本轮无从校验简报与摘要一致性）');
      summary = buildSummary({
        reportPath: '',
        status: 'skipped',
        message: '未提供 --report=<简报路径>（blocked:context）：本轮无从校验简报与摘要一致性',
      });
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
      // r78 / S59-C2：写完区块立刻记简报字节的 sha256 —— 校验通过后交付的就是这份字节，
      // 之后任何改稿/改名都会在 report-sync（或事后复核）里判 REPORT_MUTATED_AFTER_GATE。
      const reportBytes = readFileSync(options.reportPath);
      const reportSha256 = createHash('sha256').update(reportBytes).digest('hex');
      // r79 / S60-C3①：判据用**仓库相对路径**（POSIX），绝对路径只作补充字段 ——
      // 否则换机器/换 CI 工作区时绝对路径根本对不上，判据就成了"拿机器路径当身份"。
      const reportPathRepo = relative(REPO_ROOT, options.reportPath).split('\\').join('/');
      summary = buildSummary({
        reportPath: options.reportPath,
        reportPathRepo,
        status: 'skipped',
        message: `校验中（sha256=${reportSha256.slice(0, 12)}… 已记，待 report-sync 结论）`,
        reportSha256,
        reportBytes: reportBytes.byteLength,
      });
      persist();
      const startedAt = process.hrtime.bigint();
      const outcome = executeStep(
        { ...reportSyncStep, run: `${reportSyncStep.run} --report=${options.reportPath} --require-clean-tree` },
        options.timeoutMs,
      );
      const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
      console.log(`[gate-all] ${reportSyncStep.id.padEnd(24)} exit=${outcome.exitCode} ${(durationMs / 1000).toFixed(1)}s`);
      const nextReportSync: GateSummary['reportSync'] = {
        reportPath: options.reportPath,
        reportPathRepo,
        status: outcome.exitCode === 0 ? 'ok' : 'fail',
        message:
          outcome.exitCode === 0
            ? `exit=0｜${(durationMs / 1000).toFixed(1)}s｜sha256=${reportSha256.slice(0, 12)}…`
            : `exit=${outcome.exitCode}｜${(durationMs / 1000).toFixed(1)}s｜sha256=${reportSha256.slice(0, 12)}…`,
        reportSha256,
        reportBytes: reportBytes.byteLength,
      };
      summary = buildSummary(nextReportSync);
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

/** 供单测复用：注册表条目数（计划必须覆盖全部注册步骤） */
export const REGISTRY_STEP_COUNT = GATE_PIPELINE_STEPS.length;
