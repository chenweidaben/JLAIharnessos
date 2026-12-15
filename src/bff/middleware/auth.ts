/**
 * 健澜科技数智医院智能体 - BFF 认证与权限中间件
 *
 * 安全要点（等保三级 / 医疗合规）：
 *  - JWT 验签：HMAC-SHA256，校验 exp/nbf/iss，拒绝伪造与篡改 Token
 *  - Token 过期：exp 校验，过期返回 401 TOKEN_EXPIRED
 *  - 角色/权限：requireRole / requirePermission 细粒度鉴权
 *  - 开发态：允许已知演示 Token，其余一律拒绝（不再任意非空即放行）
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import * as crypto from 'node:crypto';

import { recordAuthzDecision } from '../agents/authzDecisionMetrics';
import { decidePermission, decideRoleAccess } from '../authz';
import { isProductionEnv } from '../config/runtimeEnv';
import { sanitizeTraceId } from '../http/requestGuards';
import { type ApiResponse, type Ctx, ErrorCode, fail, json, newTraceId } from '../types';

/* ------------------------------------------------------------------ */
/* JWT 工具（HMAC-SHA256，Bun/Node 内置 crypto，零依赖）                */
/* ------------------------------------------------------------------ */

function b64urlEncode(buf: Buffer | string): string {
  return Buffer.from(buf)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function b64urlDecode(str: string): Buffer {
  const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
  return Buffer.from(str.replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64');
}

interface JwtPayload {
  sub: string;
  name: string;
  roles: string[];
  permissions?: string[];
  dept?: string;
  jti?: string;
  iss?: string;
  exp?: number;
  nbf?: number;
}

function getJwtSecret(): string {
  // 生产环境必须由环境变量注入；开发态提供默认值但打印警告
  const secret = process.env.JWT_SECRET;
  if (secret) return secret;
  if (isProductionEnv()) {
    // 失效关闭：生产环境禁止回落到公开的开发态默认密钥，直接拒绝签发/验签
    throw new Error('[security] 生产环境必须通过 JWT_SECRET 环境变量注入 JWT 密钥');
  }
  console.warn('[security] JWT_SECRET 未设置，使用开发态默认密钥（仅限本地开发）');
  // 与 tests/integration/* 的默认密钥统一，避免本地起服务后集成测试验签失败
  return 'local-dev-jwt-secret-jlmedaios-2026';
}

/** 生成 JWT 唯一标识（jti），供会话管理与令牌吊销使用 */
export function newJti(): string {
  return crypto.randomUUID();
}

const JWT_ISSUER = 'jianlan-bff';

/**
 * 签发 JWT（开发/登录路由用）。
 * 若 payload 未提供 jti，则自动生成并写入令牌。
 */
export function signJwt(
  payload: Omit<JwtPayload, 'iss' | 'exp' | 'nbf'>,
  expiresInSec = 7200,
): string {
  const header = b64urlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const now = Math.floor(Date.now() / 1000);
  const jti = payload.jti ?? newJti();
  const body = b64urlEncode(
    JSON.stringify({ ...payload, jti, iss: JWT_ISSUER, nbf: now, exp: now + expiresInSec }),
  );
  const data = `${header}.${body}`;
  const sig = crypto.createHmac('sha256', getJwtSecret()).update(data).digest();
  return `${data}.${b64urlEncode(sig)}`;
}

/** 验证 JWT 签名与有效期，失败返回 null */
export function verifyJwt(token: string): JwtPayload | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [headerB64, bodyB64, sigB64] = parts;
  const data = `${headerB64}.${bodyB64}`;

  // 时序安全签名校验；生产未配置 JWT_SECRET 时按验签失败处理（拒绝令牌）
  let expectedSig: Buffer;
  try {
    expectedSig = crypto.createHmac('sha256', getJwtSecret()).update(data).digest();
  } catch {
    return null;
  }
  const providedSig = b64urlDecode(sigB64);
  if (
    expectedSig.length !== providedSig.length ||
    !crypto.timingSafeEqual(expectedSig, providedSig)
  ) {
    return null;
  }

  let payload: JwtPayload;
  try {
    payload = JSON.parse(b64urlDecode(bodyB64).toString('utf-8')) as JwtPayload;
  } catch {
    return null;
  }

  const now = Math.floor(Date.now() / 1000);
  if (payload.iss !== JWT_ISSUER) return null;
  // 必须携带有效期与主体：缺少 exp 的令牌等于永不过期，缺少 sub 的令牌无法归属到用户
  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) return null;
  if (typeof payload.sub !== 'string' || payload.sub.length === 0) return null;
  if (payload.nbf !== undefined && (typeof payload.nbf !== 'number' || !Number.isFinite(payload.nbf))) return null;
  if (payload.nbf && now < payload.nbf) return null;
  if (now >= payload.exp) return null;
  return payload;
}

/* ------------------------------------------------------------------ */
/* 演示态用户（生产环境由用户中心返回真实 RBAC）                          */
/* ------------------------------------------------------------------ */

const MOCK_USER = { id: 'u_1001', name: '陈维', roles: ['admin'] as string[] };

/**
 * 解析 Authorization Bearer token 并注入 user。
 *
 * 安全策略：
 *  1. 优先走真实 JWT 验签（signJwt 签发的 token）
 *  2. 兼容前端演示态 token（jt- 前缀），但仅在 NODE_ENV !== 'production' 时接受
 *  3. 其余一律视为未登录（修复此前"任意非空 token 即 admin"的 P0 漏洞）
 */
