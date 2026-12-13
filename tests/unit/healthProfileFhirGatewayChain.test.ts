/**
 * S33-C1 进程内 FHIR R4 测试网关 · 全链路（loopback mock → 端口 → 构建 → 契约信封）
 *
 * 链路：`FhirGatewayHealthProfileSource.read()`（真实 HTTP，只打 127.0.0.1）
 *   → `buildHealthProfile(bundle, { asOf, mapping:'enforce' })`
 *   → `assertSnapshotMatchesContract` + `buildProfileContractEnvelope('enforce')`。
 *
 * 冻结口径：六维逐维 `JSON.stringify` 与 golden 字面量比对（顺序、字段、取值全部锁定），
 * 分页拼接后不重不漏、enforce 只加原因码不改 value/unit、asOf 在传输层与聚合层一致。
 *
 * 零真实出网：全局 fetch 探针记录 host，断言全部为 `127.0.0.1`。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';

import { buildHealthProfile } from '../../src/bff/agents/healthProfile';
import { assertSnapshotMatchesContract, buildProfileContractEnvelope } from '../../src/bff/agents/healthProfileContract';
import { FhirGatewayHealthProfileSource } from '../../src/bff/agents/healthProfileSourcePort';

const AS_OF = '2026-12-13T12:00:00.000Z';
const TOKEN = 'test-token-abc123';
const PATIENT = 'p-s33';
const LIMITS = { timeoutMs: 500, maxRows: 500 };

const LOINC = 'http://loinc.org';
const ICD10 = 'http://hl7.org/fhir/sid/icd-10';
const RXNORM = 'http://www.nlm.nih.gov/research/umls/rxnorm';
const SNOMED = 'http://snomed.info/sct';
const UNKNOWN_SYSTEM = 'http://unitsofmeasure.example/xyz';

type Handler = (url: URL) => Response;

interface MockGateway {
  origin: string;
  requests: { path: string; asOf: string | null; authorization: string | null }[];
  setHandler: (handler: Handler) => void;
  stop: () => void;
}

function startGateway(): MockGateway {
  const requests: MockGateway['requests'] = [];
  let handler: Handler = () => bundlePage([], null);
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      requests.push({
        path: url.pathname,
        asOf: url.searchParams.get('asOf'),
        authorization: req.headers.get('authorization'),
      });
      return handler(url);
    },
  });
  return {
    origin: `http://127.0.0.1:${server.port}`,
    requests,
    setHandler(next) {
      handler = next;
    },
    stop() {
      server.stop(true);
    },
  };
}

function bundlePage(entries: unknown[], nextUrl: string | null): Response {
  const body: Record<string, unknown> = { resourceType: 'Bundle', type: 'collection', entry: entries };
  if (nextUrl !== null) body.link = [{ relation: 'next', url: nextUrl }];
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/fhir+json' } });
}

/** 患者：含直接标识符，验证脱敏段（name / identifier 必须只出现在 redaction，不进六维） */
const PATIENT_RESOURCE = {
  resourceType: 'Patient',
  id: PATIENT,
  birthDate: '1974-05-06',
  gender: 'female',
  name: [{ text: '不应出现在快照里的姓名' }],
  identifier: [{ system: 'urn:jln:pid', value: 'S33-0001' }],
};

const CONDITION_RESOURCE = {
  resourceType: 'Condition',
  id: 'cond-1',
  code: { coding: [{ system: ICD10, code: 'E11.9', display: '2型糖尿病' }] },
  onsetDateTime: '2020-03-01',
  clinicalStatus: { coding: [{ code: 'active' }] },
};

/** page 1：Patient + 1 条已声明单位的检验（LC-2339，单位 mmol/L 属未声明 → enforce 产 INVALID_FIELD） */
const OBS_GLUCOSE = {
  resourceType: 'Observation',
  id: 'obs-2339',
  category: [{ coding: [{ code: 'laboratory' }] }],
  code: { coding: [{ system: LOINC, code: '2339-0', display: '葡萄糖' }] },
  valueQuantity: { value: 7.2, unit: 'mmol/L' },
  effectiveDateTime: '2026-12-01T02:00:00.000Z',
};

