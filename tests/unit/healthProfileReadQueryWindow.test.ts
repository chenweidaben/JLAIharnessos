/**
 * S40-C1：读路由可选查询参数（`asOf` / `lookbackDays`）的 HTTP 级验收
 *
 * 与 `healthProfileHttp.test.ts` 同一进程内 dispatcher（不绑端口、不连库、零真实出网）：
 * 只验证「路由层」的三件事 —— 默认路径零变化、窗口开启后六维收窄、非法入参 400 且零请求。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { afterAll, beforeEach, describe, expect, it } from 'bun:test';

import { attachUser, newCtx, requireAuth, requireRole, signJwt } from '../../src/bff/middleware/auth';
import { withErrorHandler } from '../../src/bff/middleware/error';
import { withIdempotency } from '../../src/bff/middleware/idempotency';
import { withSecurityHeaders } from '../../src/bff/middleware/securityHeaders';
import { decideAccess, STAFF_ONLY_ROLES } from '../../src/bff/routing/accessPolicy';
import { buildRouteIndex, matchRoute } from '../../src/bff/routing/routeMatcher';
import { _setHealthProfileSourceForTest, allHealthProfileRoutes } from '../../src/bff/routes/healthProfile';
import { MemoryHealthProfileSource, type HealthProfileSource } from '../../src/bff/agents/healthProfileSource';
import { getProfileReadMetricsReport, resetProfileReadMetrics } from '../../src/bff/agents/profileReadMetrics';
import { PROFILE_CONTRACT_ENVELOPE_KEYS } from '../../src/bff/agents/healthProfileContract';
import { PROFILE_READ_QUERY_BAD_REQUEST_REASONS } from '../../src/bff/agents/healthProfileReadQuery';
import { resetFhirTransportMetrics } from '../../src/bff/agents/healthProfileFhirTransportMetrics';
import { ErrorCode, fail, json } from '../../src/bff/types';
import baseline from '../fixtures/health-profile-r43-baseline.json';
import { RICH_AS_OF, RICH_BUNDLE } from '../fixtures/healthProfileRichBundle';

const index = buildRouteIndex(allHealthProfileRoutes);
const TOKEN = signJwt({ sub: 'doc-s40', name: '医生甲', roles: ['doctor'], permissions: ['patient_profile:read'] });

async function dispatch(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const ctx = newCtx(req, {}, url.searchParams, null, '127.0.0.1');
  attachUser(ctx);
  const matched = matchRoute(index, req.method, url.pathname);
  if (matched.kind !== 'hit') return json(fail(ErrorCode.NOT_FOUND, '路由不存在：', ctx.traceId), 404);
  ctx.params = matched.params;
  const access = decideAccess(matched.def, url.pathname);
  if (access.requiresAuth) {
    const denied = requireAuth(ctx);
    if (denied) return denied;
    if (access.requiresStaffRole) {
      const roleDenied = requireRole(ctx, ...STAFF_ONLY_ROLES);
      if (roleDenied) return roleDenied;
    }
  }
  const wrapped = withErrorHandler((c) => withIdempotency(c, () => matched.def.handle(c)));
  return withSecurityHeaders(await wrapped(ctx));
}

function get(path: string, bearer = TOKEN): Promise<Response> {
  return dispatch(new Request(`http://127.0.0.1:8080${path}`, { method: 'GET', headers: { authorization: `Bearer ${bearer}` } }));
}

interface Envelope<T> {
  code: number;
  message: string;
  data: T;
}

interface SnapshotShape {
  asOf: string;
  diagnoses: unknown[];
  medications: unknown[];
  labs: unknown[];
  followups: unknown[];
  risk: unknown;
  demographics: unknown;
  missing: { dimension: string; code: string }[];
  redaction: { strippedFields: string[] };
  completeness: Record<string, string>;
}

interface ProfileBody {
  source: string;
  contract: Record<string, unknown>;
  snapshot: SnapshotShape;
  read: unknown;
  lookback?: {
    enabled: boolean;
    asOf: string;
    lookbackDays: number | null;
    windowStart: string | null;
    adjusted: boolean;
    totalEntries: number;
    retainedEntries: number;
    droppedFuture: number;
    droppedOlder: number;
    retainedUndated: number;
  };
}

/** 计数源：任何一次 `read` 都累加，用来反证「非法入参零请求」 */
let reads = 0;
/** `p-future`：在富 Bundle 基础上追加一条**晚于 asOf** 的检验，用来端到端证明 `droppedFuture` 可读 */
const FUTURE_LAB = {
  resource: {
    resourceType: 'Observation',
    id: 'o-future',
    category: [{ coding: [{ code: 'laboratory' }] }],
    code: { coding: [{ system: 'http://loinc.org', code: '2339-0', display: '空腹血糖' }] },
    valueQuantity: { value: 9.9, unit: 'mmol/L' },
    effectiveDateTime: '2026-12-20T02:00:00.000Z',
  },
};
const FUTURE_BUNDLE = {
  ...RICH_BUNDLE,
  entry: [...RICH_BUNDLE.entry, FUTURE_LAB],
};
const memory = new MemoryHealthProfileSource(
  new Map([
    ['p-rich', RICH_BUNDLE as unknown as Record<string, unknown>],
    ['p-future', FUTURE_BUNDLE as unknown as Record<string, unknown>],
  ]),
);
const countingSource: HealthProfileSource = {
  kind: 'memory',
  read: async (patientRef: string) => {
    reads += 1;
    return memory.read(patientRef);
  },
};

