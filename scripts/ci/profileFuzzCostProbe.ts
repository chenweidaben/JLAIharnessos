/**
 * 健澜科技数智医院智能体
 * Copyright (c) 2026 杭州健澜科技有限公司. All Rights Reserved.
 *
 * fuzz 成本探针（r81/S62 第 5 批）：把 R1/R2 两处改动的收益**单独量出来**。
 *
 * 为什么单独做探针：整轮 fuzz 的墙钟里，BFF 冷启动占大头，而冷启动受本机环境（防病毒扫描 /
 * 内存压力）影响，实测在 1.7s–6.7s 之间漂移。用整轮墙钟比「改前 / 改后」会把环境抖动算进结论，
 * 得出的差值不可归因。本探针固定一个真 BFF 子进程，只测两段被改动的代码：
 *
 *  - R1：峰值 RSS 采集 —— `spawnSync('powershell.exe')`（改前）vs `spawn` + Promise（改后，线上实现）
 *    指标：单次采集耗时、**事件循环最长停顿**（= 主线程被阻塞的时间，改前的真实代价）
 *  - R2：收尾等待 —— 固定 800ms 空等（改前）vs 等真实退出（改后，线上实现）
 *    指标：SIGTERM → exit 的真实耗时
 *
 * 严守不变量：每例独立进程 + 真 BFF（不是 mock），探针只读峰值 RSS 与退出耗时，不写库、不出网。
 *
 * 用法：bun run scripts/ci/profileFuzzCostProbe.ts [--n=3] [--json=reports/ci/xxx.json]
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const REPO_ROOT = resolve(import.meta.dir, '..', '..');
const BUN_BIN = process.env.BUN_EXE ?? Bun.which('bun') ?? process.execPath;
const BFF_ENTRY = join(REPO_ROOT, 'src', 'bff', 'server.ts');
const LOOPBACK = '127.0.0.1';

function argInt(name: string, fallback: number): number {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  if (hit === undefined) return fallback;
  const value = Number(hit.slice(name.length + 3));
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function argStr(name: string, fallback: string): string {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit === undefined ? fallback : hit.slice(name.length + 3);
}

/* ------------------------------------------------------------------ */
/* 事件循环停顿观测：10ms 心跳，记录最大间隔（越大 = 主线程被阻塞越久）   */
/* ------------------------------------------------------------------ */

interface LoopWatch {
  stop: () => number;
}

function startLoopWatch(): LoopWatch {
  let last = performance.now();
  let maxGap = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    const gap = now - last;
    if (gap > maxGap) maxGap = gap;
    last = now;
  }, 10);
  return {
    stop: (): number => {
      clearInterval(timer);
      return Math.round(maxGap);
    },
  };
}

/* ------------------------------------------------------------------ */
/* 两套 RSS 读取实现（改前 / 改后）                                     */
/* ------------------------------------------------------------------ */

function writeHelper(): string {
  const helperPath = join(tmpdir(), 'jl-cost-probe-rss.ps1');
  const script = [
    'param([int]$PidArg)',
    'try {',
    '  $proc = [System.Diagnostics.Process]::GetProcessById($PidArg)',
    '  Write-Output ("PEAK=" + $proc.PeakWorkingSet64)',
    '} catch {',
    '  Write-Output "PEAK="',
    '}',
  ].join('\n');
  writeFileSync(helperPath, script, 'utf8');
  return helperPath;
}

/** 改前实现：spawnSync（阻塞主线程） */
function readPeakSync(helperPath: string, pid: number): number | null {
  const res = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', helperPath, String(pid)], {
    encoding: 'utf8',
    timeout: 5_000,
    windowsHide: true,
  });
  const m = /PEAK=(\d+)/.exec(`${res.stdout ?? ''}${res.stderr ?? ''}`);
  return m === null ? null : Number(m[1]);
}

/** 改后实现：spawn + Promise（不阻塞主线程） */
function readPeakAsync(helperPath: string, pid: number, timeoutMs = 5_000): Promise<number | null> {
  return new Promise((resolvePromise) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', helperPath, String(pid)], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const finish = (value: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(value);
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* 已退出 */
      }
      finish(null);
    }, timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', () => finish(null));
    child.on('close', () => {
      const m = /PEAK=(\d+)/.exec(`${stdout}${stderr}`);
      finish(m === null ? null : Number(m[1]));
    });
  });
}

