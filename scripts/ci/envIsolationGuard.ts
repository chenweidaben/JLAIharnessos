/**
 * `env-isolation-guard` —— 环境隔离前置断言步（S49-C1 / r68，第 14 条 CI 前置门禁）
 *
 * 一句话职责：**在跑任何单测之前**，把「生效的 DATABASE_URL 有没有指向院内主库」这件事判死。
 * 命中即 `exit=1`（整条流水线 fail-fast，不是 warn、不是 blocked），绝不"先跑起来再说"。
 *
 * 五项检查（每项都可单独反证）：
 *  1. **生效串判定**：`decideEnvIsolation()` —— 命中主库 / 非回环 / 未知库 / PG 回退键 → 红；
 *     原始 `.env` 命中主库但编排器已清洗（`GATE_ENV_SANITIZED=1`）→ 绿，并把该事实作为信息行打印。
 *  2. **全量步骤覆盖**：注册表每一条步骤经 `sanitizeChildEnv()` 处理后都不得残留
 *     `DATABASE_URL` 或 `PG*` 回退键 —— 防「将来有人新加一步、又把 URL 传下去」。
 *  3. **池侧 fail-closed 接线**：`src/db/pool.ts` 必须含隔离语境的 fail-closed 分支
 *     （缺 URL 抛错、而不是回退到某个具体库名）。
 *  4. **单测执行器侧清洗接线**：`scripts/ci/run-unit-tests.mjs` 必须自己清洗（不依赖进程继承）。
 *  5. **标记一致性**：`GATE_ENV_SANITIZED=1` 却说 URL 非空 → 自相矛盾，红。
 *
 * 用法：
 *   bun run scripts/ci/envIsolationGuard.ts             # 正常判定（exit 0/1）
 *   bun run scripts/ci/envIsolationGuard.ts --json      # 机器可读（供编排器/简报引用）
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { GATE_PIPELINE_STEPS } from './ciWorkflowPolicy';
import {
  decideEnvIsolation,
  ENV_SANITIZED_MARKER,
  PG_FALLBACK_KEYS,
  sanitizeChildEnv,
} from './envIsolation';

const REPO_ROOT = resolve(process.cwd());

/** 源码棘轮锚点：这些字面一旦被删掉/改写，说明接线被拆了（不依赖"我记得改过"） */
export const POOL_FAIL_CLOSED_ANCHORS: readonly string[] = [
  '[env-isolation] fail-closed',
  'DATABASE_URL_ALLOW_FALLBACK',
  '隔离语境',
];

export const UNIT_RUNNER_SANITIZE_ANCHORS: readonly string[] = [
  '[env-isolation] 显式清洗',
  'GATE_ENV_SANITIZED',
  'AUDIT_STORE',
];

export interface GuardCheck {
  id: string;
  name: string;
  ok: boolean;
  code: string;
  detail: string;
}

export interface GuardReport {
  ok: boolean;
  checks: GuardCheck[];
  /** 供简报引用的关键事实（不含口令，本仓 DSN 均无口令） */
  facts: {
    effectiveDatabaseUrl: string;
    rawTargetKind: string;
    sanitizerApplied: boolean;
    stepCount: number;
    hospitalDatabases: string[];
  };
}

function readOrNull(path: string): string | null {
  const abs = join(REPO_ROOT, path);
  return existsSync(abs) ? readFileSync(abs, 'utf8') : null;
}

function checkAnchorFile(path: string, anchors: readonly string[], id: string, name: string): GuardCheck {
  const text = readOrNull(path);
  if (text === null) {
    return { id, name, ok: false, code: 'GUARD_SOURCE_MISSING', detail: `${path} 不存在（接线无法自证）` };
  }
  const missing = anchors.filter((anchor) => !text.includes(anchor));
  return {
    id,
    name,
    ok: missing.length === 0,
    code: missing.length === 0 ? 'GUARD_OK' : 'GUARD_SOURCE_ANCHOR_MISSING',
    detail: missing.length === 0 ? `${path} 含 ${anchors.length} 个锚点` : `${path} 缺锚点：${missing.join('、')}`,
  };
}

