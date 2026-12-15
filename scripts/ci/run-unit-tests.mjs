/**
 * scripts/ci/run-unit-tests.mjs — 后端单元测试门禁执行器（跨平台，Node 运行）
 *
 * 用法：
 *   node scripts/ci/run-unit-tests.mjs                 # 跑 tests/unit 全量
 *   node scripts/ci/run-unit-tests.mjs --root tests/unit/security
 *   node scripts/ci/run-unit-tests.mjs --chunk 150     # 每批最多 150 个文件
 *
 * 为什么需要独立执行器（取代按一级子目录分桶的 shell 循环）：
 *   1. 覆盖面：tests/unit 下 1967 个测试文件直接平铺在根目录，按「tests/unit 下的
 *      一级子目录」分桶只会遍历 28 个子目录，门禁长期只执行了约 10% 的后端单测文件。
 *   2. 防漏跑：执行器以「发现的文件数 == 实际执行的文件数」做对账，文件被静默
 *      跳过（路径过滤陷阱、bun 子串匹配误纳 web 测试）时直接判失败。
 *   3. 防假通过：bun 进程崩溃 / 入口解析失败时不会输出汇总行，旧脚本把
 *      「grep 不到 fail 行」当成 0 fail。这里要求每个批次必须给出完整汇总，
 *      且退出码为 0，否则判失败。
 *   4. 用显式文件路径调用 bun test，绕开 Bun 1.2.x 位置参数的子串匹配陷阱
 *      （`bun test tests/unit` 会把 web/tests/unit 的 DOM 测试拉进无 jsdom 环境）。
 *
 * 用 Node 而非 Bun 作为宿主：从 bun 进程内再 spawn bun 曾出现子进程状态污染
 * 造成假失败（见 scripts/gate-unit.mts 头注），Node 宿主可彻底规避。
 *
 * 退出码：0 全部通过；1 存在失败 / 漏跑 / 崩溃；2 用法或环境错误。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司。Apache-2.0。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const TEST_FILE_RE = /(\.test|_test_|\.spec|_spec_)\.[cm]?[jt]sx?$/;
const DEFAULT_CHUNK = 100;

function usage(message) {
  console.error(`[run-unit-tests] ${message}`);
  console.error('用法: node scripts/ci/run-unit-tests.mjs [--root <测试目录>] [--chunk <每批文件数>] [--dry-run]');
  process.exit(2);
}

function parseArgs(argv) {
  const opts = { root: 'tests/unit', chunk: DEFAULT_CHUNK, dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run') {
      opts.dryRun = true;
    } else if (a === '--root' || a === '--chunk') {
      const v = argv[i + 1];
      if (v === undefined) usage(`${a} 缺少参数`);
      if (a === '--root') opts.root = v;
      else {
        const n = Number(v);
        if (!Number.isInteger(n) || n < 1 || n > 400) usage('--chunk 必须是 1~400 的整数（受命令行长度上限约束）');
        opts.chunk = n;
      }
      i += 1;
    } else {
      usage(`未知参数 ${a}`);
    }
  }
  return opts;
}

/** 递归收集测试文件，返回相对仓库根、正斜杠分隔的稳定排序路径。 */
function discover(rootAbs) {
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
        walk(full);
      } else if (entry.isFile() && TEST_FILE_RE.test(entry.name)) {
        out.push(path.relative(REPO_ROOT, full).split(path.sep).join('/'));
      }
    }
  };
  walk(rootAbs);
  return out.sort();
}

function resolveBun() {
  const candidates = [
    process.env.BUN_BIN,
    path.join(process.execPath, 'bun'),
    'bun',
    path.join(os.homedir(), '.bun', 'bin', process.platform === 'win32' ? 'bun.exe' : 'bun'),
  ].filter(Boolean);
  for (const bin of candidates) {
    if (path.isAbsolute(bin)) {
      if (fs.existsSync(bin)) return bin;
    } else {
      const probe = spawnSync(bin, ['--version'], { encoding: 'utf8' });
      if (probe.status === 0) return bin;
    }
  }
  return null;
}

