/**
 * S24-C2 健康画像权限码 `patient_profile:read`：三侧口径与路由正反例（TS 侧）
 *
 * 断言：
 *  - 未登录 → 401；临床角色（无该码）→ 403；显式持码 → 200；admin → 200（basis='admin'）；
 *  - 临床角色**默认不含**该码（`PROFILE_READ_DEFAULT_ROLES` 为空）；
 *  - 该码不参与 report 分组通配（不能靠 report:* 白拿 PHI 画像）；
 *  - 路由返回前经过契约自检（契约信封与快照一致）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { afterAll, describe, expect, it } from 'bun:test';

import { decidePermission, matchReportGroupWildcard } from '../../src/bff/authz';
import {
  HEALTH_PROFILE_PERMISSIONS,
  PROFILE_READ_DEFAULT_ROLES,
  ALL_HEALTH_PROFILE_PERMISSION_CODES,
} from '../../src/bff/permissions';
import {
  _setHealthProfileSourceForTest,
  allHealthProfileRoutes,
  defaultHealthProfileSource,
} from '../../src/bff/routes/healthProfile';
import { MemoryHealthProfileSource } from '../../src/bff/agents/healthProfileSource';
import { newCtx } from '../../src/bff/middleware/auth';
import type { Ctx } from '../../src/bff/types';

const READ = HEALTH_PROFILE_PERMISSIONS.READ;
const PATIENT = 'Patient/p1';

const PATIENT_BUNDLE = {
  resourceType: 'Bundle',
  type: 'collection',
  entry: [
    {
      resource: {
        resourceType: 'Patient',
        id: 'p1',
        birthDate: '1977-01-02',
        gender: 'male',
        identifier: [{ value: '330100197701020011' }],
      },
    },
  ],
};

function handlerOf(path: string) {
  const route = allHealthProfileRoutes.find((r) => r.method === 'GET' && r.path === path);
  if (!route) throw new Error(`路由未找到：GET ${path}`);
  return route.handle;
}

async function call(path: string, params: Record<string, string>, user: { id: string; roles: string[]; permissions?: string[] } | null) {
  const req = new Request(`http://localhost${path}`, { method: 'GET' });
  const ctx: Ctx = newCtx(req, params, new URLSearchParams(), null, '127.0.0.1');
  if (user !== null) ctx.user = { id: user.id, name: 'test', roles: user.roles, permissions: user.permissions ?? [] };
  const res = await handlerOf(path)(ctx);
  return { status: res.status, body: (await res.json()) as { code: number; data?: Record<string, unknown> } };
}

afterAll(() => {
  _setHealthProfileSourceForTest(null);
});

describe('S24-C2 权限码登记与口径', () => {
  it('码值逐字为 patient_profile:read，且唯一登记', () => {
    expect(READ).toBe('patient_profile:read');
    expect(ALL_HEALTH_PROFILE_PERMISSION_CODES).toEqual(['patient_profile:read']);
  });

  it('临床角色默认不含该码（默认授予角色清单为空）', () => {
    expect(PROFILE_READ_DEFAULT_ROLES).toEqual([]);
  });

  it('不参与 report 分组通配（report:clinical:read / report:* 都拿不到画像码）', () => {
    expect(matchReportGroupWildcard(['report:clinical:read'], READ)).toBe(false);
    expect(matchReportGroupWildcard(['report:admin:read'], READ)).toBe(false);
    expect(matchReportGroupWildcard(['report:*'], READ)).toBe(false);
  });

  it('decidePermission：显式码 → explicit；admin 对 PHI 码不再直通（S44-C3 收窄）；医生无码 → 拒绝', () => {
    expect(decidePermission({ roles: ['doctor'], permissions: [READ] }, READ))
      .toEqual({ code: READ, allowed: true, basis: 'explicit' });
    // S44-C3：patient_profile:read 属于 PHI 显式码，admin 无码一律拒绝（basis=none，不再给 basis=admin）
    expect(decidePermission({ roles: ['admin'], permissions: [] }, READ))
      .toEqual({ code: READ, allowed: false, basis: 'none' });
    // 非 PHI 码的 admin 直通不变（收窄只针对 PHI，不动全平台口径）
    expect(decidePermission({ roles: ['admin'], permissions: [] }, 'anchor_review:read'))
      .toEqual({ code: 'anchor_review:read', allowed: true, basis: 'admin' });
    expect(decidePermission({ roles: ['doctor'], permissions: [] }, READ))
      .toEqual({ code: READ, allowed: false, basis: 'none' });
    expect(decidePermission({ roles: [], permissions: ['anchor_review:read'] }, READ))
      .toEqual({ code: READ, allowed: false, basis: 'none' });
    expect(decidePermission(null, READ)).toEqual({ code: READ, allowed: false, basis: 'none' });
  });
});

describe('S24-C2 路由正反例：401 / 403 / 200', () => {
  it('未登录 → 401', async () => {
    _setHealthProfileSourceForTest(new MemoryHealthProfileSource());
    const res = await call('/api/v1/patient-profile/:patientRef', { patientRef: 'p1' }, null);
    expect(res.status).toBe(401);
  });

  it('已登录但无 patient_profile:read（医生）→ 403', async () => {
    _setHealthProfileSourceForTest(new MemoryHealthProfileSource());
    const res = await call(
      '/api/v1/patient-profile/:patientRef',
      { patientRef: 'p1' },
      { id: 'u-doctor', roles: ['doctor'], permissions: ['anchor_review:read'] },
    );
    expect(res.status).toBe(403);
    expect((res.body as { message?: string }).message).toContain(READ);
  });

  it('显式持码 → 200，返回契约信封 + 快照，且标记未接真实数据源', async () => {
    _setHealthProfileSourceForTest(new MemoryHealthProfileSource(new Map([['p1', PATIENT_BUNDLE]])));
    const res = await call(
      '/api/v1/patient-profile/:patientRef',
      { patientRef: 'p1' },
      { id: 'u-doctor2', roles: ['doctor'], permissions: [READ] },
    );
    expect(res.status).toBe(200);
    const data = res.body.data as Record<string, unknown>;
    expect(data.source).toBe('memory');
    expect(data.realDataSourceConnected).toBe(false);
    expect((data.contract as { contractVersion: string }).contractVersion).toBe('v1');
    const snapshot = data.snapshot as {
      patientRef: string | null;
      demographics: { ageYears: number } | null;
      redaction: { strippedFields: string[] };
    };
    // 内存源按 patientRef 精确取包：'p1' 命中 → 快照回带 FHIR 引用 'Patient/p1'
    expect(snapshot.patientRef).toBe(PATIENT);
    expect(snapshot.demographics?.ageYears).toBe(49);
    expect(snapshot.redaction.strippedFields).toEqual(['identifier']);
    expect(JSON.stringify(snapshot)).not.toContain('330100197701020011');
  });

  it('admin 无码 → 403（S44-C3 PHI 收窄：admin 不直通 PHI）；admin 显式持码 → 200', async () => {
    _setHealthProfileSourceForTest(new MemoryHealthProfileSource());
    const denied = await call('/api/v1/patient-profile/:patientRef', { patientRef: 'p1' }, { id: 'u-admin', roles: ['admin'] });
    expect(denied.status).toBe(403);
    const okRes = await call(
      '/api/v1/patient-profile/:patientRef',
      { patientRef: 'p1' },
      { id: 'u-admin2', roles: ['admin'], permissions: [READ] },
    );
    expect(okRes.status).toBe(200);
    // 演示账号持 permissions:['*']（显式全授，非角色豁免）：收窄后演示链路仍可读画像
    const demo = await call('/api/v1/patient-profile/:patientRef', { patientRef: 'p1' }, { id: 'u-demo', roles: ['admin'], permissions: ['*'] });
    expect(demo.status).toBe(200);
  });

  it('契约探针端点同权限码：无码 403、持码 200', async () => {
    const denied = await call('/api/v1/patient-profile/contract', {}, { id: 'u-doctor3', roles: ['doctor'] });
    expect(denied.status).toBe(403);
    const okRes = await call('/api/v1/patient-profile/contract', {}, { id: 'u-doctor4', roles: ['doctor'], permissions: [READ] });
    expect(okRes.status).toBe(200);
    expect((okRes.body.data as { missingCodes: string[] }).missingCodes)
      .toEqual(['NO_ENTRIES', 'UNSUPPORTED_RESOURCE', 'CONFLICTING_VALUES', 'INVALID_FIELD']);
  });

  it('非法 patientRef → 400（持码也不行）', async () => {
    _setHealthProfileSourceForTest(new MemoryHealthProfileSource());
    const res = await call('/api/v1/patient-profile/:patientRef', { patientRef: 'p1;drop' }, { id: 'u-doctor5', roles: ['doctor'], permissions: [READ] });
    expect(res.status).toBe(400);
  });

  it('默认数据源为内存源（未显式配置时绝不连库）', () => {
    const previous = process.env.HEALTH_PROFILE_SOURCE;
    delete process.env.HEALTH_PROFILE_SOURCE;
    try {
      _setHealthProfileSourceForTest(null);
      expect(defaultHealthProfileSource().kind).toBe('memory');
    } finally {
      _setHealthProfileSourceForTest(null);
      if (previous !== undefined) process.env.HEALTH_PROFILE_SOURCE = previous;
    }
  });
});
