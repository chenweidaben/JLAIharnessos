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

import { readAnchorDeptMetricsLive, readAnchorGapMetricsDaily, readAnchorGapMetricsLive, snapshotAnchorGapMetricsDaily } from '../../db/repositories/anchorGapMetricsRepo.js';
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
import { buildAnchorAlertMessage, buildAnchorAlertSnapshot, parseAnchorQueueQuery, toAnchorQueuePage } from '../agents/anchorQueueQuery.js';
import { publishEvent } from '../events/outbox.js';
import { requirePermissionCode } from '../middleware/auth.js';
import { notifyAnchorP0Backlog, notifyAnchorSla } from '../notify/notifyChannels.js';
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

/** 解析 body 并按 schema 校验；失败返回 null（调用方回 400） */
async function parseBody<T>(c: Ctx, schema: z.ZodType<T>): Promise<T | null> {
  let raw: unknown;
  try {
    raw = await c.body();
  } catch {
    return null;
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
      const body = (await parseBody(c, claimNextSchema)) ?? {};
      try {
        const items = await claimNextAnchorItems(
          actor.id,
          body.limit ?? 5,
          body.department === undefined ? {} : { department: body.department },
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
        if (scope === 'dept') {
          const rows = await readAnchorDeptMetricsLive({
            department: department === '' ? null : department,
            limit,
          });
          const departments = Array.from(new Set(rows.map((r) => r.department)));
          return json(ok({ scope, departments, rows }, 'ok', c.traceId));
        }
        const rows = await readAnchorGapMetricsLive();
        return json(ok({ scope, rows, priorities: rows.map((r) => r.priority) }, 'ok', c.traceId));
      } catch (e) {
        return mapAnchorError(e, c);
      }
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
      const body = (await parseBody(c, snapshotSchema)) ?? {};
      try {
        const rows = await snapshotAnchorGapMetricsDaily(body.snapshotDate, body.scope ?? 'hospital');
        return json(ok({ snapshotDate: body.snapshotDate ?? null, scope: body.scope ?? 'hospital', rows }, 'ok', c.traceId));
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
        const scan = await listAnchorQueueForAlerts();
        const snapshot = buildAnchorAlertSnapshot(scan.items, new Date());
        return json(ok({ ...snapshot, truncated: scan.truncated }, 'ok', c.traceId));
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
        const scan = await listAnchorQueueForAlerts();
        const snapshot = buildAnchorAlertSnapshot(scan.items, new Date());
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
        const notifyResults = [
          ...notifyAnchorSla(notifyEvent),
          ...notifyAnchorP0Backlog(notifyEvent),
        ];
        return json(
          ok(
            {
              ...snapshot,
              truncated: scan.truncated,
              message,
              eventIds,
              notified: notifyResults.length,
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
];