beforeEach(() => {
  reads = 0;
  resetProfileReadMetrics();
  resetFhirTransportMetrics();
  _setHealthProfileSourceForTest(countingSource);
});

afterAll(() => {
  _setHealthProfileSourceForTest(null);
});

describe('S40-C1 默认路径零变化（两参数都不给）', () => {
  it('响应体不出现 lookback 段，快照与 r43 基线逐字相等（仅 asOf 取请求时刻）', async () => {
    const res = await get('/api/v1/patient-profile/p-rich');
    expect(res.status).toBe(200);
    const body = (await res.json()) as Envelope<ProfileBody>;

    expect(Object.keys(body.data)).toEqual(['source', 'realDataSourceConnected', 'contract', 'read', 'snapshot']);
    expect(JSON.stringify(body.data).includes('lookback')).toBe(false);

    const expected = { ...baseline, asOf: body.data.snapshot.asOf };
    expect(JSON.stringify(body.data.snapshot)).toBe(JSON.stringify(expected));
    expect(reads).toBe(1);
  });
});

describe('S40-C1 窗口开启：六维时间维度收窄、redaction 不变', () => {
  it('asOf=2026-12-13T10:00Z + lookbackDays=30：陈旧维度清空、检验保留、计数自洽', async () => {
    const res = await get(
      `/api/v1/patient-profile/p-rich?asOf=${encodeURIComponent(RICH_AS_OF)}&lookbackDays=30`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Envelope<ProfileBody>;
    const snapshot = body.data.snapshot;
    const lookback = body.data.lookback;
    if (lookback === undefined) throw new Error('窗口开启时必须出现 lookback 段');

    // 30 天窗口 → 2020 诊断 / 2026-11 用药被剔除；12-01、11-30 的检验保留
    expect(snapshot.asOf).toBe(RICH_AS_OF);
    expect(snapshot.diagnoses).toHaveLength(0);
    expect(snapshot.medications).toHaveLength(0);
    // Appointment 只带 `start`（不在 S39 `entryEventTime` 的事件时间字段集内）→ 按「无时间戳保留」口径，
    // 因此随访保留并由 retainedUndated 计数，而不是被静默丢弃。
    expect(snapshot.followups).toHaveLength(1);
    expect(snapshot.labs).toHaveLength(3);
    expect(snapshot.demographics).not.toBeNull();
    expect((snapshot.risk as { level: string }).level).toBe('high');

    // 收窄以「缺失原因码」显式表达，而不是静默少几条
    const codes = snapshot.missing.map((m) => `${m.dimension}:${m.code}`);
    expect(codes).toContain('diagnoses:NO_ENTRIES');
    expect(codes).toContain('medications:NO_ENTRIES');

    // 脱敏段与基线逐字一致（过滤只动 entry，不动 redaction）
    expect(JSON.stringify(snapshot.redaction)).toBe(JSON.stringify(baseline.redaction));

    // 计数显式可读且自洽（8 = 6 保留 + 0 未来 + 2 过期；3 条无时间戳：Patient / RiskAssessment / Appointment）
    expect(lookback).toEqual({
      enabled: true,
      asOf: RICH_AS_OF,
      lookbackDays: 30,
      windowStart: '2026-11-13T10:00:00.000Z',
      adjusted: false,
      totalEntries: 8,
      retainedEntries: 6,
      droppedFuture: 0,
      droppedOlder: 2,
      retainedUndated: 3,
    });
    expect(lookback.totalEntries).toBe(
      lookback.retainedEntries + lookback.droppedFuture + lookback.droppedOlder,
    );
    expect(reads).toBe(1);
  });

  it('晚于 asOf 的条目 → droppedFuture 从响应可读（窗口不把未来数据算进历史）', async () => {
    const res = await get(
      `/api/v1/patient-profile/p-future?asOf=${encodeURIComponent(RICH_AS_OF)}&lookbackDays=30`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Envelope<ProfileBody>;
    const lookback = body.data.lookback;
    if (lookback === undefined) throw new Error('窗口开启时必须出现 lookback 段');
    expect(lookback.totalEntries).toBe(9);
    expect(lookback.droppedFuture).toBe(1);
    expect(lookback.droppedOlder).toBe(2);
    expect(lookback.retainedEntries).toBe(6);
    // 未来那条检验没有进入快照
    const values = body.data.snapshot.labs.map((lab) => (lab as { value: number }).value);
    expect(values).not.toContain(9.9);
  });
});

describe('S40-C1 非法入参：400 + 固定原因码 + 数据源零请求', () => {
  it('未来 asOf → 400 ASOF_IN_FUTURE，零请求、读指标零增长', async () => {
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const res = await get(`/api/v1/patient-profile/p-rich?asOf=${encodeURIComponent(future)}`);
    expect(res.status).toBe(400);
    const body = (await res.json()) as Envelope<null>;
    expect(body.code).toBe(ErrorCode.BAD_REQUEST);
    expect(body.message).toContain('[ASOF_IN_FUTURE]');
    expect(reads).toBe(0);
    expect(getProfileReadMetricsReport().available).toBe(false);
  });

  it('lookbackDays=0（越界）→ 400 LOOKBACK_DAYS_OUT_OF_RANGE，零请求', async () => {
    const res = await get(`/api/v1/patient-profile/p-rich?asOf=${encodeURIComponent(RICH_AS_OF)}&lookbackDays=0`);
    expect(res.status).toBe(400);
    const body = (await res.json()) as Envelope<null>;
    expect(body.message).toContain('[LOOKBACK_DAYS_OUT_OF_RANGE]');
    expect(reads).toBe(0);
  });

  it('lookbackDays=3651（越界）→ 400，而不是静默回落 365', async () => {
    const res = await get(`/api/v1/patient-profile/p-rich?asOf=${encodeURIComponent(RICH_AS_OF)}&lookbackDays=3651`);
    expect(res.status).toBe(400);
    const body = (await res.json()) as Envelope<null>;
    expect(body.message).toContain('[LOOKBACK_DAYS_OUT_OF_RANGE]');
    expect(JSON.stringify(body).includes('lookback"')).toBe(false);
    expect(reads).toBe(0);
  });

  it('lookbackDays=1.5（非整数）→ 400 LOOKBACK_DAYS_NOT_INTEGER', async () => {
    const res = await get(`/api/v1/patient-profile/p-rich?asOf=${encodeURIComponent(RICH_AS_OF)}&lookbackDays=1.5`);
    expect(res.status).toBe(400);
    expect(((await res.json()) as Envelope<null>).message).toContain('[LOOKBACK_DAYS_NOT_INTEGER]');
    expect(reads).toBe(0);
  });

  it('只给 lookbackDays、不给 asOf → 400 LOOKBACK_DAYS_WITHOUT_ASOF（不用服务端时钟顶替基准）', async () => {
    const res = await get('/api/v1/patient-profile/p-rich?lookbackDays=30');
    expect(res.status).toBe(400);
    expect(((await res.json()) as Envelope<null>).message).toContain('[LOOKBACK_DAYS_WITHOUT_ASOF]');
    expect(reads).toBe(0);
  });

  it('asOf 重复 → 400 ASOF_DUPLICATE（不在两个值之间裁决）', async () => {
    const res = await get(
      `/api/v1/patient-profile/p-rich?asOf=${encodeURIComponent(RICH_AS_OF)}&asOf=${encodeURIComponent(RICH_AS_OF)}`,
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as Envelope<null>).message).toContain('[ASOF_DUPLICATE]');
    expect(reads).toBe(0);
  });

  it('asOf 非 ISO（日期-only）→ 400 ASOF_INVALID，且不回显入参原文', async () => {
    const res = await get('/api/v1/patient-profile/p-rich?asOf=2026-12-13');
    expect(res.status).toBe(400);
    const body = (await res.json()) as Envelope<null>;
    expect(body.message).toContain('[ASOF_INVALID]');
    expect(body.message.includes('asOf=2026-12-13')).toBe(false);
    expect(reads).toBe(0);
  });
});

/** 本 describe 里每条用例前 `reads=0`（由文件级 beforeEach 重置），此处无需额外装置。 */

describe('S40-C1 /contract 追加 readQuery 段（信封本体仍 9 键）', () => {
  it('信封 9 键顺序不变，readQuery 末位追加，7 个 400 原因码齐全', async () => {
    const res = await get('/api/v1/patient-profile/contract');
    expect(res.status).toBe(200);
    const body = (await res.json()) as Envelope<Record<string, unknown> & { readQuery: Record<string, unknown> }>;
    const data = body.data;

    expect(JSON.stringify(Object.keys(data).slice(0, 9))).toBe(JSON.stringify([...PROFILE_CONTRACT_ENVELOPE_KEYS]));
    expect(Object.keys(data).slice(9)).toEqual(['readQuery']);
    expect(data.readQuery).toEqual({
      params: ['asOf', 'lookbackDays'],
      lookbackRange: { minDays: 1, maxDays: 3650 },
      requiresAsOfForLookback: true,
      badRequestReasons: [...PROFILE_READ_QUERY_BAD_REQUEST_REASONS],
    });
  });
});
