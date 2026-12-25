/**
 * 门禁流水线 · 机器可读摘要（S47-C1/C3）
 *
 * 摘要 `reports/gate-runs/gate-all-<timestamp>.json` 是**门禁结果的唯一数字来源**：
 *  - 简报里禁止手抄数字，只能用 `renderGateSummaryBlock()` 渲染的区块（C3）；
 *  - 摘要自身先过 `validateGateSummary()` 才允许写盘：伪造的 exit 码 / 状态与 exit 不一致 /
 *    总计与明细不符 / 明明有红却写 ok=true，一律判红（C2 第三类反证）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import type { StepBlockKind } from './gatePlan';

export const GATE_SUMMARY_SCHEMA = 'gate-all/v1';

export const GATE_SUMMARY_BLOCK_BEGIN = '<!-- gate-summary:begin -->';
export const GATE_SUMMARY_BLOCK_END = '<!-- gate-summary:end -->';

export type StepStatus = 'pass' | 'fail' | 'blocked' | 'skipped';

export interface GateStepRecord {
  id: string;
  kind: 'gate' | 'toolchain' | 'blocked';
  name: string;
  run: string;
  /** 实际 exit 码；被阻塞/被过滤的步骤为 null（不许填 0 假装跑过） */
  exitCode: number | null;
  durationMs: number;
  status: StepStatus;
  blocked?: StepBlockKind;
  blockedReason?: string | null;
  filteredOut?: boolean;
  /** 是否进入简报摘要表（report-sync 自身不入表，避免自指） */
  inReport?: boolean;
}

export interface GateSummaryReportSync {
  reportPath: string;
  status: 'ok' | 'fail' | 'skipped';
  message?: string;
  /**
   * r79 / S60-C3①：简报的**仓库相对路径**（POSIX 分隔符），这是**唯一判据**。
   *
   * 为什么：r78 的摘要把 `reportPath` 记成了 Windows 绝对路径（`D:\jianlan-repos\...`），
   * 换机器 / 换 CI 工作区就完全对不上，而判据又拿它逐字比字符串 —— 那等于把"机器路径"当身份。
   * 现在判据只看本字段（相对仓库根、正斜杠），`reportPath`（绝对路径）降级为**补充字段**，
   * 只用于人读与本机复核，**不参与任何相等判定**。
   */
  reportPathRepo?: string;
  /**
   * r78 / S59-C2：简报**字节级** sha256。
   * 为什么要有它：r77 出现"门禁 PASS 的是 A 文件，交付的是改名又改稿的 B 文件"——
   * 只校验"内容自洽"证明不了"校验对象=交付对象"。有了 sha，任何门禁后的改稿/改名都会被抓住。
   */
  reportSha256?: string;
  /** 简报字节数（人读用，不参与判定） */
  reportBytes?: number;
}

export interface GateSummaryTotals {
  steps: number;
  pass: number;
  fail: number;
  blocked: number;
  skipped: number;
  durationMs: number;
}

/**
 * 步数口径（r76 / S57-C1）：**唯一派生处**。
 *
 * 三个数字以前在三个出口上各写一个（"33 步门禁" / 摘要 `steps=32` / `GATE_PIPELINE_STEPS=33`），
 * 读者无法判断哪个是真。这里把它们钉成一条恒等式，所有对外文字只许引用 renderGateSummaryBlock 渲染出的口径行：
 *
 *   planned = totals.steps + selfReferential        （自指步 = report-sync，只记在 reportSync、不进 steps）
 *   inReport = totals.steps                          （表中行数）
 *   gates    = 摘要里 kind='gate' 的步数              （必须等于 GATE_STEPS.length，由产出方对齐）
 */
export interface GateStepCounts {
  /** 计划总步数（= 计划步骤条数，含自指步） */
  planned: number;
  /** 入表步数（= totals.steps） */
  inReport: number;
  /** 自指步数（report-sync：既不进 steps，也不进表） */
  selfReferential: number;
  /** 其中门禁条数（= GATE_STEPS.length） */
  gates: number;
  /** 计划里标为环境阻塞的步数 */
  blocked: number;
}

