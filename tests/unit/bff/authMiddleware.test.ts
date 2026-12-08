/**
 * 健澜AI原生医院操作系统OS - BFF 认证/权限中间件纯判定与 JWT 往返单测
 *
 * 覆盖 src/bff/middleware/auth.ts 中不触达 DB/网络的确定性分支：
 *  - newJti UUID 格式；
 *  - signJwt/verifyJwt HMAC-SHA256 往返、签名篡改、非三段、过期拒绝；
 *  - requireRole 未登录 401 / 角色命中放行 / 未命中 403 / 空角色放行；
 *  - requirePermissionCode 未登录 401 / admin 放行 / 精确权限码 / report 分组码通配 / 非 :read 不通配 / 无权限 403；
 *  - requireRoleGuard 包装工厂：拒绝时不调 handle，放行时透传 handle 结果。
 *
 * JWT 密钥在非生产环境回落开发态默认值；环境变量用例前后显式复位。
 * 零 IO、确定性断言，不依赖时间流逝（过期用 expiresInSec=0 构造）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHmac } from 'node:crypto';

import { afterEach, describe, expect, it, mock } from 'bun:test';

import {
  newJti,
  requirePermissionCode,
  requireRole,
  requireRoleGuard,
  signJwt,
  verifyJwt,
} from '@/bff/middleware/auth';
import type { Ctx } from '@/bff/types';

function makeCtx(overrides: Partial<Ctx> = {}): Ctx {
  return {
    req: new Request('http://localhost:8080/api/v1/x', { method: 'POST' }),
    params: {},
    query: new URLSearchParams(),
    rawBody: null,
    body: async () => ({}),
    clientIp: null,
    user: null,
    traceId: 'trc_auth_test',
    ...overrides,
  } as unknown as Ctx;
}

const savedNodeEnv = process.env.NODE_ENV;
const savedJwtSecret = process.env.JWT_SECRET;

afterEach(() => {
  process.env.NODE_ENV = savedNodeEnv;
  if (savedJwtSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = savedJwtSecret;
});

describe('newJti - UUID 标识', () => {
  it('返回 36 字符 UUID 格式，两次调用不同', () => {
    const a = newJti();
    const b = newJti();
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(b).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(a).not.toBe(b);
  });
});

describe('signJwt / verifyJwt - 签验往返与拒绝分支', () => {
  it('签发后验签返回原负载，保留 iss/jti', () => {
    const token = signJwt({ sub: 'u-1001', name: '王医生', roles: ['doctor'], permissions: ['emr:read'] });
    const payload = verifyJwt(token);
    expect(payload).not.toBeNull();
    expect(payload?.sub).toBe('u-1001');
    expect(payload?.name).toBe('王医生');
    expect(payload?.roles).toEqual(['doctor']);
    expect(payload?.permissions).toEqual(['emr:read']);
    expect(payload?.iss).toBe('jianlan-bff');
    expect(typeof payload?.jti).toBe('string');
    expect(payload?.jti?.length).toBe(36);
  });

  it('签名被篡改时验签失败返回 null', () => {
    const token = signJwt({ sub: 'u-1', name: '张三', roles: ['admin'] });
    const parts = token.split('.');
    // 等长翻转签名段每个 hex 字符（0<->1），保证长度一致且签名值必然改变
    const flipped = parts[2].split('').map((ch) => (ch === '0' ? '1' : '0')).join('');
    const tampered = `${parts[0]}.${parts[1]}.${flipped}`;
    expect(verifyJwt(tampered)).toBeNull();
  });

  it('非三段令牌与乱串返回 null', () => {
    expect(verifyJwt('not-a-jwt')).toBeNull();
    expect(verifyJwt('a.b')).toBeNull();
    expect(verifyJwt('a.b.c.d')).toBeNull();
  });

  it('expiresInSec=0 令牌即过期，验签返回 null', () => {
    const token = signJwt({ sub: 'u-1', name: '李四', roles: ['doctor'] }, 0);
    expect(verifyJwt(token)).toBeNull();
  });

  describe('签名正确但负载不合规的令牌一律拒绝', () => {
    const b64url = (s: string): string => Buffer.from(s).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
    /** 用与运行时相同的算法为任意负载 JSON 文本签名（签名有效，仅负载字段不合规） */
    const craftRaw = (payloadJson: string): string => {
      const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
      const body = b64url(payloadJson);
      const sig = createHmac('sha256', process.env.JWT_SECRET as string).update(`${header}.${body}`).digest();
      return `${header}.${body}.${sig.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_')}`;
    };
    const craft = (payload: Record<string, unknown>): string => craftRaw(JSON.stringify(payload));
    const now = Math.floor(Date.now() / 1000);

    it('对照组：字段齐全的签名负载可通过', () => {
      process.env.JWT_SECRET = 'hardening-test-secret';
      expect(verifyJwt(craft({ sub: 'u-1', name: 'x', roles: ['doctor'], iss: 'jianlan-bff', nbf: now - 1, exp: now + 600 }))).not.toBeNull();
    });

    it('缺少 exp（永不过期令牌）→ null', () => {
      process.env.JWT_SECRET = 'hardening-test-secret';
      expect(verifyJwt(craft({ sub: 'u-1', name: 'x', roles: ['admin'], iss: 'jianlan-bff', nbf: now - 1 }))).toBeNull();
    });

    it('exp 为字符串 / 非数值 → null', () => {
      process.env.JWT_SECRET = 'hardening-test-secret';
      expect(verifyJwt(craft({ sub: 'u-1', name: 'x', roles: [], iss: 'jianlan-bff', exp: String(now + 600) }))).toBeNull();
      expect(verifyJwt(craft({ sub: 'u-1', name: 'x', roles: [], iss: 'jianlan-bff', exp: 'never' }))).toBeNull();
    });

    it('exp 为溢出数值（JSON 解析为 Infinity，等价永不过期）→ null', () => {
      process.env.JWT_SECRET = 'hardening-test-secret';
      expect(verifyJwt(craftRaw(`{"sub":"u-1","name":"x","roles":[],"iss":"jianlan-bff","exp":1e400}`))).toBeNull();
    });

    it('缺少 sub 或 sub 为空串 / 非字符串 → null', () => {
      process.env.JWT_SECRET = 'hardening-test-secret';
      expect(verifyJwt(craft({ name: 'x', roles: ['admin'], iss: 'jianlan-bff', exp: now + 600 }))).toBeNull();
      expect(verifyJwt(craft({ sub: '', name: 'x', roles: ['admin'], iss: 'jianlan-bff', exp: now + 600 }))).toBeNull();
      expect(verifyJwt(craft({ sub: 42, name: 'x', roles: ['admin'], iss: 'jianlan-bff', exp: now + 600 }))).toBeNull();
    });

    it('nbf 为非数值 → null', () => {
      process.env.JWT_SECRET = 'hardening-test-secret';
      expect(verifyJwt(craft({ sub: 'u-1', name: 'x', roles: [], iss: 'jianlan-bff', nbf: 'soon', exp: now + 600 }))).toBeNull();
    });
  });
});