/** page 2：已声明单位（mg/dL，可归一但 enforce 不回写）、未知体系、晚于 asOf 的时点异常 */
const OBS_HBA1C = {
  resourceType: 'Observation',
  id: 'obs-4548',
  category: [{ coding: [{ code: 'laboratory' }] }],
  code: { coding: [{ system: LOINC, code: '4548-4', display: 'HbA1c' }] },
  valueQuantity: { value: 5.4, unit: 'mg/dL' },
  effectiveDateTime: '2026-12-10T02:00:00.000Z',
};

const OBS_UNKNOWN_SYSTEM = {
  resourceType: 'Observation',
  id: 'obs-unknown',
  category: [{ coding: [{ code: 'laboratory' }] }],
  code: { coding: [{ system: UNKNOWN_SYSTEM, code: 'X-UNK', display: '未知体系检验' }] },
  valueQuantity: { value: 5, unit: 'mg' },
  effectiveDateTime: '2026-12-05T02:00:00.000Z',
};

const OBS_AFTER_AS_OF = {
  resourceType: 'Observation',
  id: 'obs-after',
  category: [{ coding: [{ code: 'laboratory' }] }],
  code: { coding: [{ system: LOINC, code: '2160-0', display: '肌酐' }] },
  valueQuantity: { value: 88, unit: 'umol/L' },
  effectiveDateTime: '2026-12-20T02:00:00.000Z',
};

const MEDICATION_RESOURCE = {
  resourceType: 'MedicationStatement',
  id: 'med-1',
  medicationCodeableConcept: { coding: [{ system: RXNORM, code: '860975', display: '二甲双胍 500mg' }] },
  status: 'active',
  effectiveDateTime: '2026-11-01T01:00:00.000Z',
};

const ENCOUNTER_RESOURCE = {
  resourceType: 'Encounter',
  id: 'enc-1',
  status: 'planned',
  period: { start: '2026-12-18T01:00:00.000Z' },
};

const RISK_RESOURCE = {
  resourceType: 'RiskAssessment',
  id: 'risk-1',
  prediction: [{ qualitativeRisk: { coding: [{ system: SNOMED, code: 'high' }] }, probabilityDecimal: 0.42 }],
};

function installPagedGateway(): MockGateway {
  const gateway = startGateway();
  gateway.setHandler((url) => {
    if (url.searchParams.get('page') === '2') {
      return bundlePage(
        [
          { resource: OBS_HBA1C },
          { resource: OBS_UNKNOWN_SYSTEM },
          { resource: OBS_AFTER_AS_OF },
          { resource: MEDICATION_RESOURCE },
          { resource: ENCOUNTER_RESOURCE },
          { resource: RISK_RESOURCE },
        ],
        null,
      );
    }
    return bundlePage(
      [{ resource: PATIENT_RESOURCE }, { resource: OBS_GLUCOSE }, { resource: CONDITION_RESOURCE }],
      `${gateway.origin}/Patient/${PATIENT}/$everything?asOf=${encodeURIComponent(AS_OF)}&page=2`,
    );
  });
  return gateway;
}

function gatewaySource(origin: string, mappingHops?: number): FhirGatewayHealthProfileSource {
  return new FhirGatewayHealthProfileSource({
    baseUrl: origin,
    token: TOKEN,
    limits: LIMITS,
    maxPaginationHops: mappingHops,
  });
}

const servers: MockGateway[] = [];
const realFetch = globalThis.fetch;
const hosts: string[] = [];

beforeAll(() => {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    hosts.push(new URL(raw).hostname);
    return realFetch(input as RequestInfo, init);
  }) as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = realFetch;
});

function gateway(): MockGateway {
  const server = installPagedGateway();
  servers.push(server);
  return server;
}

afterEach(() => {
  for (const server of servers.splice(0)) server.stop();
  hosts.length = 0;
});

