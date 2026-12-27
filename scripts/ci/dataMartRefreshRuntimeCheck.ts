/**
 * 健澜科技 jlmedaios - 数据集市「刷新」按钮运行态验收（loopback 自模拟 BFF，真实 HTTP）
 *
 * 覆盖对象：web/src/pages/admin/dataMart/List/index.tsx 的「刷新」按钮——
 * 第 11 批把该写动作从裸 fetch 迁到统一层 `@/api/client`（post），本脚本对迁移结果
 * 做**真实运行态**验收，而不是静态读码：
 *
 *  1. 在 127.0.0.1 上起一个最小 HTTP 服务模拟 BFF，三条路由：
 *       GET  /api/v1/admin/data-mart                  集市列表（旧 rowCount）
 *       GET  /api/v1/admin/data-mart/:name            集市详情 + 预览
 *       POST /api/v1/admin/data-mart/:name/refresh   手动刷新（新 rowCount）
 *  2. 用最小 DOM 桩（document.cookie / window.localStorage）预置登录态与 CSRF Cookie，
 *     取值**真实走** web/src/utils/cookie（getCsrfToken）与 web/src/utils/auth（tokenStorage）
 *     的读取逻辑，不在脚本里直接往请求头注入 token / CSRF。
 *  3. 加载真实 web/src/api/client，用与页面 refreshOne 完全相同的调用路径发请求，
 *     逐 header / 逐路径断言：方法 POST、路径正确、Authorization=Bearer <token>、
 *     X-CSRF-Token 与 Cookie 双提交一致、Content-Type=application/json、200 信封解包后
 *     rowCount 由旧值更新为新值。
 *
 * 隔离口径（强制）：
 *  - 只连 127.0.0.1 自模拟 BFF；不连院内库、不连真实 BFF 生产端口；
 *  - 不改 gate 阈值、不动 reports/ci 既有基线、不提交 git、不跑 gate:all。
 *
 * 降级点（客观做不到的步骤如实记 NOT_EXECUTED，不写成浏览器全链路通过）：
 *  - 独立 Bun/Node 进程没有 React 渲染环境，antd 页面无法挂载；
 *    「旧 rowCount → 新 rowCount」的 DOM/UI 更新在本脚本里 NOT_EXECUTED，
 *    由 web 侧 vitest + jsdom 组件测试
 *    web/src/pages/admin/dataMart/List/__tests__/refreshRuntime.test.tsx
 *    在真实 HTTP 到 loopback 下覆盖。
 *
 * 用法：
 *   bun run scripts/ci/dataMartRefreshRuntimeCheck.ts
 *   退出码：0 = 全部可执行断言 PASS；1 = 存在 FAIL（NOT_EXECUTED 不计失败）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { platform, version as nodeVersion, env, cwd } from 'node:process';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const PAGE_FILE = join(
  REPO_ROOT,
  'web',
  'src',
  'pages',
  'admin',
  'dataMart',
  'List',
  'index.tsx',
);
const REPORT_PATH = join(REPO_ROOT, 'reports', 'ci', 'datamart-refresh-runtime-20261227.json');

/** 预置种子值（仅测试桩数据，不来自任何真实会话/库） */
const SEED = {
  accessToken: 'test-access-token-jlan-001',
  refreshToken: 'test-refresh-rt-jlan-001',
  expiresIn: 3600,
  csrfToken: 'csrf-token-jlan-7f3a9c',
  martName: 'opd_daily',
  oldRowCount: 12034,
  newRowCount: 15877,
  oldLastRefreshed: '2026-12-27T08:00:00.000Z',
  newLastRefreshed: '2026-12-27T09:30:00.000Z',
} as const;

type AssertionStatus = 'PASS' | 'FAIL' | 'NOT_EXECUTED';

interface Assertion {
  id: string;
  name: string;
  status: AssertionStatus;
  expected: string;
  actual: string;
  detail?: string;
}

interface Degradation {
  id: string;
  reason: string;
  coveredBy: string;
}

