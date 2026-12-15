/**
 * FHIR 网关一致性验收器（与厂商选型解耦）
 *
 * 用途：在 FHIR 网关选型 / 切换前，对候选网关做可核对的契约验收；不绑定任何厂商 SDK，
 * 所有证据来自真实 socket 往返（进程内 `node:http` stub 或显式 `--base-url`）。
 *
 * 红线：
 *  - 默认 `--self-test`：全部请求打到进程内 `node:http` stub（`listen(0, '127.0.0.1')`），
 *    真 socket、零真实出网；`externalRequests` 必须为 0；任何非 loopback host 计入 externalRequests。
 *  - `--base-url=<url>`：对真实候选网关跑；仅当显式给出非 loopback 地址时才允许出网；
 *    loopback 白名单：`127.0.0.1` / `localhost` / `::1`（含 `[::1]`）。
 *  - 不连数据库、不读 DSN、不打印任何凭据；不下载依赖；判定不写死，全部由往返结果得出。
 *
 * 三态语义：
 *  - PASS：能力存在且符合契约；
 *  - FAIL：能力看似存在但违反契约（如 OperationOutcome 缺 severity、条件请求头被忽略、
 *    `_count` 未生效、Bundle 形状错、响应类型错）；
 *  - UNSUPPORTED：能力根本未提供（如无 ETag / 无条件读取能力、无标准错误体），
 *    不算通过也不算失败，风险写进「不满足后果」列。
 *
 * 退出码（`process.exitCode`，不调用 `process.exit`；Bun 下同步 exit 会丢 stdout）：
 *  - 0：全部 PASS，或含 UNSUPPORTED 但无 FAIL；
 *  - 1：存在任意 FAIL（自检反证未咬住缺陷同样按 1 处理）；
 *  - 2：参数错误。
 *
 * 用法：
 *  bun run scripts/ci/fhir-gateway-conformance.ts --self-test
 *  bun run scripts/ci/fhir-gateway-conformance.ts --base-url=http://127.0.0.1:9090/r4 [--json=report.json]
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { writeFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

/** 响应体体积上限（与传输层 `FHIR_HTTP_MAX_BODY_BYTES` 同口径：8 MiB） */
const MAX_BODY_BYTES = 8 * 1024 * 1024;

/** 分页 `next` 默认最大跟随跳数（与 `FHIR_HTTP_MAX_PAGINATION_HOPS` 同口径：3 跳） */
const MAX_PAGINATION_HOPS = 3;

/** 自检挂起探针阈值（ms）；真实网关阈值沿用 `PROFILE_READ_TIMEOUT_MS` */
const SELF_TEST_TIMEOUT_MS = 300;

/** 只接受的 FHIR 响应类型 */
const FHIR_ACCEPT = 'application/fhir+json';

/** loopback 白名单（含 IPv6 方括号形态） */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** 已知合法的错误码分类（401/403 鉴权、404 无条目、429 限流、500 服务故障） */
const STATUS_CLASS: Readonly<Record<number, string>> = {
  401: 'AUTH',
  403: 'AUTH',
  404: 'NOT_FOUND',
  429: 'RATE_LIMIT',
  500: 'SERVER_ERROR',
};

/** 判定三态 */
export type Verdict = 'PASS' | 'FAIL' | 'UNSUPPORTED';

/** 单项证据：实际发出几次请求、收到什么状态码/头、判定码与细节 */
export interface CheckEvidence {
  readonly requestsMade: number;
  readonly observedStatuses: readonly number[];
  readonly observedHeaders: Readonly<Record<string, string>>;
  readonly verdictCode: string;
  readonly detail: string;
}

/** 单项验收结果 */
export interface CheckReport {
  readonly id: string;
  readonly name: string;
  readonly status: Verdict;
  readonly consequence: string;
  readonly evidence: CheckEvidence;
}

/** 反证（劣质网关）结果 */
export interface NegativeControlReport {
  /** 自检反证是否咬住全部缺陷：劣质网关不得有任何一项静默 PASS */
  readonly detected: boolean;
  readonly findings: readonly CheckReport[];
}

/** 机器可读总报告 */
export interface ConformanceReport {
  readonly generatedAt: string;
  readonly mode: 'self-test' | 'base-url';
  readonly baseUrl: string;
  readonly loopback: boolean;
  readonly externalRequests: number;
  readonly summary: { readonly pass: number; readonly fail: number; readonly unsupported: number };
  readonly checks: readonly CheckReport[];
  readonly negativeControl: NegativeControlReport | null;
}

/* -------------------------------------------------------------------------- */
/* 入站记录与出网计数                                                          */
/* -------------------------------------------------------------------------- */

type AbortKind = 'none' | 'timeout' | 'body-too-large' | 'connection-error';

interface ProbeOutcome {
  readonly url: string;
  readonly host: string;
  readonly status: number | null;
  readonly aborted: AbortKind;
  readonly bytesRead: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly bodyText: string;
  readonly elapsedMs: number;
  readonly errorName: string | null;
}

/** 出站探针：记录每次请求的 URL/host/状态；非 loopback 计入 externalRequests */
class ProbeRecorder {
  private readonly outcomes: ProbeOutcome[] = [];

  get requestsMade(): number {
    return this.outcomes.length;
  }

  get externalRequests(): number {
    return this.outcomes.filter((outcome) => !isLoopbackHost(outcome.host)).length;
  }

  record(outcome: ProbeOutcome): void {
    this.outcomes.push(outcome);
  }

  statuses(): readonly (number | null)[] {
    return this.outcomes.map((outcome) => outcome.status);
  }
}

function normalizeHost(host: string): string {
  return host.replace(/^\[|\]$/g, '').toLowerCase();
}

/** loopback 白名单判定（127.0.0.1 / localhost / ::1 / [::1]） */
export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(normalizeHost(host));
}

/** 状态码 → 验收分类；未登记状态归 `UNKNOWN`（不猜分类） */
export function mapStatusToClass(status: number): string {
  return STATUS_CLASS[status] ?? 'UNKNOWN';
}

