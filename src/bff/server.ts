/**
 * 健澜科技数智医院智能体 - BFF HTTP/WebSocket 服务器
 * 基于 Bun 原生运行时，零额外依赖：
 *  - REST：统一 /api/v1 前缀，聚合后端服务并适配前端
 *  - WS：/ws/chat 对话流式与告警推送（需鉴权）
 *  - 中间件：认证 / 限流 / CSRF / 安全头 / 日志 / 错误处理
 *
 * 启动：bun run src/bff/server.ts
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { attachUser, newCtx, requireAuth, requireRole } from './middleware/auth';
import { verifyCsrf } from './middleware/csrf';
import { withErrorHandler } from './middleware/error';
import { auditOperation } from './middleware/audit';
import { auditEventHook } from './middleware/auditEventHook'; // P4-2：内存哈希链审计 after-hook
import { logRequest } from './middleware/log';
import { rateLimit } from './middleware/rateLimit';
import { globalRateLimitAsync } from './middleware/globalRateLimit'; // P4-4：通用 read/write 限流全局挂载
import { withSecurityHeaders } from './middleware/securityHeaders';
import { tenantContextMiddleware } from './middleware/tenant';
import { withIdempotency } from './middleware/idempotency';
import { enforceSession } from './middleware/sessionGuard';
import { assertProductionNotDemoMode } from './config/runtimeEnv';
import { recordHttpRequest, renderMetrics } from './observability/metrics';
import { setCriticalAlertSink } from './alertBus';
import { broadcast, chatClients, createWsHandlers, wsAuthorize } from './wsChat';
import { OutboxRelay } from './outboxRelay';
import { autoMigrate, closeDb, verifyDbConnection } from '@/db';
import { recordRequestPerformance } from './aggregators/performanceMonitorAggregator';
import { startSystemMetricSampler } from './aggregators/systemMetricsAggregator';
import { tenantService } from '@/tenant';
import { recordSystemHttpRequest } from './aggregators/systemHealthAggregator';
import { getEnv } from './config/env';
import { type Ctx, ErrorCode, fail, json, ok } from './types';
import { allRoutes } from './routeRegistry';
import { decideAccess, STAFF_ONLY_ROLES } from './routing/accessPolicy';
import { buildRouteIndex, matchRoute } from './routing/routeMatcher';
import {
  authorizeMetrics,
  checkBodyText,
  checkContentLength,
  resolveMaxBodyBytes,
} from './http/requestGuards';
import { ReadinessGate, resolveShutdownGraceMs, ShutdownController } from './lifecycle';

const isProduction = (process.env.NODE_ENV ?? 'development') === 'production';

// 路由访问策略（医护白名单前缀、登录与角色要求）见 src/bff/routing/accessPolicy.ts：
// 临床/质控/管理类前缀下的路由无论自身 auth 标志如何，一律要求登录并校验医护角色。

// 按 HTTP 方法分桶预编译；桶内保持注册顺序（先注册者先匹配）
const routeIndex = buildRouteIndex(allRoutes);

// 启动就绪门：数据库初始化 + 审计自检都通过后，/ready 才返回 200
const readiness = new ReadinessGate(['database', 'audit']);

// 请求体大小上限（字节）：缺省 16 MiB，可经 MAX_BODY_BYTES 调整
const maxBodyBytes = resolveMaxBodyBytes(process.env);

import { startMedmuseScheduler } from './jobs/medmuseScheduler';
startMedmuseScheduler();

// 【生产化收尾】M145-C：系统指标周期采样（内存/CPU + 派生 API 延迟/错误率），
// 超阈值（P95>1s / 错误率>1% / 内存>90%）由仪表盘接口实时评估并告警。
// ============================================================================
// WebSocket（/ws/chat）：鉴权后升级
// ============================================================================

// 影像 AI critical 发现复用同一 /ws/chat critical:alert 通道推送危急值
setCriticalAlertSink(broadcast);

// M7-C 事务性发件箱中继：业务事务写 event_outbox，Relay 轮询发布到 WebSocket
// publisher 复用 broadcast（同 /ws/chat 通道）；发布失败仅记录，不影响业务事务
const outboxRelay = new OutboxRelay(
  (event, payload, meta) => broadcast(event, payload, meta.seq),
  {
    batchSize: 50,
    pollIntervalMs: 500,
    onPublishError: (ev, err) =>
      console.error(`[outbox-relay] 发布事件 ${ev.eventType}#${ev.id} 失败:`, err),
  },
);
outboxRelay.start();

// ============================================================================
// Fetch 入口
// ============================================================================

async function handleFetch(
  req: Request,
  server: Bun.Server<unknown>,
): Promise<Response | undefined> {
  const url = new URL(req.url);
  const startedAt = Date.now();

  // WebSocket 升级（需鉴权）；通过后把用户身份挂到连接 data 上，供消息处理做会话归属校验
  if (url.pathname === '/ws/chat' && req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
    const wsUser = wsAuthorize(req);
    if (!wsUser) {
      return new Response('unauthorized', { status: 401 });
    }
    // RFC 6455：子协议（bearer.<token>）由 Bun upgrade 按请求自动回显；此处不再手动
    // 重复设置 Sec-WebSocket-Protocol，否则会与内置回显叠加，使响应头值出现两段相同
    // 子协议，浏览器/undici 握手判定为重复协议头而拒绝连接。
    if (server.upgrade(req, { data: { path: '/ws/chat', user: wsUser } })) {
      return undefined;
    }
    return new Response('upgrade failed', { status: 426 });
  }

  // Prometheus 指标端点。配置 METRICS_TOKEN 后校验 Authorization: Bearer <token>（时序安全比较）；
  // 未配置时：生产环境拒绝访问（fail-closed），非生产环境沿用「依赖内网隔离」的放行口径。
  if (url.pathname === '/metrics' && req.method === 'GET') {
    if (!authorizeMetrics(req.headers.get('authorization'), process.env.METRICS_TOKEN, isProduction)) {
      return new Response('unauthorized', { status: 401 });
    }
    return new Response(renderMetrics(), {
      status: 200,
      headers: { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' },
    });
  }

  // P5-13：/health 保持纯文本 ok（向后兼容负载均衡探活）；/ready 返回 JSON 含 worm/audit 后端。
  if (url.pathname === '/health' && req.method === 'GET') {
    return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } });
  }
  if (url.pathname === '/ready' && req.method === 'GET') {
    let wormBackend = 'unknown';
    let wormStoreDir = '';
    let wormS3Client = 'none';
    let auditStore = 'unknown';
    let dbReachable = false;
    try {
      const wm = await import('./aggregators/wormStore');
      const wInfo = wm.getWormBackendInfo();
      wormBackend = wInfo.backend;
      wormStoreDir = wInfo.dir;
      if (wInfo.backend === 's3') {
        wormS3Client = process.env.WORM_S3_CLIENT ?? 'unsigned-fetch';
      }
    } catch { /* ignore */ }
    try {
      const am = await import('./aggregators/auditEventStore');
      const store = am.getAuditStore();
      auditStore = store.kind;
      dbReachable = await store.ping();
    } catch { /* ignore */ }
    // P5-26: if pg configured but unreachable, don't report auditStore=pg
    if (auditStore === 'pg' && !dbReachable) {
      auditStore = 'unreachable';
    }
    let sealDisabled = false;
    let sealDisabledReason = '';
    try {
      const wm2 = await import('./aggregators/auditEventAggregator');
      const d = wm2.__sealDisabled();
      if (d) { sealDisabled = true; sealDisabledReason = d.reason; }
    } catch { /* ignore */ }
    const isProd = process.env.NODE_ENV === 'production';
    const startup = readiness.snapshot();
    // 启动期（数据库连接/迁移、审计自检未完成）不对外就绪：编排层据 503 暂不导流，
    // 避免流量在迁移窗口内进入未就绪实例。
    const status = startup.phase !== 'ready'
      ? (startup.phase === 'failed' || isProd ? 'fail' : 'degraded')
      : (auditStore === 'unreachable'
        ? (isProd ? 'fail' : 'degraded')
        : 'ok');
    const httpStatus = (status === 'fail') ? 503 : 200;
    const body = {
      status,
      startup: startup.phase,
      startupChecks: startup.checks,
      wormBackend,
      wormS3Client,
      wormStoreDir,
      auditStore,
      dbReachable,
      sealDisabled,
      sealDisabledReason,
      uptimeSec: Math.round(process.uptime()),
    };
    return new Response(JSON.stringify(body), {
      status: httpStatus,
      headers: { 'content-type': 'application/json' },
    });
  }

  // 预读取请求体（写请求），供幂等指纹与 handler 复用同一份数据
  const mayHaveBody = req.method !== 'GET' && req.method !== 'HEAD';
  let rawBody: string | null = null;
  let bodyTooLarge = false;
  if (mayHaveBody) {
    // 请求体上限：先按 Content-Length 预检（避免把超大请求体读进内存），读取后再按字节数复核
    if (!checkContentLength(req.headers.get('content-length'), maxBodyBytes)) {
      bodyTooLarge = true;
    } else {
      rawBody = await req.text();
      bodyTooLarge = !checkBodyText(rawBody, maxBodyBytes);
    }
  }
  // 直连客户端 IP（Bun 运行时从 socket 解析）；经反向代理时各路由以
  // x-forwarded-for 首段为准，此值仅作直连兜底
  const socketIp = server.requestIP(req)?.address ?? null;
  const ctx: Ctx = newCtx(req, {}, url.searchParams, rawBody, socketIp);
  attachUser(ctx);
  // M7-F：校验会话是否已登出/被吊销（异步，按 jti 查会话台账）
  await enforceSession(ctx);

  let status = 200;
  let routeLabel = 'unmatched';
  try {
    if (bodyTooLarge) {
      status = 413;
      return withSecurityHeaders(
        json(fail(ErrorCode.PAYLOAD_TOO_LARGE, '请求体超过大小上限', ctx.traceId), 413),
      );
    }
    // P4-4：通用 read/write 限流（GET 100/min、写 30/min，按 IP）
    const globalLimited = await globalRateLimitAsync(ctx);
    if (globalLimited) {
      status = 429;
      return withSecurityHeaders(globalLimited);
    }
    // 限流
    const limited = rateLimit(ctx);
    if (limited) {
      status = 429;
      return withSecurityHeaders(limited);
    }

    // CSRF 校验（状态变更请求）
    const csrfDenied = verifyCsrf(ctx);
    if (csrfDenied) {
      status = 403;
      return withSecurityHeaders(csrfDenied);
    }

    // 多租户/院区上下文解析（无显式租户头时回退默认租户；未授权/停用/越权院区短路 403）
    const tenantDenied = tenantContextMiddleware(ctx);
    if (tenantDenied) {
      status = 403;
      return withSecurityHeaders(tenantDenied);
    }

    const matched = matchRoute(routeIndex, req.method, url.pathname);
    if (matched.kind === 'bad_path') {
      // 路径参数含非法百分号编码：属于客户端错误，回 400 而非 500
      status = 400;
      routeLabel = 'bad_path';
      return withSecurityHeaders(
        json(fail(ErrorCode.BAD_REQUEST, '路径编码非法', ctx.traceId), 400),
      );
    }
    if (matched.kind === 'hit') {
      const { def, params } = matched;
      ctx.params = params;
      routeLabel = def.path;

      const access = decideAccess(def, url.pathname);
      if (access.requiresAuth) {
        const denied = requireAuth(ctx);
        if (denied) {
          status = 401;
          return withSecurityHeaders(denied);
        }
        // v5.0试点扩展（P0安全止血）：临床/质控/管理类前缀在登录之上追加医护白名单
        if (access.requiresStaffRole) {
          const roleDenied = requireRole(ctx, ...STAFF_ONLY_ROLES);
          if (roleDenied) {
            status = roleDenied.status;
            return withSecurityHeaders(roleDenied);
          }
        }
      }
      const handler = def.handle;
      // 错误处理在外、幂等在内：beginProcessing 后 handler 任何阶段抛错
      // 都转结构化错误信封（带 traceId），不返回 HTML 错误页
      const wrapped = withErrorHandler((c: Ctx) =>
        withIdempotency(c, () => handler(c)));
      const res = await wrapped(ctx);
      status = res.status;
      return withSecurityHeaders(res);
    }

    status = 404;
    return withSecurityHeaders(
      json(
        fail(ErrorCode.NOT_FOUND, '路由不存在：', ctx.traceId),
        404,
      ),
    );
  } finally {
    logRequest(ctx, status, startedAt);
    // 操作审计（POST/PUT/DELETE 才留痕，fire-and-forget，失败不影响主请求）
    auditOperation(ctx);
    // P4-2：审计 after-hook（P5-13 改 async 写穿，失败只 log 不阻断业务）
    await auditEventHook({ ctx, status });
    recordHttpRequest({
      method: req.method,
      route: routeLabel,
      code: status,
      durationSeconds: (Date.now() - startedAt) / 1000,
    });
    recordSystemHttpRequest();
    // M123-D 性能采样（内存环形缓冲，仅 route 模板 + 状态码，不含 PII）
    recordRequestPerformance(routeLabel, startedAt, Date.now(), status);
  }
}