interface RuntimeReport {
  schema: string;
  generatedAt: string;
  command: string;
  exitCode: number;
  environment: {
    runner: 'bun' | 'node';
    node: string;
    platform: string;
    cwd: string;
  };
  target: {
    page: string;
    handler: string;
    apiPath: string;
  };
  bff: {
    kind: 'loopback-mock';
    listen: string;
  };
  isolation: {
    connectedHospitalDb: boolean;
    connectedRealBffProd: boolean;
    note: string;
  };
  seedSources: {
    tokenSource: string;
    csrfSource: string;
  };
  assertions: Assertion[];
  degradations: Degradation[];
  summary: { total: number; passed: number; failed: number; notExecuted: number };
}

/* ------------------------------------------------------------------ */
/* 最小 DOM 桩：只实现 client/cookie/auth 读取链路真正用到的表面         */
/* ------------------------------------------------------------------ */

interface StubStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  clear(): void;
}

function installDomStubs(): { storage: StubStorage; cookie: Map<string, string> } {
  const storageMap = new Map<string, string>();
  const cookieJar = new Map<string, string>();

  const storage: StubStorage = {
    getItem: (key) => (storageMap.has(key) ? (storageMap.get(key) as string) : null),
    setItem: (key, value) => storageMap.set(key, String(value)),
    removeItem: (key) => storageMap.delete(key),
    clear: () => storageMap.clear(),
  };

  const documentStub = {
    get cookie(): string {
      return [...cookieJar].map(([k, v]) => `${k}=${v}`).join('; ');
    },
    set cookie(raw: string) {
      // 模拟浏览器 document.cookie 写入：首个 k=v 段生效；空值视为删除。
      const pair = raw.split(';')[0] ?? '';
      const eq = pair.indexOf('=');
      if (eq <= 0) return;
      const key = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (value === '') cookieJar.delete(key);
      else cookieJar.set(key, value);
    },
  };

  const windowStub = {
    localStorage: storage,
    location: { pathname: '/admin/data-mart', assign: (_url?: string | URL) => undefined },
  };

  const g = globalThis as unknown as {
    document: typeof documentStub;
    window: typeof windowStub;
    localStorage: StubStorage;
  };
  g.document = documentStub;
  g.window = windowStub;
  g.localStorage = storage;

  return { storage, cookie: cookieJar };
}

/* ------------------------------------------------------------------ */
/* 自模拟 BFF（loopback）                                                */
/* ------------------------------------------------------------------ */

interface CapturedRefresh {
  method?: string;
  url?: string;
  headers: Record<string, string>;
  body: string;
}

function buildMockMart(over: Partial<typeof SEED> = {}) {
  return {
    martName: SEED.martName,
    displayName: '门诊日运营',
    category: 'outpatient',
    sourceTable: 'dws_opd_daily_mart',
    refreshFreq: 'daily',
    rowCount: over.newRowCount ?? over.oldRowCount ?? SEED.oldRowCount,
    lastRefreshed: over.newLastRefreshed ?? over.oldLastRefreshed ?? SEED.oldLastRefreshed,
    status: 'ready',
    refreshCount: 17,
    description: '门诊日运营集市（loopback 桩数据）',
    preview: [
      { label: '门诊量', value: over.newRowCount ?? SEED.newRowCount, deltaPct: 6.3 },
    ],
  };
}

async function startMockBff() {
  const captured: CapturedRefresh = { headers: {}, body: '' };

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      const send = (status: number, data: unknown) => {
        res.statusCode = status;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ code: 0, message: 'ok', timestamp: new Date().toISOString(), data }));
      };

      const listPath = '/api/v1/admin/data-mart';
      const detailPath = `/api/v1/admin/data-mart/${SEED.martName}`;
      const refreshPath = `/api/v1/admin/data-mart/${SEED.martName}/refresh`;

      if (req.method === 'GET' && url.pathname === listPath) {
        send(200, { marts: [buildMockMart({ oldRowCount: SEED.oldRowCount })], total: 1 });
        return;
      }
      if (req.method === 'GET' && url.pathname === detailPath) {
        send(200, buildMockMart({ oldRowCount: SEED.oldRowCount }));
        return;
      }
      if (req.method === 'POST' && url.pathname === refreshPath) {
        captured.method = req.method;
        captured.url = url.pathname;
        captured.headers = Object.fromEntries(
          Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), String(v)]),
        );
        captured.body = body;
        send(200, { refresh: { refreshed: true }, mart: buildMockMart({ newRowCount: SEED.newRowCount }) });
        return;
      }
      res.statusCode = 404;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ code: 40400, message: 'not found (loopback mock)', data: null }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return { server, port, captured, close };
}