/* -------------------------------------------------------------------------- */
/* 探针 GET（超时保护 + 体积上限，与传输层同口径）                              */
/* -------------------------------------------------------------------------- */

interface ProbeOptions {
  readonly headers?: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
}

/**
 * 发起一次只读 GET（原始 `node:http` 客户端，保留 304/412 等原始状态码）：
 *  - 不跟随重定向；
 *  - 超时由 AbortController 等价的定时器销毁连接；
 *  - 流式累计字节，超 `MAX_BODY_BYTES` 立即销毁读取；
 *  - 不抛异常给检查项，把超时/超限/连接错误收敛到 `aborted` 字段供判定。
 */
async function probeGet(
  baseUrl: string,
  path: string,
  options: ProbeOptions,
  recorder: ProbeRecorder,
): Promise<ProbeOutcome> {
  const url = new URL(path, baseUrl).toString();
  const parsed = new URL(url);
  const started = Date.now();
  const headers: Record<string, string> = { accept: FHIR_ACCEPT, ...(options.headers ?? {}) };

  let status: number | null = null;
  let aborted: AbortKind = 'none';
  let bodyText = '';
  let bytesRead = 0;
  const respHeaders: Record<string, string> = {};
  let errorName: string | null = null;
  const chunks: Buffer[] = [];

  let resolvePromise: () => void = () => undefined;

  const req = httpRequest({
    hostname: parsed.hostname,
    port: parsed.port,
    path: `${parsed.pathname}${parsed.search}`,
    method: 'GET',
    headers,
  });
  const timer = setTimeout(() => {
    aborted = 'timeout';
    req.destroy();
    resolvePromise();
  }, options.timeoutMs);

  await new Promise<void>((resolve) => {
    resolvePromise = resolve;
    req.on('response', (res) => {
      status = res.statusCode ?? null;
      for (const [key, value] of Object.entries(res.headers)) {
        respHeaders[key.toLowerCase()] = Array.isArray(value) ? value.join(',') : (value ?? '');
      }
      const declared = Number(respHeaders['content-length'] ?? Number.NaN);
      if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
        aborted = 'body-too-large';
        res.resume();
        res.on('end', resolve);
        res.on('error', () => resolve);
        return;
      }
      res.on('data', (chunk: Buffer) => {
        bytesRead += chunk.byteLength;
        if (bytesRead > MAX_BODY_BYTES) {
          aborted = 'body-too-large';
          req.destroy();
          resolve();
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', resolve);
      res.on('error', () => resolve);
    });
    req.on('error', (error: NodeJS.ErrnoException) => {
      errorName = error.name;
      if (aborted === 'none') aborted = 'connection-error';
      resolve();
    });
    req.end();
  });
  clearTimeout(timer);

  // 闭包内赋值不被控制流分析跟踪，这里显式回到联合类型再比较
  const finalAborted = aborted as AbortKind;
  if (finalAborted !== 'body-too-large') {
    bodyText = Buffer.concat(chunks).toString('utf-8');
  }

  const outcome: ProbeOutcome = {
    url,
    host: parsed.hostname,
    status,
    aborted,
    bytesRead,
    headers: respHeaders,
    bodyText,
    elapsedMs: Date.now() - started,
    errorName,
  };
  recorder.record(outcome);
  return outcome;
}

/* -------------------------------------------------------------------------- */
/* 分页跟随（检查项侧：相对/绝对 next、跳数上限、循环检测、同源约束）           */
/* -------------------------------------------------------------------------- */

type FollowStopped = 'end' | 'hops-limit' | 'cycle' | 'malformed' | 'cross-origin';

interface FollowOutcome {
  readonly hops: number;
  readonly urls: readonly string[];
  readonly stopped: FollowStopped;
  readonly entries: number;
  readonly headers: readonly Readonly<Record<string, string>>[];
}

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function countEntries(body: unknown): number {
  const bundle = body as { entry?: unknown[] } | null;
  return bundle !== null && Array.isArray(bundle.entry) ? bundle.entry.length : 0;
}

/** 从 Bundle.link[] 或 RFC 5988 `Link` 头取 `rel=next` 的 URL；取不到返回 null */
function extractNext(body: unknown, linkHeader: string | null, currentUrl: string): string | null {
  const bundle = body as { link?: Array<{ relation?: string; url?: string }> } | null;
  if (bundle !== null && Array.isArray(bundle.link)) {
    const nextLinks = bundle.link.filter((link) => link !== null && link.relation === 'next');
    const first = nextLinks[0];
    if (first !== undefined && typeof first.url === 'string') return first.url;
  }
  if (linkHeader !== null && linkHeader.trim() !== '') {
    const match = /<([^>]+)>\s*;\s*rel\s*=\s*"([^"]*)"/i.exec(linkHeader);
    if (match !== null && match[2]?.toLowerCase().split(/\s+/).includes('next')) return match[1];
  }
  void currentUrl;
  return null;
}

/**
 * 检查项侧分页跟随器：
 *  - 相对/绝对 next 都解析；跨 origin 停止（防 SSRF）；
 *  - 已访问 URL 逐字判重（循环检测）；
 *  - 跳数超 `maxHops` 停止（请求数有上界）。
 */