describe('requireRole - 角色守卫', () => {
  it('未登录返回 401', () => {
    const ctx = makeCtx({ user: null });
    const denied = requireRole(ctx, 'admin');
    expect(denied).not.toBeNull();
    expect(denied?.status).toBe(401);
  });

  it('角色命中放行，返回 null', () => {
    const ctx = makeCtx({ user: { id: 'u-1', name: '王医生', roles: ['doctor'] } });
    expect(requireRole(ctx, 'admin', 'doctor')).toBeNull();
  });

  it('角色未命中返回 403', () => {
    const ctx = makeCtx({ user: { id: 'u-1', name: '王医生', roles: ['doctor'] } });
    const denied = requireRole(ctx, 'admin');
    expect(denied).not.toBeNull();
    expect(denied?.status).toBe(403);
  });

  it('空角色集合直接放行', () => {
    const ctx = makeCtx({ user: { id: 'u-1', name: '王医生', roles: ['doctor'] } });
    expect(requireRole(ctx)).toBeNull();
  });
});

describe('requirePermissionCode - 权限码守卫', () => {
  it('未登录返回 401', () => {
    const ctx = makeCtx({ user: null });
    const denied = requirePermissionCode(ctx, 'emr:read');
    expect(denied).not.toBeNull();
    expect(denied?.status).toBe(401);
  });

  it('admin 角色一律放行', () => {
    const ctx = makeCtx({ user: { id: 'u-1', name: '管理员', roles: ['admin'] } });
    expect(requirePermissionCode(ctx, 'any:write')).toBeNull();
  });

  it('显式权限码精确命中放行', () => {
    const ctx = makeCtx({
      user: { id: 'u-1', name: '王医生', roles: ['doctor'], permissions: ['emr:read'] },
    });
    expect(requirePermissionCode(ctx, 'emr:read')).toBeNull();
  });

  it('report:clinical:read 分组覆盖临床域 :read，不覆盖管理域', () => {
    const ctx = makeCtx({
      user: { id: 'u-1', name: '王医生', roles: ['doctor'], permissions: ['report:clinical:read'] },
    });
    expect(requirePermissionCode(ctx, 'emr:read')).toBeNull();
    const denied = requirePermissionCode(ctx, 'hr:read');
    expect(denied).not.toBeNull();
    expect(denied?.status).toBe(403);
  });

  it('report:* 通配放行任意 :read，不覆盖非 :read 操作码', () => {
    const ctx = makeCtx({
      user: { id: 'u-1', name: '王医生', roles: ['doctor'], permissions: ['report:*'] },
    });
    expect(requirePermissionCode(ctx, 'imaging:read')).toBeNull();
    const denied = requirePermissionCode(ctx, 'imaging:ai:analyze');
    expect(denied).not.toBeNull();
    expect(denied?.status).toBe(403);
  });

  it('无匹配权限返回 403', () => {
    const ctx = makeCtx({
      user: { id: 'u-1', name: '王医生', roles: ['doctor'], permissions: ['other:read'] },
    });
    const denied = requirePermissionCode(ctx, 'emr:read');
    expect(denied).not.toBeNull();
    expect(denied?.status).toBe(403);
  });
});

describe('requireRoleGuard - 角色守卫工厂', () => {
  it('角色不匹配时返回 403 且不调用 handle', () => {
    const handle = mock(() => new Response('ok', { status: 200 }));
    const guard = requireRoleGuard(['admin'], handle);
    const ctx = makeCtx({ user: { id: 'u-1', name: '王医生', roles: ['doctor'] } });
    const res = guard(ctx);
    expect(handle).not.toHaveBeenCalled();
    expect(res).toBeInstanceOf(Response);
    expect(res instanceof Response ? res.status : undefined).toBe(403);
  });

  it('角色匹配时调用 handle 并透传其响应', () => {
    const ok = new Response('handled', { status: 200 });
    const handle = mock(() => ok);
    const guard = requireRoleGuard(['doctor'], handle);
    const ctx = makeCtx({ user: { id: 'u-1', name: '王医生', roles: ['doctor'] } });
    const res = guard(ctx);
    expect(handle).toHaveBeenCalledTimes(1);
    expect(res).toBe(ok);
  });
});