export interface GateSummary {
  schemaVersion: string;
  generatedAt: string;
  head: string;
  branch: string;
  dirty: boolean;
  /**
   * 脏树豁免（仅 `gate:all --allow-dirty` 写入）。
   * 自洽不变式：`dirty === false || dirtyWaiver === true` —— 脏树摘要必须显式带豁免；
   * 收口门禁档拒绝任何带豁免的摘要（豁免只在开发中间态留痕使用，不能充当收口证据）。
   */
  dirtyWaiver?: boolean;
  range: string | null;
  partial: boolean;
  keepGoing: boolean;
  steps: GateStepRecord[];
  ok: boolean;
  failed: string[];
  blocked: string[];
  totals: GateSummaryTotals;
  reportSync?: GateSummaryReportSync;
  /** 步数口径（r76/S57-C1 起必填；缺失即视为口径不明，不出简报） */
  stepCounts?: GateStepCounts;
}

export interface SummaryProblem {
  code: string;
  message: string;
}

export const GATE_SUMMARY_PROBLEM_CODES = [
  'SUMMARY_SCHEMA_VERSION',
  'SUMMARY_NO_STEPS',
  'SUMMARY_DUPLICATE_STEP',
  'SUMMARY_EXIT_INVALID',
  'SUMMARY_STATUS_INVALID',
  'SUMMARY_STATUS_EXIT_MISMATCH',
  'SUMMARY_DURATION_INVALID',
  'SUMMARY_HEAD_INVALID',
  'SUMMARY_TIMESTAMP_INVALID',
  'SUMMARY_BLOCKED_NO_REASON',
  'SUMMARY_TOTALS_MISMATCH',
  'SUMMARY_OK_INCONSISTENT',
  'SUMMARY_FAILED_LIST_MISMATCH',
  'SUMMARY_BLOCKED_LIST_MISMATCH',
  'SUMMARY_RED_AS_GREEN',
  'SUMMARY_STEP_COUNTS_MISSING',
  'SUMMARY_STEP_COUNTS_MISMATCH',
  'SUMMARY_DIRTY_WAIVER_INCONSISTENT',
] as const;

const HEAD_RE = /^[0-9a-f]{40}$/;
const STATUSES: readonly StepStatus[] = ['pass', 'fail', 'blocked', 'skipped'];

/** 从明细算总计（唯一算法：摘要里的 totals 必须等于它） */
export function computeTotals(steps: readonly GateStepRecord[]): GateSummaryTotals {
  return {
    steps: steps.length,
    pass: steps.filter((step) => step.status === 'pass').length,
    fail: steps.filter((step) => step.status === 'fail').length,
    blocked: steps.filter((step) => step.status === 'blocked').length,
    skipped: steps.filter((step) => step.status === 'skipped').length,
    durationMs: steps.reduce((sum, step) => sum + step.durationMs, 0),
  };
}

/** 从明细算整体结论：任一 fail 即 ok=false；blocked 不计通过、也不掩盖 */
export function computeOverall(steps: readonly GateStepRecord[]): {
  ok: boolean;
  failed: string[];
  blocked: string[];
} {
  const failed = steps.filter((step) => step.status === 'fail').map((step) => step.id);
  const blocked = steps.filter((step) => step.status === 'blocked').map((step) => step.id);
  // 门禁被 blocked（例如第 9 条取不到真实区间）意味着「这条门禁没被证明通过」，整体不得 PASS；
  // 非门禁的环境阻塞项（JDK21 / SAC 拦 plpgsql）不算红，但必须留痕且不计通过。
  const blockedGates = steps.filter((step) => step.kind === 'gate' && step.status === 'blocked');
  return { ok: failed.length === 0 && blockedGates.length === 0, failed, blocked };
}

/**
 * 摘要校验（C2 第三类反证）：伪造字段必须红。
 * 不信任任何传入字段，逐项与明细交叉核对。
 */
