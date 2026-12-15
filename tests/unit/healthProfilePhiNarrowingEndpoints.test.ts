/**
 * r69/C3 单测：PHI 收窄开关接到五个只读端点
 * （source / transport / metrics / contract / authz-metrics）。
 *
 * 口径（与 r68 主读端点同一套 `denyPhiNarrowing(c)`）：
 *  - **off（默认）**：五个端点响应与 r68 冻结 fixture 逐字一致（status + 规范 body 深比较，
 *    仅剥离时间戳 / traceId / 观测窗内时刻等天然易变字段，字段顺序无关）；
 *  - **on**：`explicit-code` 与 `admin-phi-role` 两个模式各跑一遍 —— 无对应授权 → 403；
 *    有对应授权 → 200，body 与 off 态一致；
 *  - **结构棘轮**：源码锚点断言五个 handler 在 `requirePermissionCode` 之后确实调用了收窄判定，
 *    防止以后被人悄悄摘掉。
 *
 * 零连库：只走 `MemoryHealthProfileSource` + 假 Ctx（`newCtx`），不碰 PG / Redis。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { beforeEach, describe, expect, it } from 'bun:test';

import { resetAuthzDecisionMetrics } from '../../src/bff/agents/authzDecisionMetrics';
import { resetFhirTransportMetrics } from '../../src/bff/agents/healthProfileFhirTransportMetrics';
import { MemoryHealthProfileSource } from '../../src/bff/agents/healthProfileSource';
import { PHI_NARROWING_ENV } from '../../src/bff/agents/profilePhiNarrowing';
import { resetProfileReadMetrics } from '../../src/bff/agents/profileReadMetrics';
import { newCtx } from '../../src/bff/middleware/auth';
import { HEALTH_PROFILE_PERMISSIONS } from '../../src/bff/permissions';
import { _setHealthProfileSourceForTest, allHealthProfileRoutes } from '../../src/bff/routes/healthProfile';
import type { Ctx } from '../../src/bff/types';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const FIXTURE_PATH = join(import.meta.dir, 'fixtures', 'healthProfilePhiOff.r68.json');

interface FixtureEntry {
  status: number;
  body: unknown;
}

const fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as Record<string, FixtureEntry>;

/** 五个待接端点（key 与 fixture 键一一对应；anchor 为路由源码里的 `path:` 声明锚点） */
const ENDPOINTS: readonly { key: string; path: string; anchor: string }[] = [
  { key: 'source', path: '/api/v1/patient-profile/source', anchor: 'path: SOURCE_ENDPOINT_PATH' },
  { key: 'transport', path: '/api/v1/patient-profile/transport', anchor: 'path: TRANSPORT_ENDPOINT_PATH' },
  { key: 'metrics', path: '/api/v1/patient-profile/metrics', anchor: "path: '/api/v1/patient-profile/metrics'" },
  { key: 'contract', path: '/api/v1/patient-profile/contract', anchor: "path: '/api/v1/patient-profile/contract'" },
  { key: 'authz-metrics', path: '/api/v1/patient-profile/authz-metrics', anchor: 'path: AUTHZ_METRICS_ENDPOINT_PATH' },
];

/** 显式持码主体（两模式都放行） */
const GRANTED = { id: 'c3-granted', roles: ['doctor'], permissions: [HEALTH_PROFILE_PERMISSIONS.READ] };
/** 无对应授权主体：admin 角色但未持码（码门禁与收窄闸都拒绝） */
const DENIED = { id: 'c3-denied', roles: ['admin'], permissions: [] };

/** 天然易变字段：响应信封时间戳 / traceId，以及观测窗内时刻快照（对拍时两侧统一剥离） */
const VOLATILE_TOP = new Set(['timestamp', 'traceId']);
const VOLATILE_NESTED = new Set(['lastDecisionAt', 'lastReadAt']);

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (VOLATILE_TOP.has(k)) continue;
      out[k] = VOLATILE_NESTED.has(k) ? null : canonicalize(v);
    }
    return out;
  }
  return value;
}

function resetProcessState(): void {
  resetProfileReadMetrics();
  resetAuthzDecisionMetrics();
  resetFhirTransportMetrics();
  _setHealthProfileSourceForTest(new MemoryHealthProfileSource());
}

/**
 * 进程内直调 handler（与 `healthProfileRoute.test.ts` 同一套 `newCtx` 假体）。
 * `mode` 传 `off` 时删除开关环境变量（默认态）；其余值写入 `MEDMUSE_PROFILE_PHI_NARROWING`。
 */