async function followNext(
  target: string,
  startPath: string,
  recorder: ProbeRecorder,
  maxHops: number,
): Promise<FollowOutcome> {
  const visited = new Set<string>();
  let current = new URL(startPath, target).toString();
  let hops = 0;
  let entries = 0;
  const urls: string[] = [];
  const headers: Record<string, string>[] = [];

  for (;;) {
    if (visited.has(current)) {
      return { hops, urls, stopped: 'cycle', entries, headers };
    }
    visited.add(current);
    urls.push(current);

    const rel = current.startsWith(target) ? current.slice(target.length) : current;
    const outcome = await probeGet(target, rel, { timeoutMs: SELF_TEST_TIMEOUT_MS }, recorder);
    headers.push(outcome.headers);
    if (outcome.aborted !== 'none' || outcome.status === null) {
      return { hops, urls, stopped: 'malformed', entries, headers };
    }
    const body = safeJsonParse(outcome.bodyText);
    entries += countEntries(body);
    const nextLink = extractNext(body, outcome.headers['link'] ?? null, current);
    if (nextLink === null) {
      return { hops, urls, stopped: 'end', entries, headers };
    }
    let nextUrl: URL;
    try {
      nextUrl = new URL(nextLink, current);
    } catch {
      return { hops, urls, stopped: 'malformed', entries, headers };
    }
    if (nextUrl.origin !== new URL(target).origin) {
      return { hops, urls, stopped: 'cross-origin', entries, headers };
    }
    hops += 1;
    if (hops > maxHops) {
      return { hops, urls, stopped: 'hops-limit', entries, headers };
    }
    current = nextUrl.toString();
  }
}

/* -------------------------------------------------------------------------- */
/* 进程内 stub（参考网关 / 劣质网关两套行为）                                    */
/* -------------------------------------------------------------------------- */

interface StubRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
}

type StubHandler = (req: IncomingMessage, res: ServerResponse, url: URL) => void | Promise<void>;

interface LoopbackStub {
  readonly origin: string;
  readonly requests: readonly StubRequest[];
  setHandler(handler: StubHandler): void;
  stop(): Promise<void>;
}

async function startStub(handler: StubHandler | null): Promise<LoopbackStub> {
  const requests: StubRequest[] = [];
  let current: StubHandler = handler ?? (() => undefined);
  const sockets = new Set<Socket>();

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const headers: Record<string, string | undefined> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      headers[key.toLowerCase()] = Array.isArray(value) ? value.join(',') : value;
    }
    requests.push({ method: req.method ?? '', path: `${url.pathname}${url.search}`, headers });
    Promise.resolve(current(req, res, url)).catch(() => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('stub handler error');
      }
    });
  });

  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;

  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    setHandler(next) {
      current = next;
    },
    stop() {
      return new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
    },
  };
}

function entry(id: string, resourceType: string): { resource: Record<string, unknown> } {
  return { resource: { resourceType, id } };
}

function writeBundle(
  res: ServerResponse,
  entries: readonly unknown[],
  link?: readonly unknown[],
  extraHeaders: Readonly<Record<string, string>> = {},
): void {
  const body: Record<string, unknown> = { resourceType: 'Bundle', type: 'collection', entry: entries };
  if (link !== undefined) body.link = link;
  res.writeHead(200, { 'content-type': `${FHIR_ACCEPT}; charset=utf-8`, ...extraHeaders });
  res.end(JSON.stringify(body));
}

function writeOutcome(
  res: ServerResponse,
  status: number,
  issues: readonly unknown[],
  extraHeaders: Readonly<Record<string, string>> = {},
): void {
  const body = JSON.stringify({ resourceType: 'OperationOutcome', issue: issues });
  res.writeHead(status, { 'content-type': `${FHIR_ACCEPT}; charset=utf-8`, ...extraHeaders });
  res.end(body);
}

/** 参考网关：契约全部合规，供自检主判定（应全部 PASS / 无 FAIL） */
function goodStubHandler(origin: string): StubHandler {
  return (_req, res, url) => {
    const page = url.searchParams.get('page');
    switch (url.pathname) {
      case '/rel': {
        if (page === '2') {
          writeBundle(res, [entry('c2', 'Condition')]);
          return;
        }
        writeBundle(res, [entry('o1', 'Observation')], [{ relation: 'next', url: '/rel?page=2' }]);
        return;
      }
      case '/abs': {
        if (page === '2') {
          writeBundle(res, [entry('c2', 'Condition')]);
          return;
        }
        writeBundle(res, [entry('o1', 'Observation')], [{ relation: 'next', url: `${origin}/abs?page=2` }]);
        return;
      }
      case '/infinite': {
        const n = Number(page ?? '1');
        writeBundle(
          res,
          [entry(`o${n}`, 'Observation')],
          [{ relation: 'next', url: `${origin}/infinite?page=${n + 1}` }],
        );
        return;
      }
      case '/cycle': {
        if (page === '2') {
          writeBundle(res, [entry('c2', 'Condition')], [{ relation: 'next', url: '/cycle' }]);
          return;
        }
        writeBundle(res, [entry('o1', 'Observation')], [{ relation: 'next', url: '/cycle?page=2' }]);
        return;
      }
      case '/err/401':
        writeOutcome(res, 401, [{ severity: 'error', code: 'login-expired', diagnostics: 'token expired' }]);
        return;
      case '/err/403':
        writeOutcome(res, 403, [{ severity: 'error', code: 'forbidden', diagnostics: 'no role' }]);
        return;
      case '/err/404':
        writeOutcome(res, 404, [{ severity: 'information', code: 'not-found', diagnostics: 'patient not found' }]);
        return;
      case '/err/429':
        writeOutcome(
          res,
          429,
          [{ severity: 'warning', code: 'rate-limited', diagnostics: 'too many requests' }],
          { 'retry-after': '3' },
        );
        return;
      case '/err/500':
        writeOutcome(res, 500, [{ severity: 'fatal', code: 'server-error', diagnostics: 'internal error' }]);
        return;
      case '/Patient/p1': {
        const ifNoneMatch = String(_req.headers['if-none-match'] ?? '');
        const ifMatch = String(_req.headers['if-match'] ?? '');
        if (ifMatch !== '') {
          res.writeHead(412, { 'content-type': `${FHIR_ACCEPT}; charset=utf-8`, etag: 'W/"v1"' });
          res.end(
            JSON.stringify({
              resourceType: 'OperationOutcome',
              issue: [{ severity: 'error', code: 'etag-mismatch' }],
            }),
          );
          return;
        }
        if (ifNoneMatch === 'W/"v1"') {
          res.writeHead(304, { etag: 'W/"v1"' });
          res.end();
          return;
        }
        writeBundle(res, [entry('p1', 'Patient')], undefined, { etag: 'W/"v1"' });
        return;
      }
      case '/hang':
        // 故意挂起不响应：由 AbortController 超时中止，验证超时保护
        return;
      case '/big': {
        res.writeHead(200, { 'content-type': `${FHIR_ACCEPT}; charset=utf-8` });
        const chunk = Buffer.alloc(64 * 1024, 120);
        // 129 × 64KiB = 8,454,912 字节 > 8,388,608（8MiB），由真实字节流累计触发上限
        for (let i = 0; i < 129; i += 1) res.write(chunk);
        res.end();
        return;
      }
      case '/_everything': {
        const count = Number(url.searchParams.get('_count') ?? '0');
        const size = count > 0 ? count : 2;
        writeBundle(res, Array.from({ length: size }, (_, i) => entry(`e${i + 1}`, 'Observation')));
        return;
      }
      default:
        writeOutcome(res, 404, [{ severity: 'information', code: 'not-found' }]);
    }
  };
}

