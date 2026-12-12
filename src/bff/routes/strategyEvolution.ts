/**
 * 健澜科技 jlmedaios - 智能推荐进化调度路由
 *
 *  - GET /api/v1/medmuse/strategy/metrics
 *    返回各推荐策略的采纳率对比：
 *      strategies  全部策略版本行（含历史版本，即回滚候选列表）；
 *      byType      按建议类型聚合的 采纳/修改/拒绝 计数与采纳率；
 *      comparison  各激活策略的期望采纳率排名、头名与 A/B 判定。
 *
 * 医疗安全：GET 只读；所有写操作（版本创建 / 周进化 / 发布 / 灰度 / 转正 / 回滚）
 * 需 medmuse:strategy:publish 权限并与业务同事务写 audit.audit_logs 哈希链。
 *
 * S2 端点（追加在 /metrics 之后，不改变既有路由相对顺序）：
 *  - POST /strategy/versions   新建权重版本（不自动生效）
 *  - POST /strategy/evolve     按最近 7 天反馈进化出新版本（不自动生效）
 *  - POST /strategy/publish    指定版本 100% 生效
 *  - POST /strategy/canary     开启 / 调整 A/B 灰度（1..99%）
 *  - POST /strategy/promote    灰度转正
 *  - POST /strategy/rollback   一键回滚（缺省回上次生效版本）
 *  - GET  /strategy/resolve    解析某主体命中的版本与权重（观测用）
 *  - GET  /strategy/audit      查询策略发布审计链
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { rootLogger } from '../../core/logging/Logger.js';
import { getDb } from '../../db/pool.js';
import { clearAgentContextCache } from '../agents/agentContext';
import {
  adoptionRateOf,
  expectedAdoptionRate,
  rankStrategies,
  type StrategyPerformance,
  type StrategyWeights,
  type TypeFeedbackCount,
} from '../aggregators/strategyEvolutionAggregator';
import { DEFAULT_STRATEGY_NAME, type RolloutErrorCode } from '../aggregators/strategyRolloutAggregator';
import { requirePermissionCode } from '../middleware/auth';
import { pgStrategyRolloutStore } from '../repositories/strategyRolloutRepo';
import {
  createStrategyVersion,
  evolveWeeklyStrategy,
  listStrategyAudit,
  listStrategyVersions,
  promoteStrategyCanary,
  publishStrategy,
  resolveStrategyForSubject,
  rollbackStrategy,
  startStrategyCanary,
  type StrategyActor,
  StrategyRolloutError,
} from '../services/strategyRolloutService';
import { type Ctx, ErrorCode, fail, json, ok, type RouteDef } from '../types';

import { hasAdminRole } from '../authz.js';

/** 无 DB 演示模式：返回样例对比，不连 PostgreSQL */
const isDemo = process.env.DEMO_MODE === '1' || process.env.DEMO_MODE === 'true';

/** 策略版本行（与 medmuse.recommendation_strategy 字段对齐） */
interface StrategyRow {
  id: string;
  strategyName: string;
  targetRole: string | null;
  weights: StrategyWeights;
  version: number;
  active: boolean;
  createdAt: string;
}

function mapRow(r: Record<string, unknown>): StrategyRow {
  return {
    id: r.id as string,
    strategyName: r.strategy_name as string,
    targetRole: (r.target_role as string | null) ?? null,
    weights: (r.weights_json as StrategyWeights) ?? {},
    version: r.version as number,
    active: Boolean(r.active),
    createdAt: (r.created_at as string) ?? new Date().toISOString(),
  };
}

/**
 * 汇总 GET /metrics：从 DB 读策略版本与反馈日志，纯函数折算后产出对比视图。
 */