export function attachUser(c: Ctx): void {
  const auth = c.req.headers.get('Authorization') ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!token || token === 'anonymous') {
    c.user = null;
    return;
  }

  // 1) 真实 JWT
  if (token.split('.').length === 3) {
    const payload = verifyJwt(token);
    if (payload) {
      c.user = {
        id: payload.sub,
        name: payload.name,
        roles: payload.roles ?? [],
        permissions: payload.permissions,
        jti: payload.jti,
      };
      return;
    }
    // JWT 格式正确但验签/过期失败 → 未登录（不回退到 mock）
    c.user = null;
    return;
  }

  // 2) 开发态演示 token（jt-/jr- 前缀），仅非生产环境
  if (
    !isProductionEnv() &&
    (token.startsWith('jt-') || token.startsWith('jr-') || token === 'bff-access-token')
  ) {
    c.user = MOCK_USER;
    return;
  }

  c.user = null;
}

/**
 * 要求登录，否则 401。
 *
 * P0-7 生产 RBAC 收口：彻底移除 DEMO_MODE 下"无 Authorization 头即注入 demo/super-admin"的短路。
 * 现在无论是否 DEMO_MODE，auth:true 业务路由在缺少有效 Bearer JWT 时一律 401；
 * 演示态仅能通过 POST /api/v1/auth/demo-login 或 /api/v1/auth/login 换取真实签发的 JWT 后访问。
 * 生产环境即使误配 DEMO_MODE=1 也永远不会授予演示身份（fail-closed）。
 */
export function requireAuth(c: Ctx): Response | null {
  if (!c.user) {
    return json(fail(ErrorCode.UNAUTHORIZED, '未登录或登录已过期', c.traceId), 401);
  }
  return null;
}

/** 要求具备某角色，否则 403（未登录 401） */
export function requireRole(c: Ctx, ...roles: string[]): Response | null {
  if (!c.user) {
    return json(fail(ErrorCode.UNAUTHORIZED, '未登录', c.traceId), 401);
  }
  // S17-C2：角色策略判定统一走 authz.decideRoleAccess，此处只做 401/403 映射。
  // S18-C2 口径：角色判定**不做 admin 豁免**（admin 豁免只存在于 decidePermission 的权限码判定），
  // 否则院内 admin 可凭 admin 角色进入 /superadmin/*（tests/unit/superAdmin.test.ts 为护栏）。
  const decision = decideRoleAccess(c.user, roles);
  if (!decision.allowed) {
    return json(
      fail<ApiResponse>(ErrorCode.FORBIDDEN, '权限不足：需要角色 ' + roles.join('/'), c.traceId),
      403,
    );
  }
  return null;
}

/**
 * 路由级角色守卫工厂：返回一个包装 handle，先校验角色再执行。
 * 用法：{ ..., handle: requireRoleGuard(['admin'], (c) => ...) }
 */
export function requireRoleGuard(
  roles: string[],
  handle: (c: Ctx) => Response | Promise<Response>,
): (c: Ctx) => Response | Promise<Response> {
  return (c: Ctx) => {
    const denied = requireRole(c, ...roles);
    if (denied) return denied;
    return handle(c);
  };
}


/**
 * 业务权限码守卫（如 imaging:view / imaging:ai:analyze / imaging:ai:review）。
 *
 * **唯一入口**（S16-C2）：判定逻辑不再内联在此，而是委托 `authz.decidePermission`
 * （显式码 → **PHI 收窄（admin 不直通，S44-C3）** → admin → report:* 分组通配 → 拒绝），
 * 本函数只负责把结论映射成 401/403 响应。
 * 路由层禁止直接读 `c.user.permissions` 做判定（由 ratchet 用例守护）。
 */
export function requirePermissionCode(c: Ctx, code: string): Response | null {
  if (!c.user) {
    // S45-C2：401 也计数（区分「没登录」与「登录了但没码」），埋点是 best-effort，绝不影响鉴权结果
    recordAuthzDecision(code, null, null);
    return json(fail(ErrorCode.UNAUTHORIZED, '未登录或登录已过期', c.traceId), 401);
  }
  const decision = decidePermission(c.user, code);
  // S45-C2：把 allowed/denied 与 basis（含 PHI 收窄后的 phi-admin-bypass-blocked）计入有界计数器
  recordAuthzDecision(code, c.user, decision);
  if (decision.allowed) return null;
  return json(
    fail<ApiResponse>(ErrorCode.FORBIDDEN, `权限不足：需要 ${code}`, c.traceId),
    403,
  );
}

export function newCtx(
  req: Request,
  params: Record<string, string>,
  query: URLSearchParams,
  rawBody: string | null = null,
  clientIp: string | null = null,
): Ctx {
  return {
    req,
    params,
    query,
    clientIp,
    rawBody,
    body: async () => {
      // 优先使用预读取的原始 body（保证幂等指纹与 handler 读取一致）
      const text = rawBody ?? await req.text();
      try {
        return JSON.parse(text) as never;
      } catch {
        return {} as never;
      }
    },
    user: null,
    // 客户端 traceId 经规范化后才回显（限长、拒绝控制字符），避免日志注入与超大回显
    traceId: sanitizeTraceId(req.headers.get('x-trace-id'), newTraceId),
  };
}