/** 劣质网关（反证）：_count 不生效、缺 resourceType、无条件请求、OperationOutcome 残缺、HTML 错误页 */
function badStubHandler(): StubHandler {
  return (_req, res, url) => {
    switch (url.pathname) {
      case '/_everything': {
        // _count 被忽略：无论要几条都回 5 条
        res.writeHead(200, { 'content-type': `${FHIR_ACCEPT}; charset=utf-8` });
        res.end(
          JSON.stringify({
            resourceType: 'Bundle',
            type: 'collection',
            entry: Array.from({ length: 5 }, (_, i) => entry(`b${i + 1}`, 'Observation')),
          }),
        );
        return;
      }
      case '/Patient/p1': {
        // 缺 resourceType；不回 ETag，无条件请求能力；错误页用 HTML 类型
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(JSON.stringify({ entry: [] }));
        return;
      }
      case '/err/404': {
        // OperationOutcome 形状残缺：issue 缺 severity
        res.writeHead(200, { 'content-type': `${FHIR_ACCEPT}; charset=utf-8` });
        res.end(JSON.stringify({ resourceType: 'OperationOutcome', issue: [{ code: 'not-found' }] }));
        return;
      }
      case '/bad-content-type': {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<html>gateway error</html>');
        return;
      }
      default: {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('ok');
      }
    }
  };
}

/* -------------------------------------------------------------------------- */
/* 检查项构造                                                                  */
/* -------------------------------------------------------------------------- */

function makeEvidence(
  recorder: ProbeRecorder,
  before: number,
  headers: Readonly<Record<string, string>>,
  verdictCode: string,
  detail: string,
): CheckEvidence {
  return {
    requestsMade: recorder.requestsMade - before,
    observedStatuses: recorder
      .statuses()
      .slice(before)
      .filter((status): status is number => status !== null),
    observedHeaders: headers,
    verdictCode,
    detail,
  };
}

function pass(id: string, name: string, consequence: string, evidence: CheckEvidence): CheckReport {
  return { id, name, status: 'PASS', consequence, evidence };
}

function fail(id: string, name: string, consequence: string, evidence: CheckEvidence): CheckReport {
  return { id, name, status: 'FAIL', consequence, evidence };
}

function unsupported(id: string, name: string, consequence: string, evidence: CheckEvidence): CheckReport {
  return { id, name, status: 'UNSUPPORTED', consequence, evidence };
}

/** 检查项 1：Bundle 必需字段（resourceType=Bundle、type、entry 形状） */
async function checkBundleShape(target: string, recorder: ProbeRecorder): Promise<CheckReport> {
  const before = recorder.requestsMade;
  const outcome = await probeGet(target, '/Patient/p1', { timeoutMs: SELF_TEST_TIMEOUT_MS }, recorder);
  const detailBase = `status=${outcome.status}; contentType=${outcome.headers['content-type'] ?? '(none)'}`;

  if (outcome.aborted !== 'none' || outcome.status === null) {
    return fail(
      'BUNDLE_SHAPE',
      'Bundle 必需字段',
      'Bundle 形状不规范会让画像装配层解析失败或静默丢条目，上线后患者数据缺失或过期。',
      makeEvidence(recorder, before, outcome.headers, 'FAIL', `${detailBase}；请求未成功（aborted=${outcome.aborted}）`),
    );
  }

  const body = safeJsonParse(outcome.bodyText);
  const bundle = body as { resourceType?: unknown; type?: unknown; entry?: unknown } | null;
  if (bundle === null || bundle.resourceType !== 'Bundle') {
    return fail(
      'BUNDLE_SHAPE',
      'Bundle 必需字段',
      'Bundle 形状不规范会让画像装配层解析失败或静默丢条目，上线后患者数据缺失或过期。',
      makeEvidence(
        recorder,
        before,
        outcome.headers,
        'FAIL',
        `${detailBase}；body 非 Bundle（resourceType=${String(bundle?.resourceType ?? '缺失')}）`,
      ),
    );
  }
  if (typeof bundle.type !== 'string' || !Array.isArray(bundle.entry)) {
    return fail(
      'BUNDLE_SHAPE',
      'Bundle 必需字段',
      'Bundle 形状不规范会让画像装配层解析失败或静默丢条目，上线后患者数据缺失或过期。',
      makeEvidence(recorder, before, outcome.headers, 'FAIL', `${detailBase}；type/entry 形状不合规（type=${String(bundle.type)}）`),
    );
  }
  return pass(
    'BUNDLE_SHAPE',
    'Bundle 必需字段',
    'Bundle 形状不规范会让画像装配层解析失败或静默丢条目，上线后患者数据缺失或过期。',
    makeEvidence(recorder, before, outcome.headers, 'PASS', `${detailBase}；entry=${bundle.entry.length} 条`),
  );
}