async function buildMetricsView(): Promise<unknown> {
  const db = getDb();

  // 1) 全部策略版本行（版本历史即回滚候选）
  const strategyRows = await db`
    SELECT id, strategy_name, target_role, weights_json, version, active, created_at
    FROM medmuse.recommendation_strategy
    ORDER BY strategy_name, version DESC
  `;
  const strategies = (strategyRows as Record<string, unknown>[]).map(mapRow);

  // 2) 按建议类型聚合反馈计数（M108 学习闭环样本）
  const fbRows = await db`
    SELECT suggestion_type AS type, doctor_decision AS decision, count(*)::int AS n
    FROM medmuse.ai_feedback_log
    GROUP BY suggestion_type, doctor_decision
  `;
  const stats: Record<string, TypeFeedbackCount> = {};
  let total = 0;
  for (const row of fbRows as unknown as { type: string | null; decision: string; n: number }[]) {
    const key = row.type ?? 'unknown';
    if (!stats[key]) stats[key] = { adopted: 0, modified: 0, rejected: 0 };
    if (row.decision === 'adopted') stats[key].adopted += row.n;
    else if (row.decision === 'modified') stats[key].modified += row.n;
    else if (row.decision === 'rejected') stats[key].rejected += row.n;
    total += row.n;
  }

  // 3) 类型采纳率表 + 看板 byType 视图
  const typeRates: Record<string, number> = {};
  const byType: Record<string, TypeFeedbackCount & { adoptionRate: number }> = {};
  for (const [type, count] of Object.entries(stats)) {
    const rate = adoptionRateOf(count);
    typeRates[type] = rate;
    byType[type] = { ...count, adoptionRate: Math.round(rate * 10000) / 10000 };
  }

  // 4) 各激活策略的期望采纳率排名对比
  const performances: StrategyPerformance[] = strategies
    .filter((s) => s.active)
    .map((s) => {
      const sampleSize = Object.entries(s.weights).reduce((acc, [type]) => {
        const f = stats[type];
        return acc + (f ? f.adopted + f.modified + f.rejected : 0);
      }, 0);
      const rate = expectedAdoptionRate(s.weights, typeRates);
      return {
        strategyId: s.id,
        strategyName: s.strategyName,
        version: s.version,
        adoptionRate: Math.round(rate * 10000) / 10000,
        sampleSize,
      };
    });
  const { ranked, winner, verdict } = rankStrategies(performances);

  return {
    strategies,
    byType,
    feedbackTotal: total,
    comparison: { ranked, winner, verdict },
  };
}

/** 演示模式样例：两条策略做 A/B，v2 权重更向高采纳类型倾斜 */
function demoView(): unknown {
  const stats: Record<string, TypeFeedbackCount> = {
    diagnosis: { adopted: 80, modified: 12, rejected: 8 },
    drug: { adopted: 45, modified: 10, rejected: 25 },
    pathway: { adopted: 30, modified: 5, rejected: 5 },
  };
  const typeRates: Record<string, number> = {};
  const byType: Record<string, TypeFeedbackCount & { adoptionRate: number }> = {};
  for (const [type, c] of Object.entries(stats)) {
    const rate = adoptionRateOf(c);
    typeRates[type] = rate;
    byType[type] = { ...c, adoptionRate: Math.round(rate * 10000) / 10000 };
  }
  const strategies: StrategyRow[] = [
    {
      id: '00000000-0000-4000-8000-000000000a02',
      strategyName: 'default-mix',
      targetRole: 'physician',
      weights: { diagnosis: 0.5, drug: 0.3, pathway: 0.2 },
      version: 2,
      active: true,
      createdAt: '2026-10-15T00:00:00Z',
    },
    {
      id: '00000000-0000-4000-8000-000000000a01',
      strategyName: 'default-mix',
      targetRole: 'physician',
      weights: { diagnosis: 0.34, drug: 0.43, pathway: 0.23 },
      version: 1,
      active: false,
      createdAt: '2026-10-01T00:00:00Z',
    },
  ];
  const performances: StrategyPerformance[] = strategies
    .filter((s) => s.active)
    .map((s) => ({
      strategyId: s.id,
      strategyName: s.strategyName,
      version: s.version,
      adoptionRate: Math.round(expectedAdoptionRate(s.weights, typeRates) * 10000) / 10000,
      sampleSize: Object.values(stats).reduce((a, b) => a + b.adopted + b.modified + b.rejected, 0),
    }));
  const { ranked, winner, verdict } = rankStrategies(performances);
  return { strategies, byType, feedbackTotal: 220, comparison: { ranked, winner, verdict } };
}

/* ------------------------------------------------------------------ */
/* S2 写接口公共守卫                                                    */
/* ------------------------------------------------------------------ */

/** 策略发布类操作权限：比 medmuse:view 高一级，仅 admin 默认持有 */
const WRITE_PERMISSION = 'medmuse:strategy:publish';

function actorFromCtx(c: Ctx): StrategyActor {
  return {
    id: c.user?.id ?? '',
    name: c.user?.name ?? 'unknown',
    roles: c.user?.roles ?? [],
    ip: c.clientIp,
    userAgent: c.req.headers.get('user-agent'),
    traceId: c.traceId,
  };
}

function mapRolloutErrorCode(code: RolloutErrorCode): ErrorCode {
  if (code === 'INVALID_WEIGHTS' || code === 'INVALID_PERCENT' || code === 'INVALID_STRATEGY') {
    return ErrorCode.BAD_REQUEST;
  }
  if (code === 'VERSION_NOT_FOUND' || code === 'NO_BASELINE') return ErrorCode.NOT_FOUND;
  return ErrorCode.CONFLICT;
}

