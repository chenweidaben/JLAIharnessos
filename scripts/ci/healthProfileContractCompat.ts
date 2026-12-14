/**
 * scripts/ci/healthProfileContractCompat.ts — 画像契约「向后兼容」门禁（S41-C1）
 *
 * 为什么需要：
 *  - 契约文档 `--check` 只能证明「文档与代码同源」，**不能**证明「这次改动对既有消费方是否安全」；
 *  - 消费方（前端 / 随访 / 风险提示 / 第三方）依赖的是**结构**：键、顺序、类型、枚举、三态语义。
 *    这些一旦被删/改/收窄，文档与代码仍然「同源」，但线上会静默崩。
 *
 * 因此把契约的**结构化快照**入库成基线（`docs/api/health-profile-contract.baseline.json`），
 * 每次改动都与基线做兼容性比对，只许加、不许破。
 *
 * 允许：新增键（任何位置）、新增可选参数、扩大枚举取值、新增 surface。
 * 禁止：删键、改键序、改类型、收窄枚举、改三态/口径语义（任一条即 exit 1，并给出 `path + 旧值 + 新值`）。
 *
 * 用法：
 *   bun run scripts/ci/healthProfileContractCompat.ts            # 等价 --check（CI 用；不一致 exit 1）
 *   bun run scripts/ci/healthProfileContractCompat.ts --check    # 只校验
 *   bun run scripts/ci/healthProfileContractCompat.ts --write     # 重写基线（必须与契约生成器同批提交）
 *
 * 同源保证：
 *  - 键清单 / 枚举**直接来自** `src/bff/agents/*` 的导出常量，不在此处复写；
 *  - 类型用 `Record<KeyUnion, ContractKeyType>` 穷举声明：新增键不声明类型即编译失败。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司。Apache-2.0。
 */
import fs from 'node:fs';
import path from 'node:path';

import {
  PROFILE_COMPLETENESS_VALUES,
  PROFILE_CONTRACT_ENVELOPE_KEYS,
  PROFILE_DIMENSION_FIELDS,
  PROFILE_MISSING_CODES,
  PROFILE_MISSING_FIELDS,
  PROFILE_REDACTION_FIELDS,
  PROFILE_SNAPSHOT_KEYS,
} from '../../src/bff/agents/healthProfileContract.js';
import { PROFILE_DIMENSIONS } from '../../src/bff/agents/healthProfile.js';
import { PROFILE_LABEL_REGISTRY_VERSION } from '../../src/bff/agents/healthProfileLabels.js';
import {
  PROFILE_NEAR_LIMIT_RATIO,
  PROFILE_READ_FAILURE_REASONS,
  PROFILE_READ_STATS_KEYS,
} from '../../src/bff/agents/healthProfileSource.js';
import { PROFILE_READ_DEFAULTS } from '../../src/bff/agents/healthProfileSource.js';
import {
  PROFILE_READ_METRICS_OUTCOMES,
  PROFILE_READ_METRICS_REPORT_KEYS,
  PROFILE_READ_METRICS_WINDOW_KEYS,
} from '../../src/bff/agents/profileReadMetrics.js';
import {
  PROFILE_SOURCE_DESCRIPTOR_KEYS,
  PROFILE_SOURCE_DESCRIPTOR_REASON_CODES,
} from '../../src/bff/agents/healthProfileSourceDescriptor.js';
import {
  FHIR_TRANSPORT_REPORT_KEYS,
  FHIR_TRANSPORT_WINDOW_KEYS,
} from '../../src/bff/agents/healthProfileFhirTransportMetrics.js';
import {
  PROFILE_READ_BUSY_REASON,
  PROFILE_READ_CONCURRENCY_DEFAULT,
  PROFILE_READ_CONCURRENCY_HARD_MAX,
  PROFILE_READ_QUEUE_CAPACITY,
} from '../../src/bff/agents/healthProfileReadConcurrency.js';
import {
  PROFILE_READ_BREAKER_COOLDOWN_MS_DEFAULT,
  PROFILE_READ_BREAKER_FAILURE_CODES,
  PROFILE_READ_BREAKER_FAILURES_DEFAULT,
  PROFILE_READ_BREAKER_MODE_DEFAULT,
  PROFILE_READ_BREAKER_REASON,
} from '../../src/bff/agents/healthProfileReadBreaker.js';
import {
  PROFILE_READ_QUERY_BAD_REQUEST_REASONS,
  PROFILE_READ_QUERY_LOOKBACK_MAX_DAYS,
  PROFILE_READ_QUERY_LOOKBACK_MIN_DAYS,
  PROFILE_READ_QUERY_PARAMS,
} from '../../src/bff/agents/healthProfileReadQuery.js';
import {
  PROFILE_EVIDENCE_BUCKET_MAX_KEYS,
  PROFILE_EVIDENCE_BUCKET_OTHER,
  profileEvidenceBucketCodes,
} from '../../src/bff/agents/healthProfileEvidenceBuckets.js';

