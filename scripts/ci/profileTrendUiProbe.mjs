/**
 * 健澜科技数智医院智能体
 * Copyright (c) 2026 杭州健澜科技有限公司. All Rights Reserved.
 *
 * 来源可信度趋势卡片 · 只读前端取证探针（只读取证，不改源码、不发院内库请求）。
 *
 * 链路（脚本内部按序自建，结束全部释放）：
 *   ① 演示模式 BFF（DEMO_MODE=1 / AUDIT_STORE=memory / 置空 DATABASE_URL，零院内库）；
 *   ② loopback mock FHIR 网关：P100001 富 Bundle / P-ABSENT 空 Bundle / P-DOWN 回 500；
 *   ③ 静态服务读 web/dist，`/api/v1` 与 `/health` 反代到 BFF（SPA 回退 index.html）；
 *   ④ Playwright 打开 5 页：3 个画像三态页 + /dashboard + /outpatient，登录态走真实登录表单；
 *   ⑤ 断言与服务端趋势响应逐窗对齐：present 账本/档位上屏；absent 剥离 ISO 时点后不含 0 读数、
 *      不渲染账本；degraded 出现原因码字面量、账本/档位为 null 不读成 0。
 *
 * 用法：
 *   node scripts/ci/profileTrendUiProbe.mjs [--json=reports/ci/profile-trend-ui-YYYYMMDD.json]
 * 环境变量：
 *   PROBE_BFF_PORT   BFF 端口（默认 18502）
 *   PROBE_PROXY_PORT 静态反代端口（默认 18503）
 *   PROBE_MOCK_PORT  mock FHIR 端口（默认 18504）
 *   PROBE_HOST       证据 host 字段（默认 local-windows；VM 自检传 cloud-vm）
 *   BUN_BIN          bun 可执行文件路径（缺省按 PATH / ~/.bun/bin 解析）
 *
 * 前置（缺一不可，本机实测踩过）：
 *   ① 用 **node** 跑本脚本，不要用 bun：Playwright 的 --remote-debugging-pipe 在 bun 下
 *      启动后 CDP 永不连上（实测 launch 180s 超时），node 下 0.9s 正常。
 *   ② web 生产包必须同源构建：`VITE_API_BASE_URL=/api/v1 vite build`。
 *      `.env.production` 默认把基址写成 https://api.jianlan.tech/api/v1，会绕过本探针的静态反代，
 *      表现为“登录表单提交后仍停留在 /login”（前端 Network Error）。
 *
 * 退出码：0 = 全部断言通过；1 = 存在失败/跳过项或链路未就绪。
 * 纪律：不 commit/push、不跑 gate:all；token 仅用于内存请求，不写入证据；未跑的项标 skipped。
 */

import { spawn, spawnSync } from 'node:child_process';
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createServer as createHttpServer } from 'node:http';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SCRIPT_DIR = dirname(SCRIPT_PATH);
const REPO_ROOT = resolve(SCRIPT_DIR, '../..');

const BFF_PORT = Number(process.env.PROBE_BFF_PORT ?? '18502');
const PROXY_PORT = Number(process.env.PROBE_PROXY_PORT ?? '18503');
const MOCK_PORT = Number(process.env.PROBE_MOCK_PORT ?? '18504');
const PROBE_HOST = process.env.PROBE_HOST ?? 'local-windows';

const DIST_DIR = join(REPO_ROOT, 'web', 'dist');
const DIST_INDEX = join(DIST_DIR, 'index.html');

const JSON_ARG = process.argv.find((a) => a.startsWith('--json='));
const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
const REPORT_REL =
  JSON_ARG === undefined
    ? `reports/ci/profile-trend-ui-${stamp}.json`
    : JSON_ARG.slice('--json='.length);
const SHOT_DIR_REL = 'reports/ci/browser-shots-trend';

