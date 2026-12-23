/**
 * r81/S62 第 8 批 P2-C 单测：来源可信度趋势 / 时间轴
 *
 * 覆盖三层：
 *  ① 纯函数：窗口计划时点、入参校验（缺省 / 非整数 / 越界 / 非法与未来 asOf / 重复参数）、
 *     汇总 → 趋势视图投影（present / absent / degraded 三态 + 账本自洽 + 无 PHI）；
 *  ② 路由运行期（进程内完整中间件栈）：无令牌 401、缺码 403、非法 patientRef 400、
 *     缺 windows / 越界 windows / 未来 asOf 400、持码 200；
 *  ③ 契约不越界：主读路径的 12 键快照 / 9 键信封**一个键都不多**（趋势面挂在独立端点）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, beforeEach, describe, expect, it } from 'bun:test';

import type { HealthProfileSnapshot } from '../../src/bff/agents/healthProfile';
import { buildHealthProfile } from '../../src/bff/agents/healthProfile';
import { PROFILE_CONTRACT_ENVELOPE_KEYS, PROFILE_SNAPSHOT_KEYS } from '../../src/bff/agents/healthProfileContract';
import { buildFieldProvenance } from '../../src/bff/agents/healthProfileFieldProvenance';
import { MemoryHealthProfileSource } from '../../src/bff/agents/healthProfileSource';
import {
  buildDegradedTrendWindow,
  buildTrendReport,
  planTrendWindows,
  projectTrendWindow,
  resolveProfileTrendQuery,
  TREND_REPORT_KEYS,
  TREND_STEP_DAYS_MAX,
  TREND_WINDOW_KEYS,
  TREND_WINDOWS_MAX,
} from '../../src/bff/agents/healthProfileTrend';
import { buildTrustSummary } from '../../src/bff/agents/healthProfileTrustSummary';
import { attachUser, newCtx, requireAuth, requireRole, signJwt } from '../../src/bff/middleware/auth';
import { withErrorHandler } from '../../src/bff/middleware/error';
import { withIdempotency } from '../../src/bff/middleware/idempotency';
import { withSecurityHeaders } from '../../src/bff/middleware/securityHeaders';
import { HEALTH_PROFILE_PERMISSIONS } from '../../src/bff/permissions';
import {
  _setHealthProfileSourceForTest,
  allHealthProfileRoutes,
  PROVENANCE_TREND_ENDPOINT_PATH,
} from '../../src/bff/routes/healthProfile';
import { decideAccess, STAFF_ONLY_ROLES } from '../../src/bff/routing/accessPolicy';
import { buildRouteIndex, matchRoute } from '../../src/bff/routing/routeMatcher';
import { ErrorCode, fail, json } from '../../src/bff/types';
import { RICH_BUNDLE } from '../fixtures/healthProfileRichBundle';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const REGISTRY_VERSION = 'v1-r81c7';
const FIXED_NOW = new Date('2026-12-23T06:00:00.000Z');
const AS_OF = '2026-12-20T00:00:00.000Z';

function snapshotOf(over: Partial<HealthProfileSnapshot> = {}): HealthProfileSnapshot {
  return {
    version: 'v1',
    patientRef: 'Patient/phi-should-never-leak',
    asOf: '2026-12-23T06:00:00.000Z',
    demographics: { birthDate: '1980-02-29', gender: 'male', ageYears: 46 },
    diagnoses: [{ code: 'E11.9', system: 'ICD10', display: '2型糖尿病', onsetDate: '2020-05-01', clinicalStatus: 'active' }],
    medications: [{ code: '860975', system: 'RXNORM', display: '二甲双胍', status: 'active', authoredOn: '2026-11-01' }],
    labs: [{ code: '2339-0', display: '空腹血糖', value: 5.4, unit: 'mmol/L', effectiveAt: '2026-12-01T02:00:00.000Z', conflict: false }],
    followups: [{ plannedAt: '2027-01-10T01:00:00.000Z', status: 'booked', kind: 'appointment' }],
    risk: { level: 'high', score: 0.82, basis: ['RiskAssessment:high'] },
    missing: [],
    completeness: { demographics: 'present', diagnoses: 'present', medications: 'present', labs: 'present', followups: 'present', risk: 'present' },
    redaction: { strippedFields: ['identifier', 'name'] },
    ...over,
  };
}

function summaryFor(snapshot: HealthProfileSnapshot, readOk = true) {
  const provenance = buildFieldProvenance({
    snapshot,
    mappingMode: 'off',
    labelRegistryVersion: REGISTRY_VERSION,
    evidence: { readOk, reasonCode: readOk ? null : 'SOURCE_TIMEOUT' },
  });
  return buildTrustSummary({
    snapshot,
    provenance,
    mappingMode: 'off',
    labelRegistryVersion: REGISTRY_VERSION,
    evidence: { readOk, reasonCode: readOk ? null : 'SOURCE_TIMEOUT' },
  });
}

describe('纯函数：窗口计划时点由近及远、边界相接', () => {
  it('windows=3 / stepDays=30：首窗 endAt 即 asOf，相邻窗 startAt/endAt 相接', () => {
    const plans = planTrendWindows({ asOf: AS_OF, windows: 3, stepDays: 30 });
    expect(plans).toHaveLength(3);
    expect(plans[0].endAt).toBe(AS_OF);
    for (let k = 0; k < plans.length - 1; k += 1) {
      expect(plans[k].startAt).toBe(plans[k + 1].endAt);
    }
    // 越老的窗口时点越早（index 增大，endAt 递减）
    expect(Date.parse(plans[0].endAt)).toBeGreaterThan(Date.parse(plans[1].endAt));
    expect(Date.parse(plans[1].endAt)).toBeGreaterThan(Date.parse(plans[2].endAt));
    expect(plans.map((p) => p.windowIndex)).toEqual([0, 1, 2]);
  });
});

describe('纯函数：入参在触碰数据源之前校验', () => {
  it('合法入参 → 归一化 asOf / windows / stepDays', () => {
    const query = new URLSearchParams(`patientRef=p-rich&asOf=${AS_OF}&windows=4&stepDays=14`);
    const resolved = resolveProfileTrendQuery(query, FIXED_NOW);
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.asOf).toBe(AS_OF);
      expect(resolved.windows).toBe(4);
      expect(resolved.stepDays).toBe(14);
    }
  });

  it('缺 windows → WINDOWS_MISSING（服务端不补默认窗口数）', () => {
    const query = new URLSearchParams(`patientRef=p-rich&asOf=${AS_OF}&stepDays=30`);
    const resolved = resolveProfileTrendQuery(query, FIXED_NOW);
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) expect(resolved.reason).toBe('WINDOWS_MISSING');
  });

  it('windows 非整数 / 越界 → WINDOWS_NOT_INTEGER / WINDOWS_OUT_OF_RANGE', () => {
    const nonInt = resolveProfileTrendQuery(new URLSearchParams(`asOf=${AS_OF}&windows=2.5&stepDays=30`), FIXED_NOW);
    expect(nonInt.ok).toBe(false);
    if (!nonInt.ok) expect(nonInt.reason).toBe('WINDOWS_NOT_INTEGER');

    const tooMany = resolveProfileTrendQuery(
      new URLSearchParams(`asOf=${AS_OF}&windows=${TREND_WINDOWS_MAX + 1}&stepDays=30`),
      FIXED_NOW,
    );
    expect(tooMany.ok).toBe(false);
    if (!tooMany.ok) expect(tooMany.reason).toBe('WINDOWS_OUT_OF_RANGE');
  });

  it('缺 stepDays / 越界 → STEP_DAYS_MISSING / STEP_DAYS_OUT_OF_RANGE', () => {
    const missing = resolveProfileTrendQuery(new URLSearchParams(`asOf=${AS_OF}&windows=2`), FIXED_NOW);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.reason).toBe('STEP_DAYS_MISSING');

    const tooLong = resolveProfileTrendQuery(
      new URLSearchParams(`asOf=${AS_OF}&windows=2&stepDays=${TREND_STEP_DAYS_MAX + 1}`),
      FIXED_NOW,
    );
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) expect(tooLong.reason).toBe('STEP_DAYS_OUT_OF_RANGE');
  });

  it('asOf 非法 / 未来时点 / 重复参数 → 对应 400 原因码', () => {
    const invalid = resolveProfileTrendQuery(new URLSearchParams('asOf=2026-12-20&windows=2&stepDays=30'), FIXED_NOW);
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.reason).toBe('ASOF_INVALID');

    const future = resolveProfileTrendQuery(
      new URLSearchParams('asOf=2099-01-01T00:00:00.000Z&windows=2&stepDays=30'),
      FIXED_NOW,
    );
    expect(future.ok).toBe(false);
    if (!future.ok) expect(future.reason).toBe('ASOF_IN_FUTURE');

    const dup = resolveProfileTrendQuery(
      new URLSearchParams(`asOf=${AS_OF}&asOf=${AS_OF}&windows=2&stepDays=30`),
      FIXED_NOW,
    );
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.reason).toBe('ASOF_DUPLICATE');
  });
});

describe('纯函数：汇总 → 趋势视图三态投影', () => {
  it('有数据快照 → present，账本原样带出且自洽', () => {
    const snapshot = buildHealthProfile(RICH_BUNDLE, { asOf: AS_OF, mapping: 'off' });
    const view = projectTrendWindow(planTrendWindows({ asOf: AS_OF, windows: 1, stepDays: 30 })[0], summaryFor(snapshot));
    expect(view.status).toBe('present');
    expect(view.coverage).not.toBeNull();
    expect(view.fields).not.toBeNull();
    expect(view.trustLevel).not.toBeNull();
    expect(view.coverage?.total).toBe(6);
    // 归因账本自洽：unattributed 恒等于 present - attributed
    expect(view.fields?.unattributed).toBe((view.fields?.present ?? 0) - (view.fields?.attributed ?? 0));
    expect(view.degradedReason).toBeNull();
  });

  it('空画像 → absent（无数据如实记账，不补字段零）', () => {
    const emptyBundle = { resourceType: 'Bundle', type: 'collection', entry: [] };
    const snapshot = buildHealthProfile(emptyBundle, { asOf: AS_OF, mapping: 'off' });
    const view = projectTrendWindow(planTrendWindows({ asOf: AS_OF, windows: 1, stepDays: 30 })[0], summaryFor(snapshot));
    expect(view.status).toBe('absent');
    expect(view.coverage?.present).toBe(0);
    expect(view.fields?.present).toBe(0);
    expect(view.fields?.attributed).toBe(0);
    expect(view.trustLevel).not.toBeNull();
  });

  it('读取降级 → degraded：账本与档位置 null，不当成 0 / absent', () => {
    const view = projectTrendWindow(
      planTrendWindows({ asOf: AS_OF, windows: 1, stepDays: 30 })[0],
      summaryFor(snapshotOf(), false),
    );
    expect(view.status).toBe('degraded');
    expect(view.coverage).toBeNull();
    expect(view.fields).toBeNull();
    expect(view.trustLevel).toBeNull();
    expect(view.reasonCodes).toContain('EVIDENCE_READ_DEGRADED');

    const degraded = buildDegradedTrendWindow(
      planTrendWindows({ asOf: AS_OF, windows: 1, stepDays: 30 })[0],
      'TIMEOUT',
    );
    expect(degraded.status).toBe('degraded');
    expect(degraded.degradedReason).toBe('TIMEOUT');
    expect(degraded.coverage).toBeNull();
  });

  it('报告键集合 / 窗口键集合从模块常量取，且报文无 PHI', () => {
    const plans = planTrendWindows({ asOf: AS_OF, windows: 2, stepDays: 30 });
    const series = plans.map((p) =>
      projectTrendWindow(p, summaryFor(buildHealthProfile(RICH_BUNDLE, { asOf: AS_OF, mapping: 'off' }))),
    );
    const report = buildTrendReport({ asOf: AS_OF, windows: 2, stepDays: 30, series });
    expect(Object.keys(report).sort()).toEqual([...TREND_REPORT_KEYS].sort());
    for (const window of report.series) {
      expect(Object.keys(window).sort()).toEqual([...TREND_WINDOW_KEYS].sort());
    }
    const text = JSON.stringify(report);
    expect(text).not.toContain('Patient/');
    expect(text).not.toContain('张三');
    expect(text).not.toContain('二甲双胍');
    expect(text).not.toContain('1977-01-02');
  });
});

describe('契约不越界：主读路径快照键与信封键一字不动', () => {
  it('12 键快照 / 9 键信封仍是唯一口径（趋势面挂在独立端点）', () => {
    expect(PROFILE_SNAPSHOT_KEYS.length).toBe(12);
    expect(PROFILE_CONTRACT_ENVELOPE_KEYS.length).toBe(9);
    const routeSource = readFileSync(join(REPO_ROOT, 'src', 'bff', 'routes', 'healthProfile.ts'), 'utf8');
    expect(routeSource).toContain('trend');
    expect(routeSource).not.toContain('snapshot.trend');
  });
});

// ---- 路由运行期（进程内完整中间件栈，只替换数据源） ----

const index = buildRouteIndex(allHealthProfileRoutes);
const NOT_FOUND = (traceId: string): Response => json(fail(ErrorCode.NOT_FOUND, '路由不存在：', traceId), 404);

async function dispatch(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const ctx = newCtx(req, {}, url.searchParams, null, '127.0.0.1');
  attachUser(ctx);
  const matched = matchRoute(index, req.method, url.pathname);
  if (matched.kind !== 'hit') return NOT_FOUND(ctx.traceId);
  const { def, params } = matched;
  ctx.params = params;
  const access = decideAccess(def, url.pathname);
  if (access.requiresAuth) {
    const denied = requireAuth(ctx);
    if (denied) return denied;
    if (access.requiresStaffRole) {
      const roleDenied = requireRole(ctx, ...STAFF_ONLY_ROLES);
      if (roleDenied) return roleDenied;
    }
  }
  const wrapped = withErrorHandler((c) => withIdempotency(c, () => def.handle(c)));
  return withSecurityHeaders(await wrapped(ctx));
}

function token(roles: string[], permissions: string[]): string {
  return signJwt({ sub: 'p2-c', name: '值班甲', roles, permissions });
}

async function get(path: string, bearer?: string): Promise<Response> {
  return dispatch(
    new Request(`http://127.0.0.1${path}`, {
      method: 'GET',
      headers: bearer === undefined ? {} : { authorization: `Bearer ${bearer}` },
    }),
  );
}

beforeEach(() => {
  _setHealthProfileSourceForTest(new MemoryHealthProfileSource(new Map([['p-rich', RICH_BUNDLE]])));
});

afterAll(() => {
  _setHealthProfileSourceForTest(null);
});

describe('路由运行期：鉴权与入参', () => {
  it('无令牌 → 401', async () => {
    const res = await get(`${PROVENANCE_TREND_ENDPOINT_PATH}?patientRef=p-rich&asOf=${AS_OF}&windows=2&stepDays=30`);
    expect(res.status).toBe(401);
  });

  it('有 staff 角色但缺码 → 403（admin 直通不得发生）', async () => {
    const res = await get(
      `${PROVENANCE_TREND_ENDPOINT_PATH}?patientRef=p-rich&asOf=${AS_OF}&windows=2&stepDays=30`,
      token(['admin'], []),
    );
    expect(res.status).toBe(403);
  });

  it('缺 patientRef → 400（不触发任何数据源读）', async () => {
    const res = await get(`${PROVENANCE_TREND_ENDPOINT_PATH}?asOf=${AS_OF}&windows=2&stepDays=30`, token(['doctor'], [HEALTH_PROFILE_PERMISSIONS.READ]));
    expect(res.status).toBe(400);
  });

  it('缺 windows → 400（入参在触碰数据源之前被拒）', async () => {
    const res = await get(
      `${PROVENANCE_TREND_ENDPOINT_PATH}?patientRef=p-rich&asOf=${AS_OF}&stepDays=30`,
      token(['doctor'], [HEALTH_PROFILE_PERMISSIONS.READ]),
    );
    expect(res.status).toBe(400);
  });

  it('windows 越界 → 400', async () => {
    const res = await get(
      `${PROVENANCE_TREND_ENDPOINT_PATH}?patientRef=p-rich&asOf=${AS_OF}&windows=99&stepDays=30`,
      token(['doctor'], [HEALTH_PROFILE_PERMISSIONS.READ]),
    );
    expect(res.status).toBe(400);
  });

  it('asOf 非法（未来时点）→ 400', async () => {
    const res = await get(
      `${PROVENANCE_TREND_ENDPOINT_PATH}?patientRef=p-rich&asOf=2099-01-01T00:00:00.000Z&windows=2&stepDays=30`,
      token(['doctor'], [HEALTH_PROFILE_PERMISSIONS.READ]),
    );
    expect(res.status).toBe(400);
  });

  it('持码 + 合法入参 → 200，序列长度与账本自洽，快照键未被污染', async () => {
    const res = await get(
      `${PROVENANCE_TREND_ENDPOINT_PATH}?patientRef=p-rich&asOf=${AS_OF}&windows=2&stepDays=30`,
      token(['doctor'], [HEALTH_PROFILE_PERMISSIONS.READ]),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: { source: string; realDataSourceConnected: boolean; trend: Record<string, unknown> };
    };
    expect(Object.keys(body.data).sort()).toEqual(['realDataSourceConnected', 'source', 'trend']);
    expect(Object.keys(body.data.trend).sort()).toEqual([...TREND_REPORT_KEYS].sort());
    expect(body.data.source).toBe('memory');
    expect(body.data.realDataSourceConnected).toBe(false);
    const series = body.data.trend.series as Record<string, unknown>[];
    expect(series).toHaveLength(2);
    for (const window of series) {
      expect(window.status).toBe('present');
      const coverage = window.coverage as { total: number };
      const fields = window.fields as { present: number; attributed: number; unattributed: number };
      expect(coverage.total).toBe(6);
      expect(fields.unattributed).toBe(fields.present - fields.attributed);
    }
  });
});