/** 检查项 2：`_count` 生效性（请求 N 条是否真的回 N 条） */
async function checkCountHonored(target: string, recorder: ProbeRecorder): Promise<CheckReport> {
  const before = recorder.requestsMade;
  const outcome = await probeGet(target, '/_everything?_count=3', { timeoutMs: SELF_TEST_TIMEOUT_MS }, recorder);
  const body = safeJsonParse(outcome.bodyText);
  const returned = countEntries(body);
  const detail = `_count=3；实际回 ${returned} 条；status=${outcome.status}; aborted=${outcome.aborted}`;

  if (outcome.aborted !== 'none' || outcome.status === null) {
    return fail(
      'COUNT_HONORED',
      '_count 生效性',
      '_count 不生效时单页回包过大，触发体积上限与超时，分页拉取不可控。',
      makeEvidence(recorder, before, outcome.headers, 'FAIL', detail),
    );
  }
  if (returned !== 3) {
    return fail(
      'COUNT_HONORED',
      '_count 生效性',
      '_count 不生效时单页回包过大，触发体积上限与超时，分页拉取不可控。',
      makeEvidence(recorder, before, outcome.headers, 'FAIL', detail),
    );
  }
  return pass(
    'COUNT_HONORED',
    '_count 生效性',
    '_count 不生效时单页回包过大，触发体积上限与超时，分页拉取不可控。',
    makeEvidence(recorder, before, outcome.headers, 'PASS', detail),
  );
}

/** 取分页跟随最后一跳的响应头（供证据列核对） */
function followHeaders(follow: FollowOutcome): Readonly<Record<string, string>> {
  return follow.headers[follow.headers.length - 1] ?? {};
}

/** 检查项 3：相对链接 `next` 跟随 */
async function checkPaginationRelative(target: string, recorder: ProbeRecorder): Promise<CheckReport> {
  const before = recorder.requestsMade;
  const follow = await followNext(target, '/rel', recorder, MAX_PAGINATION_HOPS);
  const ok = follow.stopped === 'end' && follow.hops === 1 && follow.entries === 2;
  const detail = `stopped=${follow.stopped}; hops=${follow.hops}; entries=${follow.entries}; urls=${follow.urls.length}`;
  return ok
    ? pass(
        'PAG_REL_NEXT',
        '相对链接 next 跟随',
        'next 链接无法跟随会导致跨页条目被截断，患者历史记录不全。',
        makeEvidence(recorder, before, followHeaders(follow), 'PASS', detail),
      )
    : fail(
        'PAG_REL_NEXT',
        '相对链接 next 跟随',
        'next 链接无法跟随会导致跨页条目被截断，患者历史记录不全。',
        makeEvidence(recorder, before, followHeaders(follow), 'FAIL', detail),
      );
}

/** 检查项 4：绝对链接 `next` 跟随（同源） */
async function checkPaginationAbsolute(target: string, recorder: ProbeRecorder): Promise<CheckReport> {
  const before = recorder.requestsMade;
  const follow = await followNext(target, '/abs', recorder, MAX_PAGINATION_HOPS);
  const ok = follow.stopped === 'end' && follow.hops === 1;
  const detail = `stopped=${follow.stopped}; hops=${follow.hops}; entries=${follow.entries}; urls=${follow.urls.length}`;
  return ok
    ? pass(
        'PAG_ABS_NEXT',
        '绝对链接 next 跟随',
        'next 链接无法跟随会导致跨页条目被截断，患者历史记录不全。',
        makeEvidence(recorder, before, followHeaders(follow), 'PASS', detail),
      )
    : fail(
        'PAG_ABS_NEXT',
        '绝对链接 next 跟随',
        'next 链接无法跟随会导致跨页条目被截断，患者历史记录不全。',
        makeEvidence(recorder, before, followHeaders(follow), 'FAIL', detail),
      );
}

/** 检查项 5：分页跳数上限（请求数有上界，不无限翻页） */
async function checkPaginationHopLimit(target: string, recorder: ProbeRecorder): Promise<CheckReport> {
  const before = recorder.requestsMade;
  const follow = await followNext(target, '/infinite', recorder, MAX_PAGINATION_HOPS);
  const requests = recorder.requestsMade - before;
  const ok = follow.stopped === 'hops-limit' && requests === MAX_PAGINATION_HOPS + 1;
  const detail = `stopped=${follow.stopped}; hops=${follow.hops}; requests=${requests}; maxHops=${MAX_PAGINATION_HOPS}`;
  return ok
    ? pass(
        'PAG_HOPS_LIMIT',
        '分页跳数上限',
        '跳数无上限会在异常上游上无限翻页，拖垮网关与本服务。',
        makeEvidence(recorder, before, followHeaders(follow), 'PASS', detail),
      )
    : fail(
        'PAG_HOPS_LIMIT',
        '分页跳数上限',
        '跳数无上限会在异常上游上无限翻页，拖垮网关与本服务。',
        makeEvidence(recorder, before, followHeaders(follow), 'FAIL', detail),
      );
}

/** 检查项 6：循环检测（A→B→A 拒跟，请求数有上界） */
async function checkPaginationCycle(target: string, recorder: ProbeRecorder): Promise<CheckReport> {
  const before = recorder.requestsMade;
  const follow = await followNext(target, '/cycle', recorder, MAX_PAGINATION_HOPS);
  const requests = recorder.requestsMade - before;
  const ok = follow.stopped === 'cycle' && requests === 2;
  const detail = `stopped=${follow.stopped}; hops=${follow.hops}; requests=${requests}`;
  return ok
    ? pass(
        'PAG_CYCLE_DETECT',
        '循环检测',
        '循环 next 不识别会死循环翻页，请求失控。',
        makeEvidence(recorder, before, followHeaders(follow), 'PASS', detail),
      )
    : fail(
        'PAG_CYCLE_DETECT',
        '循环检测',
        '循环 next 不识别会死循环翻页，请求失控。',
        makeEvidence(recorder, before, followHeaders(follow), 'FAIL', detail),
      );
}

