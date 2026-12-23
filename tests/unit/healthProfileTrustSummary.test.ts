/**
 * r81/S62 第 7 批 P2-A 单测：来源可信度与覆盖度汇总
 *
 * 覆盖三层：
 *  ① 纯函数判定表（confirmed / partial / unattributed / degraded 四档 + 原因码 + 顺序确定性 + 无 PHI）；
 *  ② 路由运行期（进程内完整中间件栈）：无令牌 401、缺码 403、非法 patientRef 400、非法 asOf 400、持码 200；
 *  ③ 契约不越界：主读路径的 12 键快照 / 9 键信封**一个键都不多**（新面挂在独立端点，不许污染主路径）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, beforeEach, describe, expect, it } from 'bun:test';

import { MemoryHealthProfileSource } from '../../src/bff/agents/healthProfileSource';
import { buildFieldProvenance } from '../../src/bff/agents/healthProfileFieldProvenance';
import type { HealthProfileSnapshot } from '../../src/bff/agents/healthProfile';
import { buildHealthProfile } from '../../src/bff/agents/healthProfile';
import { PROFILE_CONTRACT_ENVELOPE_KEYS, PROFILE_SNAPSHOT_KEYS } from '../../src/bff/agents/healthProfileContract';
import {
  buildTrustSummary,
  TRUST_REASON_CODES,
  TRUST_SUMMARY_KEYS,
  TRUST_SUMMARY_OVERALL_KEYS,
} from '../../src/bff/agents/healthProfileTrustSummary';
import { attachUser, newCtx, requireRole, requireAuth, signJwt } from '../../src/bff/middleware/auth';
import { withErrorHandler } from '../../src/bff/middleware/error';
import { withIdempotency } from '../../src/bff/middleware/idempotency';
import { withSecurityHeaders } from '../../src/bff/middleware/securityHeaders';
import { HEALTH_PROFILE_PERMISSIONS } from '../../src/bff/permissions';
import {
  _setHealthProfileSourceForTest,
  allHealthProfileRoutes,
  PROVENANCE_SUMMARY_ENDPOINT_PATH,
} from '../../src/bff/routes/healthProfile';
import { decideAccess, STAFF_ONLY_ROLES } from '../../src/bff/routing/accessPolicy';
import { buildRouteIndex, matchRoute } from '../../src/bff/routing/routeMatcher';
import { ErrorCode, fail, json } from '../../src/bff/types';
import { RICH_BUNDLE } from '../fixtures/healthProfileRichBundle';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const REGISTRY_VERSION = 'v1-r81c7';
const AS_OF = '2026-12-23T06:00:00.000Z';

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

function summaryFor(snapshot: HealthProfileSnapshot, readOk = true, mappingMode: 'off' | 'enforce' = 'off') {
  const provenance = buildFieldProvenance({
    snapshot,
    mappingMode,
    labelRegistryVersion: REGISTRY_VERSION,
    evidence: { readOk, reasonCode: readOk ? null : 'SOURCE_TIMEOUT' },
  });
  return buildTrustSummary({
    snapshot,
    provenance,
    mappingMode,
    labelRegistryVersion: REGISTRY_VERSION,
    evidence: { readOk, reasonCode: readOk ? null : 'SOURCE_TIMEOUT' },
  });
}

describe('纯函数判定表：可信度四档只由可判定规则给出', () => {
  it('全维度齐全且字段可归因 → confirmed（唯一原因码 ALL_FIELDS_ATTRIBUTED）', () => {
    // 用真实构建路径（RICH_BUNDLE → buildHealthProfile）而不是手搓快照：
    // 判据必须对"真实管线产出的快照"成立，手搓快照只能骗过测试。
    const snapshot = buildHealthProfile(RICH_BUNDLE as never, { asOf: AS_OF, mapping: 'off' });
    const s = summaryFor(snapshot);
    expect(s.overall.trustLevel).toBe('confirmed');
    expect(s.overall.reasonCodes).toEqual([TRUST_REASON_CODES.ALL_FIELDS_ATTRIBUTED]);
    expect(s.overall.coverage).toEqual({ present: 6, absent: 0, total: 6 });
    // 归因账本自洽：unattributed 恒等于 present - attributed
    expect(s.overall.fields.unattributed).toBe(s.overall.fields.present - s.overall.fields.attributed);
  });

  it('enforce 模式下映射层接手 → rowsBySource 出现 fhir-mapping（可信度看法随模式变化，但不虚增字段）', () => {
    const snapshot = buildHealthProfile(RICH_BUNDLE as never, { asOf: AS_OF, mapping: 'enforce' });
    const s = summaryFor(snapshot, true, 'enforce');
    expect(s.overall.rowsBySource['fhir-mapping']).toBeGreaterThan(0);
    expect(s.overall.fields.attributed).toBe(s.overall.fields.present);
  });

  it('有维度缺失 → partial + DIMENSION_MISSING（缺失维度不计入字段统计，不补 0）', () => {
    const missing: HealthProfileSnapshot['missing'] = [
      { dimension: 'labs', code: 'NO_LABS_ENTRIES' },
    ] as unknown as HealthProfileSnapshot['missing'];
    const s = summaryFor(
      snapshotOf({
        labs: [],
        missing,
        completeness: { demographics: 'present', diagnoses: 'present', medications: 'present', labs: 'absent', followups: 'present', risk: 'present' },
      }),
    );
    expect(s.overall.trustLevel).toBe('partial');
    expect(s.overall.reasonCodes).toContain(TRUST_REASON_CODES.DIMENSION_MISSING);
    const labs = s.dimensions.find((d) => d.dimension === 'labs');
    expect(labs?.presence).toBe('missing');
    expect(labs?.attributedFields).toBe(0);
    // 缺失维度的唯一"来源行"是缺失原因说明（evidence-bucket），这是如实记账，不是把缺失说成有数据
    expect(labs?.sources).toEqual(['evidence-bucket']);
    // 缺失维度不贡献 declared/present（否则会凭空多出"未归因字段"）
    expect(s.overall.coverage).toEqual({ present: 5, absent: 1, total: 6 });
  });

  it('读取降级 → degraded 优先于其它档位（字段统计不抢降级语义）', () => {
    const s = summaryFor(snapshotOf(), false);
    expect(s.overall.trustLevel).toBe('degraded');
    expect(s.overall.reasonCodes[0]).toBe(TRUST_REASON_CODES.EVIDENCE_READ_DEGRADED);
    expect(s.overall.fields.attributed).toBe(0);
  });

  it('空画像（真实空 Bundle 走完整构建）→ unattributed + NO_FIELDS，六个维度全 absence', () => {
    const emptyBundle = { resourceType: 'Bundle', type: 'collection', entry: [] };
    const snapshot = buildHealthProfile(emptyBundle as never, { asOf: AS_OF, mapping: 'off' });
    const s = summaryFor(snapshot);
    expect(s.overall.trustLevel).toBe('unattributed');
    expect(s.overall.reasonCodes).toContain(TRUST_REASON_CODES.NO_FIELDS);
    expect(s.overall.coverage).toEqual({ present: 0, absent: 6, total: 6 });
    expect(s.overall.fields).toEqual({ declared: 0, present: 0, attributed: 0, unattributed: 0 });
    expect(s.dimensions.filter((d) => d.presence === 'present')).toEqual([]);
  });

  it('顺序确定 + 无 PHI：维度按声明序、来源按声明序，报文里不出现 patientRef/取值', () => {
    const s = summaryFor(snapshotOf());
    expect(s.dimensions.map((d) => d.dimension)).toEqual([
      'demographics',
      'diagnoses',
      'medications',
      'labs',
      'followups',
      'risk',
    ]);
    const text = JSON.stringify(s);
    expect(text).not.toContain('Patient/');
    expect(text).not.toContain('二甲双胍');
    expect(text).not.toContain('1980-02-29');
    // 键集合从模块常量取，不手抄
    expect(Object.keys(s).sort()).toEqual([...TRUST_SUMMARY_KEYS].sort());
    expect(Object.keys(s.overall).sort()).toEqual([...TRUST_SUMMARY_OVERALL_KEYS].sort());
  });
});

describe('契约不越界：主读路径快照键与信封键一字不动', () => {
  it('12 键快照 / 9 键信封仍是唯一口径（新面挂在独立端点）', () => {
    expect(PROFILE_SNAPSHOT_KEYS.length).toBe(12);
    expect(PROFILE_CONTRACT_ENVELOPE_KEYS.length).toBe(9);
    const routeSource = readFileSync(join(REPO_ROOT, 'src', 'bff', 'routes', 'healthProfile.ts'), 'utf8');
    // 主读路径不得把 summary 塞进快照：只允许本端点自己的响应体带 summary
    expect(routeSource).toContain('summary');
    expect(routeSource).not.toContain('snapshot.summary');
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
  return signJwt({ sub: 'p2-a', name: '值班甲', roles, permissions });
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
    const res = await get(`${PROVENANCE_SUMMARY_ENDPOINT_PATH}?patientRef=p-rich`);
    expect(res.status).toBe(401);
  });

  it('有 staff 角色但缺码 → 403（admin 直通不得发生）', async () => {
    const res = await get(`${PROVENANCE_SUMMARY_ENDPOINT_PATH}?patientRef=p-rich`, token(['admin'], []));
    expect(res.status).toBe(403);
  });

  it('缺 patientRef → 400（不触发任何数据源读）', async () => {
    const res = await get(PROVENANCE_SUMMARY_ENDPOINT_PATH, token(['doctor'], [HEALTH_PROFILE_PERMISSIONS.READ]));
    expect(res.status).toBe(400);
  });

  it('patientRef 含非法字符 → 400', async () => {
    const res = await get(
      `${PROVENANCE_SUMMARY_ENDPOINT_PATH}?patientRef=${encodeURIComponent('Patient/../../etc')}`,
      token(['doctor'], [HEALTH_PROFILE_PERMISSIONS.READ]),
    );
    expect(res.status).toBe(400);
  });

  it('asOf 非法（未来时点）→ 400（入参在触碰数据源之前被拒）', async () => {
    const res = await get(
      `${PROVENANCE_SUMMARY_ENDPOINT_PATH}?patientRef=p-rich&asOf=2099-01-01T00:00:00.000Z`,
      token(['doctor'], [HEALTH_PROFILE_PERMISSIONS.READ]),
    );
    expect(res.status).toBe(400);
  });

  it('持码 + 合法入参 → 200，响应键集合自洽，且快照键未被污染', async () => {
    const res = await get(`${PROVENANCE_SUMMARY_ENDPOINT_PATH}?patientRef=p-rich`, token(['doctor'], [HEALTH_PROFILE_PERMISSIONS.READ]));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { source: string; realDataSourceConnected: boolean; summary: Record<string, unknown> } };
    expect(Object.keys(body.data).sort()).toEqual(['realDataSourceConnected', 'source', 'summary']);
    expect(Object.keys(body.data.summary).sort()).toEqual([...TRUST_SUMMARY_KEYS].sort());
    expect(body.data.source).toBe('memory');
    expect(body.data.realDataSourceConnected).toBe(false);
    const overall = body.data.summary.overall as { coverage: { present: number; total: number }; trustLevel: string; reasonCodes: string[] };
    expect(overall.coverage.total).toBe(6);
    expect(['confirmed', 'partial', 'unattributed']).toContain(overall.trustLevel);
    expect(overall.reasonCodes.length).toBeGreaterThan(0);
  });
});