async function handleWrite(
  c: Ctx,
  action: (actor: StrategyActor) => Promise<unknown>,
): Promise<Response> {
  const denied = requirePermissionCode(c, WRITE_PERMISSION);
  if (denied) return denied;
  // 演示模式没有真实 PG 与审计链：明确拒绝写入，禁止用假成功掩盖未落库
  if (isDemo) {
    return json(
      fail(ErrorCode.SERVICE_UNAVAILABLE, '演示模式不支持策略写入，请连接 PostgreSQL 后重试', c.traceId),
      503,
    );
  }
  try {
    const data = await action(actorFromCtx(c));
    // 发布 / 灰度 / 回滚必须立刻对下一轮 Agent 生效，不能等 30s 学习上下文缓存自然过期
    clearAgentContextCache();
    return json(ok(data, 'ok', c.traceId));
  } catch (err) {
    if (err instanceof StrategyRolloutError) {
      return json(
        fail(mapRolloutErrorCode(err.code), err.message, c.traceId),
        err.status,
      );
    }
    rootLogger.error('[strategyEvolution] 策略写入失败', {
      method: c.req.method,
      url: c.req.url,
      traceId: c.traceId,
      error: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack : undefined,
    });
    return json(
      fail(ErrorCode.INTERNAL_ERROR, err instanceof Error ? err.message : '策略操作失败', c.traceId),
      500,
    );
  }
}

/** 只读接口统一守卫：视图权限 + 服务异常映射 */
async function handleRead(c: Ctx, action: () => Promise<unknown>): Promise<Response> {
  const denied = requirePermissionCode(c, 'medmuse:view');
  if (denied) return denied;
  if (isDemo) {
    return json(
      fail(ErrorCode.SERVICE_UNAVAILABLE, '演示模式不支持策略灰度解析与审计查询', c.traceId),
      503,
    );
  }
  try {
    return json(ok(await action(), 'ok', c.traceId));
  } catch (err) {
    if (err instanceof StrategyRolloutError) {
      return json(fail(mapRolloutErrorCode(err.code), err.message, c.traceId), err.status);
    }
    rootLogger.error('[strategyEvolution] 策略读取失败', {
      method: c.req.method,
      url: c.req.url,
      traceId: c.traceId,
      error: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack : undefined,
    });
    return json(
      fail(ErrorCode.INTERNAL_ERROR, err instanceof Error ? err.message : '策略查询失败', c.traceId),
      500,
    );
  }
}

/** 从请求体安全取字段（c.body 解析失败时返回空对象） */
async function readBody(c: Ctx): Promise<Record<string, unknown>> {
  const body = await c.body<Record<string, unknown>>();
  return body && typeof body === 'object' ? body : {};
}

/** 查询参数策略名：空串按默认策略处理 */
function queryStrategyName(c: Ctx): string {
  const name = c.query.get('strategyName')?.trim();
  if (name) return name;
  return DEFAULT_STRATEGY_NAME;
}