export const CONTRACT_COMPAT_BASELINE_PATH = 'docs/api/health-profile-contract.baseline.json';

/** 键类型字面量（只用于比对，不做运行期类型推断；新增键必须显式声明） */
export type ContractKeyType =
  | 'string'
  | 'string|null'
  | 'number'
  | 'number|null'
  | 'boolean'
  | 'object'
  | 'object|null'
  | 'array'
  | 'array<string>'
  | 'record<number>'
  | 'record<string>';

export interface ContractSurface {
  /** 键序（顺序即契约；新增键可插入任意位置，删键/重排一律禁止） */
  order: string[];
  /** 每键类型（穷举声明，缺键即编译失败） */
  types: Record<string, ContractKeyType>;
}

export interface ContractSnapshot {
  formatVersion: 1;
  baselineVersion: number;
  surfaces: Record<string, ContractSurface>;
  enums: Record<string, string[]>;
  semantics: Record<string, string | number | boolean>;
}

const SNAPSHOT_TYPES: Readonly<Record<(typeof PROFILE_SNAPSHOT_KEYS)[number], ContractKeyType>> = {
  version: 'string',
  patientRef: 'string',
  asOf: 'string',
  demographics: 'object|null',
  diagnoses: 'array',
  medications: 'array',
  labs: 'array',
  followups: 'array',
  risk: 'object',
  missing: 'array',
  completeness: 'object',
  redaction: 'object',
};

const ENVELOPE_TYPES: Readonly<Record<(typeof PROFILE_CONTRACT_ENVELOPE_KEYS)[number], ContractKeyType>> = {
  contractVersion: 'string',
  snapshotKeys: 'array<string>',
  dimensions: 'array<string>',
  dimensionFields: 'object',
  missingFields: 'array<string>',
  missingCodes: 'array<string>',
  redactionFields: 'array<string>',
  mappingMode: 'string',
  labelRegistryVersion: 'string',
};

const READ_STATS_TYPES: Readonly<Record<(typeof PROFILE_READ_STATS_KEYS)[number], ContractKeyType>> = {
  rows: 'number',
  maxRows: 'number',
  nearLimit: 'boolean',
};

const METRICS_REPORT_TYPES: Readonly<Record<(typeof PROFILE_READ_METRICS_REPORT_KEYS)[number], ContractKeyType>> = {
  available: 'boolean',
  reason: 'string|null',
  window: 'object|null',
};

const METRICS_WINDOW_TYPES: Readonly<Record<(typeof PROFILE_READ_METRICS_WINDOW_KEYS)[number], ContractKeyType>> = {
  windowSize: 'number',
  reads: 'number',
  successes: 'number',
  failures: 'number',
  byReason: 'record<number>',
  successRate: 'number|null',
  lastReadAt: 'string|null',
  lastOutcome: 'string|null',
};

const SOURCE_DESCRIPTOR_TYPES: Readonly<Record<(typeof PROFILE_SOURCE_DESCRIPTOR_KEYS)[number], ContractKeyType>> = {
  kind: 'string',
  transport: 'string',
  authMode: 'string',
  configured: 'boolean',
  servingReads: 'boolean',
  timeoutMs: 'number',
  maxRows: 'number',
  limitsEnforced: 'boolean',
  writePolicy: 'string',
  baseOrigin: 'string|null',
  tokenPresent: 'boolean',
  reasonCode: 'string|null',
};

