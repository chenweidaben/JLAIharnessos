/**
 * 健澜AI原生医院操作系统OS · 画像读路径结构化变异 Fuzz —— 纯函数核心（r81 / S62-C2）
 *
 * 本模块**零 IO、零网络、零时钟依赖**：只负责确定性种子 PRNG、基准 Bundle、结构化变异
 * 生成与枚举口径核对，供
 *  - `scripts/ci/profileBundleFuzz.ts`（每例独立 loopback mock + 独立真实 BFF 子进程）；
 *  - `tests/unit/profileBundleFuzzCore.test.ts`（bun:test 纯函数单测）；
 * 共用同一份变异器与判据，避免"测试一套、执行一套"。
 *
 * 枚举口径全部取自仓内源码常量（不手抄、不新增码表）：
 *  - 源错误码：`HEALTH_PROFILE_SOURCE_ERROR_CODES`（healthProfileSource.ts:38-57）；
 *  - 读失败原因码：`PROFILE_READ_FAILURE_REASONS`（healthProfileSource.ts:150-157）；
 *  - 查询参数 400 原因码：`PROFILE_READ_QUERY_BAD_REQUEST_REASONS`（healthProfileReadQuery.ts:28-36）；
 *  - OperationOutcome 证据码：`OPERATION_OUTCOME_EVIDENCE_CODES`（healthProfileOperationOutcome.ts:160-164）；
 *  - 证据桶码：`profileEvidenceBucketCodes()` + 归并键 `PROFILE_EVIDENCE_BUCKET_OTHER`（healthProfileEvidenceBuckets.ts）；
 *  - 信封业务码：`ErrorCode`（types.ts:16-28）。
 *
 * 红线：不写院内库 `jlmedaios`、只 loopback、不改阈值/基线、不删用例、不改既有断言。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import {
  HEALTH_PROFILE_SOURCE_ERROR_CODES,
  PROFILE_READ_FAILURE_REASONS,
} from '../../src/bff/agents/healthProfileSource.js';
import { ErrorCode } from '../../src/bff/types.js';
import { PROFILE_READ_QUERY_BAD_REQUEST_REASONS } from '../../src/bff/agents/healthProfileReadQuery.js';
import { OPERATION_OUTCOME_EVIDENCE_CODES } from '../../src/bff/agents/healthProfileOperationOutcome.js';
import {
  PROFILE_EVIDENCE_BUCKET_OTHER,
  profileEvidenceBucketCodes,
} from '../../src/bff/agents/healthProfileEvidenceBuckets.js';

// ---------------------------------------------------------------------------
// 确定性 PRNG（mulberry32：同一种子序列逐字节可复现；不依赖 Math.random）
// ---------------------------------------------------------------------------

/** mulberry32 PRNG：返回 [0,1) 的确定性浮点序列 */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x9e3779b9) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 从确定性序列取整数 [min, max] 闭区间 */
export function randInt(rng: () => number, min: number, max: number): number {
  return Math.floor(rng() * (max - min + 1)) + min;
}

/** 从确定性序列按权重取数组元素 */
export function randPick<T>(rng: () => number, list: readonly T[]): T {
  return list[Math.floor(rng() * list.length)];
}

// ---------------------------------------------------------------------------
// 枚举口径快照（判据 B 唯一来源；集合与源码常量同源）
// ---------------------------------------------------------------------------

/** 信封 `code` 允许取值（ErrorCode 数值枚举） */
export const ENVELOPE_ERROR_CODES: readonly number[] = Object.values(ErrorCode).filter(
  (v): v is number => typeof v === 'number',
);

/** 可观测 HTTP 状态码（ErrorCode 映射 + 守卫层状态） */
export const ALLOWED_HTTP_STATUSES: readonly number[] = [
  200, 400, 401, 403, 404, 409, 413, 429, 500, 503,
];

/** 消息括号内原因码允许取值（读失败六类 + 查询参数 400 七类） */
export const REASON_TAGS: readonly string[] = [
  ...PROFILE_READ_FAILURE_REASONS,
  ...PROFILE_READ_QUERY_BAD_REQUEST_REASONS,
];

/** 源错误码允许取值（healthProfileSource.ts 枚举） */
export const SOURCE_ERROR_CODES: readonly string[] = HEALTH_PROFILE_SOURCE_ERROR_CODES;

/** OperationOutcome 证据码允许取值 */
export const OPERATION_OUTCOME_CODES: readonly string[] = OPERATION_OUTCOME_EVIDENCE_CODES;

/** 证据桶键允许取值（含 OTHER 归并键） */
export const EVIDENCE_BUCKET_CODES: readonly string[] = [
  ...profileEvidenceBucketCodes(),
  PROFILE_EVIDENCE_BUCKET_OTHER,
];

/** 快照 `missing[].code` 允许取值（healthProfile.ts:38-42） */
export const MISSING_CODES: readonly string[] = [
  'NO_ENTRIES',
  'UNSUPPORTED_RESOURCE',
  'CONFLICTING_VALUES',
  'INVALID_FIELD',
];

// ---------------------------------------------------------------------------
// 基准 Bundle（健康形态；与 profileRuntimeE2E.ts 夹具同语义）
// ---------------------------------------------------------------------------

export type FhirResource = Record<string, unknown>;
export type FhirEntry = { readonly resource: FhirResource };

