/**
 * 健澜科技 jlmedaios - S3 知识晋升路由（个人 → 科室 → 医院）
 *
 *  - POST /api/v1/medmuse/knowledge/promote
 *      把某科室的科室层知识回流医院层（个人→科室→医院第三跳），同事务写留痕与审计。
 *  - GET  /api/v1/medmuse/knowledge/hospital
 *      医院层组织记忆列表（已脱敏）。
 *  - GET  /api/v1/medmuse/knowledge/lineage
 *      晋升链路追溯（个人→科室→医院），只暴露角色与时间，不回显个人标识符。
 *  - GET  /api/v1/medmuse/knowledge/baseline
 *      新员工入职按岗位加载医院层基线（教训优先 + 岗位经验）。
 *
 * 权限：
 *  - 晋升（写）：medmuse:knowledge:promote（默认仅 admin）；
 *  - 读取：knowledge:read（医护 / 药师 / 技师 / 科研均可见）。
 *
 * 医疗安全：本模块只沉淀与展示院内经验，不改变医嘱、不强制改派诊疗方案；
 * 医院层不落任何个人标识符。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { rootLogger } from '../../core/logging/Logger.js';
import {
  type HospitalBaselineView,
  normalizeKnowledgeRole,
} from '../aggregators/knowledgePromotionAggregator';
import { requirePermissionCode } from '../middleware/auth';
import { pgKnowledgePromotionStore } from '../repositories/knowledgePromotionRepo';
import {
  type KnowledgeActor,
  KnowledgePromotionError,
  listHospitalKnowledge,
  listPromotionLineage,
  loadHospitalBaseline,
  promoteDeptKnowledge,
} from '../services/knowledgePromotionService';
import { type Ctx, ErrorCode, fail, json, ok, type RouteDef } from '../types';

/** 无 DB 演示模式：晋升写入会真实落库，演示模式下明确拒绝，避免假数据被当成真晋升 */
const isDemo = process.env.DEMO_MODE === '1' || process.env.DEMO_MODE === 'true';

/** 操作者来自会话身份，禁止客户端伪造 */
function actorFromCtx(c: Ctx): KnowledgeActor {
  return {
    id: c.user?.id ?? '',
    name: c.user?.name ?? 'unknown',
    roles: c.user?.roles ?? [],
    ip: c.clientIp,
    userAgent: c.req.headers.get('user-agent'),
    traceId: c.traceId,
  };
}

function mapErrorCode(code: string): ErrorCode {
  if (code === 'DEPT_NOT_FOUND') return ErrorCode.NOT_FOUND;
  if (code === 'NOTHING_PROMOTED') return ErrorCode.CONFLICT;
  return ErrorCode.BAD_REQUEST;
}

/** 写接口守卫：权限 + 演示模式 + 异常映射 */
async function guardedWrite(
  c: Ctx,
  action: (actor: KnowledgeActor) => Promise<unknown>,
): Promise<Response> {
  const denied = requirePermissionCode(c, 'medmuse:knowledge:promote');
  if (denied) return denied;
  if (isDemo) {
    return json(
      fail(ErrorCode.SERVICE_UNAVAILABLE, '演示模式不支持知识晋升写操作', c.traceId),
      503,
    );
  }
  try {
    return json(ok(await action(actorFromCtx(c)), 'ok', c.traceId));
  } catch (err) {
    if (err instanceof KnowledgePromotionError) {
      return json(fail(mapErrorCode(err.code), err.message, c.traceId), err.status);
    }
    rootLogger.error('[knowledgePromotion] 知识晋升失败', {
      method: c.req.method,
      url: c.req.url,
      traceId: c.traceId,
      error: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack : undefined,
    });
    return json(
      fail(ErrorCode.INTERNAL_ERROR, err instanceof Error ? err.message : '知识晋升失败', c.traceId),
      500,
    );
  }
}

/** 读接口守卫：knowledge:read + 异常映射 */
async function guardedRead(
  c: Ctx,
  action: () => Promise<unknown>,
): Promise<Response> {
  const denied = requirePermissionCode(c, 'knowledge:read');
  if (denied) return denied;
  try {
    return json(ok(await action(), 'ok', c.traceId));
  } catch (err) {
    if (err instanceof KnowledgePromotionError) {
      return json(fail(mapErrorCode(err.code), err.message, c.traceId), err.status);
    }
    rootLogger.error('[knowledgePromotion] 知识读取失败', {
      method: c.req.method,
      url: c.req.url,
      traceId: c.traceId,
      error: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack : undefined,
    });
    return json(
      fail(ErrorCode.INTERNAL_ERROR, err instanceof Error ? err.message : '知识读取失败', c.traceId),
      500,
    );
  }
}

/** 从请求体安全取字段 */
async function readBody(c: Ctx): Promise<Record<string, unknown>> {
  const body = await c.body<Record<string, unknown>>();
  return body && typeof body === 'object' ? body : {};
}

/**
 * 演示模式下的医院层基线：结构完整、条目为空。
 *
 * 口径与 agentBuilder / agentRuntime 的 DEMO 兜底一致——演示模式无 PostgreSQL，
 * 聚合器会触发 DB 连接错误并被本路由 catch 转成 500；这里在进入聚合器之前
 * 显式返回结构化默认值，保证工作台页面不再出现红色 500 报错。
 * 注意：这里不伪造任何知识条目（空基线 = 无晋升记录），避免假数据被误当真。
 */
function demoHospitalBaseline(c: Ctx): HospitalBaselineView {
  const rawRole = c.query.get('role') ?? '';
  const role = normalizeKnowledgeRole(rawRole);
  const deptCode = (c.query.get('deptCode') ?? '').trim();
  return {
    role,
    deptCode,
    tier: 'hospital',
    entries: [],
    generatedAt: new Date().toISOString(),
  };
}

export const knowledgePromotionRoutes: RouteDef[] = [
  {
    method: 'POST',
    path: '/api/v1/medmuse/knowledge/promote',
    auth: true,
    handle: async (c: Ctx): Promise<Response> => {
      const body = await readBody(c);
      return guardedWrite(c, (actor) =>
        promoteDeptKnowledge(pgKnowledgePromotionStore, actor, {
          deptCode: body.deptCode,
          note: body.note,
        }),
      );
    },
  },
  {
    method: 'GET',
    path: '/api/v1/medmuse/knowledge/hospital',
    auth: true,
    handle: async (c: Ctx): Promise<Response> =>
      guardedRead(c, () =>
        isDemo ? Promise.resolve([]) : listHospitalKnowledge(pgKnowledgePromotionStore),
      ),
  },
  {
    method: 'GET',
    path: '/api/v1/medmuse/knowledge/lineage',
    auth: true,
    handle: async (c: Ctx): Promise<Response> =>
      guardedRead(c, () =>
        isDemo
          ? Promise.resolve([])
          : listPromotionLineage(pgKnowledgePromotionStore, {
              deptCode: c.query.get('deptCode') ?? undefined,
              limit: c.query.get('limit') ?? undefined,
            }),
      ),
  },
  {
    method: 'GET',
    path: '/api/v1/medmuse/knowledge/baseline',
    auth: true,
    handle: async (c: Ctx): Promise<Response> =>
      guardedRead(c, () =>
        isDemo
          ? Promise.resolve(demoHospitalBaseline(c))
          : loadHospitalBaseline(pgKnowledgePromotionStore, {
              role: c.query.get('role') ?? undefined,
              deptCode: c.query.get('deptCode') ?? undefined,
            }),
      ),
  },
];