/** 检查项 7：OperationOutcome 形状（issue[].severity/code/diagnostics 齐备性） */
async function checkOperationOutcome(target: string, recorder: ProbeRecorder): Promise<CheckReport> {
  const before = recorder.requestsMade;
  const outcome = await probeGet(target, '/err/404', { timeoutMs: SELF_TEST_TIMEOUT_MS }, recorder);
  const body = safeJsonParse(outcome.bodyText);
  const outcomeBody = body as { resourceType?: unknown; issue?: Array<{ severity?: unknown; code?: unknown; diagnostics?: unknown }> } | null;

  if (outcomeBody === null || outcomeBody.resourceType !== 'OperationOutcome') {
    return unsupported(
      'OPERATION_OUTCOME',
      'OperationOutcome 形状',
      '缺结构化错误信息无法区分鉴权失败/无条目/服务故障，故障定位时间拉长。',
      makeEvidence(
        recorder,
        before,
        outcome.headers,
        'UNSUPPORTED',
        `status=${outcome.status}；未返回标准 OperationOutcome（resourceType=${String(outcomeBody?.resourceType ?? '缺失')}）`,
      ),
    );
  }

  const issues = Array.isArray(outcomeBody.issue) ? outcomeBody.issue : [];
  const malformed = issues.filter((issue) => typeof issue.severity !== 'string' || typeof issue.code !== 'string');
  const diagnosticsCount = issues.filter((issue) => typeof issue.diagnostics === 'string').length;
  const detail = `issues=${issues.length}; 缺 severity/code=${malformed.length}; diagnostics=${diagnosticsCount}/${issues.length}; status=${outcome.status}`;

  if (issues.length === 0 || malformed.length > 0) {
    return fail(
      'OPERATION_OUTCOME',
      'OperationOutcome 形状',
      '缺结构化错误信息无法区分鉴权失败/无条目/服务故障，故障定位时间拉长。',
      makeEvidence(recorder, before, outcome.headers, 'FAIL', detail),
    );
  }
  return pass(
    'OPERATION_OUTCOME',
    'OperationOutcome 形状',
    '缺结构化错误信息无法区分鉴权失败/无条目/服务故障，故障定位时间拉长。',
    makeEvidence(recorder, before, outcome.headers, 'PASS', detail),
  );
}

/** 检查项 8：错误码语义映射（401/403/404/429/500 → 判定分类） */
async function checkStatusSemantics(target: string, recorder: ProbeRecorder): Promise<CheckReport> {
  const before = recorder.requestsMade;
  const probes: readonly { path: string; status: number }[] = [
    { path: '/err/401', status: 401 },
    { path: '/err/403', status: 403 },
    { path: '/err/404', status: 404 },
    { path: '/err/429', status: 429 },
    { path: '/err/500', status: 500 },
  ];
  const mappings: string[] = [];
  const observed: number[] = [];
  let unknown = 0;
  let lastHeaders: Readonly<Record<string, string>> = {};

  for (const probe of probes) {
    const outcome = await probeGet(target, probe.path, { timeoutMs: SELF_TEST_TIMEOUT_MS }, recorder);
    lastHeaders = outcome.headers;
    if (outcome.status === null) {
      mappings.push(`${probe.status}→${outcome.aborted}`);
      continue;
    }
    observed.push(outcome.status);
    const klass = mapStatusToClass(outcome.status);
    if (klass === 'UNKNOWN') unknown += 1;
    mappings.push(`${outcome.status}→${klass}`);
  }

  const detail = `mapping=${mappings.join('; ')}; observed=${observed.join(',')}; unknown=${unknown}`;
  const ok = unknown === 0 && observed.length === probes.length;
  return ok
    ? pass(
        'ERR_STATUS_SEMANTICS',
        '错误码语义映射',
        '状态码归类错位会让熔断、重试与权限提示失配，误放大或误吞故障。',
        makeEvidence(recorder, before, lastHeaders, 'PASS', detail),
      )
    : fail(
        'ERR_STATUS_SEMANTICS',
        '错误码语义映射',
        '状态码归类错位会让熔断、重试与权限提示失配，误放大或误吞故障。',
        makeEvidence(recorder, before, lastHeaders, 'FAIL', detail),
      );
}

/** 检查项 9：ETag / 条件请求（If-None-Match 304、If-Match 412） */
async function checkConditionalRequest(target: string, recorder: ProbeRecorder): Promise<CheckReport> {
  const before = recorder.requestsMade;
  const first = await probeGet(target, '/Patient/p1', { timeoutMs: SELF_TEST_TIMEOUT_MS }, recorder);
  const etag = first.headers['etag'] ?? '';

  if (etag === '') {
    return unsupported(
      'CONDITIONAL_REQUEST',
      'ETag / 条件请求',
      '不支持条件读取则无法缓存未变化整包，重复拉取放大带宽与网关负载；条件语义错会带来脏读/覆盖风险。',
      makeEvidence(
        recorder,
        before,
        first.headers,
        'UNSUPPORTED',
        `status=${first.status}；首包未返回 ETag（无条件读取能力）`,
      ),
    );
  }

  const noneMatch = await probeGet(
    target,
    '/Patient/p1',
    { headers: { 'if-none-match': etag }, timeoutMs: SELF_TEST_TIMEOUT_MS },
    recorder,
  );
  const matchFail = await probeGet(
    target,
    '/Patient/p1',
    { headers: { 'if-match': 'W/"v2"' }, timeoutMs: SELF_TEST_TIMEOUT_MS },
    recorder,
  );
  const noneOk = noneMatch.status === 304;
  const matchOk = matchFail.status === 412;
  const detail = `etag=${etag}; If-None-Match→${noneMatch.status}(expect 304); If-Match→${matchFail.status}(expect 412)`;

  if (!noneOk || !matchOk) {
    return fail(
      'CONDITIONAL_REQUEST',
      'ETag / 条件请求',
      '不支持条件读取则无法缓存未变化整包，重复拉取放大带宽与网关负载；条件语义错会带来脏读/覆盖风险。',
      makeEvidence(recorder, before, noneMatch.headers, 'FAIL', detail),
    );
  }
  return pass(
    'CONDITIONAL_REQUEST',
    'ETag / 条件请求',
    '不支持条件读取则无法缓存未变化整包，重复拉取放大带宽与网关负载；条件语义错会带来脏读/覆盖风险。',
    makeEvidence(recorder, before, noneMatch.headers, 'PASS', detail),
  );
}

