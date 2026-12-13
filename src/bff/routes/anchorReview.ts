/**
 * 健澜科技 jlmedaios - S11 证据锚定缺口复核队列 / 缺口指标 BFF 路由
 *
 * 前缀：`/api/v1/anchor-review`
 *
 *  - GET  /queue                      分页队列（status/priority/department/slaOverdue/sort）
 *  - GET  /queue/:id                  单条详情 + 事件回放
 *  - POST /queue/:id/claim            认领（OPEN → CLAIMED）
 *  - POST /queue/:id/release          释放（CLAIMED → OPEN）
 *  - POST /queue/:id/review           复核（CLAIMED → REVIEWED，结论 + 必填说明）
 *  - POST /queue/:id/close            关闭（REVIEWED → CLOSED，原因与结论需一致）
 *  - POST /queue/:id/reopen           重开（REVIEWED → OPEN，必填说明）
 *  - POST /queue/claim-next           批量取件（科室作用域 + limit ≤ 50）
 *  - GET  /metrics/live               实时四桶指标
 *  - GET  /metrics/delivery           投递健康度（缺数 503）
 *  - GET  /metrics/ops                值班单页聚合（live + delivery + SLA，同源口径）
 *  - GET  /metrics/daily              日快照区间
 *  - POST /metrics/snapshot           生成日快照（幂等 upsert）
 *  - GET  /alerts                     当前 SLA 超期 / P0 积压快照（只读）
 *  - POST /alerts/scan                扫描并写事件总线；通知开关默认关闭
 *
 * 契约（见蓝图 §17）：
 *   - 权限：read=anchor_review:read、动作=anchor_review:manage、指标/告警=anchor_gap:metrics；
 *   - 动作接口 body 必须带 `version`（行级乐观锁）：版本不符 → 409，越级迁移 → 422；
 *   - Idempotency-Key / CSRF / 审计由 server.ts 中间件统一装配，handler 只做细粒度权限与入参校验；
 *   - 错误响应统一 `fail(code, message, traceId)`，不回显 SQL、堆栈与数据库错误原文。
 *
 * 医疗安全：队列动作只驱动「补证据 / 人工复核」，不改变医嘱、处方或质控结论；
 * 告警只走事件总线 + 可配置通知（默认关闭），不擅自向院内发通知。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { z } from 'zod';

import {
  actOnAnchorAlertLedger,
  AnchorAlertLedgerError,
  anchorAlertLedgerReady,
  listAnchorAlertLedger,
  recordAnchorAlertLedger,
} from '../../db/repositories/anchorAlertLedgerRepo.js';
import {
  readAnchorDeptMetricsLive,
  readAnchorGapMetricsDaily,
  readAnchorGapMetricsLive,
  snapshotAnchorGapMetricsDaily,
} from '../../db/repositories/anchorGapMetricsRepo.js';
import {
  AnchorQueueError,
  claimAnchorItem,
  claimNextAnchorItems,
  closeAnchorItem,
  getAnchorQueueItem,
  listAnchorQueueEvents,
  listAnchorQueueForAlerts,
  pageAnchorQueue,
  releaseAnchorItem,
  reopenAnchorItem,
  reviewAnchorItem,
} from '../../db/repositories/anchorReviewRepo.js';
import { SLA_HOURS } from '../agents/anchorGapMetrics.js';
import { buildOpsEnvelope } from '../agents/anchorOpsEnvelope.js';
import { buildAlertLedgerEntries, normalizeAlertWindowHours } from '../agents/anchorAlertLedger.js';
import { buildAnchorAlertMessage, buildAnchorAlertSnapshot, parseAnchorQueueQuery, toAnchorQueuePage } from '../agents/anchorQueueQuery.js';
import { publishEvent } from '../events/outbox.js';
import { requirePermissionCode } from '../middleware/auth.js';
import { deliverAnchorAlerts,getAnchorDeliveryBreaker } from '../notify/anchorAlertDelivery.js';
import { getDeliveryHealthReport } from '../notify/deliveryHealth.js';
import { ANCHOR_REVIEW_PERMISSIONS } from '../permissions.js';
import { type Ctx, ErrorCode, fail, json, ok, type RouteDef } from '../types.js';

const manageSchema = z.object({
  version: z.number().int().min(0),
  note: z.string().trim().max(2000).optional(),
});

const reviewSchema = z.object({
  version: z.number().int().min(0),
  outcome: z.enum(['ACCEPTED', 'REMEDIATED', 'ESCALATED', 'WAIVED']),
  note: z.string().trim().min(1).max(2000),
});

const closeSchema = z.object({
  version: z.number().int().min(0),
  closeReason: z.enum(['REMEDIATED', 'ESCALATED', 'DUPLICATE', 'SUPERSEDED', 'WAIVED']),
  note: z.string().trim().max(2000).optional(),
});

const reopenSchema = z.object({
  version: z.number().int().min(0),
  note: z.string().trim().min(1).max(2000),
});

const claimNextSchema = z.object({
  limit: z.number().int().min(1).max(50).optional(),
  department: z.string().trim().max(64).optional(),
});

const snapshotSchema = z.object({
  snapshotDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  scope: z.enum(['hospital', 'dept']).optional(),
});

/** S12-C3 台账动作：ACK 确认 / ESCALATE 升级 / RESOLVE 关闭（必须带 version） */
const alertActionSchema = z.object({
  version: z.number().int().min(0),
  action: z.enum(['ACK', 'ESCALATE', 'RESOLVE']),
  note: z.string().trim().max(2000).optional(),
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * S20-C2：值班单页（/metrics/ops）的三段口径全部复用这里——
 * `/metrics/live`、`/metrics/delivery`、`/alerts` 与本聚合端点**同源同一份计算**，
 * 禁止在聚合端点里再写一遍求和/求比（契约测试逐字段比对）。
 */
/** 两个仓库函数返回同一行契约（AnchorGapMetricsRow[]），故只声明一份行类型 */
type OpsLiveRows = Awaited<ReturnType<typeof readAnchorGapMetricsLive>>;
type OpsSlaSnapshot = ReturnType<typeof buildAnchorAlertSnapshot>;

interface OpsLiveView {
  scope: 'hospital' | 'dept';
  rows: OpsLiveRows;
  priorities?: string[];
  departments?: string[];
  delivery: ReturnType<typeof getDeliveryHealthReport>;
}

/** `/metrics/live` 的构造器（三端共用；scope 校验在调用方） */
async function buildLiveView(scope: 'hospital' | 'dept', department: string, limit: number): Promise<OpsLiveView> {
  const delivery = getDeliveryHealthReport(getAnchorDeliveryBreaker());
  if (scope === 'dept') {
    const rows = await readAnchorDeptMetricsLive({ department: department === '' ? null : department, limit });
    const departments = Array.from(new Set(rows.map((r) => r.department)));
    return { scope, departments, rows, delivery };
  }
  const rows = await readAnchorGapMetricsLive();
  return { scope, rows, priorities: rows.map((r) => r.priority), delivery };
}

/** `/metrics/delivery` 与聚合端点 delivery 段的唯一计算入口（缺数时 available=false / window=null） */
function buildDeliveryHealth(): ReturnType<typeof getDeliveryHealthReport> {
  return getDeliveryHealthReport(getAnchorDeliveryBreaker());
}

/**
 * S22-C2：SLA 阈值（P0 24h / P1 72h / P2 168h）**直接从 anchorGapMetrics.SLA_HOURS 投影**，
 * 不在本文件另写一份数字，也不在前端硬编码；`ALL` 无阈值故不投影。
 * 这是配置而非数据，因此即使 sla 段降级也照常下发。
 */
const SLA_THRESHOLDS_HOURS = {
  P0: SLA_HOURS.P0 ?? 24,
  P1: SLA_HOURS.P1 ?? 72,
  P2: SLA_HOURS.P2 ?? 168,
} as const;

interface OpsSlaSection {
  available: boolean;
  reason: string | null;
  snapshot: (OpsSlaSnapshot & { truncated: boolean }) | null;
  /** 阈值恒在（含降级时），供前端展示「P0 24h / P1 72h / P2 168h」 */
  thresholds: typeof SLA_THRESHOLDS_HOURS;
}

/** `/alerts` 与聚合端点 sla 段的唯一计算入口 */
async function buildSlaSnapshot(): Promise<{ snapshot: OpsSlaSnapshot; truncated: boolean }> {
  const scan = await listAnchorQueueForAlerts();
  return { snapshot: buildAnchorAlertSnapshot(scan.items, new Date()), truncated: scan.truncated };
}


/** 领域错误 → HTTP 状态与提示（不回显数据库原文） */
function mapAnchorError(error: unknown, c: Ctx): Response {
  if (error instanceof AnchorQueueError) {
    if (error.code === 'NOT_FOUND') {
      return json(fail(ErrorCode.NOT_FOUND, error.message, c.traceId), 404);
    }
    if (error.code === 'CONFLICT') {
      return json(
        fail(ErrorCode.CONFLICT, error.message, c.traceId),
        409,
      );
    }
    // POLICY_VIOLATION / OUTCOME_MISMATCH：入参合法但业务上不允许（越级迁移、关闭原因与结论矛盾）
    return json(fail(ErrorCode.BAD_REQUEST, error.message, c.traceId), 422);
  }
  const message = error instanceof Error ? error.message : '未知错误';
  console.error('[anchorReview] 未预期错误', message);
  return json(fail(ErrorCode.INTERNAL_ERROR, '复核队列服务暂不可用，请稍后重试', c.traceId), 500);
}

/** 取当前登录用户 id；缺失直接返回 401 响应（不做匿名兜底） */
function actorOf(c: Ctx): { id: string } | null {
  const id = c.user?.id?.trim();
  return id ? { id } : null;
}

function unauthorized(c: Ctx): Response {
  return json(fail(ErrorCode.UNAUTHORIZED, '未登录或登录态失效', c.traceId), 401);
}

/**
 * 解析 body 并按 schema 校验；失败返回 null（调用方回 400）。
 *
 * 严格口径（S16-C2）：**原始 body 非空却不是合法 JSON 时直接判失败**，
 * 不再让 `c.body()` 的 `{}` 兜底把「拼错的 body」悄悄当成默认参数执行
 * （r33 已修过 snapshot 的 `?? {}`，这里把根因一起收掉：所有锚定端点共用这一处解析）。
 */
async function parseBody<T>(c: Ctx, schema: z.ZodType<T>): Promise<T | null> {
  let raw: unknown;
  const text = c.rawBody;
  if (text !== null && text.trim() !== '') {
    try {
      raw = JSON.parse(text);
    } catch {
      return null;
    }
  } else {
    try {
      raw = await c.body();
    } catch {
      return null;
    }
  }
  const parsed = schema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export const anchorReviewRoutes: RouteDef[] = [
  {
    method: 'GET',
    path: '/api/v1/anchor-review/queue',
    auth: true,
    handle: async (c: Ctx): Promise<Response> => {
      const denied = requirePermissionCode(c, ANCHOR_REVIEW_PERMISSIONS.READ);
      if (denied) return denied;
      const parsed = parseAnchorQueueQuery(c.query);
      if (!parsed.ok) {
        return json(fail(ErrorCode.BAD_REQUEST, parsed.errors.map((e) => e.message).join('；'), c.traceId), 400);
      }
      try {
        const page = await pageAnchorQueue({
          status: parsed.query.status,
          priority: parsed.query.priority,
          department: parsed.query.department,
          slaOverdue: parsed.query.slaOverdue,
          sort: parsed.query.sort,
          page: parsed.query.page,
          pageSize: parsed.query.pageSize,
        });
        return json(
          ok(
            toAnchorQueuePage(page.items, page.total, parsed.query.page, parsed.query.pageSize),
            'ok',
            c.traceId,
          ),
        );
      } catch (e) {
        return mapAnchorError(e, c);
      }
    },
  },
  {
    method: 'GET',
    path: '/api/v1/anchor-review/queue/:id',
    auth: true,
    handle: async (c: Ctx): Promise<Response> => {
      const denied = requirePermissionCode(c, ANCHOR_REVIEW_PERMISSIONS.READ);
      if (denied) return denied;
      const id = c.params.id?.trim() ?? '';
      if (id === '') return json(fail(ErrorCode.BAD_REQUEST, '缺少队列项 id', c.traceId), 400);
      try {
        const item = await getAnchorQueueItem(id);
        if (!item) return json(fail(ErrorCode.NOT_FOUND, `队列项不存在：${id}`, c.traceId), 404);
        const events = await listAnchorQueueEvents(id);
        return json(ok({ item, events }, 'ok', c.traceId));
      } catch (e) {
        return mapAnchorError(e, c);
      }
    },
  },
  {
    method: 'POST',
    path: '/api/v1/anchor-review/queue/:id/claim',
    auth: true,
    handle: async (c: Ctx): Promise<Response> => {
      const denied = requirePermissionCode(c, ANCHOR_REVIEW_PERMISSIONS.MANAGE);
      if (denied) return denied;
      const actor = actorOf(c);
      if (!actor) return unauthorized(c);
      const body = await parseBody(c, manageSchema);
      if (!body) return json(fail(ErrorCode.BAD_REQUEST, 'version 必填且为非负整数', c.traceId), 400);
      try {
        const item = await claimAnchorItem(c.params.id, actor.id, body.version, body.note ?? null);
        return json(ok(item, 'ok', c.traceId));
      } catch (e) {
        return mapAnchorError(e, c);
      }
    },
  },
  {
    method: 'POST',
    path: '/api/v1/anchor-review/queue/:id/release',
    auth: true,
    handle: async (c: Ctx): Promise<Response> => {
      const denied = requirePermissionCode(c, ANCHOR_REVIEW_PERMISSIONS.MANAGE);
      if (denied) return denied;
      const actor = actorOf(c);
      if (!actor) return unauthorized(c);
      const body = await parseBody(c, manageSchema);
      if (!body) return json(fail(ErrorCode.BAD_REQUEST, 'version 必填且为非负整数', c.traceId), 400);
      try {
        const item = await releaseAnchorItem(c.params.id, actor.id, body.version, body.note ?? null);
        return json(ok(item, 'ok', c.traceId));
      } catch (e) {
        return mapAnchorError(e, c);
      }
    },
  },
  {
    method: 'POST',
    path: '/api/v1/anchor-review/queue/:id/review',
    auth: true,
    handle: async (c: Ctx): Promise<Response> => {
      const denied = requirePermissionCode(c, ANCHOR_REVIEW_PERMISSIONS.MANAGE);
      if (denied) return denied;
      const actor = actorOf(c);
      if (!actor) return unauthorized(c);
      const body = await parseBody(c, reviewSchema);
      if (!body) {
        return json(fail(ErrorCode.BAD_REQUEST, 'outcome 与 note 必填（note 不得为空）', c.traceId), 400);
      }
      try {
        const item = await reviewAnchorItem(
          c.params.id,
          actor.id,
          body.version,
          body.outcome,
          body.note,
        );
        return json(ok(item, 'ok', c.traceId));
      } catch (e) {
        return mapAnchorError(e, c);
      }
    },
  },
  {
    method: 'POST',
    path: '/api/v1/anchor-review/queue/:id/close',
    auth: true,
    handle: async (c: Ctx): Promise<Response> => {
      const denied = requirePermissionCode(c, ANCHOR_REVIEW_PERMISSIONS.MANAGE);
      if (denied) return denied;
      const actor = actorOf(c);
      if (!actor) return unauthorized(c);
      const body = await parseBody(c, closeSchema);
      if (!body) return json(fail(ErrorCode.BAD_REQUEST, 'closeReason 必填且取值合法', c.traceId), 400);
      try {
        const item = await closeAnchorItem(
          c.params.id,
          actor.id,
          body.version,
          body.closeReason,
          body.note ?? null,
        );
        return json(ok(item, 'ok', c.traceId));
      } catch (e) {
        return mapAnchorError(e, c);
      }
    },
  },
  {
    method: 'POST',
    path: '/api/v1/anchor-review/queue/:id/reopen',
    auth: true,
    handle: async (c: Ctx): Promise<Response> => {
      const denied = requirePermissionCode(c, ANCHOR_REVIEW_PERMISSIONS.MANAGE);
      if (denied) return denied;
      const actor = actorOf(c);
      if (!actor) return unauthorized(c);
      const body = await parseBody(c, reopenSchema);
      if (!body) return json(fail(ErrorCode.BAD_REQUEST, 'note 必填（重开必须说明理由）', c.traceId), 400);
      try {
        const item = await reopenAnchorItem(c.params.id, actor.id, body.version, body.note);
        return json(ok(item, 'ok', c.traceId));
      } catch (e) {
        return mapAnchorError(e, c);
      }
    },
  },
  {
    method: 'POST',
    path: '/api/v1/anchor-review/queue/claim-next',
    auth: true,
    handle: async (c: Ctx): Promise<Response> => {
      const denied = requirePermissionCode(c, ANCHOR_REVIEW_PERMISSIONS.MANAGE);
      if (denied) return denied;
      const actor = actorOf(c);
      if (!actor) return unauthorized(c);
      const body = await parseBody(c, claimNextSchema);
      // 空 body 允许（默认 limit=5、不限科室）；**非空但校验失败必须 400**，
      // 不能 `?? {}` 静默回落成默认参数（否则 limit=0 / limit=51 / department 传错类型都会被悄悄执行）
      if (body === null && (c.rawBody ?? '').trim() !== '') {
        return json(
          fail(ErrorCode.BAD_REQUEST, '请求体不合法：limit 为 1–50 的整数，department 为字符串', c.traceId),
          400,
        );
      }
      const payload = body ?? {};
      try {
        const items = await claimNextAnchorItems(
          actor.id,
          payload.limit ?? 5,
          payload.department === undefined ? {} : { department: payload.department },
        );
        return json(ok({ items, claimed: items.length }, 'ok', c.traceId));
      } catch (e) {
        return mapAnchorError(e, c);
      }
    },
  },
  {
    method: 'GET',
    path: '/api/v1/anchor-review/metrics/live',
    auth: true,
    handle: async (c: Ctx): Promise<Response> => {
      const denied = requirePermissionCode(c, ANCHOR_REVIEW_PERMISSIONS.METRICS);
      if (denied) return denied;
      try {
        // S12-C2：scope=dept 读科室维度视图（科室 × 四桶 × 滞留），department 可下钻到单个科室
        const scope = (c.query.get('scope') ?? 'hospital').trim();
        if (scope !== 'hospital' && scope !== 'dept') {
          return json(fail(ErrorCode.BAD_REQUEST, 'scope 只能是 hospital 或 dept', c.traceId), 400);
        }
        const department = (c.query.get('department') ?? '').trim();
        const limitRaw = Number(c.query.get('limit') ?? 200);
        const limit = Number.isFinite(limitRaw) ? limitRaw : 200;
        // S18-C1：值班健康度随 /metrics/live 一起下发（熔断快照 + 近窗计数，全部服务端聚合）
        // S20-C2：改由 buildLiveView 产出，供 /metrics/ops 复用同一份计算
        const view = await buildLiveView(scope, department, limit);
        return json(ok(view, 'ok', c.traceId));
      } catch (e) {
        return mapAnchorError(e, c);
      }
    },
  },
  {
    // S18-C1：投递健康度专用只读端点。缺数（进程启动后尚未扫描）走 503 降级，
    // 不返回一整排假零；需要看板自行决定展示「暂无数据」还是沿用上一次快照。
    method: 'GET',
    path: '/api/v1/anchor-review/metrics/delivery',
    auth: true,
    handle: async (c: Ctx): Promise<Response> => {
      const denied = requirePermissionCode(c, ANCHOR_REVIEW_PERMISSIONS.METRICS);
      if (denied) return denied;
      try {
        const report = buildDeliveryHealth();
        if (!report.available) {
          return json(
            fail(
              ErrorCode.SERVICE_UNAVAILABLE,
              '投递健康度暂不可用：进程启动后尚未执行 /alerts/scan，暂无可信近窗数据',
              c.traceId,
            ),
            503,
          );
        }
        return json(ok(report, 'ok', c.traceId));
      } catch (e) {
        return mapAnchorError(e, c);
      }
    },
  },
  {
    // S20-C2：值班单页聚合（只读）。三段口径与 /metrics/live、/metrics/delivery、/alerts 同源，
    // 任一段缺数据按既有三态语义就地降级（available=false + payload=null），不补零、不推算；
    // 聚合端点自身恒 200 —— 单域不可用不应把整张值班单页打成 5xx，也绝不用 501 表达缺数。
    method: 'GET',
    path: '/api/v1/anchor-review/metrics/ops',
    auth: true,
    handle: async (c: Ctx): Promise<Response> => {
      const denied = requirePermissionCode(c, ANCHOR_REVIEW_PERMISSIONS.METRICS);
      if (denied) return denied;

      let live: { available: boolean; reason: string | null; view: OpsLiveView | null };
      try {
        live = { available: true, reason: null, view: await buildLiveView('hospital', '', 200) };
      } catch {
        live = { available: false, reason: 'metrics-unavailable', view: null };
      }

      // delivery 段直接返回与 /metrics/delivery 相同形状的 report（缺数 → available=false / window=null）
      const delivery = buildDeliveryHealth();

      let sla: OpsSlaSection;
      try {
        const { snapshot, truncated } = await buildSlaSnapshot();
        sla = {
          available: true,
          reason: null,
          snapshot: { ...snapshot, truncated },
          thresholds: SLA_THRESHOLDS_HOURS,
        };
      } catch {
        sla = { available: false, reason: 'sla-unavailable', snapshot: null, thresholds: SLA_THRESHOLDS_HOURS };
      }

      // S23-C3：信封顶层键统一由 buildOpsEnvelope 产出（新增子域必须同时补契约用例）
      return json(ok(buildOpsEnvelope({ generatedAt: new Date().toISOString(), live, delivery, sla }), 'ok', c.traceId));
    },
  },
  {
    method: 'GET',
    path: '/api/v1/anchor-review/metrics/daily',
    auth: true,
    handle: async (c: Ctx): Promise<Response> => {
      const denied = requirePermissionCode(c, ANCHOR_REVIEW_PERMISSIONS.METRICS);
      if (denied) return denied;
      const fromRaw = c.query.get('from')?.trim() ?? '';
      const toRaw = c.query.get('to')?.trim() ?? '';
      const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
      if (!DATE_RE.test(fromRaw)) {
        return json(fail(ErrorCode.BAD_REQUEST, 'from 必填且格式为 YYYY-MM-DD', c.traceId), 400);
      }
      if (toRaw !== '' && !DATE_RE.test(toRaw)) {
        return json(fail(ErrorCode.BAD_REQUEST, 'to 格式为 YYYY-MM-DD', c.traceId), 400);
      }
      const from = fromRaw;
      const to = toRaw === '' ? from : toRaw;
      try {
        const rows = await readAnchorGapMetricsDaily({ from, to });
        return json(ok({ from, to, rows }, 'ok', c.traceId));
      } catch (e) {
        return mapAnchorError(e, c);
      }
    },
  },
  {
    method: 'POST',
    path: '/api/v1/anchor-review/metrics/snapshot',
    auth: true,
    handle: async (c: Ctx): Promise<Response> => {
      const denied = requirePermissionCode(c, ANCHOR_REVIEW_PERMISSIONS.METRICS);
      if (denied) return denied;
      const body = await parseBody(c, snapshotSchema);
      // 空 body 允许（按当日 + hospital 生成）；**非空但校验失败必须 400**，
      // 不能静默回落成默认值（否则 scope='ward' 这类拼错会被当成 hospital 悄悄执行）
      if (body === null && (c.rawBody ?? '').trim() !== '') {
        return json(
          fail(ErrorCode.BAD_REQUEST, '请求体不合法：scope 只能是 hospital 或 dept，snapshotDate 格式为 YYYY-MM-DD', c.traceId),
          400,
        );
      }
      const payload = body ?? {};
      try {
        const result = await snapshotAnchorGapMetricsDaily(payload.snapshotDate, payload.scope ?? 'hospital');
        // S17-C2：契约收敛——`rows` 必须是数组（此前把 DailySnapshotResult 整体塞进 rows，返回 {rows:{snapshotDate,rows}} 的嵌套脏形状）
        return json(
          ok(
            {
              snapshotDate: result.snapshotDate,
              scope: payload.scope ?? 'hospital',
              rows: result.rows,
            },
            'ok',
            c.traceId,
          ),
        );
      } catch (e) {
        return mapAnchorError(e, c);
      }
    },
  },
  {
    method: 'GET',
    path: '/api/v1/anchor-review/alerts',
    auth: true,
    handle: async (c: Ctx): Promise<Response> => {
      const denied = requirePermissionCode(c, ANCHOR_REVIEW_PERMISSIONS.METRICS);
      if (denied) return denied;
      try {
        const { snapshot, truncated } = await buildSlaSnapshot();
        return json(ok({ ...snapshot, truncated }, 'ok', c.traceId));
      } catch (e) {
        return mapAnchorError(e, c);
      }
    },
  },
  {
    method: 'POST',
    path: '/api/v1/anchor-review/alerts/scan',
    auth: true,
    handle: async (c: Ctx): Promise<Response> => {
      const denied = requirePermissionCode(c, ANCHOR_REVIEW_PERMISSIONS.METRICS);
      if (denied) return denied;
      try {
        const now = new Date();
        const scan = await listAnchorQueueForAlerts();
        const snapshot = buildAnchorAlertSnapshot(scan.items, now);
        const message = buildAnchorAlertMessage(snapshot);
        const eventIds: string[] = [];
        if (snapshot.slaOverdue.length > 0) {
          eventIds.push(
            publishEvent('anchor.sla.overdue', {
              generatedAt: snapshot.generatedAt,
              overdueTotal: snapshot.slaOverdue.length,
              byPriority: snapshot.slaOverdueByPriority,
              truncated: scan.truncated,
            }),
          );
        }
        if (snapshot.p0Backlog > 0) {
          eventIds.push(
            publishEvent('anchor.p0.backlog', {
              generatedAt: snapshot.generatedAt,
              p0Backlog: snapshot.p0Backlog,
              backlog: snapshot.backlog,
              truncated: scan.truncated,
            }),
          );
        }
        // 通知开关默认关闭：未显式开启时 notifyXxx 只打印跳过日志，不产生外发
        const topOverdue = snapshot.slaOverdue
          .slice(0, 5)
          .map((e) => `${e.priority}${e.department ? `(${e.department})` : ''} 超 ${e.overdueHours}h`);
        const notifyEvent = {
          overdueTotal: snapshot.slaOverdue.length,
          overdueByPriority: snapshot.slaOverdueByPriority,
          p0Backlog: snapshot.p0Backlog,
          topOverdue,
        };
        // S14：告警投递走可插拔适配器（默认关闭；本机仅 dry-run 打印，不外发）
        const delivery = await deliverAnchorAlerts(notifyEvent, { now });
        // S12-C3：告警留痕台账（幂等 key + 去重窗口），**不写审计链**；缺表时明确报错而不是静默丢留痕
        if (!(await anchorAlertLedgerReady())) {
          return json(
            fail(
              ErrorCode.SERVICE_UNAVAILABLE,
              '告警台账表未迁移（390-anchor-alert-ledger.sql），本次扫描未留痕，请先执行迁移',
              c.traceId,
            ),
            503,
          );
        }
        const windowHours = normalizeAlertWindowHours(
          c.query.get('windowHours') === null ? undefined : Number(c.query.get('windowHours')),
        );
        const ledgerEntries = buildAlertLedgerEntries(snapshot, now, windowHours);
        const ledgerRows = await recordAnchorAlertLedger(ledgerEntries);
        return json(
          ok(
            {
              ...snapshot,
              truncated: scan.truncated,
              message,
              eventIds,
              notified: delivery.delivered,
              delivery: {
                mode: delivery.mode,
                channel: delivery.channel,
                attempted: delivery.attempted,
                delivered: delivery.delivered,
                deduped: delivery.deduped,
                failed: delivery.failed,
                // S16-C1：出口可观测——传输层留痕（url 已脱敏 + bodyBytes + at）与熔断视图
                transport: delivery.transport,
                breaker: delivery.breaker,
                fallback: delivery.fallback,
                breakerAlerted: delivery.breakerAlerted,
                skippedByBreaker: delivery.skippedByBreaker,
              },
              windowHours,
              ledgerIds: ledgerRows.map((row) => row.id),
              ledgerCount: ledgerRows.length,
            },
            'ok',
            c.traceId,
          ),
        );
      } catch (e) {
        return mapAnchorError(e, c);
      }
    },
  },
  {
    method: 'GET',
    path: '/api/v1/anchor-review/alerts/ledger',
    auth: true,
    handle: async (c: Ctx): Promise<Response> => {
      const denied = requirePermissionCode(c, ANCHOR_REVIEW_PERMISSIONS.METRICS);
      if (denied) return denied;
      const statusRaw = (c.query.get('status') ?? '').trim();
      if (statusRaw !== '' && !['OPEN', 'ACKED', 'ESCALATED', 'RESOLVED'].includes(statusRaw)) {
        return json(fail(ErrorCode.BAD_REQUEST, 'status 只能是 OPEN/ACKED/ESCALATED/RESOLVED', c.traceId), 400);
      }
      const kindRaw = (c.query.get('kind') ?? '').trim();
      if (kindRaw !== '' && !['SLA_OVERDUE', 'P0_BACKLOG'].includes(kindRaw)) {
        return json(fail(ErrorCode.BAD_REQUEST, 'kind 只能是 SLA_OVERDUE 或 P0_BACKLOG', c.traceId), 400);
      }
      if (!(await anchorAlertLedgerReady())) {
        return json(
          fail(ErrorCode.SERVICE_UNAVAILABLE, '告警台账表未迁移（390-anchor-alert-ledger.sql）', c.traceId),
          503,
        );
      }
      try {
        const rows = await listAnchorAlertLedger({
          status: statusRaw === '' ? undefined : (statusRaw as 'OPEN' | 'ACKED' | 'ESCALATED' | 'RESOLVED'),
          kind: kindRaw === '' ? undefined : (kindRaw as 'SLA_OVERDUE' | 'P0_BACKLOG'),
          department: c.query.get('department'),
          limit: Number(c.query.get('limit') ?? 20),
        });
        return json(ok({ rows, total: rows.length }, 'ok', c.traceId));
      } catch (e) {
        return mapAnchorError(e, c);
      }
    },
  },
  {
    method: 'POST',
    path: '/api/v1/anchor-review/alerts/ledger/:id/act',
    auth: true,
    handle: async (c: Ctx): Promise<Response> => {
      const denied = requirePermissionCode(c, ANCHOR_REVIEW_PERMISSIONS.MANAGE);
      if (denied) return denied;
      const actor = actorOf(c);
      if (!actor) return json(fail(ErrorCode.UNAUTHORIZED, '未登录', c.traceId), 401);
      const id = c.params.id ?? '';
      if (!UUID_RE.test(id)) {
        return json(fail(ErrorCode.BAD_REQUEST, 'id 必须是 UUID', c.traceId), 400);
      }
      const body = await parseBody(c, alertActionSchema);
      if (body === null) return json(fail(ErrorCode.BAD_REQUEST, '请求体不合法', c.traceId), 400);
      try {
        const row = await actOnAnchorAlertLedger(id, actor.id, body.version, body.action, body.note ?? null);
        return json(ok(row, 'ok', c.traceId));
      } catch (e) {
        if (e instanceof AnchorAlertLedgerError) {
          if (e.code === 'NOT_FOUND') return json(fail(ErrorCode.NOT_FOUND, e.message, c.traceId), 404);
          if (e.code === 'CONFLICT') return json(fail(ErrorCode.CONFLICT, e.message, c.traceId), 409);
          return json(fail(ErrorCode.BAD_REQUEST, e.message, c.traceId), 422);
        }
        return mapAnchorError(e, c);
      }
    },
  },
];