/**
 * [env-isolation] 显式清洗：构造一个不含任何 DB 地址的子进程环境。
 * 与 `scripts/ci/envIsolation.ts` 的 `sanitizeChildEnv()` 保持同一口径：
 *  - 置空 `DATABASE_URL`（空串而非 delete：让「忘了判空」的代码立刻拿到空串而不是父进程值）；
 *  - 摘除 `PG_FALLBACK_KEYS`（PGHOST/PGPORT/PGDATABASE/PGUSER/PGPASSWORD）；
 *  - 打 `GATE_ENV_SANITIZED=1`（编排器与 `src/db/pool.ts` 的 fail-closed 判定都认这个标记）；
 *  - 测试进程统一 `AUDIT_STORE=memory` + `DEMO_MODE=1`。
 */
const PG_FALLBACK_KEYS = ['PGHOST', 'PGPORT', 'PGDATABASE', 'PGUSER', 'PGPASSWORD'];
const ENV_SANITIZED_MARKER = 'GATE_ENV_SANITIZED';

export function buildIsolatedEnv(parentEnv) {
  const child = { ...parentEnv };
  delete child.TEST_DATABASE_URL;
  child.DATABASE_URL = '';
  for (const key of PG_FALLBACK_KEYS) delete child[key];
  child.AUDIT_STORE = 'memory';
  child.DEMO_MODE = '1';
  child[ENV_SANITIZED_MARKER] = '1';
  return child;
}

function parseSummary(stdout) {
  const pick = (re) => {
    const m = stdout.match(re);
    return m ? Number(m[1]) : null;
  };
  return {
    pass: pick(/^[ \t]*(\d+) pass\s*$/m),
    fail: pick(/^[ \t]*(\d+) fail\s*$/m),
    skip: pick(/^[ \t]*(\d+) skip\s*$/m),
    todo: pick(/^[ \t]*(\d+) todo\s*$/m),
    ranTests: pick(/^Ran (\d+) tests? across \d+ files?\./m),
    ranFiles: pick(/^Ran \d+ tests? across (\d+) files?\./m),
  };
}