export function validateGateSummary(raw: unknown): { ok: boolean; problems: SummaryProblem[] } {
  const problems: SummaryProblem[] = [];
  const push = (code: (typeof GATE_SUMMARY_PROBLEM_CODES)[number], message: string): void => {
    problems.push({ code, message });
  };

  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    push('SUMMARY_SCHEMA_VERSION', '摘要不是对象');
    return { ok: false, problems };
  }
  const summary = raw as Partial<GateSummary>;

  if (summary.schemaVersion !== GATE_SUMMARY_SCHEMA) {
    push('SUMMARY_SCHEMA_VERSION', `schemaVersion=${String(summary.schemaVersion)}，期望 ${GATE_SUMMARY_SCHEMA}`);
  }
  if (typeof summary.head !== 'string' || !HEAD_RE.test(summary.head)) {
    push('SUMMARY_HEAD_INVALID', `head=${String(summary.head)} 不是 40 位小写十六进制`);
  }
  if (typeof summary.generatedAt !== 'string' || Number.isNaN(Date.parse(summary.generatedAt))) {
    push('SUMMARY_TIMESTAMP_INVALID', `generatedAt=${String(summary.generatedAt)} 不可解析`);
  }
  if (summary.dirtyWaiver !== undefined && typeof summary.dirtyWaiver !== 'boolean') {
    push('SUMMARY_DIRTY_WAIVER_INCONSISTENT', `dirtyWaiver=${String(summary.dirtyWaiver)} 不是布尔值`);
  }
  if (summary.dirty === true && summary.dirtyWaiver !== true) {
    push('SUMMARY_DIRTY_WAIVER_INCONSISTENT', '摘要记录 dirty=true 却没有 dirtyWaiver=true（脏树必须显式豁免；收口档不接受任何豁免）');
  }
  if (!Array.isArray(summary.steps) || summary.steps.length === 0) {
    push('SUMMARY_NO_STEPS', '摘要没有 steps（空跑不许写成通过）');
    return { ok: false, problems };
  }

  const steps = summary.steps as GateStepRecord[];
  const seen = new Set<string>();
  for (const step of steps) {
    if (typeof step?.id !== 'string' || step.id.length === 0) {
      push('SUMMARY_STATUS_INVALID', '存在缺 id 的步骤记录');
      continue;
    }
    if (seen.has(step.id)) push('SUMMARY_DUPLICATE_STEP', `步骤 ${step.id} 在摘要里重复`);
    seen.add(step.id);

    if (!STATUSES.includes(step.status)) {
      push('SUMMARY_STATUS_INVALID', `步骤 ${step.id} status=${String(step.status)} 非法`);
      continue;
    }
    const exit = step.exitCode;
    if (step.status === 'pass' || step.status === 'fail') {
      if (typeof exit !== 'number' || !Number.isInteger(exit) || exit < 0 || exit > 255) {
        push('SUMMARY_EXIT_INVALID', `步骤 ${step.id} 的 exitCode=${String(exit)} 不是 0..255 的整数`);
      }
    }
    if (step.status === 'blocked' || step.status === 'skipped') {
      if (exit !== null) {
        push('SUMMARY_EXIT_INVALID', `步骤 ${step.id} 为 ${step.status} 却填了 exitCode=${String(exit)}（不许假装跑过）`);
      }
    }
    if (step.status === 'pass' && exit !== 0) {
      push('SUMMARY_STATUS_EXIT_MISMATCH', `步骤 ${step.id} 记 pass 但 exitCode=${String(exit)}`);
    }
    if (step.status === 'fail' && exit === 0) {
      push('SUMMARY_STATUS_EXIT_MISMATCH', `步骤 ${step.id} 记 fail 但 exitCode=0（伪造）`);
    }
    if (typeof step.durationMs !== 'number' || !Number.isFinite(step.durationMs) || step.durationMs < 0) {
      push('SUMMARY_DURATION_INVALID', `步骤 ${step.id} 的 durationMs=${String(step.durationMs)} 非法`);
    }
    if (step.status === 'blocked' && !step.blockedReason) {
      push('SUMMARY_BLOCKED_NO_REASON', `步骤 ${step.id} 被阻塞却没有原因（禁止静默跳过）`);
    }
  }

  const totals = computeTotals(steps);
  const declared = summary.totals;
  if (
    !declared ||
    declared.steps !== totals.steps ||
    declared.pass !== totals.pass ||
    declared.fail !== totals.fail ||
    declared.blocked !== totals.blocked ||
    declared.skipped !== totals.skipped
  ) {
    push('SUMMARY_TOTALS_MISMATCH', `totals 与明细不符：声明 ${JSON.stringify(declared)}，实算 ${JSON.stringify(totals)}`);
  }

  const overall = computeOverall(steps);
  // r76 / S57-C1：步数口径的恒等式在源头就校验 —— 计划 = 入表 + 自指，且入表 == totals.steps、门禁条数与明细相符。
  // 缺这一段就等于允许"叙述数字"和"证据数字"各说各话。
  const counts = summary.stepCounts;
  if (!counts) {
    push('SUMMARY_STEP_COUNTS_MISSING', 'stepCounts 缺失：步数口径不明（简报里的"N 步"必须有单一派生处）');
  } else {
    const gateSteps = steps.filter((step) => step.kind === 'gate').length;
    const selfRef = summary.reportSync ? 1 : 0;
    if (counts.selfReferential !== selfRef) {
      push('SUMMARY_STEP_COUNTS_MISMATCH', `selfReferential=${counts.selfReferential} 与 reportSync 存在性（${selfRef}）不符`);
    }
    if (counts.inReport !== totals.steps) {
      push('SUMMARY_STEP_COUNTS_MISMATCH', `inReport=${counts.inReport} ≠ totals.steps=${totals.steps}`);
    }
    if (counts.planned !== counts.inReport + counts.selfReferential) {
      push(
        'SUMMARY_STEP_COUNTS_MISMATCH',
        `恒等式不成立：planned=${counts.planned} ≠ inReport=${counts.inReport} + selfReferential=${counts.selfReferential}`,
      );
    }
    if (counts.gates !== gateSteps) {
      push('SUMMARY_STEP_COUNTS_MISMATCH', `gates=${counts.gates} 与摘要里 kind='gate' 的步数 ${gateSteps} 不符`);
    }
  }
  // report-sync 不进 steps（避免自指环），但它的失败必须把整体拉红
  const expectedOk = overall.ok && summary.reportSync?.status !== 'fail';
  if (summary.ok !== expectedOk) {
    push('SUMMARY_OK_INCONSISTENT', `ok=${String(summary.ok)} 与明细（实算 ${expectedOk}）不符`);
  }
  if (Array.isArray(summary.failed)) {
    const declaredFailed = summary.failed as string[];
    if (declaredFailed.length !== overall.failed.length || declaredFailed.some((id, i) => id !== overall.failed[i])) {
      push('SUMMARY_FAILED_LIST_MISMATCH', `failed=${JSON.stringify(declaredFailed)} 与明细 ${JSON.stringify(overall.failed)} 不符`);
    }
  } else {
    push('SUMMARY_FAILED_LIST_MISMATCH', 'failed 不是数组');
  }
  if (Array.isArray(summary.blocked)) {
    const declaredBlocked = summary.blocked as string[];
    if (
      declaredBlocked.length !== overall.blocked.length ||
      declaredBlocked.some((id, i) => id !== overall.blocked[i])
    ) {
      push('SUMMARY_BLOCKED_LIST_MISMATCH', `blocked=${JSON.stringify(declaredBlocked)} 与明细 ${JSON.stringify(overall.blocked)} 不符`);
    }
  } else {
    push('SUMMARY_BLOCKED_LIST_MISMATCH', 'blocked 不是数组');
  }
  if (summary.ok === true && overall.failed.length > 0) {
    push('SUMMARY_RED_AS_GREEN', `整体写 ok=true，但 ${overall.failed.length} 条步骤为红（自欺）`);
  }

  return { ok: problems.length === 0, problems };
}

