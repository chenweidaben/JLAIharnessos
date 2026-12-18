/**
 * 健澜科技 jlmedaios - r81/S62-C1 真浏览器验收用的常驻 mock FHIR 网关（只 loopback）
 *
 * 用途：给「前端画像页真浏览器五态」提供**长跑**的 FHIR 网关，替代 E2E 执行器里随进程生灭的 mock。
 * 与 `scripts/ci/profileRuntimeE2E.ts` 的 mock 同语义（BFF 实际只调 `GET /Patient/<id>/$everything`，
 * 这里同时兼容单读 Patient 与按类型搜索），差别在于：
 *  - 长跑常驻，按 **patientId** 分派不同数据形态（正常 / 无时区时间串 / 故意慢）；
 *  - 每次请求追加一行 JSON 到 `--log` 文件，供验收侧核对"确实只 loopback、请求次数对得上"。
 *
 * 红线：只绑 127.0.0.1；零真实出网；零库连接；不写任何院内数据；不落 token 明文到日志。
 *
 * 用法：
 *   bun run scripts/ci/profileBrowserFhirMock.ts --port=18080 --log=<path> [--delay-ms=30000]
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { appendFileSync } from 'node:fs';

const LOOPBACK = '127.0.0.1';

function argOf(name: string, fallback: string): string {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit === undefined ? fallback : hit.slice(`--${name}=`.length);
}

const PORT = Number(argOf('port', '18080'));
const LOG_PATH = argOf('log', '');
const DELAY_MS = Number(argOf('delay-ms', '30000'));

type Resource = Record<string, unknown>;

function res(resourceType: string, id: string, extra: Resource): Resource {
  return { resourceType, id, ...extra };
}

interface MockPatient {
  /** 该患者的完整 Bundle 条目 */
  readonly entries: readonly Resource[];
  /** 响应前的人为延迟（模拟网关慢；0 = 立即） */
  readonly delayMs: number;
}

/** 正常形态：六维都有数据，时间串全部合规（带 Z 或纯日期） */
function healthyEntries(patientId: string): Resource[] {
  return [
    {
      resource: res('Patient', patientId, {
        birthDate: '1977-02-15',
        gender: 'male',
        name: [{ text: '真浏览器验收患者' }],
      }),
    },
    {
      resource: res('Condition', `${patientId}-cond-1`, {
        code: {
          coding: [{ system: 'http://snomed.info/sct', code: '38341003', display: '高血压' }],
        },
        onsetDateTime: '2024-03-10',
        clinicalStatus: {
          coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-clinical', code: 'active' }],
        },
      }),
    },
    {
      resource: res('MedicationRequest', `${patientId}-med-1`, {
        status: 'active',
        authoredOn: '2024-03-11',
        medicationCodeableConcept: {
          coding: [{ system: 'http://snomed.info/sct', code: '387135004', display: '氨氯地平' }],
        },
      }),
    },
    {
      resource: res('Observation', `${patientId}-lab-1`, {
        category: [{ coding: [{ code: 'laboratory' }] }],
        code: { coding: [{ system: 'http://loinc.org', code: '2160-0', display: '肌酐' }] },
        valueQuantity: { value: 88, unit: 'umol/L' },
        effectiveDateTime: '2024-03-12T08:30:00Z',
      }),
    },
    {
      resource: res('Encounter', `${patientId}-enc-1`, {
        status: 'finished',
        period: { start: '2024-03-12T09:00:00Z', end: '2024-03-12T09:30:00Z' },
      }),
    },
    {
      resource: res('RiskAssessment', `${patientId}-risk-1`, {
        prediction: [
          { qualitativeRisk: { coding: [{ system: 'http://snomed.info/sct', code: 'moderate' }] } },
        ],
      }),
    },
  ];
}

const PATIENTS: Record<string, MockPatient> = {
  // ① 正常有数据
  P100001: { entries: healthyEntries('P100001'), delayMs: 0 },
  // ④ 无时区时间串（C3 策略：一律拒绝 → 该维 partial + INVALID_FIELD(datetime-without-timezone:onsetDate)）
  'P-TZ001': { entries: healthyEntries('P-TZ001'), delayMs: 0 },
  // ③ 慢网关（配合 PROFILE_READ_TIMEOUT_MS 触发读超时，再触发熔断）
  'P-SLOW01': { entries: healthyEntries('P-SLOW01'), delayMs: DELAY_MS },
  // ⑥ 空 Bundle（页面必须走「无条目」而非白屏；fuzz 之外的 UI 兜底自证）
  'P-EMPTY1': { entries: [], delayMs: 0 },
};