// ============================================================================
// 数据库初始化（真实模式：连接 + 自动迁移；演示模式：跳过并明确告警）
// ============================================================================

const isDemoMode = process.env.DEMO_MODE === '1' || process.env.DEMO_MODE === 'true';

async function initDatabase(): Promise<void> {
  if (isDemoMode) {
    console.warn('[db] DEMO_MODE=1：跳过 PostgreSQL 连接，使用内存演示数据（不持久化）');
    return;
  }
  try {
    await verifyDbConnection(5, 2000);
    console.log('[db] PostgreSQL 连接成功');
    await autoMigrate();
    console.log('[db] 数据库迁移完成');
    // 加载租户/院区注册表到内存（运行时解析保持内存级，写操作写穿透回库））
    const tenantCount = await tenantService.hydrate();
    console.log(`[db] 租户/院区注册表已加载（${tenantCount} 个节点）`);
  } catch (err) {
    console.error('[db] 数据库初始化失败，服务无法启动：', String(err));
    console.error('[db] 如需无 DB 演示，请设置 DEMO_MODE=1');
    process.exit(1);
  }
}

// ============================================================================
// 启动
// ============================================================================

const port = Number(process.env.HTTP_PORT ?? 8080);

// P0 启动期 fail-closed：生产环境禁止开启演示模式，命中即抛错退出，不绑定端口、不进入请求循环
assertProductionNotDemoMode();