/**
 * 渲染简报用的摘要区块（C3：简报里唯一允许出现的门禁数字来源）。
 * 输出确定性：同样的摘要 + 同样的引用路径必然渲染出同样的字节（时间戳也取自摘要本身）。
 *
 * @param summaryRelPath 摘要文件相对仓库根的路径，写进区块头，校验侧据此反查是「哪一次摘要」
 */
export function renderGateSummaryBlock(
  summary: GateSummary,
  summaryRelPath = 'reports/gate-runs/gate-all-<ts>.json',
): string {
  const lines: string[] = [];
  lines.push(GATE_SUMMARY_BLOCK_BEGIN);
  const dirtySegment = `dirty=${summary.dirty}${summary.dirtyWaiver === true ? '｜dirtyWaiver=true' : ''}`;
  lines.push(
    `摘要：\`${summaryRelPath}\`｜HEAD \`${summary.head.slice(0, 8)}\`｜` +
      `branch \`${summary.branch}\`｜${dirtySegment}｜partial=${summary.partial}｜` +
      `steps=${summary.totals.steps}｜pass=${summary.totals.pass}｜fail=${summary.totals.fail}｜` +
      `blocked=${summary.totals.blocked}｜skipped=${summary.totals.skipped}｜总耗时=${(summary.totals.durationMs / 1000).toFixed(1)}s｜` +
      `区间=${summary.range ?? 'n/a'}｜开始于 ${summary.generatedAt}`,
  );
  if (summary.stepCounts) {
    // 口径行：全项目**唯一**允许出现"步数/条数"的对外文本，简报正文与聊天回报只许引用它，不许手写
    lines.push(
      `步数口径：计划=${summary.stepCounts.planned}（含自指 ${summary.stepCounts.selfReferential}）` +
        `｜入表=${summary.stepCounts.inReport}｜门禁=${summary.stepCounts.gates}条｜计划内阻塞=${summary.stepCounts.blocked}` +
        `｜恒等式：计划−自指=入表（${summary.stepCounts.planned}−${summary.stepCounts.selfReferential}=${summary.stepCounts.inReport}）`,
    );
  }
  lines.push('');
  lines.push('| id | 步骤 | 结果 | exit | 耗时(ms) |');
  lines.push('| --- | --- | --- | --- | --- |');
  for (const step of summary.steps) {
    if (!(step as GateStepRecord & { inReport?: boolean }).inReport) continue;
    const exit = step.exitCode === null ? '—' : String(step.exitCode);
    const note =
      step.status === 'blocked'
        ? `blocked:${step.blocked ?? 'env'}（${step.blockedReason ?? '无原因'}）`
        : step.status === 'skipped'
          ? 'skipped（调试过滤）'
          : step.status.toUpperCase();
    lines.push(`| ${step.id} | ${step.name} | ${note} | ${exit} | ${Math.round(step.durationMs)} |`);
  }
  lines.push('');
  lines.push(
    `整体：${summary.ok ? 'PASS' : 'FAIL'}` +
      (summary.failed.length > 0 ? `｜红：${summary.failed.join('、')}` : '') +
      (summary.blocked.length > 0 ? `｜阻塞（未跑）：${summary.blocked.join('、')}` : ''),
  );
  lines.push(GATE_SUMMARY_BLOCK_END);
  return lines.join('\n');
}

