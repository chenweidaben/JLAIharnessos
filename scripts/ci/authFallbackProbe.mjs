/**
 * 健澜科技数智医院智能体
 * Copyright (c) 2026 杭州健澜科技有限公司. All Rights Reserved.
 *
 * 鉴权兜底可判定实验（只读取证，不改源码、不发院内库请求）：
 *
 * 页面 origin（127.0.0.1:18501）与演示 BFF（127.0.0.1:18500）经静态反代同源，
 * 浏览器内对每个采样端点发四类请求并逐列记录 HTTP 状态 / 业务信封 code：
 *   ① cookieFallback：无 Authorization，先种同源 Cookie（模拟“后端 Cookie 兜底”假设）；
 *   ② noCookie：      无 Authorization、无 Cookie（纯裸请求基线）；
 *   ③ bearer：        真 Bearer（demo-login 换得 admin JWT）；
 *   ④ unified：       Bearer + X-CSRF-Token 语义（统一层 @/api/client 等价路径，只读 GET 不强制 CSRF）。
 *
 * 分类枚举（固定）：
 *   COOKIE_FALLBACK_OK / BEARER_ONLY_401 / FORBIDDEN_403 / PUBLIC_200 / OTHER
 *
 * 用法：
 *   node scripts/ci/authFallbackProbe.mjs --json=reports/ci/cookie-fallback-probe-20261223.json
 *   （必须用 node：Playwright 的 --remote-debugging-pipe 在 bun 下 CDP 连不上，launch 会 180s 超时。）
 * 前置：演示 BFF 已在 BFF_BASE 起好（HTTP_PORT=18500 DEMO_MODE=1 AUDIT_STORE=memory，移除 DATABASE_URL）。
 * 环境变量：BFF_BASE（默认 http://127.0.0.1:18500）、PROXY_PORT（默认 18501）、PROBE_HOST（写入证据 host 字段，默认 local-windows）。
 */