/* ------------------------------------------------------------------ */
/* 页面源码静态接线断言（降级层：确认 handler 走统一层、回写状态、无裸 fetch） */
/* ------------------------------------------------------------------ */

function sourceAssertions(source: string): Assertion[] {
  const importLine = /import\s*\{\s*get\s*,\s*post\s*\}\s*from\s*'@\/api\/client'/.test(source);
  const refreshCall = /post\s*<[^>]*>\(\s*`?\/admin\/data-mart\/\$\{martName\}\/refresh`?/.test(source);
  const writeBack = source.includes(
    'setMarts((prev) => prev.map((m) => (m.martName === mart.martName ? mart : m)))',
  );
  const rawFetch = /\bfetch\s*\(/.test(source);

  return [
    {
      id: 'source_import_unified_client',
      name: '页面从统一层 @/api/client 引入 post（不再裸 fetch）',
      status: importLine ? 'PASS' : 'FAIL',
      expected: "import { get, post } from '@/api/client'",
      actual: importLine ? 'import 语句存在' : '未找到统一层 post 引入',
    },
    {
      id: 'source_refresh_call_path',
      name: 'refreshOne 以 /admin/data-mart/:name/refresh 调用统一层 post',
      status: refreshCall ? 'PASS' : 'FAIL',
      expected: "post<...>(`/admin/data-mart/${martName}/refresh`)",
      actual: refreshCall ? '调用点存在' : '未找到刷新调用点',
    },
    {
      id: 'source_write_back_row',
      name: '刷新成功后按返回 mart 回写该行 rowCount/lastRefreshed',
      status: writeBack ? 'PASS' : 'FAIL',
      expected: 'setMarts 按 martName 映射回写服务端返回 mart',
      actual: writeBack ? '回写锚点存在' : '未找到回写锚点',
    },
    {
      id: 'source_no_raw_fetch',
      name: '页面刷新路径不存在裸 fetch 直连',
      status: rawFetch ? 'FAIL' : 'PASS',
      expected: '无 fetch( 调用',
      actual: rawFetch ? '发现裸 fetch(' : '未发现裸 fetch(',
    },
  ];
}

/* ------------------------------------------------------------------ */
/* 主流程                                                                */
/* ------------------------------------------------------------------ */

export interface RunOptions {
  /** 覆盖证据 JSON 落盘路径（单测注入临时目录时用）；缺省写仓库 reports/ci。 */
  reportPath?: string;
  /** 仅返回报告不落盘（单测复跑用）。 */
  writeReport?: boolean;
}

export async function runRuntimeCheck(options: RunOptions = {}): Promise<RuntimeReport> {
  const { reportPath = REPORT_PATH, writeReport = true } = options;
  const assertions: Assertion[] = [];
  const degradations: Degradation[] = [];

  const stub = installDomStubs();
  const bff = await startMockBff();

  // 统一层基址必须在加载 web/src/config 之前指向 loopback（相对基址在 Node 下不可解析）。
  env.VITE_API_BASE_URL = `http://127.0.0.1:${bff.port}/api/v1`;

  // 动态加载真实 web 源码（client / cookie / auth / storage），桩先于模块求值就位。
  const client = await import('@/api/client');
  const cookieUtil = await import('@/utils/cookie');
  const authUtil = await import('@/utils/auth');
  const storageUtil = await import('@/utils/storage');

  // 预置登录态与 CSRF：写真实 storage / document.cookie，读取链路走真实 utils。
  storageUtil.local.set('auth_tokens', {
    accessToken: SEED.accessToken,
    refreshToken: SEED.refreshToken,
    expiresIn: SEED.expiresIn,
  });
  (globalThis as unknown as { document: { cookie: string } }).document.cookie =
    `csrf-token=${SEED.csrfToken}`;

  // 读取链路自检：证明种子确实经真实 cookie/auth 读取逻辑拿到，而非脚本塞头。
  const readToken = authUtil.tokenStorage.getAccessToken();
  const readCsrf = cookieUtil.getCsrfToken();
  assertions.push({
    id: 'seed_readback_auth',
    name: 'token 经真实 tokenStorage（localStorage）读取一致',
    status: readToken === SEED.accessToken ? 'PASS' : 'FAIL',
    expected: SEED.accessToken,
    actual: readToken || '(空)',
  });
  assertions.push({
    id: 'seed_readback_csrf',
    name: 'CSRF 经真实 getCsrfToken（document.cookie）读取一致（双提交来源）',
    status: readCsrf === SEED.csrfToken ? 'PASS' : 'FAIL',
    expected: SEED.csrfToken,
    actual: readCsrf || '(空)',
  });

  // 1) 列表路由：确认旧 rowCount（作为刷新前基线）。
  const listPayload = await client.get<{ marts: Array<{ martName: string; rowCount: number }> }>(
    '/admin/data-mart',
  );
  const oldMart = listPayload.marts?.find((m) => m.martName === SEED.martName);
  assertions.push({
    id: 'list_old_rowcount',
    name: '列表路由返回刷新前旧 rowCount 基线',
    status: oldMart?.rowCount === SEED.oldRowCount ? 'PASS' : 'FAIL',
    expected: String(SEED.oldRowCount),
    actual: oldMart ? String(oldMart.rowCount) : '(未找到集市)',
  });

  // 2) 刷新：与页面 refreshOne 完全相同的统一层调用。
  const refreshPayload = await client.post<{
    mart?: { martName: string; rowCount: number; lastRefreshed: string | null };
  }>(`/admin/data-mart/${SEED.martName}/refresh`);

  const h = bff.captured.headers;
  const authorization = h['authorization'] ?? '';
  const csrfHeader = h['x-csrf-token'] ?? '';
  const contentType = h['content-type'] ?? '';

  assertions.push({
    id: 'refresh_method_post',
    name: '刷新请求方法为 POST',
    status: bff.captured.method === 'POST' ? 'PASS' : 'FAIL',
    expected: 'POST',
    actual: bff.captured.method ?? '(未捕获请求)',
  });
  assertions.push({
    id: 'refresh_path_correct',
    name: '刷新请求路径为 /api/v1/admin/data-mart/:name/refresh',
    status: bff.captured.url === `/api/v1/admin/data-mart/${SEED.martName}/refresh` ? 'PASS' : 'FAIL',
    expected: `/api/v1/admin/data-mart/${SEED.martName}/refresh`,
    actual: bff.captured.url ?? '(未捕获请求)',
  });
  assertions.push({
    id: 'refresh_authorization_bearer',
    name: 'Authorization 头为 Bearer <token>（token 来自 localStorage 真实读取）',
    status: authorization === `Bearer ${SEED.accessToken}` ? 'PASS' : 'FAIL',
    expected: `Bearer ${SEED.accessToken}`,
    actual: authorization || '(无头)',
  });
  assertions.push({
    id: 'refresh_csrf_double_submit',
    name: 'X-CSRF-Token 头与 document.cookie 中的 csrf-token 双提交一致',
    status: csrfHeader === SEED.csrfToken ? 'PASS' : 'FAIL',
    expected: SEED.csrfToken,
    actual: csrfHeader || '(无头)',
    detail: '头值来自 client 真实调用 getCsrfToken()，脚本未直接注入该头。',
  });
  assertions.push({
    id: 'refresh_content_type_json',
    name: 'Content-Type 为 application/json',
    status: contentType.split(';')[0].trim() === 'application/json' ? 'PASS' : 'FAIL',
    expected: 'application/json',
    actual: contentType || '(无头)',
  });

  const refreshedMart = refreshPayload.mart;
  assertions.push({
    id: 'refresh_response_rowcount_updated',
    name: '200 信封解包后返回 mart 的 rowCount 由旧值更新为新值',
    status: refreshedMart?.rowCount === SEED.newRowCount ? 'PASS' : 'FAIL',
    expected: `旧 ${SEED.oldRowCount} → 新 ${SEED.newRowCount}`,
    actual: refreshedMart ? String(refreshedMart.rowCount) : '(无 mart 返回)',
  });

  // 3) 页面源码接线断言（独立进程无法挂载 antd，此处以源码锚点兜底）。
  const source = readFileSync(PAGE_FILE, 'utf8');
  assertions.push(...sourceAssertions(source));

  // 4) 降级登记：React 渲染态的 UI 更新不在独立进程内执行。
  degradations.push({
    id: 'ui_rowcount_update',
    reason:
      '独立 Bun/Node 进程无 React/antd 渲染环境，页面组件树无法挂载；' +
      '“表格行内 rowCount 由旧值刷新为新值”的 UI 更新无法在本脚本内观察。',
    coveredBy:
      'web/src/pages/admin/dataMart/List/__tests__/refreshRuntime.test.tsx' +
      '（vitest + jsdom + RTL，真实 HTTP 到 loopback，渲染真实页面并点击「刷新」按钮断言 DOM 更新）',
  });
  assertions.push({
    id: 'ui_rowcount_update',
    name: 'UI 层 rowCount 旧值 → 新值渲染更新（antd 组件挂载后）',
    status: 'NOT_EXECUTED',
    expected: '表格渲染 12034 → 15877',
    actual: 'NOT_EXECUTED',
    detail: '见 degradations[ui_rowcount_update]；独立进程无浏览器/React 渲染环境。',
  });

  await bff.close();

  const summary = {
    total: assertions.length,
    passed: assertions.filter((a) => a.status === 'PASS').length,
    failed: assertions.filter((a) => a.status === 'FAIL').length,
    notExecuted: assertions.filter((a) => a.status === 'NOT_EXECUTED').length,
  };

  const report: RuntimeReport = {
    schema: 'datamart-refresh-runtime@1',
    generatedAt: new Date().toISOString(),
    command: 'bun run scripts/ci/dataMartRefreshRuntimeCheck.ts',
    exitCode: summary.failed > 0 ? 1 : 0,
    environment: {
      runner: typeof Bun !== 'undefined' ? 'bun' : 'node',
      node: nodeVersion,
      platform,
      cwd: cwd(),
    },
    target: {
      page: 'web/src/pages/admin/dataMart/List/index.tsx',
      handler: 'refreshOne',
      apiPath: '/admin/data-mart/:name/refresh',
    },
    bff: { kind: 'loopback-mock', listen: `127.0.0.1:${bff.port}` },
    isolation: {
      connectedHospitalDb: false,
      connectedRealBffProd: false,
      note: '仅 127.0.0.1 自模拟 BFF；未连院内库、未连真实 BFF 生产端口。',
    },
    seedSources: {
      tokenSource: "localStorage 键 jianlan:auth_tokens（经 web/src/utils/storage + auth）",
      csrfSource: 'document.cookie 的 csrf-token（经 web/src/utils/cookie）',
    },
    assertions,
    degradations,
    summary,
  };

  if (writeReport) {
    mkdirSync(join(reportPath, '..'), { recursive: true });
    writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8');
  }

  // 桩清理：避免污染同进程后续用例。
  delete (globalThis as Partial<{ document: unknown; window: unknown; localStorage: unknown }>).document;
  delete (globalThis as Partial<{ document: unknown; window: unknown; localStorage: unknown }>).window;
  delete (globalThis as Partial<{ document: unknown; window: unknown; localStorage: unknown }>).localStorage;
  void stub;

  return report;
}

/* 直接作为 CLI 执行 */
const invokedPath = process.argv[1] ? join(process.argv[1]) : '';
const selfPath = join(import.meta.dir, 'dataMartRefreshRuntimeCheck.ts');
const isDirectEntry = invokedPath === selfPath;

if (isDirectEntry) {
  runRuntimeCheck()
    .then((report) => {
      // eslint-disable-next-line no-console
      console.log(
        `[dataMartRefreshRuntimeCheck] exit=${report.exitCode} PASS=${report.summary.passed} ` +
          `FAIL=${report.summary.failed} NOT_EXECUTED=${report.summary.notExecuted}`,
      );
      process.exit(report.exitCode);
    })
    .catch((err: unknown) => {
      // eslint-disable-next-line no-console
      console.error('[dataMartRefreshRuntimeCheck] 运行异常：', err);
      process.exit(1);
    });
}