/** 摘要文件名（确定性、可排序） */
export function summaryFileName(generatedAt: string): string {
  const compact = generatedAt.replace(/[-:]/g, '').replace('T', '-').slice(0, 13);
  return `gate-all-${compact}.json`;
}

/**
 * 从简报文本里抽取区块（C3）：返回被标记包住的原文与区块外文本。
 * 没有区块返回 null —— 校验侧据此判 `REPORT_BLOCK_MISSING`。
 */
export function extractGateSummaryBlock(text: string): { block: string; outside: string } | null {
  const beginAt = text.indexOf(GATE_SUMMARY_BLOCK_BEGIN);
  const endAt = text.indexOf(GATE_SUMMARY_BLOCK_END);
  if (beginAt < 0 || endAt <= beginAt) return null;
  return {
    block: text.slice(beginAt, endAt + GATE_SUMMARY_BLOCK_END.length),
    outside: `${text.slice(0, beginAt)}${text.slice(endAt + GATE_SUMMARY_BLOCK_END.length)}`,
  };
}

/**
 * 把摘要区块写进简报：只替换两个标记之间的机器生成内容，标记外的人类文字一字不动。
 * 返回 appended=true 表示原本没有区块、已追加。
 */
export function syncReportBlock(
  reportPath: string,
  summary: GateSummary,
  io: { read: (path: string) => string | null; write: (path: string, text: string) => void },
  summaryRelPath?: string,
): { appended: boolean } {
  const block = renderGateSummaryBlock(summary, summaryRelPath);
  const existing = io.read(reportPath) ?? '';
  const region = extractGateSummaryBlock(existing);
  if (region) {
    const beginAt = existing.indexOf(GATE_SUMMARY_BLOCK_BEGIN);
    const endAt = existing.indexOf(GATE_SUMMARY_BLOCK_END);
    io.write(
      reportPath,
      `${existing.slice(0, beginAt)}${block}${existing.slice(endAt + GATE_SUMMARY_BLOCK_END.length)}`,
    );
    return { appended: false };
  }
  const separator = existing.length === 0 || existing.endsWith('\n') ? '' : '\n';
  io.write(reportPath, `${existing}${separator}\n${block}\n`);
  return { appended: true };
}