/** 检查项 10：超时保护（挂起不响应到阈值即中止，请求不挂死） */
async function checkTimeoutGuard(target: string, recorder: ProbeRecorder): Promise<CheckReport> {
  const before = recorder.requestsMade;
  const outcome = await probeGet(target, '/hang', { timeoutMs: SELF_TEST_TIMEOUT_MS }, recorder);
  const ok = outcome.aborted === 'timeout' && outcome.elapsedMs >= SELF_TEST_TIMEOUT_MS * 0.8;
  const detail = `elapsed=${outcome.elapsedMs}ms; threshold=${SELF_TEST_TIMEOUT_MS}ms; aborted=${outcome.aborted}; verdict=TIMEOUT`;
  return ok
    ? pass(
        'TIMEOUT_GUARD',
        '超时保护',
        '挂起不响应若没有超时保护，请求线程长期占用，雪崩时无法自愈。',
        makeEvidence(recorder, before, outcome.headers, 'PASS', detail),
      )
    : fail(
        'TIMEOUT_GUARD',
        '超时保护',
        '挂起不响应若没有超时保护，请求线程长期占用，雪崩时无法自愈。',
        makeEvidence(recorder, before, outcome.headers, 'FAIL', detail),
      );
}

/** 检查项 11：响应体体积上限（超 8MiB 即中止读取） */
async function checkBodySizeCap(target: string, recorder: ProbeRecorder): Promise<CheckReport> {
  const before = recorder.requestsMade;
  const outcome = await probeGet(target, '/big', { timeoutMs: 3_000 }, recorder);
  const ok = outcome.aborted === 'body-too-large';
  const detail = `bytesRead=${outcome.bytesRead}; cap=${MAX_BODY_BYTES}B; aborted=${outcome.aborted}; verdict=LIMIT_EXCEEDED`;
  return ok
    ? pass(
        'BODY_SIZE_CAP',
        '响应体体积上限',
        '响应体无上限会被超大回包撑爆内存，单患者取数即可致进程 OOM。',
        makeEvidence(recorder, before, outcome.headers, 'PASS', detail),
      )
    : fail(
        'BODY_SIZE_CAP',
        '响应体体积上限',
        '响应体无上限会被超大回包撑爆内存，单患者取数即可致进程 OOM。',
        makeEvidence(recorder, before, outcome.headers, 'FAIL', detail),
      );
}

/** 检查项 12：响应类型（只接受 application/fhir+json） */
async function checkContentType(target: string, recorder: ProbeRecorder): Promise<CheckReport> {
  const before = recorder.requestsMade;
  const outcome = await probeGet(target, '/Patient/p1', { timeoutMs: SELF_TEST_TIMEOUT_MS }, recorder);
  const contentType = (outcome.headers['content-type'] ?? '').toLowerCase();
  const detail = `contentType=${contentType || '(none)'}; status=${outcome.status}`;

  if (contentType === '') {
    return unsupported(
      'CONTENT_TYPE',
      '响应类型',
      '返回 HTML 错误页会被当成数据解析，造成脏数据或解析异常。',
      makeEvidence(recorder, before, outcome.headers, 'UNSUPPORTED', detail),
    );
  }
  if (!contentType.startsWith('application/fhir+json')) {
    return fail(
      'CONTENT_TYPE',
      '响应类型',
      '返回 HTML 错误页会被当成数据解析，造成脏数据或解析异常。',
      makeEvidence(recorder, before, outcome.headers, 'FAIL', detail),
    );
  }
  return pass(
    'CONTENT_TYPE',
    '响应类型',
    '返回 HTML 错误页会被当成数据解析，造成脏数据或解析异常。',
    makeEvidence(recorder, before, outcome.headers, 'PASS', detail),
  );
}

/** 跑全部检查项；返回逐项结果与 recorder（供汇总 externalRequests） */
async function runChecks(target: string, recorder: ProbeRecorder): Promise<CheckReport[]> {
  return [
    await checkBundleShape(target, recorder),
    await checkCountHonored(target, recorder),
    await checkPaginationRelative(target, recorder),
    await checkPaginationAbsolute(target, recorder),
    await checkPaginationHopLimit(target, recorder),
    await checkPaginationCycle(target, recorder),
    await checkOperationOutcome(target, recorder),
    await checkStatusSemantics(target, recorder),
    await checkConditionalRequest(target, recorder),
    await checkTimeoutGuard(target, recorder),
    await checkBodySizeCap(target, recorder),
    await checkContentType(target, recorder),
  ];
}

/* -------------------------------------------------------------------------- */
/* 报告汇总与渲染                                                              */
/* -------------------------------------------------------------------------- */

function summarize(checks: readonly CheckReport[]): ConformanceReport['summary'] {
  let pass = 0;
  let fail = 0;
  let unsupported = 0;
  for (const check of checks) {
    if (check.status === 'PASS') pass += 1;
    else if (check.status === 'FAIL') fail += 1;
    else unsupported += 1;
  }
  return { pass, fail, unsupported };
}

function renderTable(checks: readonly CheckReport[]): string {
  const lines = ['| ID | 检查项 | 结果 | 证据 | 不满足后果 |', '| --- | --- | --- | --- | --- |'];
  for (const check of checks) {
    const evidence = `requests=${check.evidence.requestsMade}; statuses=[${check.evidence.observedStatuses.join(',')}]; verdict=${check.evidence.verdictCode}; ${check.evidence.detail}`;
    lines.push(`| ${check.id} | ${check.name} | ${check.status} | ${evidence} | ${check.consequence} |`);
  }
  return lines.join('\n');
}