function chunk(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const rootAbs = path.resolve(REPO_ROOT, opts.root);
  if (!fs.existsSync(rootAbs) || !fs.statSync(rootAbs).isDirectory()) {
    usage(`测试目录不存在: ${opts.root}`);
  }

  const files = discover(rootAbs);
  if (files.length === 0) {
    console.error(`[run-unit-tests] FAIL 未在 ${opts.root} 下发现任何测试文件（门禁不允许空集通过）`);
    process.exit(1);
  }
  const chunks = chunk(files, opts.chunk);
  console.log(`[run-unit-tests] root=${opts.root} files=${files.length} chunks=${chunks.length} chunkSize=${opts.chunk}`);
  if (opts.dryRun) {
    console.log(files.join('\n'));
    process.exit(0);
  }

  const bunBin = resolveBun();
  if (!bunBin) {
    console.error('[run-unit-tests] FAIL 未找到 bun 可执行文件（可用 BUN_BIN 环境变量指定）');
    process.exit(2);
  }

  const totals = { pass: 0, fail: 0, skip: 0, todo: 0, ranTests: 0, ranFiles: 0 };
  const failures = [];
  const startedAt = Date.now();

  // [env-isolation] 显式清洗（S49-C1 / r68）：不依赖进程继承，自己把 DB 地址摘干净再交给 bun。
  // r67 已取证：`bun test` 会自动载入 `.env` 里的 DATABASE_URL，单测因此连到院内主库
  // `jlmedaios` 并写入 809 行 audit.events。故此处**无条件**置空 DATABASE_URL、摘掉全部 PG* 回退键，
  // 并给测试进程打上 GATE_ENV_SANITIZED=1 + AUDIT_STORE=memory + DEMO_MODE=1。
  // 若将来有人新增测试需要真实库，必须走独立库并显式传 TEST_DATABASE_URL，不得恢复继承。
  const childEnv = buildIsolatedEnv(process.env);

  chunks.forEach((batch, index) => {
    const label = `[run-unit-tests] ${index + 1}/${chunks.length} (${batch.length} files)`;
    // 必须带 "./" 前缀：Bun 1.2.x 对不带前缀的位置参数按「子串过滤器」处理（会全仓扫描
    // 并可能命中 web/tests 下的同名文件），带 "./" 才按精确文件路径加载。
    const res = spawnSync(bunBin, ['test', ...batch.map((f) => `./${f}`)], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      windowsHide: true,
      env: childEnv,
    });
    const stdout = res.stdout ?? '';
    const stderr = res.stderr ?? '';
    // Bun 的测试结果（含 pass/fail 汇总行）输出到 stderr，stdout 只有版本横幅，
    // 因此汇总解析必须基于合并后的输出。
    const combined = `${stdout}\n${stderr}`;
    const summary = parseSummary(combined);

    const complete = summary.pass !== null && summary.fail !== null && summary.ranTests !== null && summary.ranFiles !== null;
    const fileMismatch = complete && summary.ranFiles !== batch.length;
    const crashed = res.error !== undefined || res.signal !== null || res.status !== 0;
    const failed = !complete || crashed || fileMismatch || summary.fail > 0;

    if (complete) {
      totals.pass += summary.pass;
      totals.fail += summary.fail;
      totals.skip += summary.skip ?? 0;
      totals.todo += summary.todo ?? 0;
      totals.ranTests += summary.ranTests;
      totals.ranFiles += summary.ranFiles;
    }

    let verdict = 'PASS';
    if (!complete) {
      verdict = `FAIL 未输出完整汇总（进程崩溃或入口解析失败）`;
    } else if (crashed) {
      verdict = `FAIL 退出码异常（status=${res.status} signal=${res.signal}${res.error ? ` error=${res.error.message}` : ''}）`;
    } else if (fileMismatch) {
      verdict = `FAIL 文件数对账不一致：期望 ${batch.length}，实际执行 ${summary.ranFiles}（存在漏跑或误纳）`;
    } else if (summary.fail > 0) {
      verdict = `FAIL ${summary.fail} 个用例失败`;
    }
    console.log(`${label} pass=${summary.pass ?? '?'} fail=${summary.fail ?? '?'} skip=${summary.skip ?? 0} todo=${summary.todo ?? 0} → ${verdict}`);

    if (failed) {
      const failLines = combined.split(/\r?\n/).filter((l) => /^\(fail\)/.test(l));
      failures.push({ label, combined, failLines, verdict });
    }
  });

  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log('');
  console.log(`[run-unit-tests] 汇总：files=${totals.ranFiles}/${files.length} tests=${totals.ranTests} pass=${totals.pass} fail=${totals.fail} skip=${totals.skip} todo=${totals.todo} 耗时=${elapsedSec}s`);

  if (failures.length > 0) {
    console.error(`[run-unit-tests] ${failures.length} 个批次未通过：`);
    for (const f of failures) {
      console.error(`  ${f.label}: ${f.verdict}`);
      const shown = f.failLines.slice(0, 40);
      for (const line of shown) console.error(`    ${line}`);
      if (f.failLines.length > shown.length) console.error(`    ... 另有 ${f.failLines.length - shown.length} 条失败用例未展示`);
      const tail = f.combined.trim().split(/\r?\n/).slice(-15).join('\n');
      if (tail) console.error(`    --- 输出尾部 ---\n${tail.split('\n').map((l) => `    ${l}`).join('\n')}`);
    }
    process.exit(1);
  }
  process.exit(0);
}

main();