const TRANSPORT_REPORT_TYPES: Readonly<Record<(typeof FHIR_TRANSPORT_REPORT_KEYS)[number], ContractKeyType>> = {
  available: 'boolean',
  reason: 'string|null',
  window: 'object|null',
  breakerOpen: 'boolean',
  breakerOpenedAt: 'string|null',
  breakerOpenCount: 'number',
  breakerHalfOpenSuccess: 'number',
  lastOperationOutcomeCode: 'string|null',
  evidenceBuckets: 'object|null',
};

const TRANSPORT_WINDOW_TYPES: Readonly<Record<(typeof FHIR_TRANSPORT_WINDOW_KEYS)[number], ContractKeyType>> = {
  requests: 'number',
  hops: 'number',
  status429: 'number',
  status5xx: 'number',
  timeouts: 'number',
  redirectRejected: 'number',
  bodyTooLarge: 'number',
  responseBytes: 'number',
  lastErrorCode: 'string|null',
  lastRequestAt: 'string|null',
};

/** 证据桶段键（S40-C2；本段无独立导出常量，故在此显式声明并与契约 §14 同源） */
const EVIDENCE_BUCKET_TYPES: Readonly<Record<'codes' | 'keyCount' | 'otherCount', ContractKeyType>> = {
  codes: 'record<number>',
  keyCount: 'number',
  otherCount: 'number',
};

const EVIDENCE_BUCKET_ORDER = ['codes', 'keyCount', 'otherCount'] as const;

/** 从派生契约导出的**结构化快照**（唯一事实源 = src/bff/agents/*） */
export function buildContractSnapshot(baselineVersion = 1): ContractSnapshot {
  return {
    formatVersion: 1,
    baselineVersion,
    surfaces: {
      profileSnapshot: { order: [...PROFILE_SNAPSHOT_KEYS], types: { ...SNAPSHOT_TYPES } },
      contractEnvelope: { order: [...PROFILE_CONTRACT_ENVELOPE_KEYS], types: { ...ENVELOPE_TYPES } },
      dimensionFields: {
        order: [...PROFILE_DIMENSIONS],
        // 每一维的值都是字段名数组（结构同构，故共用同一类型声明）
        types: Object.fromEntries(PROFILE_DIMENSIONS.map((dim) => [dim, 'array<string>' as ContractKeyType])),
      },
      readStats: { order: [...PROFILE_READ_STATS_KEYS], types: { ...READ_STATS_TYPES } },
      readMetricsReport: { order: [...PROFILE_READ_METRICS_REPORT_KEYS], types: { ...METRICS_REPORT_TYPES } },
      readMetricsWindow: { order: [...PROFILE_READ_METRICS_WINDOW_KEYS], types: { ...METRICS_WINDOW_TYPES } },
      sourceDescriptor: { order: [...PROFILE_SOURCE_DESCRIPTOR_KEYS], types: { ...SOURCE_DESCRIPTOR_TYPES } },
      transportReport: { order: [...FHIR_TRANSPORT_REPORT_KEYS], types: { ...TRANSPORT_REPORT_TYPES } },
      transportWindow: { order: [...FHIR_TRANSPORT_WINDOW_KEYS], types: { ...TRANSPORT_WINDOW_TYPES } },
      evidenceBuckets: { order: [...EVIDENCE_BUCKET_ORDER], types: { ...EVIDENCE_BUCKET_TYPES } },
    },
    enums: {
      dimensions: [...PROFILE_DIMENSIONS],
      snapshotKeys: [...PROFILE_SNAPSHOT_KEYS],
      contractEnvelopeKeys: [...PROFILE_CONTRACT_ENVELOPE_KEYS],
      completenessValues: [...PROFILE_COMPLETENESS_VALUES],
      missingCodes: [...PROFILE_MISSING_CODES],
      missingFields: [...PROFILE_MISSING_FIELDS],
      redactionFields: [...PROFILE_REDACTION_FIELDS],
      readFailureReasons: [...PROFILE_READ_FAILURE_REASONS],
      readOutcomes: [...PROFILE_READ_METRICS_OUTCOMES],
      sourceReasonCodes: [...PROFILE_SOURCE_DESCRIPTOR_REASON_CODES],
      evidenceCodes: [...profileEvidenceBucketCodes()],
      readQueryParams: [...PROFILE_READ_QUERY_PARAMS],
      readQueryBadRequestReasons: [...PROFILE_READ_QUERY_BAD_REQUEST_REASONS],
      breakerFailureCodes: [...PROFILE_READ_BREAKER_FAILURE_CODES],
      labelRegistryVersion: [PROFILE_LABEL_REGISTRY_VERSION],
    },
    semantics: {
      // 三态与「不补零」口径：任何一项被改写都属于契约破产，不接受「看起来等价」
      transportUnavailableReasons: 'transport-not-assembled|no-transport-samples',
      evidenceBucketsNullWhenEmpty: true,
      evidenceBucketMaxKeys: PROFILE_EVIDENCE_BUCKET_MAX_KEYS,
      evidenceBucketOtherKey: PROFILE_EVIDENCE_BUCKET_OTHER,
      readMetricsNullWhenEmpty: true,
      readQueryRequiresAsOfForLookback: true,
      readQueryLookbackMinDays: PROFILE_READ_QUERY_LOOKBACK_MIN_DAYS,
      readQueryLookbackMaxDays: PROFILE_READ_QUERY_LOOKBACK_MAX_DAYS,
      nearLimitRatio: PROFILE_NEAR_LIMIT_RATIO,
      profileReadTimeoutMsDefault: PROFILE_READ_DEFAULTS.timeoutMs,
      profileReadMaxRowsDefault: PROFILE_READ_DEFAULTS.maxRows,
      readConcurrencyDefault: PROFILE_READ_CONCURRENCY_DEFAULT,
      readConcurrencyHardMax: PROFILE_READ_CONCURRENCY_HARD_MAX,
      readQueueCapacity: PROFILE_READ_QUEUE_CAPACITY,
      readBusyReason: PROFILE_READ_BUSY_REASON,
      breakerModeDefault: PROFILE_READ_BREAKER_MODE_DEFAULT,
      breakerFailuresDefault: PROFILE_READ_BREAKER_FAILURES_DEFAULT,
      breakerCooldownMsDefault: PROFILE_READ_BREAKER_COOLDOWN_MS_DEFAULT,
      breakerOpenReason: PROFILE_READ_BREAKER_REASON,
    },
  };
}