/** 纯判定（不读盘、不开连接）：给单测直接喂 env 组合 */
export function evaluateIsolation(env: Readonly<Record<string, string | undefined>>, rawEnv?: Readonly<Record<string, string | undefined>>): GuardCheck[] {
  const verdict = decideEnvIsolation({
    rawDatabaseUrl: (rawEnv ?? env).DATABASE_URL ?? null,
    effectiveDatabaseUrl: env.DATABASE_URL ?? null,
    sanitizerApplied: env[ENV_SANITIZED_MARKER] === '1',
    fallbackKeysPresent: PG_FALLBACK_KEYS.some((key) => typeof env[key] === 'string'),
  });

  const checks: GuardCheck[] = [
    {
      id: 'G1',
      name: '生效 DATABASE_URL 判定',
      ok: verdict.ok,
      code: verdict.code,
      detail: verdict.message,
    },
  ];

  const inconsistent = env[ENV_SANITIZED_MARKER] === '1' && typeof env.DATABASE_URL === 'string' && env.DATABASE_URL.length > 0;
  checks.push({
    id: 'G5',
    name: '清洗标记一致性',
    ok: !inconsistent,
    code: inconsistent ? 'GUARD_MARKER_CONTRADICTION' : 'GUARD_OK',
    detail: inconsistent
      ? `${ENV_SANITIZED_MARKER}=1 但 DATABASE_URL 非空（清洗与标记自相矛盾）`
      : `${ENV_SANITIZED_MARKER} 与 DATABASE_URL 一致`,
  });

  // G2：注册表全覆盖 —— 未来新加一步若把 URL 传下去，这里立刻红
  const leaks: string[] = [];
  for (const rule of GATE_PIPELINE_STEPS) {
    const childEnv = sanitizeChildEnv(rule.id, env);
    if (typeof childEnv.DATABASE_URL === 'string' && childEnv.DATABASE_URL.length > 0) leaks.push(`${rule.id}:DATABASE_URL`);
    for (const key of PG_FALLBACK_KEYS) {
      if (typeof childEnv[key] === 'string') leaks.push(`${rule.id}:${key}`);
    }
  }
  checks.push({
    id: 'G2',
    name: '注册表全量步骤清洗覆盖',
    ok: leaks.length === 0,
    code: leaks.length === 0 ? 'GUARD_OK' : 'GUARD_STEP_ENV_LEAK',
    detail: leaks.length === 0 ? `${GATE_PIPELINE_STEPS.length} 个步骤清洗后均无 DB 地址与 PG 回退键` : `残留：${leaks.slice(0, 8).join('、')}`,
  });

  return checks;
}

export function runGuard(env: Readonly<Record<string, string | undefined>> = process.env, rawEnv?: Readonly<Record<string, string | undefined>>): GuardReport {
  const checks = evaluateIsolation(env, rawEnv);
  checks.push(checkAnchorFile('src/db/pool.ts', POOL_FAIL_CLOSED_ANCHORS, 'G3', '池侧 fail-closed 接线'));
  checks.push(checkAnchorFile('scripts/ci/run-unit-tests.mjs', UNIT_RUNNER_SANITIZE_ANCHORS, 'G4', '单测执行器侧显式清洗接线'));

  const verdict = decideEnvIsolation({
    rawDatabaseUrl: (rawEnv ?? env).DATABASE_URL ?? null,
    effectiveDatabaseUrl: env.DATABASE_URL ?? null,
    sanitizerApplied: env[ENV_SANITIZED_MARKER] === '1',
    fallbackKeysPresent: PG_FALLBACK_KEYS.some((key) => typeof env[key] === 'string'),
  });

  return {
    ok: checks.every((check) => check.ok),
    checks,
    facts: {
      effectiveDatabaseUrl: env.DATABASE_URL ?? '(unset)',
      rawTargetKind: verdict.raw.kind,
      sanitizerApplied: env[ENV_SANITIZED_MARKER] === '1',
      stepCount: GATE_PIPELINE_STEPS.length,
      hospitalDatabases: [...['jlmedaios']],
    },
  };
}

function main(): void {
  const wantJson = process.argv.includes('--json');
  const report = runGuard();

  if (wantJson) {
    console.log(JSON.stringify(report, null, 2));
    process.exit(report.ok ? 0 : 1);
    return;
  }

  console.log('[env-isolation-guard] 生效 DATABASE_URL 的隔离判定（跑任何单测之前）');
  console.log('[env-isolation-guard] 步骤数=' + report.facts.stepCount + '｜原始串归类=' + report.facts.rawTargetKind + '｜编排器已清洗=' + report.facts.sanitizerApplied);
  for (const check of report.checks) {
    console.log(`  ${check.ok ? 'PASS' : 'FAIL'} ${check.id} ${check.name}｜${check.code}｜${check.detail}`);
  }
  const failed = report.checks.filter((check) => !check.ok);
  if (failed.length > 0) {
    console.error(
      `[env-isolation-guard] FAIL：${failed.length} 项未通过（${failed
        .map((check) => `${check.id}:${check.code}` as string)
        .join('、')}）—— 整条门禁流水线必须在此中止，不得继续跑单测`,
    );
    process.exit(1);
  }
  console.log('[env-isolation-guard] PASS：生效 DATABASE_URL 未指向院内主库，且清洗/池侧/执行器三处接线在位');
  process.exit(0);
}

if (import.meta.main) {
  main();
}

/** 供单测复用：判定码全集（新增码必须登记，防止"只加分支不登记"） */
export const GUARD_CHECK_CODES = [
  'GUARD_OK',
  'GUARD_MARKER_CONTRADICTION',
  'GUARD_STEP_ENV_LEAK',
  'GUARD_SOURCE_MISSING',
  'GUARD_SOURCE_ANCHOR_MISSING',
  'ENV_OK',
  'ENV_URL_ABSENT',
  'ENV_URL_HOSPITAL_DATABASE',
  'ENV_URL_NON_LOOPBACK_HOST',
  'ENV_URL_UNKNOWN_DATABASE',
  'ENV_URL_UNPARSEABLE',
  'ENV_PG_FALLBACK_KEYS_PRESENT',
  'ENV_RAW_HOSPITAL_UNSANITIZED',
] as const;