// ④ 把 onsetDateTime 改成**无时区**的 datetime（本地时间形态：既非纯日期也无 Z/偏移）
for (const entry of PATIENTS['P-TZ001'].entries) {
  const resource = entry.resource as Resource;
  if (resource.resourceType === 'Condition') {
    resource.onsetDateTime = '2024-03-10T09:00:00';
  }
}

function logLine(payload: Record<string, unknown>): void {
  if (LOG_PATH === '') return;
  try {
    appendFileSync(LOG_PATH, `${JSON.stringify({ ts: new Date().toISOString(), ...payload })}\n`);
  } catch {
    /* 日志失败不影响服务（验收侧另有 DOM/请求计数判据） */
  }
}

function sendFhir(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/fhir+json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

function bundleOf(entries: readonly Resource[]): Resource {
  return { resourceType: 'Bundle', type: 'collection', entry: entries };
}

function patientOf(patientId: string): MockPatient | undefined {
  return PATIENTS[patientId];
}

function handle(request: IncomingMessage, response: ServerResponse): void {
  const url = new URL(request.url ?? '/', `http://${LOOPBACK}:${PORT}`);
  const pathname = decodeURIComponent(url.pathname);

  if (pathname === '/health') {
    logLine({ kind: 'health' });
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ ok: true, mock: 'profile-browser-fhir' }));
    return;
  }

  const everything = /^\/Patient\/([^/]+)\/\$everything$/.exec(pathname);
  if (everything !== null) {
    const patientId = everything[1];
    const patient = patientOf(patientId);
    logLine({ kind: 'everything', patientId, known: patient !== undefined });
    if (patient === undefined) {
      sendFhir(response, 404, {
        resourceType: 'OperationOutcome',
        issue: [{ severity: 'error', code: 'not-found' }],
      });
      return;
    }
    const reply = () => sendFhir(response, 200, bundleOf(patient.entries));
    if (patient.delayMs > 0) setTimeout(reply, patient.delayMs);
    else reply();
    return;
  }

  const single = /^\/Patient\/([^/]+)$/.exec(pathname);
  if (single !== null) {
    const patient = patientOf(single[1]);
    logLine({ kind: 'patient-read', patientId: single[1] });
    const patientEntry = patient?.entries.find(
      (e) => (e.resource as Resource).resourceType === 'Patient',
    );
    sendFhir(response, 200, patientEntry === undefined ? {} : (patientEntry.resource as Resource));
    return;
  }

  const typeName = pathname.replace(/^\//, '');
  if (['Condition', 'MedicationRequest', 'Observation', 'Encounter', 'RiskAssessment'].includes(typeName)) {
    const patientId = url.searchParams.get('patient')?.replace(/^Patient\//, '') ?? '';
    logLine({ kind: 'type-search', type: typeName, patientId });
    const patient = patientOf(patientId);
    const filtered = (patient?.entries ?? []).filter(
      (e) => (e.resource as Resource).resourceType === typeName,
    );
    const reply = () => sendFhir(response, 200, bundleOf(filtered));
    if ((patient?.delayMs ?? 0) > 0) setTimeout(reply, patient?.delayMs ?? 0);
    else reply();
    return;
  }

  logLine({ kind: 'unexpected', path: pathname });
  sendFhir(response, 404, {
    resourceType: 'OperationOutcome',
    issue: [{ severity: 'error', code: 'not-found' }],
  });
}

const server = createServer(handle);
server.listen(PORT, LOOPBACK, () => {
  logLine({ kind: 'listening', port: PORT, patients: Object.keys(PATIENTS) });
  process.stdout.write(
    `[profile-browser-fhir-mock] listening on http://${LOOPBACK}:${PORT} patients=${Object.keys(PATIENTS).join(',')}\n`,
  );
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    logLine({ kind: 'stopping', signal });
    server.close(() => process.exit(0));
  });
}
