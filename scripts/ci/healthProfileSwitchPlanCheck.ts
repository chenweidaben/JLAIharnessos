/**
 * 健澜科技 jlmedaios - S43-C1 切换闸决策层机检（CI 第 11 条）
 *
 * 三件事，一件都不许省：
 *  1) **runbook 对齐**：`## 切换数据源前必须过的 6 项` 必须仍是 6 项，且逐项文本与代码
 *     `SWITCH_PLAN_ITEM_IDS` 的顺序一一对应（runbook 改项/删项/私自增项都红）；
 *  2) **场景表**：11 个固定场景逐一断言 decision / blockingReason（缺证据、越界、非回环、
 *     未分类、回滚未证明、目标未知、配置非法、证据过期、令牌缺失……）；
 *  3) **不变量**：`networkUsed===false` 恒成立，且同一输入两次调用结果逐字相等（纯函数）。
 *
 * 用法：`bun run scripts/ci/healthProfileSwitchPlanCheck.ts --check`（不带 --check 只打印不判）。
 * 退出码：0 全绿 / 1 任一场景或对齐失败。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  planHealthProfileSwitch,
  SWITCH_PLAN_ITEM_IDS,
  SWITCH_PLAN_LOOPBACK_HOSTS,
  SWITCH_PLAN_REASON_CODES,
  SWITCH_PLAN_REQUIRED_STATUSES,
  type SwitchPlanInput,
} from '../../src/bff/agents/healthProfileSwitchPlan.js';
import {
  dispatchAssignmentFor,
  SWITCH_DISPATCH_OWNERS,
  SWITCH_DISPATCH_SLAS,
} from '../../src/bff/agents/healthProfileSwitchTriage.js';
import { parseNumberedItems, SWITCH_CHECKLIST_ITEMS } from './healthProfileRunbookPolicy.js';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const RUNBOOK_PATH = join('docs', 'ops', 'health-profile-runbook.md');
const RUNBOOK_SECTION = '## 切换数据源前必须过的 6 项';

/** 每个 item id 必须能在 runbook 对应编号项里找到这串关键词（顺序与编号严格绑定） */
const ITEM_KEYWORDS: Readonly<Record<(typeof SWITCH_PLAN_ITEM_IDS)[number], string>> = {
  'construct-fail-closed': '构造期 fail-closed',
  'read-only-dual-proof': '只读双重证明',
  'read-limits-bounded': '超时与行数上限',
  'probe-loopback-only': '探针零外发',
  'error-classification-complete': '错误分类映射',
  'rollback-one-line': '回滚到 memory 一行装配',
};

/** 基准时刻固定，保证整张表可复现（不读系统时钟） */
const NOW = '2026-12-15T05:00:00.000Z';
const FRESH_AT = '2026-12-15T04:30:00.000Z';
const STALE_AT = '2026-12-14T04:00:00.000Z';

function baseInput(overrides: Partial<SwitchPlanInput> = {}): SwitchPlanInput {
  return {
    current: 'memory',
    target: 'fhir-gateway',
    now: NOW,
    limits: { timeoutMs: 20000, maxRows: 200, maxBodyBytes: 8 * 1024 * 1024, paginationHops: 3 },
    fhir: { baseUrl: 'https://fhir.example.org/r4', tokenPresent: true },
    evidence: {
      constructFailClosedProven: true,
      readOnlyDualProofProven: true,
      loopbackProbeHosts: [...SWITCH_PLAN_LOOPBACK_HOSTS],
      classifiedStatuses: [...SWITCH_PLAN_REQUIRED_STATUSES],
      unclassifiedStatuses: [],
      rollbackToMemoryProven: true,
      evidenceAt: FRESH_AT,
    },
    ...overrides,
  };
}

interface Scenario {
  readonly name: string;
  readonly expectDecision: 'allow' | 'block' | 'noop';
  readonly expectReason: string | null;
  readonly input: SwitchPlanInput;
}