// 分布式限流/锁定后端装配：REDIS_URL 可用时走 Redis（多副本一致），
// 未配置或探测失败时 createCache 内部自动降级内存并告警；任何异常不阻塞启动。
void import('@/cache/factory').then(async (m) => {
  try {
    const services = await m.createCacheServices();
    const { initDistributedRateLimit, isDistributedRateLimit } = await import(
      './aggregators/loginLockoutAggregator'
    );
    initDistributedRateLimit(services.degraded ? null : services.rateLimiter);
    // eslint-disable-next-line no-console
    console.log(
      `[jianlan-bff] rate-limit backend=${isDistributedRateLimit() ? 'redis(跨副本一致)' : 'memory(单进程)'}`,
    );
  } catch (e) {
    console.warn('[jianlan-bff] 分布式限流后端装配失败，回落进程内存模式:', e instanceof Error ? e.message : String(e));
  }
});

// 启动横幅：明确打印 DEMO_MODE 状态，便于运维在日志第一行识别运行模式
// eslint-disable-next-line no-console
console.log(
  `[jianlan-bff] starting  nodeEnv=${(process.env.NODE_ENV ?? 'development')}  ` +
    `DEMO_MODE=${getEnv().demoMode ? 'ON (内存演示数据，不连 PG)' : 'OFF (连 PostgreSQL)'}`,
);