const AS_OF = `${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`;
const PATIENT_PRESENT = 'P100001';
const PATIENT_ABSENT = 'P-ABSENT';
const PATIENT_DOWN = 'P-DOWN';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webmanifest': 'application/manifest+json',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.eot': 'application/vnd.ms-fontobject',
};

// ---------------------------------------------------------------------------
// mock FHIR 网关（三档：富 Bundle / 空 Bundle / 500）
// ---------------------------------------------------------------------------

function richBundle() {
  const entry = [
    { resource: { resourceType: 'Patient', id: PATIENT_PRESENT, birthDate: '1977-02-15', gender: 'male', name: [{ text: 'E2E 演示患者' }] } },
    { resource: { resourceType: 'Condition', id: 'cond-1', code: { coding: [{ system: 'http://snomed.info/sct', code: '38341003', display: '高血压' }] }, onsetDateTime: '2024-03-10', clinicalStatus: { coding: [{ code: 'active' }] } } },
    { resource: { resourceType: 'MedicationRequest', id: 'med-1', status: 'active', authoredOn: '2024-03-11', medicationCodeableConcept: { coding: [{ system: 'http://snomed.info/sct', code: '387135004', display: '氨氯地平' }] } } },
    { resource: { resourceType: 'Observation', id: 'lab-1', category: [{ coding: [{ code: 'laboratory' }] }], code: { coding: [{ system: 'http://loinc.org', code: '2160-0', display: '肌酐' }] }, valueQuantity: { value: 88, unit: 'umol/L' }, effectiveDateTime: '2024-03-12T08:30:00Z' } },
    { resource: { resourceType: 'Encounter', id: 'enc-1', status: 'finished', period: { start: '2026-12-20T02:00:00Z' } } },
    { resource: { resourceType: 'RiskAssessment', id: 'risk-1', status: 'final', prediction: [{ outcome: { text: 'high' }, probabilityDecimal: 0.81 }] } },
  ];
  return { resourceType: 'Bundle', type: 'collection', total: entry.length, entry };
}

function emptyBundle() {
  return { resourceType: 'Bundle', type: 'collection', total: 0, entry: [] };
}

function startMockGateway() {
  return new Promise((resolveMock) => {
    const server = createHttpServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const match = /^\/Patient\/([^/]+)\/\$everything$/u.exec(url.pathname);
      if (match === null) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ resourceType: 'OperationOutcome' }));
        return;
      }
      const ref = match[1];
      if (ref === PATIENT_DOWN) {
        res.writeHead(500, { 'content-type': 'application/fhir+json' });
        res.end(JSON.stringify({ resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'processing' }] }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/fhir+json' });
      res.end(JSON.stringify(ref === PATIENT_ABSENT ? emptyBundle() : richBundle()));
    });
    server.listen(MOCK_PORT, '127.0.0.1', () => resolveMock(server));
  });
}

// ---------------------------------------------------------------------------
// bun 解析（BFF 是 Bun 脚本）
// ---------------------------------------------------------------------------

function resolveBun() {
  const candidates = [
    process.env.BUN_BIN,
    'bun',
    join(dirname(process.execPath), 'bun'),
    join(homedir(), '.bun', 'bin', process.platform === 'win32' ? 'bun.exe' : 'bun'),
  ].filter(Boolean);
  for (const bin of candidates) {
    const probe = spawnSync(bin, ['--version'], { encoding: 'utf8' });
    if (probe.status === 0) return bin;
  }
  return null;
}

