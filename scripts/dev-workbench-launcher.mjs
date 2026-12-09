/**
 * 健澜科技 jlmedaios - 本地工作台服务启动器（Node 版，跨平台 detach）
 *
 * 为什么需要它：Git Bash 下 `nohup ... &` 启动的后台进程会随调用方 shell
 * 退出被 SIGTERM 带走（nohup 只挡 SIGHUP）；`cmd /c start /b` 会阻塞等待子进程；
 * 从 Bash 调 PowerShell 又被安全策略拦截。Node 的 child_process.spawn
 * 配 detached:true + unref 可以创建真正独立的进程组，且不依赖平台 shell。
 *
 * 用法：
 *   node scripts/dev-workbench-launcher.mjs start
 *   node scripts/dev-workbench-launcher.mjs stop
 *   node scripts/dev-workbench-launcher.mjs status
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { spawn, execSync } from 'node:child_process';
import { existsSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const LOG_DIR = join(ROOT, '.ci-tmp');
const BFF_PORT = 8080;
const WEB_PORT = 5173;

const BUN = [
  join(process.env.USERPROFILE ?? '', '.bun', 'bin', 'bun.exe'),
  '/c/Users/lenovo/.bun/bin/bun.exe',
].find((p) => existsSync(p));

/** 端口是否已被监听 */
function portBusy(port) {
  try {
    const out = execSync(`netstat -ano | findstr ":${port}"`, { encoding: 'utf8' });
    return out.split(/\r?\n/).some((l) => l.includes('LISTENING'));
  } catch {
    return false;
  }
}

/** 端口监听者的 PID 列表 */
function portPids(port) {
  try {
    const out = execSync(`netstat -ano | findstr ":${port}"`, { encoding: 'utf8' });
    const pids = new Set();
    for (const line of out.split(/\r?\n/)) {
      if (!line.includes('LISTENING')) continue;
      const cols = line.trim().split(/\s+/);
      const pid = cols[cols.length - 1];
      if (pid && pid !== '0') pids.add(pid);
    }
    return [...pids];
  } catch {
    return [];
  }
}

function killTree(pid) {
  try {
    execSync(`taskkill /F /T /PID ${pid}`, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** 等待 HTTP 可达 */
async function waitHttp(url, tries = 45, intervalMs = 1000) {
  for (let i = 0; i < tries; i++) {
    try {
      const c = AbortSignal.timeout(3000);
      const r = await fetch(url, { signal: c });
      if (r.status < 500) return true;
    } catch {
      /* 未就绪，继续等 */
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return false;
}

/** 以脱离进程组的方式启动服务 */
function spawnDetached(cmd, args, cwd, logFile) {
  mkdirSync(LOG_DIR, { recursive: true });
  const out = openSync(logFile, 'a');
  const child = spawn(cmd, args, {
    cwd,
    detached: true,
    stdio: ['ignore', out, out],
    windowsHide: true,
  });
  child.unref();
  return child.pid;
}

async function start() {
  if (!BUN) {
    console.error('[error] 未找到 bun（期望 %USERPROFILE%\\.bun\\bin\\bun.exe）');
    process.exit(1);
  }

  if (portBusy(BFF_PORT)) {
    console.log(`[skip] BFF 已在 :${BFF_PORT} 运行`);
  } else {
    const pid = spawnDetached(BUN, ['run', 'src/bff/server.ts'], ROOT, join(LOG_DIR, 'bff-dev.log'));
    console.log(`[start] BFF pid=${pid} -> http://127.0.0.1:${BFF_PORT}`);
    const ok = await waitHttp(`http://127.0.0.1:${BFF_PORT}/health`);
    console.log(ok ? '[ok] BFF 健康检查通过' : '[error] BFF 启动失败，见 .ci-tmp/bff-dev.log');
    if (!ok) process.exit(1);
  }

  if (portBusy(WEB_PORT)) {
    console.log(`[skip] Vite 已在 :${WEB_PORT} 运行`);
  } else {
    const vite = join(ROOT, 'web', 'node_modules', '.bin', 'vite.exe');
    const pid = spawnDetached(vite, ['--host', '127.0.0.1', '--port', String(WEB_PORT)], join(ROOT, 'web'), join(LOG_DIR, 'web-dev.log'));
    console.log(`[start] Vite pid=${pid} -> http://127.0.0.1:${WEB_PORT}`);
    const ok = await waitHttp(`http://127.0.0.1:${WEB_PORT}/`);
    console.log(ok ? '[ok] Vite 就绪' : '[error] Vite 启动失败，见 .ci-tmp/web-dev.log');
    if (!ok) process.exit(1);
  }

  console.log('');
  console.log(`工作台已就绪：http://127.0.0.1:${WEB_PORT}`);
  console.log('演示账号：admin / Demo@Admin1（图形验证码按右侧图片输入）');
}

function stop() {
  for (const port of [BFF_PORT, WEB_PORT]) {
    for (const pid of portPids(port)) {
      if (killTree(pid)) console.log(`[stop] 已停止端口 ${port} 的进程 ${pid}`);
      else console.log(`[warn] 无法停止端口 ${port} 的进程 ${pid}`);
    }
  }
}

async function status() {
  for (const port of [BFF_PORT, WEB_PORT]) {
    console.log(`[${portBusy(port) ? 'up  ' : 'down'}] :${port}`);
  }
  for (const url of [`http://127.0.0.1:${BFF_PORT}/health`, `http://127.0.0.1:${WEB_PORT}/api/v1/health`]) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(5000) });
      const t = await r.text();
      console.log(`${url} -> ${t.slice(0, 160)}`);
    } catch (e) {
      console.log(`${url} -> (不可达) ${e.message}`);
    }
  }
}

const cmd = process.argv[2] ?? 'start';
if (cmd === 'start') await start();
else if (cmd === 'stop') stop();
else if (cmd === 'status') await status();
else {
  console.error('用法: node scripts/dev-workbench-launcher.mjs {start|stop|status}');
  process.exit(2);
}