export const strategyEvolutionRoutes: RouteDef[] = [
  {
    method: 'GET',
    path: '/api/v1/medmuse/strategy/metrics',
    auth: true,
    handle: async (c: Ctx): Promise<Response> => {
      const denied = requirePermissionCode(c, 'medmuse:view');
      if (denied) return denied;
      try {
        const view = isDemo ? demoView() : await buildMetricsView();
        return json(ok(view));
      } catch (err) {
        rootLogger.error('[strategyEvolution] GET /metrics 失败', {
          method: c.req.method,
          url: c.req.url,
          traceId: c.traceId,
          error: err instanceof Error ? err.message : String(err),
          stack: err instanceof Error ? err.stack : undefined,
        });
        return json(
          fail(ErrorCode.INTERNAL_ERROR, err instanceof Error ? err.message : '策略对比统计失败', c.traceId),
          500,
        );
      }
    },
  },

  /* --- S2：版本写入 / 发布 / 灰度 / 回滚 --- */

  {
    method: 'GET',
    path: '/api/v1/medmuse/strategy/versions',
    auth: true,
    handle: async (c: Ctx): Promise<Response> => {
      const denied = requirePermissionCode(c, 'medmuse:view');
      if (denied) return denied;
      const strategyName = queryStrategyName(c);
      // 演示模式无 PostgreSQL：版本列表是纯只读视图，诚实返回空列表而非 503。
      // 灰度解析 / 审计查询仍走 handleRead 的 fail-closed（那两者依赖真实落库数据，
      // 返回假结果会掩盖未落库的事实）。
      if (isDemo) return json(ok([], 'ok', c.traceId));
      try {
        return json(ok(await listStrategyVersions(pgStrategyRolloutStore, strategyName), 'ok', c.traceId));
      } catch (err) {
        rootLogger.error('[strategyEvolution] GET /versions 失败', {
          method: c.req.method,
          url: c.req.url,
          traceId: c.traceId,
          error: err instanceof Error ? err.message : String(err),
        });
        return json(
          fail(ErrorCode.INTERNAL_ERROR, err instanceof Error ? err.message : '策略版本查询失败', c.traceId),
          500,
        );
      }
    },
  },

  {
    method: 'POST',
    path: '/api/v1/medmuse/strategy/versions',
    auth: true,
    handle: async (c: Ctx): Promise<Response> => {
      const body = await readBody(c);
      return handleWrite(c, (actor) =>
        createStrategyVersion(pgStrategyRolloutStore, actor, {
          strategyName: body.strategyName,
          weights: body.weights,
          targetRole: body.targetRole,
          note: body.note,
        }),
      );
    },
  },

  {
    method: 'POST',
    path: '/api/v1/medmuse/strategy/evolve',
    auth: true,
    handle: async (c: Ctx): Promise<Response> => {
      const body = await readBody(c);
      return handleWrite(c, (actor) =>
        evolveWeeklyStrategy(pgStrategyRolloutStore, actor, {
          strategyName: body.strategyName,
          note: body.note,
        }),
      );
    },
  },

  {
    method: 'POST',
    path: '/api/v1/medmuse/strategy/publish',
    auth: true,
    handle: async (c: Ctx): Promise<Response> => {
      const body = await readBody(c);
      return handleWrite(c, (actor) =>
        publishStrategy(pgStrategyRolloutStore, actor, {
          strategyName: body.strategyName,
          version: body.version,
          note: body.note,
        }),
      );
    },
  },

  {
    method: 'POST',
    path: '/api/v1/medmuse/strategy/canary',
    auth: true,
    handle: async (c: Ctx): Promise<Response> => {
      const body = await readBody(c);
      return handleWrite(c, (actor) =>
        startStrategyCanary(pgStrategyRolloutStore, actor, {
          strategyName: body.strategyName,
          version: body.version,
          percent: body.percent,
          note: body.note,
        }),
      );
    },
  },

  {
    method: 'POST',
    path: '/api/v1/medmuse/strategy/promote',
    auth: true,
    handle: async (c: Ctx): Promise<Response> => {
      const body = await readBody(c);
      return handleWrite(c, (actor) =>
        promoteStrategyCanary(pgStrategyRolloutStore, actor, {
          strategyName: body.strategyName,
          note: body.note,
        }),
      );
    },
  },

  {
    method: 'POST',
    path: '/api/v1/medmuse/strategy/rollback',
    auth: true,
    handle: async (c: Ctx): Promise<Response> => {
      const body = await readBody(c);
      return handleWrite(c, (actor) =>
        rollbackStrategy(pgStrategyRolloutStore, actor, {
          strategyName: body.strategyName,
          version: body.version,
          note: body.note,
        }),
      );
    },
  },

  {
    method: 'GET',
    path: '/api/v1/medmuse/strategy/resolve',
    auth: true,
    handle: async (c: Ctx): Promise<Response> => {
      const denied = requirePermissionCode(c, 'medmuse:view');
      if (denied) return denied;
      // 分桶主体默认取会话身份；只有管理员可显式观测其他主体，防越权探测
      const requested = c.query.get('subject')?.trim();
      const subject = requested && hasAdminRole(c.user?.roles)
        ? requested
        : (c.user?.id ?? '');
      if (!subject) {
        return json(fail(ErrorCode.BAD_REQUEST, '缺少可解析的主体标识', c.traceId), 400);
      }
      const strategyName = queryStrategyName(c);
      return handleRead(c, () =>
        resolveStrategyForSubject(pgStrategyRolloutStore, strategyName, subject),
      );
    },
  },

  {
    method: 'GET',
    path: '/api/v1/medmuse/strategy/audit',
    auth: true,
    handle: async (c: Ctx): Promise<Response> => {
      const strategyName = queryStrategyName(c);
      const rawLimit = Number(c.query.get('limit') ?? '50');
      const limit = Number.isFinite(rawLimit) ? rawLimit : 50;
      return handleRead(c, () => listStrategyAudit(pgStrategyRolloutStore, strategyName, limit));
    },
  },
];