export interface CompatProblem {
  /** 定位路径（`surfaces.<surface>.order` 等） */
  path: string;
  oldValue: string;
  newValue: string;
  rule: 'key-removed' | 'order-changed' | 'type-changed' | 'enum-narrowed' | 'semantics-changed' | 'surface-removed';
}

function stableJson(value: ContractSnapshot): string {
  // 键按插入顺序输出（surface/键序本身即契约，故不做排序），只保证缩进与结尾换行稳定
  return `${JSON.stringify(value, null, 2)}\n`;
}

/** 基线 JSON 的逐字文本（`--write` 与单测共用同一出口） */
export function renderContractSnapshotJson(snapshot: ContractSnapshot = buildContractSnapshot()): string {
  return stableJson(snapshot);
}

function isSubsequence(shorter: readonly string[], longer: readonly string[]): boolean {
  let i = 0;
  for (const item of longer) {
    if (i < shorter.length && item === shorter[i]) i += 1;
  }
  return i === shorter.length;
}

/**
 * 兼容性比对（纯函数，便于反证）：
 *  - surface 被删 → 违规；新增 surface → 允许；
 *  - 键被删 → 违规；键序：基线顺序必须是新顺序的**子序列**（允许插入，禁止重排/删除）；
 *  - 类型变化 → 违规；枚举收窄 → 违规（扩大允许）；语义项被改 → 违规。
 */