const SCENARIOS: readonly Scenario[] = [
  { name: '六项齐备 + 配置可用 → allow', expectDecision: 'allow', expectReason: null, input: baseInput() },
  {
    name: '目标即当前（memory→memory）→ noop',
    expectDecision: 'noop',
    expectReason: null,
    input: baseInput({ target: 'memory', fhir: undefined }),
  },
  {
    name: '构造期未取证 → block / EVIDENCE_MISSING',
    expectDecision: 'block',
    expectReason: 'EVIDENCE_MISSING',
    input: baseInput({
      evidence: { ...baseInput().evidence, constructFailClosedProven: false },
    }),
  },
  {
    name: '超时越界 30001ms → block / LIMIT_TIMEOUT_OUT_OF_RANGE',
    expectDecision: 'block',
    expectReason: 'LIMIT_TIMEOUT_OUT_OF_RANGE',
    input: baseInput({ limits: { ...baseInput().limits, timeoutMs: 30001 } }),
  },
  {
    name: '探针出现公网 host → block / PROBE_NON_LOOPBACK',
    expectDecision: 'block',
    expectReason: 'PROBE_NON_LOOPBACK',
    input: baseInput({
      evidence: { ...baseInput().evidence, loopbackProbeHosts: ['127.0.0.1', 'fhir.example.org'] },
    }),
  },
  {
    name: '存在未分类状态 418 → block / STATUS_UNCLASSIFIED',
    expectDecision: 'block',
    expectReason: 'STATUS_UNCLASSIFIED',
    input: baseInput({
      evidence: { ...baseInput().evidence, unclassifiedStatuses: [418] },
    }),
  },
  {
    name: '回滚未演练 → block / ROLLBACK_UNPROVEN',
    expectDecision: 'block',
    expectReason: 'ROLLBACK_UNPROVEN',
    input: baseInput({
      evidence: { ...baseInput().evidence, rollbackToMemoryProven: false },
    }),
  },
  {
    name: '目标种类未知 postgres → block / PLAN_TARGET_KIND_UNKNOWN',
    expectDecision: 'block',
    expectReason: 'PLAN_TARGET_KIND_UNKNOWN',
    input: baseInput({ target: 'postgres' }),
  },
  {
    name: 'baseUrl 走明文非回环 → block / FHIR_BASE_URL_INVALID',
    expectDecision: 'block',
    expectReason: 'FHIR_BASE_URL_INVALID',
    input: baseInput({ fhir: { baseUrl: 'http://fhir.example.org/r4', tokenPresent: true } }),
  },
  {
    name: '证据 25h 前 → block / EVIDENCE_STALE',
    expectDecision: 'block',
    expectReason: 'EVIDENCE_STALE',
    input: baseInput({ evidence: { ...baseInput().evidence, evidenceAt: STALE_AT } }),
  },
  {
    name: '令牌缺失 → block / FHIR_TOKEN_MISSING',
    expectDecision: 'block',
    expectReason: 'FHIR_TOKEN_MISSING',
    input: baseInput({ fhir: { baseUrl: 'https://fhir.example.org/r4', tokenPresent: false } }),
  },
];

interface Row {
  readonly name: string;
  readonly expected: string;
  readonly actual: string;
  readonly ok: boolean;
}

/** 纯函数性：同输入两次调用逐字相等（JSON 序列化比对，不含函数/时钟） */
function stableTwice(input: SwitchPlanInput): boolean {
  const a = JSON.stringify(planHealthProfileSwitch(input));
  const b = JSON.stringify(planHealthProfileSwitch(input));
  return a === b;
}