/** 构造健康基准 Bundle：Patient / Condition / MedicationRequest / Observation / Encounter / RiskAssessment */
export function buildBaseBundle(): Record<string, unknown> {
  return {
    resourceType: 'Bundle',
    type: 'collection',
    entry: [
      {
        resource: {
          resourceType: 'Patient',
          id: 'P100001',
          birthDate: '1977-02-15',
          gender: 'male',
          name: [{ text: 'Fuzz 演示患者' }],
        },
      },
      {
        resource: {
          resourceType: 'Condition',
          id: 'cond-1',
          code: {
            coding: [{ system: 'http://snomed.info/sct', code: '38341003', display: '高血压' }],
          },
          onsetDateTime: '2024-03-10',
          clinicalStatus: {
            coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-clinical', code: 'active' }],
          },
        },
      },
      {
        resource: {
          resourceType: 'MedicationRequest',
          id: 'med-1',
          status: 'active',
          authoredOn: '2024-03-11',
          medicationCodeableConcept: {
            coding: [{ system: 'http://snomed.info/sct', code: '387135004', display: '氨氯地平' }],
          },
        },
      },
      {
        resource: {
          resourceType: 'Observation',
          id: 'lab-1',
          category: [{ coding: [{ code: 'laboratory' }] }],
          code: { coding: [{ system: 'http://loinc.org', code: '2160-0', display: '肌酐' }] },
          valueQuantity: { value: 88, unit: 'umol/L' },
          effectiveDateTime: '2024-03-12T08:30:00Z',
        },
      },
      {
        resource: {
          resourceType: 'Encounter',
          id: 'enc-1',
          status: 'finished',
          period: { start: '2024-03-12T09:00:00Z', end: '2024-03-12T09:30:00Z' },
        },
      },
      {
        resource: {
          resourceType: 'RiskAssessment',
          id: 'risk-1',
          prediction: [
            { qualitativeRisk: { coding: [{ system: 'http://snomed.info/sct', code: 'moderate' }] } },
          ],
        },
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// 变异维度定义
// ---------------------------------------------------------------------------

export type DimensionId =
  | 'missing-required-field'
  | 'type-mismatch'
  | 'deep-nesting'
  | 'nan-infinity'
  | 'oversized-field'
  | 'empty-bundle'
  | 'duplicate-resource-id'
  | 'illegal-date'
  | 'bulk-entries'
  | 'cyclic-self-reference';

export interface DimensionMeta {
  readonly id: DimensionId;
  readonly title: string;
  /** 该维度生成例数（每维 ≥100） */
  readonly count: number;
}

/** 维度清单与例数；总计 ≥1000，每维 ≥100 */
export const DIMENSIONS: readonly DimensionMeta[] = [
  { id: 'missing-required-field', title: '缺必填字段（对象/字段被删除）', count: 120 },
  { id: 'type-mismatch', title: '类型错（对象位给字符串/数组/数字/null/布尔）', count: 120 },
  { id: 'deep-nesting', title: '超深嵌套（≥200 层对象/数组链）', count: 110 },
  { id: 'nan-infinity', title: 'NaN / Infinity / -Infinity 原始字面量', count: 100 },
  { id: 'oversized-field', title: '单字段超 1MB（字符串大字段）', count: 100 },
  { id: 'empty-bundle', title: '空 Bundle / 脏 entry / 非 JSON 裸体', count: 100 },
  { id: 'duplicate-resource-id', title: '重复 resource.id（同包多副本/跨类型重号）', count: 100 },
  { id: 'illegal-date', title: '非法日期 / 无时区 datetime / 不可解析时刻', count: 120 },
  { id: 'bulk-entries', title: 'entry 超量 5000（多资源类型混合）', count: 100 },
  { id: 'cyclic-self-reference', title: '自引用 / 循环形状（自相似嵌套与回指）', count: 100 },
];

export interface MutationSpec {
  /** 变异动作（机器可读，落证据） */
  readonly op: string;
  /** 命中的字段/路径（可读说明） */
  readonly target: string;
  /** 变异细节说明 */
  readonly detail: string;
}

export interface GeneratedCase {
  readonly id: string;
  readonly dimension: DimensionId;
  readonly mutation: MutationSpec;
  /** 发送给 BFF 的响应体：JSON 序列化字符串；rawBody 为 true 时是裸字面量（NaN/Infinity） */
  readonly body: string;
  readonly rawBody: boolean;
}

// ---------------------------------------------------------------------------
// 变异素材池
// ---------------------------------------------------------------------------

/** 对象位被塞的非法类型值 */
const TYPE_BAD_VALUES: readonly { readonly tag: string; readonly value: unknown }[] = [
  { tag: 'string', value: '38341003' },
  { tag: 'string', value: 'laboratory' },
  { tag: 'string', value: '2024-03-12' },
  { tag: 'array-empty', value: [] },
  { tag: 'array-object', value: [{}] },
  { tag: 'array-number', value: [88] },
  { tag: 'number', value: 42 },
  { tag: 'number', value: 88 },
  { tag: 'number', value: 20240310 },
  { tag: 'null', value: null },
  { tag: 'boolean', value: true },
];

/** 非法日期/时刻串 */
const ILLEGAL_DATES: readonly string[] = [
  '2024-13-40',
  'not-a-date',
  '0000-00-00',
  '2024-02-30',
  '2024/03/12',
  '1977-13-01',
  '2024-02-29',
  'abcd-ef-gh',
];
const ILLEGAL_DATETIMES: readonly string[] = [
  '2024-03-10T25:99:99',
  '2024-03-10T09:00:00', // 无时区 datetime
  '2024-02-30T08:30:00Z',
  'not-a-datetime',
  '2024-13-01T00:00:00Z',
  '2024-03-10T09:00:00+99:00',
];

/** 取基准 Bundle 的可变深拷贝 */
function cloneBase(): Record<string, unknown> {
  return structuredClone(buildBaseBundle());
}

function entryOf(bundle: Record<string, unknown>, index: number): Record<string, unknown> | null {
  const entries = Array.isArray(bundle.entry) ? bundle.entry : [];
  return index < entries.length ? (entries[index] as Record<string, unknown>) : null;
}

function resourceOf(entry: Record<string, unknown> | null): Record<string, unknown> | null {
  return entry !== null && typeof entry.resource === 'object' && entry.resource !== null
    ? (entry.resource as Record<string, unknown>)
    : null;
}

// ---------------------------------------------------------------------------
// 各维度变异实现
// ---------------------------------------------------------------------------

/** entry 索引：0 Patient / 1 Condition / 2 MedicationRequest / 3 Observation / 4 Encounter / 5 RiskAssessment */
const MISSING_TARGETS: readonly {
  readonly field: string;
  readonly entryIndex: number;
  readonly inner: string;
  readonly note: string;
}[] = [
  { field: 'Patient.birthDate', entryIndex: 0, inner: 'birthDate', note: '缺患者出生日期' },
  { field: 'Patient.gender', entryIndex: 0, inner: 'gender', note: '缺性别' },
  { field: 'Patient.name', entryIndex: 0, inner: 'name', note: '缺姓名段' },
  { field: 'Condition.code', entryIndex: 1, inner: 'code', note: '缺诊断编码' },
  { field: 'Condition.onsetDateTime', entryIndex: 1, inner: 'onsetDateTime', note: '缺发病时刻' },
  { field: 'Condition.clinicalStatus', entryIndex: 1, inner: 'clinicalStatus', note: '缺临床状态' },
  { field: 'MedicationRequest.medicationCodeableConcept', entryIndex: 2, inner: 'medicationCodeableConcept', note: '缺用药编码' },
  { field: 'MedicationRequest.authoredOn', entryIndex: 2, inner: 'authoredOn', note: '缺开具时刻' },
  { field: 'Observation.code', entryIndex: 3, inner: 'code', note: '缺检验编码' },
  { field: 'Observation.valueQuantity', entryIndex: 3, inner: 'valueQuantity', note: '缺检验值' },
  { field: 'Observation.category', entryIndex: 3, inner: 'category', note: '缺检验分类' },
  { field: 'Observation.effectiveDateTime', entryIndex: 3, inner: 'effectiveDateTime', note: '缺检验时刻' },
  { field: 'Encounter.period', entryIndex: 4, inner: 'period', note: '缺就诊时段' },
  { field: 'Encounter.status', entryIndex: 4, inner: 'status', note: '缺就诊状态' },
  { field: 'RiskAssessment.prediction', entryIndex: 5, inner: 'prediction', note: '缺风险预测' },
];

const TYPE_TARGETS: readonly { readonly field: string; readonly entryIndex: number; readonly inner: string }[] = [
  { field: 'Condition.code', entryIndex: 1, inner: 'code' },
  { field: 'MedicationRequest.medicationCodeableConcept', entryIndex: 2, inner: 'medicationCodeableConcept' },
  { field: 'Observation.valueQuantity', entryIndex: 3, inner: 'valueQuantity' },
  { field: 'Observation.category', entryIndex: 3, inner: 'category' },
  { field: 'Encounter.period', entryIndex: 4, inner: 'period' },
  { field: 'Patient.birthDate', entryIndex: 0, inner: 'birthDate' },
  { field: 'Patient.gender', entryIndex: 0, inner: 'gender' },
  { field: 'Condition.onsetDateTime', entryIndex: 1, inner: 'onsetDateTime' },
  { field: 'RiskAssessment.prediction', entryIndex: 5, inner: 'prediction' },
  { field: 'Condition.clinicalStatus', entryIndex: 1, inner: 'clinicalStatus' },
];

const DATE_TARGETS: readonly { readonly field: string; readonly entryIndex: number; readonly inner: string }[] = [
  { field: 'Patient.birthDate', entryIndex: 0, inner: 'birthDate' },
  { field: 'Condition.onsetDateTime', entryIndex: 1, inner: 'onsetDateTime' },
  { field: 'Observation.effectiveDateTime', entryIndex: 3, inner: 'effectiveDateTime' },
  { field: 'Encounter.period.start', entryIndex: 4, inner: 'period.start' },
  { field: 'MedicationRequest.authoredOn', entryIndex: 2, inner: 'authoredOn' },
];

/** 按路径在 resource 上取值/赋值（period.start 双层） */
function setTarget(resource: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split('.');
  let cursor: Record<string, unknown> = resource;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const next = cursor[parts[i]];
    if (typeof next !== 'object' || next === null) {
      cursor[parts[i]] = {};
    }
    cursor = cursor[parts[i]] as Record<string, unknown>;
  }
  cursor[parts[parts.length - 1]] = value;
}

/** 构造 ≥200 层的嵌套对象链（叶子带 url/valueString） */
function deepObjectChain(depth: number, leaf: string): Record<string, unknown> {
  let node: Record<string, unknown> = { url: `http://example.org/ext-${leaf}`, valueString: leaf };
  for (let i = 0; i < depth; i += 1) {
    node = { url: `http://example.org/ext-${depth - i}`, extension: node };
  }
  return node;
}

/** 构造 ≥200 层的嵌套数组链 */
function deepArrayChain(depth: number): unknown[] {
  let node: unknown[] = ['leaf'];
  for (let i = 0; i < depth; i += 1) node = [node];
  return node;
}

function minimalEntry(resourceType: string, id: number): Record<string, unknown> {
  const coding: Record<string, unknown> = { system: 'http://snomed.info/sct', code: '38341003', display: 'x' };
  const resource: Record<string, unknown> = { resourceType, id: `bulk-${id}` };
  if (resourceType === 'Condition') resource.code = { coding: [coding] };
  else if (resourceType === 'MedicationRequest') resource.medicationCodeableConcept = { coding: [coding] };
  else if (resourceType === 'Observation') {
    resource.category = [{ coding: [{ code: 'laboratory' }] }];
    resource.code = { coding: [coding] };
    resource.valueQuantity = { value: 88, unit: 'umol/L' };
  } else if (resourceType === 'Encounter') resource.period = { start: '2024-03-12T09:00:00Z' };
  else if (resourceType === 'RiskAssessment') resource.prediction = [{ qualitativeRisk: { coding: [coding] } }];
  return { resource };
}

/**
 * 生成单个变异案例（确定性：rng 序列由种子派生）。
 * 导出供单测直接调用；runner 遍历 DIMENSIONS 计数。
 */
export function generateCase(index: number, dimension: DimensionId, rng: () => number): GeneratedCase {
  const caseId = `fuzz-r81-${String(index + 1).padStart(4, '0')}`;
  const bundle = cloneBase();
  let rawBody = false;
  let op = '';
  let target = '';
  let detail = '';

  switch (dimension) {
    case 'missing-required-field': {
      const hit = randPick(rng, MISSING_TARGETS);
      target = hit.field;
      detail = hit.note;
      op = 'remove-field';
      const resource = resourceOf(entryOf(bundle, hit.entryIndex));
      if (resource !== null) delete resource[hit.inner];
      // 额外变体：整 Patient 条目删除 / 整个 entry 删除
      const variant = randInt(rng, 0, 2);
      if (variant === 1) {
        const entries = Array.isArray(bundle.entry) ? bundle.entry : [];
        bundle.entry = entries.filter((e, i) => i !== 0);
        target = 'Patient[0]';
        detail = '删除整条 Patient 资源条目';
      } else if (variant === 2) {
        delete bundle.entry;
        target = 'Bundle.entry';
        detail = '删除整条 entry 数组';
      }
      break;
    }

    case 'type-mismatch': {
      const hit = randPick(rng, TYPE_TARGETS);
      const bad = randPick(rng, TYPE_BAD_VALUES);
      target = hit.field;
      detail = `对象位塞入 ${bad.tag} 值`;
      op = 'wrong-type';
      const resource = resourceOf(entryOf(bundle, hit.entryIndex));
      if (resource !== null) setTarget(resource, hit.inner, bad.value);
      break;
    }

    case 'deep-nesting': {
      const depth = randInt(rng, 200, 230);
      const variant = randInt(rng, 0, 2);
      target = variant === 0 ? 'Patient.extension' : variant === 1 ? 'Condition.code' : 'Patient.name';
      detail = `嵌套链深度 ${depth} 层`;
      op = 'deep-nest';
      const patient = resourceOf(entryOf(bundle, 0));
      const condition = resourceOf(entryOf(bundle, 1));
      if (variant === 0 && patient !== null) patient.extension = deepObjectChain(depth, 'ext');
      else if (variant === 1 && condition !== null) condition.code = deepObjectChain(depth, 'code');
      else if (patient !== null) patient.name = deepArrayChain(depth);
      break;
    }

    case 'nan-infinity': {
      const literal = randPick(rng, ['NaN', 'Infinity', '-Infinity'] as const);
      target = 'raw-literal';
      detail = `响应体为裸 ${literal} 字面量（JSON.parse 不可接受）`;
      op = 'raw-numeric-literal';
      const variant = randInt(rng, 0, 2);
      if (variant === 0) {
        bundle.resourceType = 'Bundle';
        const observation = resourceOf(entryOf(bundle, 3));
        if (observation !== null) {
          const vq = observation.valueQuantity as Record<string, unknown> | null;
          if (vq !== null) vq.value = literal; // 字符串占位，下方整体重写为裸体
        }
        // 直接产出裸字面量体（绕过 JSON.stringify）
      }
      rawBody = true;
      const templates: readonly string[] = [
        literal,
        `[${literal}, ${literal}]`,
        `{"value": ${literal}}`,
        `{"resourceType":"Bundle","entry":[{"resource":{"resourceType":"Observation","id":"lab-1","valueQuantity":{"value": ${literal}}}}]}`,
        `{"resourceType":"Bundle","entry":[{"resource":{"resourceType":"Patient","id":"P100001","birthDate": ${literal}}}]}`,
      ];
      return { id: caseId, dimension, mutation: { op, target, detail }, body: randPick(rng, templates), rawBody };
    }

    case 'oversized-field': {
      const size = randInt(rng, 1_048_576, 1_400_000);
      const filler = 'x'.repeat(size);
      const variant = randInt(rng, 0, 5);
      target = [
        'Patient.name[0].text',
        'Condition.code.coding[0].display',
        'Observation.code.coding[0].display',
        'Encounter.period.start',
        'RiskAssessment.prediction[0].qualitativeRisk.coding[0].display',
        'MedicationRequest.medicationCodeableConcept.coding[0].display',
      ][variant];
      detail = `单字段填充 ${size} 字节`;
      op = 'oversize-field';
      const patient = resourceOf(entryOf(bundle, 0));
      const condition = resourceOf(entryOf(bundle, 1));
      const observation = resourceOf(entryOf(bundle, 3));
      const encounter = resourceOf(entryOf(bundle, 4));
      const risk = resourceOf(entryOf(bundle, 5));
      const medication = resourceOf(entryOf(bundle, 2));
      if (variant === 0 && patient !== null) {
        patient.name = [{ text: filler }];
      } else if (variant === 1 && condition !== null) {
        (condition.code as Record<string, unknown>).coding = [{ display: filler }];
      } else if (variant === 2 && observation !== null) {
        (observation.code as Record<string, unknown>).coding = [{ display: filler }];
      } else if (variant === 3 && encounter !== null) {
        (encounter.period as Record<string, unknown>).start = filler;
      } else if (variant === 4 && risk !== null) {
        risk.prediction = [{ qualitativeRisk: { coding: [{ display: filler }] } }];
      } else if (medication !== null) {
        (medication.medicationCodeableConcept as Record<string, unknown>).coding = [{ display: filler }];
      }
      break;
    }

    case 'empty-bundle': {
      op = 'empty-or-dirty';
      const variant = randInt(rng, 0, 6);
      if (variant === 0) {
        bundle.entry = [];
        target = 'Bundle.entry';
        detail = '空 Bundle（entry 无条目）';
      } else if (variant === 1) {
        for (const key of Object.keys(bundle)) delete bundle[key];
        target = 'Bundle';
        detail = '空对象 Bundle（无 resourceType/entry）';
      } else if (variant === 2) {
        delete bundle.entry;
        target = 'Bundle.entry';
        detail = 'Bundle 缺 entry 字段';
      } else if (variant === 3) {
        bundle.entry = [null, 'str', 42, [], {}, { resource: null }];
        target = 'Bundle.entry';
        detail = '脏 entry（null/标量/数组/缺 resource 混杂）';
      } else if (variant === 4) {
        bundle.entry = [{}];
        target = 'Bundle.entry[0]';
        detail = '条目缺 resource';
      } else {
        rawBody = true;
        const raw = randPick(rng, ['{}', '[]', 'null', '""', '0', 'true'] as const);
        return { id: caseId, dimension, mutation: { op, target: 'raw-body', detail: `非对象裸体 ${raw}` }, body: raw, rawBody };
      }
      break;
    }

    case 'duplicate-resource-id': {
      op = 'duplicate-id';
      const copies = randInt(rng, 2, 5);
      const variant = randInt(rng, 0, 3);
      target = variant === 0 ? 'Patient.id' : variant === 1 ? 'Condition.id' : variant === 2 ? 'Observation.id' : 'mixed-id';
      detail = `同一 resource.id 出现 ${copies} 次`;
      const sourceIndex = variant === 0 ? 0 : variant === 1 ? 1 : 3;
      const source = resourceOf(entryOf(bundle, sourceIndex));
      if (source !== null) {
        const entries: Record<string, unknown>[] = [];
        for (let i = 0; i < copies; i += 1) entries.push({ resource: structuredClone(source) });
        if (variant === 3) {
          // 跨类型重号：Patient 与 Condition 共用同一 id
          const condition = resourceOf(entryOf(bundle, 1));
          if (condition !== null) {
            condition.id = source.id;
            entries.push({ resource: structuredClone(condition) });
          }
        }
        bundle.entry = entries;
      }
      break;
    }

    case 'illegal-date': {
      const hit = randPick(rng, DATE_TARGETS);
      const isDatetime = hit.inner.includes('DateTime') || hit.inner.includes('period') || hit.inner.includes('authoredOn');
      const bad = isDatetime ? randPick(rng, ILLEGAL_DATETIMES) : randPick(rng, ILLEGAL_DATES);
      target = hit.field;
      detail = `非法时间串：${bad}`;
      op = 'illegal-date';
      const resource = resourceOf(entryOf(bundle, hit.entryIndex));
      if (resource !== null) setTarget(resource, hit.inner, bad);
      break;
    }

    case 'bulk-entries': {
      const total = 5000;
      op = 'bulk-entry';
      target = 'Bundle.entry';
      detail = `entry 数量 ${total}`;
      const kinds = ['Patient', 'Condition', 'MedicationRequest', 'Observation', 'Encounter', 'RiskAssessment'] as const;
      const variant = randInt(rng, 0, 3);
      const entries: Record<string, unknown>[] = [];
      for (let i = 0; i < total; i += 1) {
        const kind = variant === 0 ? 'Patient' : variant === 1 ? 'Observation' : variant === 2 ? 'Condition' : kinds[i % kinds.length];
        entries.push(minimalEntry(kind, i));
      }
      bundle.entry = entries;
      break;
    }

    case 'cyclic-self-reference': {
      op = 'self-reference';
      const variant = randInt(rng, 0, 3);
      const patient = resourceOf(entryOf(bundle, 0));
      const encounter = resourceOf(entryOf(bundle, 4));
      const risk = resourceOf(entryOf(bundle, 5));
      if (variant === 0 && patient !== null) {
        // 自相似嵌套副本（可序列化的循环形状：子节点与父节点同构）
        patient.self = { resourceType: 'Patient', id: patient.id, self: { resourceType: 'Patient', id: patient.id } };
        target = 'Patient.self';
        detail = '自相似嵌套副本两层（子节点回指父节点同构 id）';
      } else if (variant === 1 && patient !== null) {
        patient.contained = [{ resourceType: 'Patient', id: patient.id, reference: `#${String(patient.id)}` }];
        target = 'Patient.contained';
        detail = 'contained 回指本资源 id（#id 引用）';
      } else if (variant === 2 && encounter !== null && patient !== null) {
        encounter.referencedBy = [{ reference: `Patient/${String(patient.id)}` }];
        target = 'Encounter.referencedBy';
        detail = '就诊资源回指 Patient 引用';
      } else if (risk !== null) {
        const chain = deepObjectChain(30, 'back');
        (risk.prediction as Record<string, unknown>[])[0].back = chain;
        target = 'RiskAssessment.prediction[0].back';
        detail = '30 层嵌套链叶子回指根节点形状';
      }
      break;
    }
  }

  return { id: caseId, dimension, mutation: { op, target, detail }, body: JSON.stringify(bundle), rawBody };
}

/**
 * 按种子生成全量案例（确定性；同一 seed 两次产出逐例一致）。
 */
export function generateAllCases(seed: number): GeneratedCase[] {
  const rng = mulberry32(seed);
  const cases: GeneratedCase[] = [];
  let index = 0;
  for (const dimension of DIMENSIONS) {
    for (let i = 0; i < dimension.count; i += 1) {
      cases.push(generateCase(index, dimension.id, rng));
      index += 1;
    }
  }
  return cases;
}

// ---------------------------------------------------------------------------
// 断言器（纯函数；runner 与单测共用同一份判据）
// ---------------------------------------------------------------------------

/** 证据中观测到的传输层/快照片段（runner 从 /transport 与响应体抽取） */
export interface FuzzTransportObserved {
  readonly lastErrorCode: string | null;
  readonly lastOperationOutcomeCode: string | null;
  readonly evidenceBucketsCodes: readonly string[];
}

export interface FuzzObserved {
  /** fetch/连接层错误（null = 请求发出并收到响应） */
  readonly fetchError: string | null;
  readonly httpStatus: number | null;
  readonly bodyText: string;
  /** 已解析信封（解析失败为 null） */
  readonly parsed: Record<string, unknown> | null;
  readonly reasonTag: string | null;
  readonly transport: FuzzTransportObserved | null;
  readonly missingCodes: readonly string[];
  /** loopback mock 收到的请求数（自证只触达 loopback） */
  readonly mockRequestCount: number;
  /** 实测真实出网请求数（DEMO_MODE=1 且无外部 env → 恒 0） */
  readonly externalRequests: number;
  /** 实测库连接数（DATABASE_URL='' + AUDIT_STORE=memory → 恒 0） */
  readonly dbConnections: number;
  readonly durationMs: number;
  readonly rssPeakBytes: number | null;
  /** 收到响应时 BFF 子进程是否仍存活（未崩溃/未退出） */
  readonly childAlive: boolean;
}

export interface AssertionRecord {
  readonly name: 'A' | 'B' | 'C' | 'D';
  readonly expected: string;
  readonly observed: string;
  readonly pass: boolean;
  readonly failures: readonly string[];
}

export interface UnregisteredCode {
  readonly field: string;
  readonly code: string;
  readonly source: string;
}

/** 从错误消息括号内抽取原因码，如 `[PROFILE_READ_TIMEOUT]` */
export function reasonTagFromMessage(message: unknown): string | null {
  if (typeof message !== 'string') return null;
  const m = /\[([A-Za-z][A-Za-z0-9_-]+)\]/.exec(message);
  return m === null ? null : m[1];
}

/** 判断响应体是否为 HTML / 堆栈 / 空白（非 JSON 信封形态） */
export function classifyBodyShape(bodyText: string): 'json' | 'html' | 'stack' | 'empty' {
  const text = bodyText.trim();
  if (text === '') return 'empty';
  if (/^<(!doctype|html|head|body|script|pre)/i.test(text)) return 'html';
  if (/^(TypeError|Error|ReferenceError|SyntaxError|RangeError|RuntimeError|ECONNREFUSED|fetch\(|\s*at )/.test(text)) return 'stack';
  return 'json';
}

/** 抽取快照 missing 数组里的 code 串 */
export function extractMissingCodes(parsed: Record<string, unknown> | null): string[] {
  if (parsed === null) return [];
  const data = parsed.data;
  if (typeof data !== 'object' || data === null) return [];
  const snapshot = (data as Record<string, unknown>).snapshot;
  if (typeof snapshot !== 'object' || snapshot === null) return [];
  const missing = (snapshot as Record<string, unknown>).missing;
  if (!Array.isArray(missing)) return [];
  const out: string[] = [];
  for (const item of missing) {
    if (typeof item === 'object' && item !== null) {
      const code = (item as Record<string, unknown>).code;
      if (typeof code === 'string') out.push(code);
    }
  }
  return out;
}

/**
 * 判据 B：枚举口径核对。返回所有未登记码（空数组 = 全部在枚举内）。
 */
export function collectUnregisteredCodes(observed: FuzzObserved): UnregisteredCode[] {
  const bad: UnregisteredCode[] = [];
  const parsed = observed.parsed;

  // 信封业务码
  if (parsed !== null) {
    const code = parsed.code;
    if (typeof code !== 'number' || !ENVELOPE_ERROR_CODES.includes(code)) {
      bad.push({ field: 'code', code: code === null ? 'null' : String(code), source: 'envelope' });
    }
  }

  // HTTP 状态码
  if (observed.httpStatus !== null && !ALLOWED_HTTP_STATUSES.includes(observed.httpStatus)) {
    bad.push({ field: 'httpStatus', code: String(observed.httpStatus), source: 'envelope' });
  }

  // 原因码标签
  if (observed.reasonTag !== null && !REASON_TAGS.includes(observed.reasonTag)) {
    bad.push({ field: 'reasonTag', code: observed.reasonTag, source: 'envelope.message' });
  }

  // 快照 missing 码
  for (const code of observed.missingCodes) {
    if (!MISSING_CODES.includes(code)) bad.push({ field: 'missing.code', code, source: 'snapshot' });
  }

  // 传输层证据码
  const t = observed.transport;
  if (t !== null) {
    if (t.lastErrorCode !== null && !SOURCE_ERROR_CODES.includes(t.lastErrorCode)) {
      bad.push({ field: 'lastErrorCode', code: t.lastErrorCode, source: 'transport.window' });
    }
    if (t.lastOperationOutcomeCode !== null && !OPERATION_OUTCOME_CODES.includes(t.lastOperationOutcomeCode)) {
      bad.push({ field: 'lastOperationOutcomeCode', code: t.lastOperationOutcomeCode, source: 'transport' });
    }
    for (const code of t.evidenceBucketsCodes) {
      if (!EVIDENCE_BUCKET_CODES.includes(code)) {
        bad.push({ field: 'evidenceBucket', code, source: 'transport.evidenceBuckets' });
      }
    }
  }
  return bad;
}

/** 判据 D 策略口径（阈值在证据 policy 中同步写明；不改仓内既有阈值/gateBaseline） */
export interface FuzzPolicy {
  readonly maxDurationMs: number;
  readonly maxRssBytes: number;
}

// ---------------------------------------------------------------------------
// 证据自洽性（r81/S62 补齐：防「--limit 小样本覆盖全量证据」与「维度声明 ≠ 实跑」）
// ---------------------------------------------------------------------------

/** 证据自洽性输入：维度声明、逐例记录、摘要总数、是否带 --limit */
export interface EvidenceCompletenessInput {
  readonly dimensions: readonly { readonly id: string; readonly count: number }[];
  readonly cases: readonly { readonly dimension: string }[];
  readonly summary: { readonly total: number };
  readonly limit: number | null;
}

export interface EvidenceCompletenessVerdict {
  /** 全量模式：实跑数 = 维度声明总和，且每维实跑数 = 声明数 */
  readonly complete: boolean;
  readonly declaredTotal: number;
  readonly targetTotal: number;
  readonly actualTotal: number;
  readonly perDimension: readonly { readonly id: string; readonly declared: number; readonly actual: number }[];
  readonly problems: string[];
}

/**
 * 证据自洽性判定（纯函数，无 IO）：
 *  - 全量模式（limit=null）：cases 数必须等于维度声明总和，且每维实跑数必须等于声明数；
 *  - 限量模式（limit!=null）：cases 数必须等于 min(limit, 声明总和)，此时**允许**维度不足，
 *    但证据里必须写明 limit（调用方负责写入 run.limit），不得把限量跑当全量交付。
 * 任何 summary.total 与 cases 数不一致、出现未登记维度，一律判不自洽。
 */
export function assessEvidenceCompleteness(input: EvidenceCompletenessInput): EvidenceCompletenessVerdict {
  const declaredTotal = input.dimensions.reduce((sum, d) => sum + d.count, 0);
  const targetTotal = input.limit === null ? declaredTotal : Math.min(input.limit, declaredTotal);
  const actualTotal = input.cases.length;
  const actualByDim = new Map<string, number>();
  for (const c of input.cases) actualByDim.set(c.dimension, (actualByDim.get(c.dimension) ?? 0) + 1);
  const perDimension = input.dimensions.map((d) => ({ id: d.id, declared: d.count, actual: actualByDim.get(d.id) ?? 0 }));

  const problems: string[] = [];
  if (actualTotal !== targetTotal) {
    problems.push(
      input.limit === null
        ? `实跑 ${actualTotal} 例 ≠ 全量 ${targetTotal} 例（--limit 未给时不得少跑，小样本不许覆盖全量证据）`
        : `实跑 ${actualTotal} 例 ≠ min(--limit=${input.limit}, 全量 ${declaredTotal})`,
    );
  }
  if (input.summary.total !== actualTotal) {
    problems.push(`summary.total=${input.summary.total} 与 cases 实际条数 ${actualTotal} 不一致`);
  }
  const unknownDims = [...actualByDim.keys()].filter((id) => !input.dimensions.some((d) => d.id === id));
  if (unknownDims.length > 0) problems.push(`出现未登记维度：${unknownDims.join('、')}`);
  if (input.limit === null) {
    for (const d of perDimension) {
      if (d.actual !== d.declared) problems.push(`维度 ${d.id} 实跑 ${d.actual} 例 ≠ 声明 ${d.declared} 例`);
    }
  }
  return { complete: problems.length === 0, declaredTotal, targetTotal, actualTotal, perDimension, problems };
}

// ---------------------------------------------------------------------------
// 输出目标前置约束（r81/S62 事故复盘：限量跑隐式覆盖全量证据位 → 事前路径级拒绝）
//
// 事后判据（assessEvidenceCompleteness）只能在证据写完之后判红，挡不住覆盖本身；
// 本模块把「限量跑不许隐式落到全量证据位」前移到写文件之前，纯函数、零 IO、可单测。
// 路径解析、现有证据读取、开关解析都在 runner（profileBundleFuzz.ts），本函数只按入参判定。
// ---------------------------------------------------------------------------

/** 输出目标判定输入（existingComplete：null = 无文件 / 读取或解析失败） */
export interface OutputTargetInput {
  /** 调用方是否显式传了 `--out` */
  readonly outExplicit: boolean;
  /** 本次拟写入的输出路径（runner 已解析） */
  readonly outPath: string;
  /** 未显式 `--out` 时脚本默认的全量证据位 */
  readonly defaultOutPath: string;
  readonly limit: number | null;
  readonly dimension: string | null;
  readonly only: string | null;
  /** 目标路径现有证据是否 `run.complete === true`（null = 无文件 / 解析失败） */
  readonly existingComplete: boolean | null;
  /** 调用方显式 `--allow-overwrite-partial`：限量跑覆盖已有全量证据的人工豁免 */
  readonly allowOverwrite: boolean;
}

export interface OutputTargetVerdict {
  /** 无阻断原因即可写；有任意一条 blocking 即拒绝 */
  readonly safe: boolean;
  /** 阻断原因（显式字符串，便于人读；非空时 runner 必须 exit 2） */
  readonly blocking: string[];
  /** 告警（不阻断；runner 打到 stdout） */
  readonly warnings: string[];
}

/** 是否限量跑（`--limit` / `--dimension` / `--only` 任一命中即视为非全量） */
export function isLimitedRun(input: {
  readonly limit: number | null;
  readonly dimension: string | null;
  readonly only: string | null;
}): boolean {
  return input.limit !== null || input.dimension !== null || input.only !== null;
}

/** 路径段（反斜杠归一为正斜杠，过滤空段） */
function pathSegments(p: string): string[] {
  return p
    .replace(/\\/g, '/')
    .split('/')
    .filter((s) => s !== '');
}

/** 路径是否穿越越出仓库根（含 `..` 穿越段）；纯字符串判定，不访问文件系统 */
function escapesRepoRoot(outPath: string): boolean {
  return pathSegments(outPath).some((s) => s === '..');
}

/**
 * 输出目标前置判定（纯函数，无 IO）：
 *  1) 限量跑未显式 `--out` → 阻断：禁止隐式落到默认全量证据位；
 *  2) 限量跑覆盖已有 `complete=true` 全量证据 → 阻断，除非显式 `--allow-overwrite-partial`；
 *  3) 全量跑替换旧的限量/不自洽证据 → 安全，给一条告警（旧内容须可从 git 历史取回）；
 *  4) 路径含 `..` 穿越段、越出仓库根 → 阻断。
 */
export function assessOutputTarget(input: OutputTargetInput): OutputTargetVerdict {
  const blocking: string[] = [];
  const warnings: string[] = [];
  const limited = isLimitedRun(input);

  // 判据 1：限量跑必须显式 --out，不许隐式落到默认全量证据位
  if (limited && !input.outExplicit) {
    blocking.push(
      `限量跑必须显式 --out，禁止隐式落到默认全量证据位 ${input.defaultOutPath}`,
    );
  }

  // 判据 2：限量跑覆盖已有 complete=true 全量证据，需显式 --allow-overwrite-partial
  if (limited && input.existingComplete === true && !input.allowOverwrite) {
    blocking.push(
      `目标路径 ${input.outPath} 已被一份 complete=true 的全量证据占用；限量跑覆盖全量证据需显式 --allow-overwrite-partial`,
    );
  }

  // 判据 3：全量跑替换旧的限量/不自洽证据，安全但告警（旧内容须可从 git 历史取回）
  if (!limited && input.existingComplete === false) {
    warnings.push(`旧证据将被全量证据替换，旧内容需可从 git 历史取回：${input.outPath}`);
  }

  // 判据 4：路径穿越越出仓库根
  if (escapesRepoRoot(input.outPath)) {
    blocking.push(`输出路径越出仓库根（含 ".." 穿越段）：${input.outPath}`);
  }

  return { safe: blocking.length === 0, blocking, warnings };
}

/**
 * 执行四条恒定断言（A 存活/信封形态、B 枚举口径、C 零出网零库连、D 时长内存有界）。
 */
export function evaluateAssertions(observed: FuzzObserved, policy: FuzzPolicy): {
  readonly assertions: AssertionRecord[];
  readonly passed: boolean;
  readonly unregistered: readonly UnregisteredCode[];
} {
  const failuresA: string[] = [];
  if (observed.fetchError !== null) failuresA.push(`fetch/连接层错误：${observed.fetchError}`);
  if (!observed.childAlive) failuresA.push('BFF 子进程在响应前已退出/崩溃');
  const shape = classifyBodyShape(observed.bodyText);
  if (shape === 'empty') failuresA.push('响应体空白');
  else if (shape === 'html') failuresA.push('响应体是 HTML 而非 JSON 信封');
  else if (shape === 'stack') failuresA.push('响应体是堆栈/裸错误');
  if (observed.parsed === null) {
    failuresA.push('响应体无法解析为 JSON 信封');
  } else {
    const p = observed.parsed;
    if (typeof p.code !== 'number') failuresA.push('信封缺数值 code 字段');
    if (typeof p.message !== 'string') failuresA.push('信封缺 message 字段');
    if (!Object.prototype.hasOwnProperty.call(p, 'data')) failuresA.push('信封缺 data 字段');
  }
  const assertionA: AssertionRecord = {
    name: 'A',
    expected: '进程存活、无裸异常、响应为合法 JSON 信封（ok:false 亦可）',
    observed: failuresA.length === 0 ? '合法 JSON 信封，进程存活' : failuresA.join('；'),
    pass: failuresA.length === 0,
    failures: failuresA,
  };

  const unregistered = collectUnregisteredCodes(observed);
  const assertionB: AssertionRecord = {
    name: 'B',
    expected: '业务码/状态码/原因码/证据码/missing 码全部在既有枚举内',
    observed: unregistered.length === 0 ? '全部在枚举内' : `未登记码：${unregistered.map((u) => `${u.field}=${u.code}`).join(', ')}`,
    pass: unregistered.length === 0,
    failures: unregistered.map((u) => `${u.source} ${u.field}=${u.code}`),
  };

  const failuresC: string[] = [];
  if (observed.mockRequestCount < 1) failuresC.push('loopback mock 未收到请求（读路径未触达）');
  if (observed.externalRequests !== 0) failuresC.push(`实测真实出网 ${observed.externalRequests} 次（须为 0）`);
  if (observed.dbConnections !== 0) failuresC.push(`实测库连接 ${observed.dbConnections} 个（须为 0）`);
  const assertionC: AssertionRecord = {
    name: 'C',
    expected: '零真实出网、零库连接，FHIR 只触达 loopback',
    observed: failuresC.length === 0 ? `mock 收到 ${observed.mockRequestCount} 次 loopback 请求；externalRequests=0；dbConnections=0` : failuresC.join('；'),
    pass: failuresC.length === 0,
    failures: failuresC,
  };

  const failuresD: string[] = [];
  if (!Number.isFinite(observed.durationMs) || observed.durationMs < 0) failuresD.push(`时长非法：${observed.durationMs}`);
  else if (observed.durationMs > policy.maxDurationMs) failuresD.push(`时长 ${observed.durationMs}ms 超界（≤${policy.maxDurationMs}ms）`);
  if (observed.rssPeakBytes === null) failuresD.push('未能读取子进程峰值 RSS');
  else if (observed.rssPeakBytes > policy.maxRssBytes) failuresD.push(`峰值 RSS ${observed.rssPeakBytes}B 超界（≤${policy.maxRssBytes}B）`);
  const assertionD: AssertionRecord = {
    name: 'D',
    expected: `单例时长 ≤ ${policy.maxDurationMs}ms、峰值 RSS ≤ ${policy.maxRssBytes}B`,
    observed: failuresD.length === 0 ? `durationMs=${observed.durationMs}；rssPeakBytes=${observed.rssPeakBytes}` : failuresD.join('；'),
    pass: failuresD.length === 0,
    failures: failuresD,
  };

  const assertions = [assertionA, assertionB, assertionC, assertionD];
  return { assertions, passed: assertions.every((a) => a.pass), unregistered };
}