async function invoke(
  path: string,
  user: { id: string; roles: string[]; permissions: string[] },
  mode: 'off' | 'explicit-code' | 'admin-phi-role' | 'step-up-confirm',
): Promise<{ status: number; body: unknown }> {
  resetProcessState();

  const route = allHealthProfileRoutes.find((r) => r.method === 'GET' && r.path === path);
  if (!route) throw new Error(`路由未找到：GET ${path}`);

  const prev = process.env[PHI_NARROWING_ENV];
  if (mode === 'off') delete process.env[PHI_NARROWING_ENV];
  else process.env[PHI_NARROWING_ENV] = mode;
  try {
    const req = new Request(`http://localhost${path}`, {
      method: 'GET',
      headers: { 'x-trace-id': 'fixture-trace-r68' },
    });
    const ctx: Ctx = newCtx(req, {}, new URLSearchParams(), null, '127.0.0.1');
    ctx.user = { id: user.id, name: 'c3-test', roles: user.roles, permissions: user.permissions };
    const res = await route.handle(ctx);
    return { status: res.status, body: await res.json() };
  } finally {
    if (prev === undefined) delete process.env[PHI_NARROWING_ENV];
    else process.env[PHI_NARROWING_ENV] = prev;
  }
}

beforeEach(() => {
  resetProcessState();
});

describe('off 态对拍：五个端点响应与 r68 fixture 逐字一致', () => {
  for (const ep of ENDPOINTS) {
    it(`${ep.key}（${ep.path}）：status + 规范 body 与 fixture 深相等`, async () => {
      const res = await invoke(ep.path, GRANTED, 'off');
      const expected = fixture[ep.key];
      if (!expected) throw new Error(`fixture 缺条目：${ep.key}`);
      expect(res.status).toBe(expected.status);
      expect(canonicalize(res.body)).toEqual(canonicalize(expected.body));
    });
  }
});

describe('on 态：explicit-code / admin-phi-role 两模式', () => {
  for (const mode of ['explicit-code', 'admin-phi-role'] as const) {
    describe(mode, () => {
      for (const ep of ENDPOINTS) {
        it(`${ep.key} 无对应授权 → 403`, async () => {
          const res = await invoke(ep.path, DENIED, mode);
          expect(res.status).toBe(403);
        });

        it(`${ep.key} 有对应授权 → 200，body 与 off 态 fixture 一致`, async () => {
          const res = await invoke(ep.path, GRANTED, mode);
          expect(res.status).toBe(200);
          const expected = fixture[ep.key];
          if (!expected) throw new Error(`fixture 缺条目：${ep.key}`);
          expect(canonicalize(res.body)).toEqual(canonicalize(expected.body));
        });
      }
    });
  }
});

describe('收窄闸运行期命中：step-up-confirm 显式持码但未二次确认 → 403', () => {
  for (const ep of ENDPOINTS) {
    it(`${ep.key} 403 文案标明收窄模式与拒绝依据`, async () => {
      const res = await invoke(ep.path, GRANTED, 'step-up-confirm');
      expect(res.status).toBe(403);
      const body = res.body as { message?: string };
      expect(body.message).toContain('PHI 收窄拒绝[step-up-confirm]');
    });
  }
});

describe('结构棘轮：五个 handler 在码门禁之后确实接了收窄判定', () => {
  const ROUTE_SOURCE = readFileSync(join(REPO_ROOT, 'src', 'bff', 'routes', 'healthProfile.ts'), 'utf8');

  it('每个端点 handler 块内：requirePermissionCode 在前、denyPhiNarrowing(c) 在后，且拒绝留痕复用 PERMISSION_DENIED', () => {
    for (const ep of ENDPOINTS) {
      const start = ROUTE_SOURCE.indexOf(ep.anchor);
      expect(start).toBeGreaterThan(-1);
      const block = ROUTE_SOURCE.slice(start);

      const gateIdx = block.indexOf('requirePermissionCode(c, HEALTH_PROFILE_PERMISSIONS.READ)');
      const narrowIdx = block.indexOf('denyPhiNarrowing(c)');
      expect(gateIdx).toBeGreaterThan(-1);
      expect(narrowIdx).toBeGreaterThan(-1);
      // 收窄判定必须挂在码门禁通过之后（禁止把收窄闸摘到码门禁之前或摘掉）
      expect(narrowIdx).toBeGreaterThan(gateIdx);

      const recordIdx = block.indexOf("recordEndpointAccess(c,");
      expect(recordIdx).toBeGreaterThan(gateIdx);
      expect(block.slice(recordIdx, block.indexOf('\n', recordIdx))).toContain('PERMISSION_DENIED');
    }
  });
});