function sanitizedBffEnv() {
  const env = { ...process.env };
  for (const key of ['REDIS_URL', 'LLM_API_KEY', 'HIS_BASE_URL', 'EMR_BASE_URL', 'LIS_BASE_URL', 'PACS_BASE_URL']) {
    delete env[key];
  }
  const wormDir = join(tmpdir(), `jl-trend-ui-worm-${randomUUID()}`);
  const auditDir = join(tmpdir(), `jl-trend-ui-audit-${randomUUID()}`);
  mkdirSync(wormDir, { recursive: true });
  mkdirSync(auditDir, { recursive: true });
  env.DATABASE_URL = '';
  env.NODE_ENV = 'development';
  env.DEMO_MODE = '1';
  env.AUDIT_STORE = 'memory';
  env.WORM_STORE_DIR = wormDir;
  env.AUDIT_FALLBACK_DIR = auditDir;
  env.MEDMUSE_PROFILE_ACCESS_LOG = 'off';
  env.JWT_SECRET = randomUUID();
  env.HTTP_PORT = String(BFF_PORT);
  env.HEALTH_PROFILE_SOURCE = 'fhir-gateway';
  env.FHIR_GATEWAY_BASE_URL = `http://127.0.0.1:${MOCK_PORT}`;
  env.FHIR_GATEWAY_TOKEN = 'loopback-trend-ui-token';
  return env;
}

function startBff(bin) {
  return new Promise((resolveBff) => {
    const child = spawn(bin, ['run', 'src/bff/server.ts'], {
      cwd: REPO_ROOT,
      env: sanitizedBffEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = '';
    child.stdout?.on('data', (b) => { log += b.toString(); });
    child.stderr?.on('data', (b) => { log += b.toString(); });
    child.on('error', (err) => { log += `\n[spawn error] ${err.message} (${err.code})`; resolveBff({ child, log, exited: true, code: err.code }); });
    child.on('exit', (code, signal) => { resolveBff({ child, log, exited: true, code, signal }); });
    resolveBff({ child, log, exited: false, bin });
  });
}

async function waitHealth(bff, deadlineMs) {
  const startedAt = Date.now();
  const deadline = startedAt + deadlineMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${BFF_PORT}/health`, { signal: AbortSignal.timeout(800) });
      if (res.status === 200) return { ok: true, elapsedMs: Date.now() - startedAt };
    } catch { /* 未就绪 */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  return { ok: false, elapsedMs: Date.now() - startedAt };
}

// ---------------------------------------------------------------------------
// 静态反代：/api/v1 与 /health → BFF；其余 → web/dist（SPA 回退）
// ---------------------------------------------------------------------------

function startProxy() {
  return new Promise((resolveProxy) => {
    const server = createHttpServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname.startsWith('/api/v1') || url.pathname === '/health') {
        let body = null;
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          body = await new Promise((r) => {
            const chunks = [];
            req.on('data', (c) => chunks.push(c));
            req.on('end', () => r(Buffer.concat(chunks)));
          });
        }
        const upstream = `http://127.0.0.1:${BFF_PORT}${url.pathname}${url.search}`;
        fetch(upstream, { method: req.method, headers: { ...req.headers, host: `127.0.0.1:${BFF_PORT}` }, body })
          .then(async (upRes) => {
            const buf = Buffer.from(await upRes.arrayBuffer());
            res.writeHead(upRes.status, { 'content-type': upRes.headers.get('content-type') ?? 'application/json' });
            res.end(buf);
          })
          .catch(() => { res.writeHead(502); res.end('proxy upstream error'); });
        return;
      }
      let rel = decodeURIComponent(url.pathname);
      if (rel === '/') rel = '/index.html';
      const filePath = join(DIST_DIR, rel);
      if (!filePath.startsWith(DIST_DIR)) { res.writeHead(403); res.end(); return; }
      if (existsSync(filePath) && statSync(filePath).isFile()) {
        res.writeHead(200, { 'content-type': MIME[extname(filePath).toLowerCase()] ?? 'application/octet-stream' });
        createReadStream(filePath).pipe(res);
      } else {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        createReadStream(DIST_INDEX).pipe(res);
      }
    });
    server.listen(PROXY_PORT, '127.0.0.1', () => resolveProxy(server));
  });
}

const stripIso = (text) => text.replace(/\d{4}-\d{2}-\d{2}T[^ )]*/gu, '');