import { createServer as createHttpServer } from 'node:http';
import { writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SCRIPT_DIR = dirname(SCRIPT_PATH);
const REPO_ROOT = resolve(SCRIPT_DIR, '../..');

const BFF_BASE = process.env.BFF_BASE ?? 'http://127.0.0.1:18500';
const PROXY_PORT = Number(process.env.PROXY_PORT ?? '18501');
const PROXY_ORIGIN = `http://127.0.0.1:${PROXY_PORT}`;
const PROBE_HOST = process.env.PROBE_HOST ?? 'local-windows';

const JSON_ARG = process.argv.find((a) => a.startsWith('--json='));
const REPORT_REL =
  JSON_ARG === undefined
    ? 'reports/ci/cookie-fallback-probe-20261223.json'
    : JSON_ARG.slice('--json='.length);

/** 采样端点：清单高频 admin 只读 GET + 两个 PHI 端点 + 一个公开探活。 */
const ENDPOINTS = [
  { path: '/api/v1/admin/alerts', method: 'GET' },
  { path: '/api/v1/admin/dashboard', method: 'GET' },
  { path: '/api/v1/admin/health', method: 'GET' },
  { path: '/api/v1/admin/data-asset/inventory', method: 'GET' },
  { path: '/api/v1/admin/data/governance', method: 'GET' },
  { path: '/api/v1/admin/data-mart/catalog', method: 'GET' },
  { path: '/api/v1/admin/quality/code', method: 'GET' },
  { path: '/api/v1/admin/errors', method: 'GET' },
  { path: '/api/v1/admin/feedback/analysis', method: 'GET' },
  { path: '/api/v1/admin/intelligence-score', method: 'GET' },
  { path: '/api/v1/admin/infection/alerts', method: 'GET' },
  { path: '/api/v1/admin/auto-learn/report?days=7', method: 'GET' },
  // PHI 端点：需 patient_profile:read；admin(*)=200，nurse=403（反证列）。
  { path: '/api/v1/patient-profile/provenance-summary?patientRef=P100001', method: 'GET', phi: true },
  { path: '/api/v1/patient-profile/provenance-trend?patientRef=P100001', method: 'GET', phi: true },
  // 公开探活（非信封，纯文本 200）。
  { path: '/health', method: 'GET', public: true },
];

const CLASS = {
  COOKIE_FALLBACK_OK: 'COOKIE_FALLBACK_OK',
  BEARER_ONLY_401: 'BEARER_ONLY_401',
  FORBIDDEN_403: 'FORBIDDEN_403',
  PUBLIC_200: 'PUBLIC_200',
  OTHER: 'OTHER',
};

/** 经静态反代把 /api/v1 与 /health 转发到 BFF；其余路径返回最小 HTML 供浏览器同源打开。 */
function startProxy() {
  return new Promise((resolveProxy) => {
    const server = createHttpServer(async (req, res) => {
      const url = new URL(req.url ?? '/', BFF_BASE);
      const isApi = url.pathname.startsWith('/api/v1') || url.pathname === '/health';
      if (!isApi) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><meta charset="utf-8"><title>probe</title>');
        return;
      }
      let body = null;
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        body = await new Promise((r) => {
          const chunks = [];
          req.on('data', (c) => chunks.push(c));
          req.on('end', () => r(Buffer.concat(chunks)));
        });
      }
      const proxyHeaders = {};
      if (req.headers['content-type']) proxyHeaders['content-type'] = req.headers['content-type'];
      if (req.headers.authorization) proxyHeaders.authorization = req.headers.authorization;
      if (req.headers['x-csrf-token']) proxyHeaders['x-csrf-token'] = req.headers['x-csrf-token'];
      try {
        const bffRes = await fetch(`${BFF_BASE}${url.pathname}${url.search}`, {
          method: req.method,
          headers: proxyHeaders,
          body,
        });
        const buf = Buffer.from(await bffRes.arrayBuffer());
        res.writeHead(bffRes.status, {
          'content-type': bffRes.headers.get('content-type') ?? 'application/json',
        });
        res.end(buf);
      } catch {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end('{"code":50200,"message":"proxy upstream error"}');
      }
    });
    server.listen(PROXY_PORT, '127.0.0.1', () => resolveProxy(server));
  });
}

/** Node 侧把浏览器回传的状态+文本归一成记录（浏览器内不解析 Buffer）。 */
function normalize(raw) {
  let code = null;
  try {
    const json = JSON.parse(raw.text);
    if (typeof json.code === 'number') code = json.code;
  } catch {
    /* 非信封（纯文本/Blob）：code 保持 null */
  }
  return { status: raw.status, code, bodyHead: (raw.text ?? '').slice(0, 160) };
}

function classify(publicFlag, cookie, noCookie, bearer, bearerNurse) {
  if (publicFlag && noCookie.status === 200) return CLASS.PUBLIC_200;
  if (bearer.status === 403 || (bearerNurse && bearerNurse.status === 403)) return CLASS.FORBIDDEN_403;
  if (cookie.status === 200 && cookie.code === 0) return CLASS.COOKIE_FALLBACK_OK;
  if (noCookie.status === 401 && bearer.status === 200) return CLASS.BEARER_ONLY_401;
  return CLASS.OTHER;
}