/**
 * 自检主流程：参考网关跑主判定，劣质网关跑反证（缺陷必须被咬住为 FAIL/UNSUPPORTED，不得静默 PASS）。
 * 不设置进程退出码，供 CLI 与单测复用。
 */
export async function runSelfTest(): Promise<ConformanceReport> {
  const good = await startStub(null);
  // 参考网关绝对 next 需要真实 origin，handler 注入 origin 后再跑主判定
  good.setHandler(goodStubHandler(good.origin));
  const goodRecorder = new ProbeRecorder();
  const mainChecks = await runChecks(good.origin, goodRecorder);

  const bad = await startStub(badStubHandler());
  const badRecorder = new ProbeRecorder();
  const findings = await runChecks(bad.origin, badRecorder);
  await good.stop();
  await bad.stop();

  const detected = findings.every((check) => check.status !== 'PASS') && findings.some((check) => check.status !== 'UNSUPPORTED');
  const summary = summarize(mainChecks);

  return {
    generatedAt: new Date().toISOString(),
    mode: 'self-test',
    baseUrl: good.origin,
    loopback: true,
    externalRequests: goodRecorder.externalRequests,
    summary,
    checks: mainChecks,
    negativeControl: { detected, findings },
  };
}

/** 对显式 `--base-url` 目标跑验收（不做内置反证；externalRequests 按非 loopback 计数） */
export async function runBaseUrl(baseUrl: string): Promise<ConformanceReport> {
  const recorder = new ProbeRecorder();
  const checks = await runChecks(baseUrl, recorder);
  return {
    generatedAt: new Date().toISOString(),
    mode: 'base-url',
    baseUrl,
    loopback: isLoopbackHost(new URL(baseUrl).hostname),
    externalRequests: recorder.externalRequests,
    summary: summarize(checks),
    checks,
    negativeControl: null,
  };
}

/* -------------------------------------------------------------------------- */
/* CLI 参数解析与入口                                                          */
/* -------------------------------------------------------------------------- */

export class CliError extends Error {
  readonly exitCode = 2;
}

interface CliOptions {
  readonly mode: 'self-test' | 'base-url';
  readonly baseUrl: string | null;
  readonly jsonPath: string | null;
}

export function parseArgs(argv: string[]): CliOptions {
  let selfTest = false;
  let baseUrl: string | null = null;
  let jsonPath: string | null = null;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] ?? '';
    if (token === '--self-test') {
      selfTest = true;
    } else if (token.startsWith('--base-url=')) {
      baseUrl = token.slice('--base-url='.length);
    } else if (token === '--base-url') {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) throw new CliError('--base-url 缺少地址参数');
      baseUrl = next;
      i += 1;
    } else if (token.startsWith('--json=')) {
      jsonPath = token.slice('--json='.length);
    } else {
      throw new CliError(`未知参数：${token}`);
    }
  }

  if (selfTest && baseUrl !== null) {
    throw new CliError('--self-test 与 --base-url 互斥');
  }
  if (jsonPath !== null && jsonPath.trim() === '') {
    throw new CliError('--json= 路径不能为空');
  }

  if (baseUrl !== null) {
    let parsed: URL;
    try {
      parsed = new URL(baseUrl);
    } catch {
      throw new CliError(`--base-url 不是合法 URL：${baseUrl}`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new CliError(`--base-url 协议仅支持 http/https：${parsed.protocol}`);
    }
    if (parsed.hostname === '') throw new CliError('--base-url 缺少主机名');
    baseUrl = parsed.toString();
  } else if (!selfTest) {
    // 默认即自检
    selfTest = true;
  }

  return { mode: baseUrl !== null ? 'base-url' : 'self-test', baseUrl, jsonPath };
}

function usage(): string {
  return [
    '用法：',
    '  bun run scripts/ci/fhir-gateway-conformance.ts --self-test',
    '      进程内 loopback stub 自检，零真实出网；externalRequests 必须为 0。',
    '  bun run scripts/ci/fhir-gateway-conformance.ts --base-url=<http-url> [--json=<path>]',
    '      对候选 FHIR 网关压测；仅显式非 loopback 地址才允许出网。',
    '退出码：0 无 FAIL（UNSUPPORTED 不计失败）；1 存在 FAIL；2 参数错误。',
  ].join('\n');
}

async function main(): Promise<void> {
  let options: CliOptions;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    if (error instanceof CliError) {
      console.error(`${error.message}\n\n${usage()}`);
      process.exitCode = 2;
      return;
    }
    throw error;
  }

  const report = options.mode === 'self-test' ? await runSelfTest() : await runBaseUrl(options.baseUrl ?? '');

  console.log(renderTable(report.checks));
  const { pass, fail, unsupported } = report.summary;
  console.log(`\nPASS=${pass} FAIL=${fail} UNSUPPORTED=${unsupported}`);
  console.log(
    `mode=${report.mode} baseUrl=${report.baseUrl} loopback=${report.loopback} externalRequests=${report.externalRequests}`,
  );

  if (report.negativeControl !== null) {
    const findings = report.negativeControl.findings;
    const negFail = findings.filter((check) => check.status === 'FAIL').length;
    const negUnsupported = findings.filter((check) => check.status === 'UNSUPPORTED').length;
    console.log(
      `negativeControl detected=${report.negativeControl.detected} FAIL=${negFail} UNSUPPORTED=${negUnsupported} PASS=${findings.length - negFail - negUnsupported}`,
    );
  }

  if (options.jsonPath !== null) {
    const target = isAbsolute(options.jsonPath) ? options.jsonPath : resolve(process.cwd(), options.jsonPath);
    writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(`JSON 报告已写入：${target}`);
  }

  if (fail > 0) {
    process.exitCode = 1;
    return;
  }
  if (report.negativeControl !== null && !report.negativeControl.detected) {
    // 反证未咬住缺陷：验收器自身失效，按失败处理
    process.exitCode = 1;
  }
}

if (import.meta.main) void main();