export function runSwitchPlanCheck(): { ok: boolean; problems: string[]; rows: Row[] } {
  const problems: string[] = [];
  const rows: Row[] = [];

  // 1) runbook 六项对齐
  const runbook = readFileSync(join(REPO_ROOT, RUNBOOK_PATH), 'utf8');
  const numbered = parseNumberedItems(runbook, RUNBOOK_SECTION);
  if (numbered.length !== SWITCH_PLAN_ITEM_IDS.length) {
    problems.push(`runbook 六项数量不符：实际 ${numbered.length} 项，代码 ${SWITCH_PLAN_ITEM_IDS.length} 项`);
  }
  if (SWITCH_CHECKLIST_ITEMS.length !== SWITCH_PLAN_ITEM_IDS.length) {
    problems.push(`runbook 策略常量与决策层条目数不一致：${SWITCH_CHECKLIST_ITEMS.length} vs ${SWITCH_PLAN_ITEM_IDS.length}`);
  }
  SWITCH_PLAN_ITEM_IDS.forEach((id, index) => {
    const text = numbered[index] ?? '';
    const keyword = ITEM_KEYWORDS[id];
    if (!text.includes(keyword)) {
      problems.push(`第 ${index + 1} 项（${id}）在 runbook 未匹配关键词「${keyword}」，实际：${text.slice(0, 40)}`);
    }
  });

  // 2) 场景表
  for (const scenario of SCENARIOS) {
    const plan = planHealthProfileSwitch(scenario.input);
    const actual = `${plan.decision}${plan.blockingReason === null ? '' : ` / ${plan.blockingReason}`}`;
    const expected = `${scenario.expectDecision}${scenario.expectReason === null ? '' : ` / ${scenario.expectReason}`}`;
    const ok = plan.decision === scenario.expectDecision && plan.blockingReason === scenario.expectReason;
    rows.push({ name: scenario.name, expected, actual, ok });
    if (!ok) problems.push(`场景「${scenario.name}」期望 ${expected}，实际 ${actual}`);
    if (plan.networkUsed !== false) problems.push(`场景「${scenario.name}」networkUsed 必须恒为 false`);
    if (!stableTwice(scenario.input)) problems.push(`场景「${scenario.name}」两次调用结果不一致（非纯函数）`);
  }

  // 3) 六项齐备时 allItemsOk 必须为 true（防止「少一项也 allow」）
  const allowPlan = planHealthProfileSwitch(baseInput());
  if (!allowPlan.allItemsOk || allowPlan.items.length !== SWITCH_PLAN_ITEM_IDS.length) {
    problems.push(`allow 场景下 six-item 断言失败：allItemsOk=${allowPlan.allItemsOk} items=${allowPlan.items.length}`);
  }

  // 4) 分流映射全覆盖：每个阻断码都有固定 owner / SLA / 处置动作；非阻断码空动作
  for (const code of SWITCH_PLAN_REASON_CODES) {
    const assignment = dispatchAssignmentFor(code);
    const nonBlocking = code === 'PLAN_ALLOW' || code === 'PLAN_NOOP';
    if (nonBlocking) {
      if (assignment.action !== '') problems.push(`非阻断码 ${code} 不应有处置动作`);
      continue;
    }
    if (!SWITCH_DISPATCH_OWNERS.includes(assignment.owner)) {
      problems.push(`分流码 ${code} 的 owner 未登记：${assignment.owner}`);
    }
    if (!SWITCH_DISPATCH_SLAS.includes(assignment.sla)) {
      problems.push(`分流码 ${code} 的 SLA 未登记：${assignment.sla}`);
    }
    if (assignment.action.trim() === '') problems.push(`分流码 ${code} 缺处置动作`);
  }

  return { ok: problems.length === 0, problems, rows };
}

if (import.meta.main) {
  const checkMode = process.argv.includes('--check');
  const { ok, problems, rows } = runSwitchPlanCheck();

  console.log('| # | 场景 | 期望 | 实际 | 结论 |');
  console.log('|---|---|---|---|---|');
  rows.forEach((row, index) => {
    console.log(`| ${index + 1} | ${row.name} | ${row.expected} | ${row.actual} | ${row.ok ? 'PASS' : 'FAIL'} |`);
  });

  if (!ok) {
    for (const problem of problems) console.log(`[switch-plan] FAIL ${problem}`);
    console.log('[switch-plan] FAIL 决策层与 runbook/场景表不一致');
    if (checkMode) process.exit(1);
  } else {
    console.log(`[switch-plan] PASS 6 项与 runbook 对齐；场景 ${rows.length} 个全部符合；networkUsed=false`);
  }
}