export function compareContractSnapshots(baseline: ContractSnapshot, current: ContractSnapshot): CompatProblem[] {
  const problems: CompatProblem[] = [];

  for (const [surfaceName, oldSurface] of Object.entries(baseline.surfaces)) {
    const newSurface = current.surfaces[surfaceName];
    if (newSurface === undefined) {
      problems.push({ path: `surfaces.${surfaceName}`, oldValue: '存在', newValue: '缺失', rule: 'surface-removed' });
      continue;
    }
    for (const key of oldSurface.order) {
      if (!newSurface.order.includes(key)) {
        problems.push({ path: `surfaces.${surfaceName}.keys`, oldValue: key, newValue: '缺失', rule: 'key-removed' });
      }
    }
    if (!isSubsequence(oldSurface.order, newSurface.order)) {
      problems.push({
        path: `surfaces.${surfaceName}.order`,
        oldValue: JSON.stringify(oldSurface.order),
        newValue: JSON.stringify(newSurface.order),
        rule: 'order-changed',
      });
    }
    for (const key of oldSurface.order) {
      const before = oldSurface.types[key];
      const after = newSurface.types[key];
      if (before !== undefined && after !== undefined && before !== after) {
        problems.push({
          path: `surfaces.${surfaceName}.types.${key}`,
          oldValue: String(before),
          newValue: String(after),
          rule: 'type-changed',
        });
      }
    }
  }

  for (const [enumName, oldValues] of Object.entries(baseline.enums)) {
    const newValues = current.enums[enumName];
    if (newValues === undefined) {
      problems.push({ path: `enums.${enumName}`, oldValue: '存在', newValue: '缺失', rule: 'enum-narrowed' });
      continue;
    }
    for (const value of oldValues) {
      if (!newValues.includes(value)) {
        problems.push({ path: `enums.${enumName}`, oldValue: value, newValue: '缺失', rule: 'enum-narrowed' });
      }
    }
  }

  for (const [semanticName, oldValue] of Object.entries(baseline.semantics)) {
    const newValue = current.semantics[semanticName];
    if (newValue === undefined || newValue !== oldValue) {
      problems.push({
        path: `semantics.${semanticName}`,
        oldValue: JSON.stringify(oldValue),
        newValue: newValue === undefined ? '缺失' : JSON.stringify(newValue),
        rule: 'semantics-changed',
      });
    }
  }

  return problems;
}

/** 读仓库里的基线文件（不存在即视为缺失，由调用方决定是否 --write 生成） */
export function readBaseline(repoRoot: string): ContractSnapshot | null {
  const file = path.join(repoRoot, CONTRACT_COMPAT_BASELINE_PATH);
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8')) as ContractSnapshot;
}

function formatProblem(problem: CompatProblem): string {
  return `[contract-compat] ${problem.path}: 旧值=${problem.oldValue} → 新值=${problem.newValue}（规则 ${problem.rule}）`;
}

function main(argv: readonly string[]): number {
  const repoRoot = process.cwd();
  const write = argv.includes('--write');
  const current = buildContractSnapshot();
  const file = path.join(repoRoot, CONTRACT_COMPAT_BASELINE_PATH);

  if (write) {
    const baseline = readBaseline(repoRoot);
    if (baseline !== null) {
      const problems = compareContractSnapshots(baseline, current);
      for (const problem of problems) console.error(formatProblem(problem));
    }
    fs.writeFileSync(file, renderContractSnapshotJson(current), 'utf8');
    console.log(`[contract-compat] WROTE ${CONTRACT_COMPAT_BASELINE_PATH}`);
    return 0;
  }

  const baseline = readBaseline(repoRoot);
  if (baseline === null) {
    console.error(`[contract-compat] 基线缺失：${CONTRACT_COMPAT_BASELINE_PATH}（首版请用 --write 生成，并与契约生成器同批提交）`);
    return 1;
  }

  const problems = compareContractSnapshots(baseline, current);
  if (problems.length > 0) {
    for (const problem of problems) console.error(formatProblem(problem));
    console.error(`[contract-compat] FAIL 共 ${problems.length} 条不兼容变更（只许加键/加参数/扩枚举，禁删键/改序/改类型/收窄枚举/改语义）`);
    return 1;
  }

  // 基线文件自身必须是「用同一出口渲染」的字节，避免手改出格式漂移却仍判兼容
  const expected = renderContractSnapshotJson(current);
  if (fs.readFileSync(file, 'utf8') !== expected) {
    console.error('[contract-compat] 基线文件字节与生成器输出不一致（请用 --write 重生成，勿手改）');
    return 1;
  }

  console.log(
    `[contract-compat] PASS 兼容（surfaces=${Object.keys(current.surfaces).length} enums=${Object.keys(current.enums).length} semantics=${Object.keys(current.semantics).length}）`,
  );
  return 0;
}

if (import.meta.main) {
  process.exit(main(process.argv.slice(2)));
}
