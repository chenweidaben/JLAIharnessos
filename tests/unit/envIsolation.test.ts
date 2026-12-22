/**
 * S49-C1（r68）单测：环境隔离的**纯判定**与看门狗判定（不连 PG、不开任何连接）
 *
 * 本文件对应验证守序的第 ① 步：只喂表格化输入，证明「判定规则」本身是对的。
 * 任何需要连库的验证（max_seq 前后比对）都在第 ②/③ 步由编排器实跑，不在这里做。
 *
 * 覆盖四层：
 *  1. `parseDatabaseUrl` / `classifyDatabaseTarget`：串 → 归类（黑名单优先、只认 loopback）；
 *  2. `decideEnvIsolation`：8 个判定码逐分支（含「原始串命中但已清洗 = 允许」这个关键语义）；
 *  3. `sanitizeChildEnv`：置空 URL、摘 PG*、测试类步骤钉 memory、打清洗标记；
 *  4. `envIsolationGuard.evaluateIsolation` + `runGuard`（源码锚点）与
 *     `auditWatchdog` 的前后比对判定 + `gateAll.executePlanSteps` 的「看门狗命中即停」。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { afterEach, describe, expect, it } from 'bun:test';

import {
  AUDIT_WATCH_SCHEMA,
  evaluateStepWatch,
  readMaxSeq,
  resolveWatchConfig,
  redactDsn,
  AUDIT_WATCH_CODES,
} from '../../scripts/ci/auditWatchdog';
import { GATE_PIPELINE_STEPS, pipelineStepCounts } from '../../scripts/ci/ciWorkflowPolicy';
import {
  ALLOWED_TEST_DATABASES,
  ENV_ISOLATION_CODES,
  ENV_SANITIZED_MARKER,
  HOSPITAL_DATABASES,
  PG_FALLBACK_KEYS,
  TEST_BEARING_STEP_IDS,
  classifyDatabaseTarget,
  decideEnvIsolation,
  isolationInputFromEnv,
  parseDatabaseUrl,
  sanitizeChildEnv,
  type IsolationInput,
} from '../../scripts/ci/envIsolation';
import {
  AUDIT_WATCHDOG_RECORD_ID,
  executePlanSteps,
  type StepWatchOutcome,
} from '../../scripts/ci/gateAll';
import { buildGatePlan, type GateContext } from '../../scripts/ci/gatePlan';
import { computeOverall } from '../../scripts/ci/gateSummary';
import {
  GUARD_CHECK_CODES,
  POOL_FAIL_CLOSED_ANCHORS,
  UNIT_RUNNER_SANITIZE_ANCHORS,
  evaluateIsolation,
  runGuard,
} from '../../scripts/ci/envIsolationGuard';
import {
  DATABASE_URL_ALLOW_FALLBACK,
  _resetDbForTest,
  closeDb,
  closeDbForTest,
  getDb,
  isFailClosedContext,
} from '../../src/db/pool';

const HOSPITAL_URL = 'postgres://postgres@127.0.0.1:5433/jlmedaios';
const TEST_URL = 'postgres://postgres@127.0.0.1:5433/jl_s10_it';

function input(partial: Partial<IsolationInput>): IsolationInput {
  return {
    rawDatabaseUrl: null,
    effectiveDatabaseUrl: null,
    sanitizerApplied: false,
    fallbackKeysPresent: false,
    ...partial,
  };
}

describe('① 串解析与归类（黑名单优先，只认 loopback）', () => {
  it('解析出 host/port/database，且**不保留口令**', () => {
    const parsed = parseDatabaseUrl('postgres://alice:s3cret@127.0.0.1:5433/jl_s10_it?sslmode=disable');
    expect(parsed).toEqual({ host: '127.0.0.1', port: '5433', database: 'jl_s10_it' });
    expect(parsed && Object.keys(parsed)).not.toContain('password');
    expect(JSON.stringify(parsed)).not.toContain('s3cret');
  });

  it('无端口 / postgresql 前缀 / 库名 URL 编码都能解析；空串与畸形串返回 null', () => {
    expect(parseDatabaseUrl('postgresql://u@localhost/jl_test')?.database).toBe('jl_test');
    expect(parseDatabaseUrl('postgres://u@localhost/jl_test')?.port).toBeNull();
    expect(parseDatabaseUrl('postgres://u@localhost/a%20b')?.database).toBe('a b');
    expect(parseDatabaseUrl('')).toBeNull();
    expect(parseDatabaseUrl(undefined)).toBeNull();
    expect(parseDatabaseUrl('mysql://u@127.0.0.1/x')).toBeNull();
    expect(parseDatabaseUrl('postgres://127.0.0.1:5433/jlmedaios')).toBeNull(); // 缺 user@
  });

  it('归类表：黑名单优先于主机判定，非回环一律红', () => {
    expect(classifyDatabaseTarget('')).toMatchObject({ kind: 'absent' });
    expect(classifyDatabaseTarget(undefined)).toMatchObject({ kind: 'absent' });
    expect(classifyDatabaseTarget(HOSPITAL_URL)).toMatchObject({ kind: 'hospital', database: 'jlmedaios' });
    // 主库即使挂在远端也应判 hospital（这里刻意用非回环主机）
    expect(classifyDatabaseTarget('postgres://postgres@10.0.0.9:5432/jlmedaios')).toMatchObject({
      kind: 'hospital',
    });
    expect(classifyDatabaseTarget(TEST_URL)).toMatchObject({ kind: 'allowed-test' });
    expect(classifyDatabaseTarget('postgres://postgres@10.0.0.9:5432/jl_s10_it')).toMatchObject({
      kind: 'non-loopback',
    });
    expect(classifyDatabaseTarget('postgres://postgres@127.0.0.1:5433/whatever')).toMatchObject({
      kind: 'unknown-database',
    });
    expect(classifyDatabaseTarget('postgres://postgres@127.0.0.1:5433/')).toMatchObject({
      kind: 'unparseable',
    });
    for (const host of ['localhost', '[::1]']) {
      expect(classifyDatabaseTarget(`postgres://u@${host}:5432/jl_test`)).toMatchObject({ kind: 'allowed-test' });
    }
    // 未加方括号的裸 IPv6 串有歧义（`::1:5432` 无法与端口切分）——按不可解析处理，判红而不是猜
    expect(classifyDatabaseTarget('postgres://u@::1:5432/jl_test').kind).toBe('unparseable');
  });
});

describe('② 判定（8 个判定码逐分支）', () => {
  it('判定码全集登记齐全', () => {
    expect(new Set(ENV_ISOLATION_CODES).size).toBe(ENV_ISOLATION_CODES.length);
    expect(ENV_ISOLATION_CODES.length).toBe(8);
    expect(GUARD_CHECK_CODES.length).toBe(13);
  });

  it('生效串缺失 → ENV_URL_ABSENT（正常态：测试走内存）', () => {
    const verdict = decideEnvIsolation(input({}));
    expect(verdict.ok).toBe(true);
    expect(verdict.code).toBe('ENV_URL_ABSENT');
  });

  it('关键语义：原始 .env 命中主库但编排器已清洗 → 允许（本机 gate:all 靠这条才跑得绿）', () => {
    const verdict = decideEnvIsolation(input({ rawDatabaseUrl: HOSPITAL_URL, sanitizerApplied: true }));
    expect(verdict.ok).toBe(true);
    expect(verdict.message).toContain('已清洗');
  });

  it('关键语义反证：未清洗且原始串命中主库 → ENV_RAW_HOSPITAL_UNSANITIZED（裸跑/CI secrets 的拦截点）', () => {
    const verdict = decideEnvIsolation(input({ rawDatabaseUrl: HOSPITAL_URL, sanitizerApplied: false }));
    expect(verdict.ok).toBe(false);
    expect(verdict.code).toBe('ENV_RAW_HOSPITAL_UNSANITIZED');
  });

  it('生效串直接命中主库 → ENV_URL_HOSPITAL_DATABASE（清洗标记救不了）', () => {
    const verdict = decideEnvIsolation(
      input({ effectiveDatabaseUrl: HOSPITAL_URL, rawDatabaseUrl: HOSPITAL_URL, sanitizerApplied: true }),
    );
    expect(verdict.ok).toBe(false);
    expect(verdict.code).toBe('ENV_URL_HOSPITAL_DATABASE');
  });

  it('非回环 / 未知库 / 不可解析 / PG 回退键残留 四类一律红', () => {
    expect(decideEnvIsolation(input({ effectiveDatabaseUrl: 'postgres://u@10.0.0.9:5432/jl_s10_it' })).code).toBe(
      'ENV_URL_NON_LOOPBACK_HOST',
    );
    expect(decideEnvIsolation(input({ effectiveDatabaseUrl: 'postgres://u@127.0.0.1:5433/whatever' })).code).toBe(
      'ENV_URL_UNKNOWN_DATABASE',
    );
    expect(decideEnvIsolation(input({ effectiveDatabaseUrl: 'not-a-dsn' })).code).toBe('ENV_URL_UNPARSEABLE');
    expect(decideEnvIsolation(input({ fallbackKeysPresent: true })).code).toBe('ENV_PG_FALLBACK_KEYS_PRESENT');
  });

  it('白名单测试库 → ENV_OK', () => {
    const verdict = decideEnvIsolation(input({ effectiveDatabaseUrl: TEST_URL }));
    expect(verdict.ok).toBe(true);
    expect(verdict.code).toBe('ENV_OK');
    for (const db of ALLOWED_TEST_DATABASES) {
      expect(classifyDatabaseTarget(`postgres://u@127.0.0.1:5433/${db}`).kind).toBe('allowed-test');
    }
    expect(HOSPITAL_DATABASES).toEqual(['jlmedaios']);
  });

  it('isolationInputFromEnv：从 env 取出四项输入（标记/回退键都要认）', () => {
    const derived = isolationInputFromEnv(
      { [ENV_SANITIZED_MARKER]: '1', DATABASE_URL: '', PGHOST: 'h' },
      { DATABASE_URL: HOSPITAL_URL },
    );
    expect(derived.sanitizerApplied).toBe(true);
    expect(derived.fallbackKeysPresent).toBe(true);
    expect(derived.rawDatabaseUrl).toBe(HOSPITAL_URL);
    expect(derived.effectiveDatabaseUrl).toBe('');
  });
});

describe('③ 子进程清洗（少摘一个键就等于没隔离）', () => {
  const parentEnv = {
    PATH: 'C:/bin',
    DATABASE_URL: HOSPITAL_URL,
    PGHOST: '127.0.0.1',
    PGPORT: '5433',
    PGDATABASE: 'jlmedaios',
    PGUSER: 'postgres',
    PGPASSWORD: 'postgres',
    KEEP_ME: 'yes',
  };

  it('置空 URL、摘掉全部 PG 回退键、保留无关变量、打清洗标记', () => {
    const child = sanitizeChildEnv('gate-1', parentEnv);
    expect(child.DATABASE_URL).toBe('');
    for (const key of PG_FALLBACK_KEYS) expect(child[key]).toBeUndefined();
    expect(child.KEEP_ME).toBe('yes');
    expect(child.PATH).toBe('C:/bin');
    expect(child[ENV_SANITIZED_MARKER]).toBe('1');
  });

  it('测试类步骤额外钉 AUDIT_STORE=memory + DEMO_MODE=1；非测试步骤不加（不替它决定审计后端）', () => {
    for (const stepId of TEST_BEARING_STEP_IDS) {
      const child = sanitizeChildEnv(stepId, parentEnv);
      expect(child.AUDIT_STORE).toBe('memory');
      expect(child.DEMO_MODE).toBe('1');
    }
    const gateChild = sanitizeChildEnv('gate-7', parentEnv);
    expect(gateChild.AUDIT_STORE).toBeUndefined();
    expect(gateChild.DEMO_MODE).toBeUndefined();
  });

  it('allowDatabaseUrl 是唯一豁免口：显式打开才保留父进程串（默认永不继承）', () => {
    expect(sanitizeChildEnv('gate-3', parentEnv).DATABASE_URL).toBe('');
    expect(sanitizeChildEnv('gate-3', parentEnv, { allowDatabaseUrl: true }).DATABASE_URL).toBe(HOSPITAL_URL);
  });

  it('注册表每一条步骤清洗后都不残留 DB 地址与 PG 回退键（将来新加步骤也自动受检）', () => {
    // 计划步数由注册表单一来源派生（pipelineStepCounts().planned），不手抄魔数
    expect(GATE_PIPELINE_STEPS.length).toBe(pipelineStepCounts().planned);
    for (const rule of GATE_PIPELINE_STEPS) {
      const child = sanitizeChildEnv(rule.id, parentEnv);
      expect(child.DATABASE_URL, `${rule.id} 泄漏了 DATABASE_URL`).toBe('');
      for (const key of PG_FALLBACK_KEYS) {
        expect(child[key], `${rule.id} 泄漏了 ${key}`).toBeUndefined();
      }
    }
  });
});

describe('④ 前置断言步（guard 五项检查）与源码棘轮', () => {
  it('编排器内（已清洗）→ G1/G5/G2/G3/G4 全绿', () => {
    const checks = evaluateIsolation(
      { [ENV_SANITIZED_MARKER]: '1', DATABASE_URL: '' },
      { DATABASE_URL: HOSPITAL_URL },
    );
    expect(checks.map((check) => check.id)).toEqual(['G1', 'G5', 'G2']);
    for (const check of checks) expect(check.ok, `${check.id} ${check.detail}`).toBe(true);
  });

  it('反证：裸跑且串指向主库 → G1 红（这就是「手工把 DATABASE_URL 指回主库」必须 exit≠0 的判定）', () => {
    const checks = evaluateIsolation({ DATABASE_URL: HOSPITAL_URL });
    const g1 = checks.find((check) => check.id === 'G1');
    expect(g1?.ok).toBe(false);
    // 裸跑时生效串即原始串，两个判定码都可接受；但**必须**是红，且不得是「已清洗放行」
    expect(['ENV_URL_HOSPITAL_DATABASE', 'ENV_RAW_HOSPITAL_UNSANITIZED']).toContain(g1?.code as string);
  });

  it('反证：清洗标记与 URL 自相矛盾 → G5 红；残留 PG* → G1 红', () => {
    const contradiction = evaluateIsolation({ [ENV_SANITIZED_MARKER]: '1', DATABASE_URL: HOSPITAL_URL });
    expect(contradiction.find((check) => check.id === 'G5')?.code).toBe('GUARD_MARKER_CONTRADICTION');
    const fallback = evaluateIsolation({ [ENV_SANITIZED_MARKER]: '1', DATABASE_URL: '', PGDATABASE: 'jlmedaios' });
    expect(fallback.find((check) => check.id === 'G1')?.ok).toBe(false);
    expect(fallback.find((check) => check.id === 'G1')?.code).toBe('ENV_PG_FALLBACK_KEYS_PRESENT');
  });

  it('在本仓实跑：guard 五项全 PASS（含 pool.ts 与 run-unit-tests.mjs 的源码锚点）', () => {
    const report = runGuard({ [ENV_SANITIZED_MARKER]: '1', DATABASE_URL: '' }, { DATABASE_URL: HOSPITAL_URL });
    expect(report.checks.map((check) => check.id)).toEqual(['G1', 'G5', 'G2', 'G3', 'G4']);
    for (const check of report.checks) expect(check.ok, `${check.id}：${check.detail}`).toBe(true);
    expect(report.ok).toBe(true);
    // stepCount 即注册表计划步数，由 pipelineStepCounts().planned 派生，不手抄魔数
    expect(report.facts.stepCount).toBe(pipelineStepCounts().planned);
    // 锚点常量本身不得被清空（清空等于把棘轮悄悄拆掉）
    expect(POOL_FAIL_CLOSED_ANCHORS.length).toBe(3);
    expect(UNIT_RUNNER_SANITIZE_ANCHORS.length).toBe(3);
  });
});

describe('⑤ 池侧 fail-closed（缺 url 不许猜任何库名）', () => {
  const saved = {
    databaseUrl: process.env.DATABASE_URL,
    nodeEnv: process.env.NODE_ENV,
    allowFallback: process.env[DATABASE_URL_ALLOW_FALLBACK],
    sanitized: process.env[ENV_SANITIZED_MARKER],
    demo: process.env.DEMO_MODE,
    auditStore: process.env.AUDIT_STORE,
    bunTest: process.env.BUN_TEST,
  };

  afterEach(() => {
    const restore = (key: string, value: string | undefined): void => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    };
    restore('DATABASE_URL', saved.databaseUrl);
    restore('NODE_ENV', saved.nodeEnv);
    restore(DATABASE_URL_ALLOW_FALLBACK, saved.allowFallback);
    restore(ENV_SANITIZED_MARKER, saved.sanitized);
    restore('DEMO_MODE', saved.demo);
    restore('AUDIT_STORE', saved.auditStore);
    restore('BUN_TEST', saved.bunTest);
    _resetDbForTest();
  });

  it('isFailClosedContext 判定表：隔离语境一律 true，普通本地 false', () => {
    expect(isFailClosedContext({ [ENV_SANITIZED_MARKER]: '1' })).toBe(true);
    expect(isFailClosedContext({ NODE_ENV: 'test' })).toBe(true);
    expect(isFailClosedContext({ BUN_TEST: '1' })).toBe(true);
    expect(isFailClosedContext({ AUDIT_STORE: 'memory' })).toBe(true);
    expect(isFailClosedContext({ DEMO_MODE: '1' })).toBe(true);
    expect(isFailClosedContext({ CI: 'true' })).toBe(true);
    expect(isFailClosedContext({ GITHUB_ACTIONS: 'true' })).toBe(true);
    expect(isFailClosedContext({ NODE_ENV: 'development' })).toBe(false);
    expect(isFailClosedContext({})).toBe(false);
  });

  it('反证：隔离语境缺 DATABASE_URL → 句柄可用但任何一次查询/事务调用都抛 fail-closed，绝不回退 jlmedaios', () => {
    delete process.env.DATABASE_URL;
    process.env[ENV_SANITIZED_MARKER] = '1';
    _resetDbForTest();
    const sql = getDb();
    // 建句柄本身无副作用（否则十余个模块顶层的 `const db = getDb()` 会在 import 阶段炸掉）；
    // 真正要连库/写库时一律拒绝，并且拒绝文案里没有出现任何具体库名
    expect(() => sql`select 1`).toThrow(/\[env-isolation\] fail-closed/);
    expect(() => sql`select 1`).not.toThrow(/jlmedaios/u);
    expect(() => sql.unsafe('select 1')).toThrow(/\[env-isolation\] fail-closed/);
  });

  it('落盘脱敏：连接串的用户信息（含口令）整段抹成 ***，主机端口库名保留', () => {
    expect(redactDsn('postgres://u:secret@127.0.0.1:5433/db')).toBe('postgres://***@127.0.0.1:5433/db');
    expect(redactDsn('postgres://u@127.0.0.1:5433/db')).toBe('postgres://***@127.0.0.1:5433/db');
    expect(redactDsn(null)).toBeNull();
  });

  it('拒绝型客户端：closeDbForTest/closeDb 不会因 end() 而抛错（无物理连接可关）', async () => {
    delete process.env.DATABASE_URL;
    process.env[ENV_SANITIZED_MARKER] = '1';
    _resetDbForTest();
    getDb();
    await expect(closeDbForTest()).resolves.toBeUndefined();
    getDb();
    await expect(closeDb()).resolves.toBeUndefined();
    _resetDbForTest();
  });

  it('反证：非隔离语境但未显式开闸 → 同样抛错（不再有任何「猜一个库名」的默认值）', () => {
    delete process.env.DATABASE_URL;
    delete process.env[ENV_SANITIZED_MARKER];
    process.env.NODE_ENV = 'development';
    delete process.env.AUDIT_STORE;
    delete process.env.DEMO_MODE;
    delete process.env[DATABASE_URL_ALLOW_FALLBACK];
    _resetDbForTest();
    try {
      // 该抛错发生在建池之前，不会发起任何网络连接
      getDb();
      throw new Error('不应到达：缺 DATABASE_URL 且未开闸时必须抛错');
    } catch (err) {
      expect(String(err)).toContain('缺少 DATABASE_URL');
      expect(String(err)).toContain(DATABASE_URL_ALLOW_FALLBACK);
    }
  });
});

describe('⑥ 审计写入看门狗（阈值/读法被改坏必须被抓）', () => {
  it('配置解析：默认开启且指向 loopback 主库；显式 off 必须给出原因（不许静默）', () => {
    const enabled = resolveWatchConfig({});
    expect(enabled.enabled).toBe(true);
    expect(enabled.dsn).toContain('127.0.0.1');
    expect(enabled.dsn).toContain('jlmedaios');
    const disabled = resolveWatchConfig({ GATE_AUDIT_WATCH: 'off' });
    expect(disabled.enabled).toBe(false);
    expect(disabled.reason.length).toBeGreaterThan(0);
  });

  it('前后比对判定表：相等=OK、增加=命中且区间正确、回退/读不到=UNAVAILABLE', () => {
    expect(evaluateStepWatch(3703, 3703)).toMatchObject({ hit: false, code: 'WATCH_OK', range: null });
    const hit = evaluateStepWatch(3703, 3705);
    expect(hit.hit).toBe(true);
    expect(hit.code).toBe('WATCH_INCREMENT');
    expect(hit.range).toBe('3704..3705');
    expect(evaluateStepWatch(3705, 3703)).toMatchObject({ hit: false, code: 'WATCH_UNAVAILABLE' });
    expect(evaluateStepWatch(null, 3703)).toMatchObject({ hit: false, code: 'WATCH_UNAVAILABLE' });
    expect(evaluateStepWatch(3703, null)).toMatchObject({ hit: false, code: 'WATCH_UNAVAILABLE' });
    expect(new Set(AUDIT_WATCH_CODES).size).toBe(AUDIT_WATCH_CODES.length);
    expect(AUDIT_WATCH_CODES.length).toBe(4);
  });

  it('判定码是白名单：任何新码必须登记（改坏阈值/读法时不会静默通过）', () => {
    expect(AUDIT_WATCH_CODES).toEqual(['WATCH_OK', 'WATCH_INCREMENT', 'WATCH_DISABLED', 'WATCH_UNAVAILABLE']);
  });

  it('关闭时不 spawn psql，如实返回 WATCH_DISABLED 且读数为 null（不拿 0 冒充）', () => {
    const reading = readMaxSeq(resolveWatchConfig({ GATE_AUDIT_WATCH: 'off' }));
    expect(reading.ok).toBe(false);
    expect(reading.value).toBeNull();
    expect(reading.code).toBe('WATCH_DISABLED');
  });

  it('编排器接线反证：看门狗命中 → 追加 audit-watchdog 红记录、整体非绿、后续步骤立即跳过', () => {
    const ctx: GateContext = {
      head: '0'.repeat(40),
      branch: 'consult-agent-m86',
      rangeBase: 'a'.repeat(40),
      dirty: false,
    };
    // 用完整计划：第一步就命中，剩余步骤必须全部因看门狗立即停止（哪怕 --keep-going=true）
    const plan = buildGatePlan({ context: ctx });
    let calls = 0;
    const outcome: StepWatchOutcome = {
      hit: true,
      code: 'WATCH_INCREMENT',
      range: '3704..3705',
      before: 3703,
      after: 3705,
    };
    const logs: string[] = [];
    const records = executePlanSteps(
      plan,
      { keepGoing: true, timeoutMs: 0 },
      {
        execute: () => ({ exitCode: 0, durationMs: 1 }),
        log: (line) => logs.push(line),
        logError: (line) => logs.push(line),
        watch: () => {
          calls += 1;
          return calls === 1 ? outcome : { hit: false, code: 'WATCH_OK', range: null, before: 3705, after: 3705 };
        },
      },
    );
    const watchdog = records.find((record) => record.id === AUDIT_WATCHDOG_RECORD_ID);
    expect(watchdog).toBeDefined();
    expect(watchdog?.status).toBe('fail');
    expect(watchdog?.exitCode).toBe(1);
    expect(watchdog?.name).toContain('3704..3705');
    // 命中后不应再探测：watch 只被调用 1 次
    expect(calls).toBe(1);
    // 后续可执行步骤全部被 fail-fast 跳过（不是「继续跑完再报」）
    const failFastSkipped = records.filter((record) => record.status === 'skipped' && record.blockedReason?.includes('fail-fast'));
    expect(failFastSkipped.length).toBeGreaterThan(0);
    expect(computeOverall(records).ok).toBe(false);
    expect(logs.join('\n')).toContain('看门狗命中');
    expect(AUDIT_WATCH_SCHEMA).toBe('audit-watch/v1');
  });

  it('反证：看门狗读不到数（UNAVAILABLE）→ 不判红但必须显式记一行，绝不静默当零写', () => {
    const ctx: GateContext = {
      head: '0'.repeat(40),
      branch: 'consult-agent-m86',
      rangeBase: 'a'.repeat(40),
      dirty: false,
    };
    const plan = buildGatePlan({ context: ctx, only: ['gate-14', 'report-sync'] });
    const logs: string[] = [];
    const records = executePlanSteps(
      plan,
      { keepGoing: false, timeoutMs: 0 },
      {
        execute: () => ({ exitCode: 0, durationMs: 1 }),
        log: (line) => logs.push(line),
        logError: (line) => logs.push(line),
        watch: () => ({ hit: false, code: 'WATCH_UNAVAILABLE', range: null, before: null, after: null, detail: 'psql 不可用' }),
      },
    );
    expect(records.some((record) => record.id === AUDIT_WATCHDOG_RECORD_ID)).toBe(false);
    expect(logs.join('\n')).toContain('看门狗不可用');
    expect(logs.join('\n')).toContain('本轮无运行态零写证据');
  });
});