// P5-13：显式初始化审计存储并打印后端类型（审计不跟随 DEMO_MODE 跳过 PG）
import('./aggregators/auditEventStore').then((m) => {
  const auditStore = m.initAuditStore();
  // P5-13 安全自检：audit=pg + worm=memory 是最危险组合（事件入 PG，段只在内存，
  // 重启后 lastArchivedSeq 归零，已归档事件被重复归档覆盖）。
  return import('./aggregators/wormStore').then((w) => {
    const wormInfo = w.getWormBackendInfo();
    // 触发一次 getWormStore() 以打出 [worm] backend=... 日志
    w.getWormStore();
    if (auditStore.kind === 'pg' && wormInfo.backend === 'memory') {
      const check = w.assertWormAuditCombo(auditStore.kind, wormInfo.backend, process.env.NODE_ENV ?? 'development');
      // P5-13 巡检修正：production 下必须拒绝启动。此前的 throw 会被外层 .catch 吞掉、
      // 只 console.error 后继续 listen，等于把「安全自检失败」降级成告警（fail-open）。
      if (!check.ok) {
        console.error(check.message);
        process.exit(1);
      }
    }
    // 审计自检通过：就绪门的 audit 项放行（后续计数回填不阻塞就绪）
    readiness.mark('audit', true);
    // 先 hydrate worm counters（拿到 lastArchivedSeq），再回填未归档事件。
    // 顺序写死：backfill 必须从 lastArchivedSeq 起，不能从 0 起（否则已归档事件被重复归档）。
    return import('./aggregators/wormArchiveAggregator').then(async (wa) => {
      const c = await wa.ensureCountersHydrated();
      return import('./aggregators/auditEventAggregator').then((a) => a.backfillPending(c.lastArchivedSeq));
    });
  });
}).then((n) => {
  if (n && typeof n === 'object' && 'filled' in n) {
    console.log(`[audit] backfill done: filled=${n.filled} total=${n.total} truncated=${n.truncated}`);
  }
}).catch((e: unknown) => {
  // 审计存储初始化失败：生产环境不放行就绪（审计是合规必需），非生产环境降级为告警
  console.error('[audit] init failed:', e instanceof Error ? e.message : String(e));
  readiness.mark('audit', !isProduction);
});