async function main() {
  const assertions = [];
  const pagesEvidence = [];
  const consoleErrors = [];
  const failedRequests = [];
  const record = (pageId, id, ok, detail) =>
    assertions.push({ page: pageId, id, ok, status: ok ? 'passed' : 'failed', detail });
  const recordSkipped = (pageId, id, detail) =>
    assertions.push({ page: pageId, id, ok: false, status: 'skipped', detail });

  let mockServer;
  let proxyServer;
  let bffHandle;
  let browser;
  let startupFailure = null;

  try {
    // 0) 构建产物前置检查
    if (!existsSync(DIST_INDEX)) {
      startupFailure = `未找到 web/dist/index.html，请先在 web 目录执行生产构建（vite build）后再跑本探针`;
      console.error('[probe]', startupFailure);
      for (const label of ['present', 'absent', 'degraded', 'dashboard', 'outpatient']) {
        recordSkipped(label, 'build-artifact', 'web/dist 缺失，页面未跑');
      }
      throw new Error(startupFailure);
    }

    // ① mock FHIR
    mockServer = await startMockGateway();
    console.log(`[probe] mock FHIR on 127.0.0.1:${MOCK_PORT}`);

    // ② BFF
    const bunBin = resolveBun();
    if (!bunBin) {
      startupFailure = '未找到 bun 可执行文件（可用 BUN_BIN 指定）';
      throw new Error(startupFailure);
    }
    bffHandle = await startBff(bunBin);
    console.log(`[probe] bun=${bunBin} bffPid=${bffHandle.child?.pid}`);
    const health = await waitHealth(bffHandle, 20_000);
    console.log(`[probe] BFF health=${health.ok} elapsedMs=${health.elapsedMs} exited=${bffHandle.exited} code=${bffHandle.code ?? ''}`);
    if (!health.ok) {
      startupFailure = `BFF 未就绪（exited=${bffHandle.exited} code=${bffHandle.code ?? ''}；${bffHandle.log.slice(-400)}）`;
      throw new Error(startupFailure);
    }

    // ③ 静态反代
    proxyServer = await startProxy();
    console.log(`[probe] static proxy on 127.0.0.1:${PROXY_PORT}`);

    // Node 侧登录（token 仅内存使用，不写证据）
    const loginRes = await fetch(`http://127.0.0.1:${BFF_PORT}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'Demo@Admin1' }),
    });
    const loginBody = await loginRes.json();
    if (loginBody.code !== 0 || !loginBody.data?.tokens?.accessToken) {
      startupFailure = '演示账号登录未返回 accessToken';
      throw new Error(startupFailure);
    }
    const tokens = loginBody.data.tokens;

    async function fetchTrend(patientRef) {
      const q = new URLSearchParams({ patientRef, asOf: AS_OF, windows: '3', stepDays: '30' });
      const res = await fetch(`http://127.0.0.1:${BFF_PORT}/api/v1/patient-profile/provenance-trend?${q}`, {
        headers: { Authorization: `Bearer ${tokens.accessToken}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(10_000),
      });
      const body = await res.json();
      return { status: res.status, body };
    }

    // ④ Playwright
    const pw = await import(pathToFileURL(join(REPO_ROOT, 'web', 'node_modules', 'playwright', 'index.mjs')).href);
    const playwrightVersion = JSON.parse(
      readFileSync(join(REPO_ROOT, 'web', 'node_modules', 'playwright', 'package.json'), 'utf8'),
    ).version;
    browser = await pw.chromium.launch({ headless: true, channel: 'chromium', args: ['--no-sandbox'] });
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });

    // 真实登录表单提交（验证码仅过前端必填校验，BFF 演示态不校验验证码）
    const loginPage = await context.newPage();
    loginPage.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(`login: ${m.text()}`); });
    await loginPage.goto(`http://127.0.0.1:${PROXY_PORT}/login`, { waitUntil: 'domcontentloaded', timeout: 20_000 });
    await loginPage.waitForSelector('button[type=submit]', { timeout: 15_000 });
    await loginPage.fill('input[placeholder="图形验证码"]', '0000');
    await loginPage.click('button[type=submit]');
    await loginPage.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15_000 }).catch(() => undefined);
    const loginPath = new URL(loginPage.url()).pathname;
    console.log(`[probe] post-login path=${loginPath}`);
    await loginPage.waitForTimeout(1200);
    await loginPage.close();
    if (loginPath.startsWith('/login')) {
      startupFailure = '登录表单提交后仍停留在 /login';
      throw new Error(startupFailure);
    }

    async function openPage(label, pathname) {
      const page = await context.newPage();
      page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(`${label}: ${m.text()}`); });
      page.on('requestfailed', (req) => failedRequests.push(`${label}: ${req.url()} ${req.failure()?.errorText ?? ''}`));
      await page.goto(`http://127.0.0.1:${PROXY_PORT}${pathname}`, { waitUntil: 'domcontentloaded', timeout: 20_000 });
      await page.waitForSelector('[data-testid="profile-provenance-trend"]', { timeout: 15_000 }).catch(() => undefined);
      await page.waitForTimeout(1800);
      const card = await page.$('[data-testid="profile-provenance-trend"]');
      const cardText = card ? await card.innerText() : '';
      const winBlocks = await page.$$eval('[data-testid^="profile-trend-window-"]', (els) => els.map((el) => ({
        testid: el.getAttribute('data-testid'),
        text: el.innerText,
        hasAbsent: Boolean(el.querySelector('[data-testid="profile-trend-absent"]')),
        hasDegraded: Boolean(el.querySelector('[data-testid="profile-trend-degraded"]')),
        hasCoverage: Boolean(el.querySelector('[data-testid="profile-trend-coverage"]')),
        hasFields: Boolean(el.querySelector('[data-testid="profile-trend-fields"]')),
        hasTrust: Boolean(el.querySelector('[data-testid="profile-trend-trust"]')),
        hasReasonCodes: Boolean(el.querySelector('[data-testid="profile-trend-reason-codes"]')),
      })));
      mkdirSync(join(REPO_ROOT, SHOT_DIR_REL), { recursive: true });
      const shotRel = `${SHOT_DIR_REL}/${label}.png`;
      await page.screenshot({ path: join(REPO_ROOT, shotRel), fullPage: false });
      return { title: await page.title(), cardText, winBlocks, shotRel };
    }

    // ⑤ 三态画像页 + 两页冒烟
    const presentApi = await fetchTrend(PATIENT_PRESENT);
    const presentSeries = presentApi.body?.data?.trend?.series ?? [];
    const p = await openPage('present', `/patient-profile/${PATIENT_PRESENT}`);
    record('present', 'api-status', presentApi.status === 200, `HTTP ${presentApi.status}`);
    record('present', 'present-windows', presentSeries.every((w) => w.status === 'present'),
      `statuses=${presentSeries.map((w) => w.status).join('+')}`);
    for (const w of presentSeries) {
      const block = p.winBlocks.find((b) => b.testid === `profile-trend-window-${w.windowIndex}`);
      const text = block?.text ?? '';
      if (w.status === 'present') {
        record('present', `win-${w.windowIndex}-ledger`, block?.hasCoverage === true && block?.hasFields === true,
          `coverage=${w.coverage?.present}/${w.coverage?.total} fields=${w.fields?.present}/${w.fields?.attributed}/${w.fields?.unattributed}`);
        record('present', `win-${w.windowIndex}-numbers`,
          text.includes(String(w.coverage?.present)) && text.includes(String(w.coverage?.total)),
          '页面文本对齐 coverage.present/total');
        record('present', `win-${w.windowIndex}-trust`,
          block?.hasTrust === true && w.trustLevel != null && text.includes(String(w.trustLevel)),
          `档位=${w.trustLevel}`);
      }
    }
    pagesEvidence.push({
      label: 'present', path: `/patient-profile/${PATIENT_PRESENT}`, title: p.title,
      apiStatus: presentApi.status, series: presentSeries.map((w) => ({
        windowIndex: w.windowIndex, status: w.status, coverage: w.coverage, fields: w.fields,
        trustLevel: w.trustLevel, reasonCodes: w.reasonCodes, degradedReason: w.degradedReason,
      })),
      cardText: p.cardText, screenshots: [p.shotRel],
    });

    const absentApi = await fetchTrend(PATIENT_ABSENT);
    const absentSeries = absentApi.body?.data?.trend?.series ?? [];
    const a = await openPage('absent', `/patient-profile/${PATIENT_ABSENT}`);
    record('absent', 'api-status', absentApi.status === 200, `HTTP ${absentApi.status}`);
    record('absent', 'absent-windows', absentSeries.every((w) => w.status === 'absent'),
      `statuses=${absentSeries.map((w) => w.status).join('+')}`);
    for (const w of absentSeries) {
      const block = a.winBlocks.find((b) => b.testid === `profile-trend-window-${w.windowIndex}`);
      const clean = stripIso(block?.text ?? '');
      record('absent', `win-${w.windowIndex}-no-zero-reading`, !/0/.test(clean),
        `剥离 ISO 时点后文本不含数字 0；实测="${clean.replace(/\s+/g, ' ').trim()}"`);
      record('absent', `win-${w.windowIndex}-no-ledger`, block?.hasCoverage !== true && block?.hasFields !== true,
        'absent 窗口不渲染覆盖数/字段账本');
    }
    pagesEvidence.push({
      label: 'absent', path: `/patient-profile/${PATIENT_ABSENT}`, title: a.title,
      apiStatus: absentApi.status, series: absentSeries.map((w) => ({
        windowIndex: w.windowIndex, status: w.status, coverage: w.coverage, fields: w.fields,
        trustLevel: w.trustLevel, reasonCodes: w.reasonCodes, degradedReason: w.degradedReason,
      })),
      cardText: a.cardText, screenshots: [a.shotRel],
    });

    const downApi = await fetchTrend(PATIENT_DOWN);
    const downSeries = downApi.body?.data?.trend?.series ?? [];
    const d = await openPage('degraded', `/patient-profile/${PATIENT_DOWN}`);
    record('degraded', 'api-status', downApi.status === 200, `HTTP ${downApi.status}`);
    record('degraded', 'degraded-windows', downSeries.every((w) => w.status === 'degraded'),
      `statuses=${downSeries.map((w) => w.status).join('+')}`);
    for (const w of downSeries) {
      const block = d.winBlocks.find((b) => b.testid === `profile-trend-window-${w.windowIndex}`);
      const text = block?.text ?? '';
      const codeLiteral = w.degradedReason ?? w.reasonCodes?.[0] ?? '';
      record('degraded', `win-${w.windowIndex}-reason-code`, Boolean(codeLiteral) && text.includes(codeLiteral),
        `原因码 ${codeLiteral} 原样上屏`);
      record('degraded', `win-${w.windowIndex}-no-fabricated-ledger`, block?.hasCoverage !== true && block?.hasFields !== true,
        '降级窗口账本 null，不渲染覆盖数/字段账本');
      record('degraded', `win-${w.windowIndex}-ledger-null`, w.coverage === null && w.fields === null,
        `coverage=${JSON.stringify(w.coverage)} fields=${JSON.stringify(w.fields)}`);
    }
    pagesEvidence.push({
      label: 'degraded', path: `/patient-profile/${PATIENT_DOWN}`, title: d.title,
      apiStatus: downApi.status, series: downSeries.map((w) => ({
        windowIndex: w.windowIndex, status: w.status, coverage: w.coverage, fields: w.fields,
        trustLevel: w.trustLevel, reasonCodes: w.reasonCodes, degradedReason: w.degradedReason,
      })),
      cardText: d.cardText, screenshots: [d.shotRel],
    });

    for (const [label, pathname] of [['dashboard', '/dashboard'], ['outpatient', '/outpatient']]) {
      const extra = await openPage(label, pathname);
      pagesEvidence.push({
        label, path: pathname, title: extra.title,
        cardText: extra.cardText, screenshots: [extra.shotRel],
        smoke: { navigated: true, cardTextLength: extra.cardText.length },
      });
      record(label, 'render-smoke', extra.title !== '' || extra.cardText.length > 0, '页面已挂载，无崩溃壳');
    }

    const ok = assertions.every((x) => x.ok && x.status === 'passed');
    const evidence = {
      schema: 'profile-trend-ui-probe@1',
      generatedAt: new Date().toISOString(),
      host: PROBE_HOST,
      build: process.platform,
      toolchain: { node: process.version, playwright: playwrightVersion, browser: 'chromium' },
      ports: { bff: BFF_PORT, proxy: PROXY_PORT, mockFhir: MOCK_PORT },
      bffSource: 'fhir-gateway',
      asOf: AS_OF,
      pages: pagesEvidence,
      assertions,
      counterEvidence: {
        absent: {
          rule: 'absent 空窗页面文本剥离 ISO 时点后不得出现 0 读数；账本留空不补零',
          assertions: assertions.filter((x) => x.page === 'absent'),
        },
        degraded: {
          rule: 'degraded 窗口必须出现原因码字面量；账本/档位为 null，不读成 0',
          assertions: assertions.filter((x) => x.page === 'degraded'),
        },
      },
      consoleErrors,
      failedRequests,
      ok,
      note: 'VM/本地自检佐证；最终门禁与三端 SHA 以本地复跑为准。token 不写入证据。',
    };

    mkdirSync(join(REPO_ROOT, 'reports', 'ci'), { recursive: true });
    writeFileSync(join(REPO_ROOT, REPORT_REL), `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
    console.log(`[probe] 证据已落盘：${join(REPO_ROOT, REPORT_REL)}`);
    console.log(`[probe] 断言 ${assertions.length}｜ok=${ok}`);
    if (!ok) {
      for (const x of assertions.filter((y) => !y.ok)) console.error(' FAIL', x.page, x.id, x.detail);
    }
    process.exitCode = ok ? 0 : 1;
  } catch (err) {
    startupFailure = startupFailure ?? err.message;
    console.error('[probe] 失败：', err.message);
    for (const label of ['present', 'absent', 'degraded', 'dashboard', 'outpatient']) {
      if (!assertions.some((x) => x.page === label)) recordSkipped(label, 'chain', startupFailure);
    }
    const evidence = {
      schema: 'profile-trend-ui-probe@1',
      generatedAt: new Date().toISOString(),
      host: PROBE_HOST,
      build: process.platform,
      ports: { bff: BFF_PORT, proxy: PROXY_PORT, mockFhir: MOCK_PORT },
      pages: pagesEvidence,
      assertions,
      consoleErrors,
      failedRequests,
      ok: false,
      failure: startupFailure,
      note: '链路未就绪，相关页面标 skipped；不得视为通过。',
    };
    try {
      mkdirSync(join(REPO_ROOT, 'reports', 'ci'), { recursive: true });
      writeFileSync(join(REPO_ROOT, REPORT_REL), `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
    } catch { /* 证据落盘失败不掩盖原错误 */ }
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close().catch(() => undefined);
    if (proxyServer) proxyServer.close();
    if (mockServer) mockServer.close();
    if (bffHandle?.child) {
      bffHandle.child.kill('SIGKILL');
      try { process.kill(bffHandle.child.pid, 'SIGKILL'); } catch { /* 已退出 */ }
    }
  }
}

main();