describe('S33-C1 全链路 · 分页拼接与六维 golden', () => {
  it('两页 Bundle → 端口合并 → enforce 快照：六维逐维 JSON 与 golden 完全一致（不重不漏）', async () => {
    const server = gateway();
    const port = gatewaySource(server.origin);
    const read = await port.read(PATIENT, AS_OF);

    // 传输层：两页都取到、请求只打 loopback、asOf 参数逐字透传
    expect(server.requests.length).toBe(2);
    expect(server.requests.every((r) => r.asOf === AS_OF)).toBe(true);
    expect(server.requests[0].path).toBe(`/Patient/${PATIENT}/$everything`);
    expect(server.requests.every((r) => r.authorization === `Bearer ${TOKEN}`)).toBe(true);
    expect(hosts.every((host) => host === '127.0.0.1')).toBe(true);
    expect((read.bundle.entry as unknown[]).length).toBe(9);

    const snapshot = buildHealthProfile(read.bundle, { asOf: AS_OF, mapping: 'enforce' });
    assertSnapshotMatchesContract(snapshot);

    // golden：六维逐维冻结（顺序 = 跨页拼接顺序）
    expect(JSON.stringify(snapshot.demographics)).toBe(
      JSON.stringify({ birthDate: '1974-05-06', gender: 'female', ageYears: 52 }),
    );
    expect(JSON.stringify(snapshot.diagnoses)).toBe(
      JSON.stringify([
        {
          code: 'E11.9',
          system: ICD10,
          display: '2型糖尿病',
          onsetDate: '2020-03-01',
          clinicalStatus: 'active',
        },
      ]),
    );
    expect(JSON.stringify(snapshot.medications)).toBe(
      JSON.stringify([
        { code: '860975', system: RXNORM, display: '二甲双胍 500mg', status: 'active', authoredOn: '2026-11-01T01:00:00.000Z' },
      ]),
    );
    expect(JSON.stringify(snapshot.labs)).toBe(
      JSON.stringify([
        { code: '2339-0', display: '葡萄糖', value: 7.2, unit: 'mmol/L', effectiveAt: '2026-12-01T02:00:00.000Z', conflict: false },
        { code: '4548-4', display: 'HbA1c', value: 5.4, unit: 'mg/dL', effectiveAt: '2026-12-10T02:00:00.000Z', conflict: false },
        { code: 'X-UNK', display: '未知体系检验', value: 5, unit: 'mg', effectiveAt: '2026-12-05T02:00:00.000Z', conflict: false },
        { code: '2160-0', display: '肌酐', value: 88, unit: 'umol/L', effectiveAt: '2026-12-20T02:00:00.000Z', conflict: false },
      ]),
    );
    expect(JSON.stringify(snapshot.followups)).toBe(
      JSON.stringify([{ plannedAt: '2026-12-18T01:00:00.000Z', status: 'planned', kind: 'encounter' }]),
    );
    expect(JSON.stringify(snapshot.risk)).toBe(JSON.stringify({ level: 'high', score: 0.42, basis: ['RiskAssessment:high'] }));

    // 不重不漏：每个 code 恰好出现一次，六维条目数等于源条目数
    const labCodes = snapshot.labs.map((lab) => lab.code);
    expect(labCodes).toEqual(['2339-0', '4548-4', 'X-UNK', '2160-0']);
    expect(new Set(labCodes).size).toBe(labCodes.length);
    expect(snapshot.diagnoses.length).toBe(1);
    expect(snapshot.medications.length).toBe(1);
    expect(snapshot.followups.length).toBe(1);

    // 脱敏：直接标识符只进 redaction，不进六维
    expect(JSON.stringify(snapshot.redaction)).toBe(JSON.stringify({ strippedFields: ['identifier', 'name'] }));
    expect(JSON.stringify(snapshot)).not.toContain('不应出现在快照里的姓名');
    expect(JSON.stringify(snapshot)).not.toContain('S33-0001');

    // 契约信封：enforce 生效、契约自检通过
    const contract = buildProfileContractEnvelope('enforce');
    expect(contract.mappingMode).toBe('enforce');
    expect(contract.snapshotKeys).toContain('completeness');
    const envelope = {
      source: read.kind,
      realDataSourceConnected: read.realDataSourceConnected,
      contract,
      read: read.stats,
      snapshot,
    };
    expect(envelope.source).toBe('fhir-gateway');
    expect(envelope.realDataSourceConnected).toBe(false);
    expect(envelope.read).toBeNull();
  });

  it('enforce 原因码：未知体系与未映射单位进 missing，且 value/unit 与 off 逐字相同', async () => {
    const server = gateway();
    const read = await gatewaySource(server.origin).read(PATIENT, AS_OF);
    const off = buildHealthProfile(read.bundle, { asOf: AS_OF, mapping: 'off' });
    const enforce = buildHealthProfile(read.bundle, { asOf: AS_OF, mapping: 'enforce' });

    // 只加原因码：六维数据一字不改
    for (const dimension of ['demographics', 'diagnoses', 'medications', 'labs', 'followups', 'risk'] as const) {
      expect(JSON.stringify(enforce[dimension])).toBe(JSON.stringify(off[dimension]));
    }

    const labReasons = enforce.missing.filter((m) => m.dimension === 'labs').map((m) => `${m.code}:${m.detail}`);
    expect(labReasons).toContain(`UNSUPPORTED_RESOURCE:code-system-not-in-whitelist:${UNKNOWN_SYSTEM}`);
    expect(labReasons).toContain('INVALID_FIELD:unit-not-declared:mmol/L');
    expect(labReasons).toContain('INVALID_FIELD:unit-not-declared:umol/L');
    // 已声明单位（mg/dL）不得被误报
    expect(labReasons.join('\n')).not.toContain('unit-not-declared:mg/dL');
    // 有原因码 → labs 降为 partial，其它维度仍是 present
    expect(enforce.completeness.labs).toBe('partial');
    expect(enforce.completeness.diagnoses).toBe('present');

    // off 模式不得带这些原因码（默认口径与 enforce 判然分开）
    expect(off.missing.filter((m) => m.dimension === 'labs')).toEqual([]);
  });

  it('asOf 时间窗一致：传输层查询参数 = 聚合层 asOf，晚于 asOf 的检验被标时点异常而非丢弃', async () => {
    const server = gateway();
    const read = await gatewaySource(server.origin).read(PATIENT, AS_OF);
    expect(server.requests.every((r) => r.asOf === AS_OF)).toBe(true);

    const snapshot = buildHealthProfile(read.bundle, { asOf: AS_OF, mapping: 'enforce' });
    expect(snapshot.asOf).toBe(AS_OF);
    // 晚于 asOf 的条目保留（不静默丢数据），但必须显式报原因码
    expect(snapshot.labs.some((lab) => lab.code === '2160-0')).toBe(true);
    expect(snapshot.missing.some((m) => m.detail === 'effective-at-after-as-of')).toBe(true);
    // 早于/等于 asOf 的条目不得被误报
    expect(snapshot.missing.filter((m) => m.detail === 'effective-at-after-as-of').length).toBe(1);
  });

  it('分页带上限仍可正常拼接（2 页 = 1 跳，上限 1 足够）；跳数上限 1 时第 3 页会失败而非静默截断', async () => {
    const server = gateway();
    // 正常 2 页：pageIndex 从 0 起，取第 2 页时 pageIndex=1，上限 1 允许
    const ok = await gatewaySource(server.origin, 1).read(PATIENT, AS_OF);
    expect((ok.bundle.entry as unknown[]).length).toBe(9);

    const threePage = startGateway();
    servers.push(threePage);
    threePage.setHandler((url) => {
      const page = url.searchParams.get('page');
      if (page === '3') {
        return bundlePage([{ resource: { resourceType: 'Observation', id: 'o3' } }], null);
      }
      return bundlePage(
        [{ resource: { resourceType: 'Observation', id: `o-${page ?? '1'}` } }],
        `${threePage.origin}/Patient/${PATIENT}/$everything?asOf=${encodeURIComponent(AS_OF)}&page=${page === '2' ? '3' : '2'}`,
      );
    });
    let caught: unknown;
    try {
      await gatewaySource(threePage.origin, 1).read(PATIENT, AS_OF);
    } catch (err) {
      caught = err;
    }
    expect(String(caught)).toContain('PROFILE_READ_LIMIT_EXCEEDED');
    expect(threePage.requests.length).toBe(2);
  });
});