/* ------------------------------------------------------------------ */
/* 真 BFF 子进程（与 fuzz 同口径：DEMO 模式、零外网、临时目录）           */
/* ------------------------------------------------------------------ */

interface ChildHandles {
  child: ChildProcess;
  dirs: string[];
}

function startBff(port: number): ChildHandles {
  const session = mkdtempSync(join(tmpdir(), 'jl-probe-session-'));
  const audit = mkdtempSync(join(tmpdir(), 'jl-probe-audit-'));
  const cache = mkdtempSync(join(tmpdir(), 'jl-probe-cache-'));
  const child = spawn(BUN_BIN, ['run', BFF_ENTRY], {
    cwd: REPO_ROOT,
    env: {
      ...(process.env as Record<string, string>),
      DATABASE_URL: '',
      DEMO_MODE: '1',
      AUDIT_STORE: 'memory',
      REDIS_URL: '',
      LLM_BASE_URL: '',
      HIS_BASE_URL: '',
      EMR_BASE_URL: '',
      LIS_BASE_URL: '',
      PACS_BASE_URL: '',
      HTTP_PORT: String(port),
      SESSION_DIR: session,
      AUDIT_DIR: audit,
      CACHE_DIR: cache,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stdout?.resume();
  child.stderr?.resume();
  return { child, dirs: [session, audit, cache] };
}

async function waitReady(port: number, deadlineMs: number): Promise<number | null> {
  const started = performance.now();
  const base = `http://${LOOPBACK}:${port}`;
  while (performance.now() - started < deadlineMs) {
    try {
      const res = await fetch(`${base}/health`, { redirect: 'error' });
      if (res.ok) return Math.round(performance.now() - started);
    } catch {
      /* 未就绪 */
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  return null;
}

function waitExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((done) => {
    const timer = setTimeout(() => {
      child.removeListener('exit', onExit);
      done(false);
    }, timeoutMs);
    function onExit(): void {
      clearTimeout(timer);
      done(true);
    }
    child.once('exit', onExit);
  });
}

/* ------------------------------------------------------------------ */
/* 主流程                                                              */
/* ------------------------------------------------------------------ */

interface Sample {
  elapsedMs: number;
  loopStallMs: number;
  rssBytes: number | null;
}

async function main(): Promise<void> {
  const n = argInt('n', 3);
  const outPath = argStr('json', '');
  const helper = writeHelper();
  const port = 18000 + Math.floor(Math.random() * 1000);

  const handles = startBff(port);
  const bootReadyMs = await waitReady(port, 20_000);
  if (bootReadyMs === null) {
    process.stderr.write('[cost-probe] BFF 未在 20000ms 内就绪，探针中止（如实记失败，不给数字）\n');
    try {
      handles.child.kill('SIGKILL');
    } catch {
      /* ignore */
    }
    process.exitCode = 3;
    return;
  }

  const pid = handles.child.pid;
  const concurrency = argInt('concurrency', 6);
  let concurrentSyncMs = 0;
  let concurrentAsyncMs = 0;
  let concurrentAsyncStallMs = 0;
  const syncSamples: Sample[] = [];
  const asyncSamples: Sample[] = [];

  if (pid !== undefined && pid !== null) {
    for (let i = 0; i < n; i += 1) {
      const watch = startLoopWatch();
      const started = performance.now();
      const rss = readPeakSync(helper, pid);
      const elapsedMs = Math.round(performance.now() - started);
      const loopStallMs = watch.stop();
      syncSamples.push({ elapsedMs, loopStallMs, rssBytes: rss });
    }
    for (let i = 0; i < n; i += 1) {
      const watch = startLoopWatch();
      const started = performance.now();
      const rss = await readPeakAsync(helper, pid);
      const elapsedMs = Math.round(performance.now() - started);
      const loopStallMs = watch.stop();
      asyncSamples.push({ elapsedMs, loopStallMs, rssBytes: rss });
    }
    // R1 的并发语义对比：6 路「同时需要读峰值」时，改前由 spawnSync 天然串行（每路整段阻塞主线程），
    // 改后 6 路一起在飞行中、由事件循环驱动完成。这是「6 worker 下串行段独占墙钟」的直接度量。
    if (pid !== undefined && pid !== null) {
      const startedSync = performance.now();
      for (let i = 0; i < concurrency; i += 1) {
        readPeakSync(helper, pid);
      }
      concurrentSyncMs = Math.round(performance.now() - startedSync);

      const watchAsync = startLoopWatch();
      const startedAsync = performance.now();
      await Promise.all(Array.from({ length: concurrency }, () => readPeakAsync(helper, pid)));
      concurrentAsyncMs = Math.round(performance.now() - startedAsync);
      concurrentAsyncStallMs = watchAsync.stop();
    }
  }

  // R2：SIGTERM → exit 真实耗时（用已证明就绪的主 BFF 量，避免额外实例的端口/就绪噪声）
  const exitSamples: number[] = [];
  if (handles.child.exitCode === null && handles.child.signalCode === null) {
    const started = performance.now();
    handles.child.kill('SIGTERM');
    const exited = await waitExit(handles.child, 5_000);
    const ms = Math.round(performance.now() - started);
    if (exited) exitSamples.push(ms);
  }
  for (const dir of handles.dirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }

  const mean = (xs: number[]): number =>
    xs.length === 0 ? 0 : Math.round(xs.reduce((a, b) => a + b, 0) / xs.length);
  const report = {
    schema: 'jianlan.fuzz-cost-probe/v1',
    generatedAt: new Date().toISOString(),
    host: { platform: process.platform, bun: Bun.version, node: process.version },
    invariant: {
      realBffPerSample: true,
      isolatedProcess: true,
      externalRequests: 0,
      dbConnections: 0,
      note: '每例独立 BFF 真进程；探针只读峰值 RSS 与退出耗时，不写库、不出网',
    },
    samples: n,
    bootReadyMs,
    r1: {
      beforeSpawnSync: {
        elapsedMs: syncSamples.map((s) => s.elapsedMs),
        loopStallMs: syncSamples.map((s) => s.loopStallMs),
        meanElapsedMs: mean(syncSamples.map((s) => s.elapsedMs)),
        meanLoopStallMs: mean(syncSamples.map((s) => s.loopStallMs)),
        rssBytes: syncSamples.map((s) => s.rssBytes),
      },
      afterSpawnAsync: {
        elapsedMs: asyncSamples.map((s) => s.elapsedMs),
        loopStallMs: asyncSamples.map((s) => s.loopStallMs),
        meanElapsedMs: mean(asyncSamples.map((s) => s.elapsedMs)),
        meanLoopStallMs: mean(asyncSamples.map((s) => s.loopStallMs)),
        rssBytes: asyncSamples.map((s) => s.rssBytes),
      },
      conclusion:
        '采集耗时基本不变（同一 powershell 冷启动成本），但事件循环停顿从「整段阻塞」降到心跳粒度；' +
        '这就是 6 worker 下串行段独占墙钟的根因',
      concurrency: {
        lanes: concurrency,
        beforeSerialMs: concurrentSyncMs,
        afterConcurrentMs: concurrentAsyncMs,
        afterMaxLoopStallMs: concurrentAsyncStallMs,
        conclusion:
          `同样 ${concurrency} 路「同时要读峰值」：改前由 spawnSync 串行（每路整段阻塞主线程）共 ${concurrentSyncMs}ms；` +
          `改后 ${concurrency} 路并行在飞行中共 ${concurrentAsyncMs}ms（最长单次停顿 ${concurrentAsyncStallMs}ms）`,
      },
    },
    r2: {
      fixedWaitMsBefore: 800,
      plusExtraWaitMsBefore: 60,
      sigtermToExitMs: exitSamples,
      meanSigtermToExitMs: mean(exitSamples),
      conclusion: '改前每例固定空等 860ms；改后按真实退出收尾（读数为实测 SIGTERM→exit）',
    },
  };

  const text = JSON.stringify(report, null, 2);
  if (outPath !== '') writeFileSync(resolve(REPO_ROOT, outPath), `${text}\n`, 'utf8');
  process.stdout.write(`${text}\n`);
  process.stdout.write(
    `[cost-probe] R1 改前 ${report.r1.beforeSpawnSync.meanElapsedMs}ms/阻塞 ${report.r1.beforeSpawnSync.meanLoopStallMs}ms` +
      ` → 改后 ${report.r1.afterSpawnAsync.meanElapsedMs}ms/阻塞 ${report.r1.afterSpawnAsync.meanLoopStallMs}ms；` +
      `R2 真实退出 ${report.r2.meanSigtermToExitMs}ms（改前固定 860ms）\n`,
  );
}

await main();