void initDatabase()
  .then(() => {
    readiness.mark('database', true);
    // eslint-disable-next-line no-console
    console.log(
      `[jianlan-bff] listening on http://0.0.0.0:${port}  (WebSocket /ws/chat [auth required])`,
    );
  })
  .catch(() => {
    // initDatabase 内部已记录并 process.exit(1)；此处兜底标记失败，避免就绪门悬停在 starting
    readiness.mark('database', false);
  });

startSystemMetricSampler();

const server = Bun.serve({
  port,
  async fetch(req, bunServer) {
    // P0 修复：全局 10 秒超时保护，防止慢请求阻塞事件循环
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<Response>((resolve) => {
      timeoutHandle = setTimeout(() => {
        resolve(new Response(
          JSON.stringify({ code: 503, message: 'Request timeout (10s)', traceId: 'timeout' }),
          { status: 503, headers: { 'content-type': 'application/json' } },
        ));
      }, 10000);
    });
    try {
      const result = await Promise.race([
        handleFetch(req, bunServer),
        timeoutPromise,
      ]);
      return result ?? new Response(null, { status: 101 });
    } catch (err) {
      // 内部错误详情只落服务端日志，不向客户端回传（防 schema/栈信息外泄）
      console.error('[bff] unhandled error:', err);
      return new Response(
        JSON.stringify({ code: 500, message: 'Internal Server Error' }),
        { status: 500, headers: { 'content-type': 'application/json' } },
      );
    } finally {
      // 竞速结束后清理超时定时器，避免每个请求残留 10s timer
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }
  },
  websocket: createWsHandlers(),

});

// 演示用：非生产环境周期性推送模拟危急值告警
const demoAlertTimer = isProduction || isDemoMode
  ? null
  : setInterval(() => {
      broadcast('critical:alert', {
        id: 'al-demo-critical-cTni',
        type: 'critical-value',
        level: 'critical',
        title: '肌钙蛋白危急值',
        content: '患者（P100086）cTnI 升高达危急值，请立即复核并按危急值流程处置（10 分钟内处理 + 双人复核 + 系统登记）',
        patientId: 'P100086',
        patientName: '张*',
        createdAt: new Date().toISOString(),
        acknowledged: false,
      });
    }, 30_000);

// 优雅停机：停止接收新连接 → 等待在途请求与资源排空（宽限期内）→ 退出；重复信号立即退出
const shutdownController = new ShutdownController({
  graceMs: resolveShutdownGraceMs(process.env),
  drain: async () => {
    if (demoAlertTimer) clearInterval(demoAlertTimer);
    outboxRelay.stop();
    for (const ws of chatClients) {
      try {
        ws.close(1001, 'server shutting down');
      } catch {
        /* already closed */
      }
    }
    // false = 优雅停止：不再接受新连接，等待在途请求完成
    void server.stop(false);
    await closeDb().catch(() => { /* ignore */ });
  },
  exit: (code) => process.exit(code),
  log: (message) => console.log(message),
});
process.on('SIGTERM', () => shutdownController.trigger('SIGTERM'));
process.on('SIGINT', () => shutdownController.trigger('SIGINT'));

export { broadcast, ok, server };