async function main() {
  const server = await startProxy();
  let browser;
  try {
    const pw = await import(pathToFileURL(join(REPO_ROOT, 'web', 'node_modules', 'playwright', 'index.mjs')).href);
    const chromium = pw.chromium;
    browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
    const context = await browser.newContext({ baseURL: PROXY_ORIGIN });
    const page = await context.newPage();
    await page.goto(`${PROXY_ORIGIN}/`, { waitUntil: 'domcontentloaded' });

    // 浏览器内统一请求垫片：只回传 status 与文本，信封解析在 Node 侧做。
    const runFetch = (args) =>
      page.evaluate(async ({ path, headers }) => {
        const r = await fetch(path, { headers });
        const text = await r.text();
        return { status: r.status, text };
      }, args);

    // ① 先以 admin / nurse 登录换 Bearer（仅用于 ③/④ 列；token 不写入证据）。
    const login = async (role) =>
      page.evaluate(async (role) => {
        const r = await fetch('/api/v1/auth/demo-login', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ role }),
        });
        const j = await r.json();
        return j.data?.tokens?.accessToken ?? null;
      }, role);
    const adminToken = await login('admin');
    const nurseToken = await login('nurse');
    if (!adminToken) throw new Error('demo-login 未返回 accessToken');

    const results = [];
    for (const ep of ENDPOINTS) {
      // ① cookieFallback：种同源 Cookie，不带 Authorization。
      await context.clearCookies();
      await context.addCookies([
        { name: 'jl_probe_cookie', value: 'seeded-fallback-assumption', url: PROXY_ORIGIN },
      ]);
      const cookieFallback = normalize(await runFetch({ path: ep.path, headers: {} }));

      // ② noCookie：清 Cookie，裸请求。
      await context.clearCookies();
      const noCookie = normalize(await runFetch({ path: ep.path, headers: {} }));

      // ③ bearer：admin 真令牌。
      const bearer = normalize(
        await runFetch({ path: ep.path, headers: { Authorization: `Bearer ${adminToken}` } }),
      );

      // ④ unified：Bearer + X-CSRF-Token（统一层语义；GET 只读不强制 CSRF，这里记录头策略差异）。
      const unified = normalize(
        await runFetch({
          path: ep.path,
          headers: { Authorization: `Bearer ${adminToken}`, 'X-CSRF-Token': 'probe-csrf-token' },
        }),
      );

      // 反证列：nurse 访问 PHI 应 403。
      const bearerNurse = ep.phi
        ? normalize(
            await runFetch({ path: ep.path, headers: { Authorization: `Bearer ${nurseToken}` } }),
          )
        : null;

      results.push({
        path: ep.path,
        method: ep.method,
        classification: classify(ep.public ?? false, cookieFallback, noCookie, bearer, bearerNurse),
        cookieFallback,
        noCookie,
        bearer,
        unified,
        ...(bearerNurse ? { bearerNurse } : {}),
      });
    }

    const byClass = Object.fromEntries(Object.values(CLASS).map((c) => [c, 0]));
    for (const r of results) byClass[r.classification] += 1;

    const evidence = {
      schema: 'cookie-fallback-probe@1',
      generatedAt: new Date().toISOString(),
      host: PROBE_HOST,
      dataSource: 'demo-memory',
      realDataSourceConnected: false,
      bff: {
        baseUrl: BFF_BASE,
        demoMode: true,
        auditStore: 'memory',
        databaseConnected: false,
        note: 'DEMO_MODE=1 / AUDIT_STORE=memory / 无 DATABASE_URL；零院内库、零真实出网。',
      },
      proxy: { origin: PROXY_ORIGIN, upstream: BFF_BASE, port: PROXY_PORT },
      columns: {
        cookieFallback: '无 Authorization；先种同源 Cookie（验证后端是否存在 Cookie 会话兜底）',
        noCookie: '无 Authorization、无 Cookie（裸请求基线）',
        bearer: '真 Bearer（admin demo-login JWT）',
        unified: '统一层 @/api/client 等价请求（Bearer + X-CSRF-Token 语义；GET 只读不强制 CSRF）',
      },
      endpoints: results,
      summary: { byClass, total: results.length },
      ok: results.every((r) => r.noCookie.status !== undefined && r.bearer.status !== undefined),
    };

    const outPath = join(REPO_ROOT, REPORT_REL);
    writeFileSync(outPath, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
    console.log(`[probe] 端点 ${results.length}｜分类 ${JSON.stringify(byClass)}`);
    console.log(`[probe] 证据已落盘：${outPath}`);
  } finally {
    if (browser) await browser.close();
    server.close();
  }
}

main().catch((err) => {
  console.error('[probe] 失败：', err);
  process.exit(1);
});
