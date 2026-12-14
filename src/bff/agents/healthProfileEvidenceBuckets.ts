/**
 * 健康画像域 · 传输证据码有界分桶（S40-C2：进程内计数，**不持久化、不写 `audit.*`**）
 *
 * 落点决策与理由（书面固定，避免下一轮反复）：
 *  - **追加 `/transport` 第 9 键 `evidenceBuckets`**，不开独立端点。理由：
 *    1) 证据码本来就是传输层的属性（`lastOperationOutcomeCode` 已在同一端点），另开端点只会让值班多查一次、
 *       并新增一条必须注册在 `:patientRef` 之前 + 复刻 `patient_profile:read` 权限码的静态路由面；
 *    2) §10 的冻结结构是「已有键的类型与顺序」，本轮只在**末尾追加单键**，前 8 键类型/顺序/语义逐字不动，
 *       `/transport` 的三态（未装配 / 无样本 / 有样本）判定也不变；
 *    3) 新端点若零样本还要再定义一套三态与鉴权旁路风险，收益为负。
 *
 * 计数口径：
 *  - 只统计**真实观测过**的码：`OperationOutcome` 白名单 issue code / `UNKNOWN_ISSUE_CODE` / `UNPARSEABLE`，
 *    以及分页拒绝的两个稳定原因码（`PAGINATION_MULTIPLE_NEXT` / `PAGINATION_BUNDLE_MULTIPLE_NEXT`）；
 *  - **键数上限 32**：按首次观测顺序保留，第 33 个新键起一律并入 `OTHER`（桶不随上游输入无界增长）；
 *  - 不在白名单里的任意字符串（未来上游码 / 自由文本）**不原样入库**，直接计入 `OTHER`；
 *  - 无任何样本时桶为 `null`（`/transport.evidenceBuckets=null`），绝不返回 `{}` 或补零；
 *  - 进程内存态，重启清零（由 `resetFhirTransportMetrics()` 一并清零）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import {
  FHIR_PAGINATION_BUNDLE_MULTIPLE_NEXT_REASON,
  FHIR_PAGINATION_MULTIPLE_NEXT_REASON,
} from './healthProfileFhirTransport.js';
import { OPERATION_OUTCOME_EVIDENCE_CODES } from './healthProfileOperationOutcome.js';

/** 桶键上限（含 `OTHER` 占的一席：真实码键至多 31 个，超出按首次观测顺序保留前面的、其余并入 `OTHER`） */
export const PROFILE_EVIDENCE_BUCKET_MAX_KEYS = 32;
/** 真实码键上限（`OTHER` 必须能在同一上限内落位，因此预留一席） */
const MAX_CODE_KEYS = PROFILE_EVIDENCE_BUCKET_MAX_KEYS - 1;
/** 溢出/未登记码的固定归并键（不是错误码，只是一个桶名） */
export const PROFILE_EVIDENCE_BUCKET_OTHER = 'OTHER';

/** 分页拒绝的两个稳定原因码（与 `healthProfileSourcePort.ts` 抛出的标记同源） */
export function profileEvidencePaginationCodes(): readonly string[] {
  return [FHIR_PAGINATION_MULTIPLE_NEXT_REASON, FHIR_PAGINATION_BUNDLE_MULTIPLE_NEXT_REASON];
}

/** 允许成为桶键的码全集（35 个 > 上限 32，因此 `OTHER` 归并是可达路径，不是摆设） */
export function profileEvidenceBucketCodes(): readonly string[] {
  return [...OPERATION_OUTCOME_EVIDENCE_CODES, ...profileEvidencePaginationCodes()];
}

/** 延迟构建（模块求值期不读兄弟模块常量：传输层 ↔ 指标层 ↔ 本模块存在既有导入环） */
let knownCodesCache: Set<string> | null = null;
function knownCodes(): Set<string> {
  knownCodesCache ??= new Set<string>(profileEvidenceBucketCodes());
  return knownCodesCache;
}

/** 首次观测顺序的桶（Map 保序；值即计数） */
let buckets = new Map<string, number>();

/** 测试/装配工厂用：清空全部桶（与 `resetFhirTransportMetrics()` 同一时机） */
export function resetProfileEvidenceBuckets(): void {
  buckets = new Map<string, number>();
}

/** 记录一次证据码（唯一入口；只由传输层 / 端口层的真实路径调用，不接受外部自报） */
export function recordProfileEvidenceBucket(code: string): void {
  if (typeof code !== 'string') return;
  const raw = code.trim();
  if (raw === '') return;
  if (!knownCodes().has(raw)) {
    bump(PROFILE_EVIDENCE_BUCKET_OTHER);
    return;
  }
  if (buckets.has(raw) || buckets.size < MAX_CODE_KEYS) {
    bump(raw);
    return;
  }
  // 已达「真实码键」上限且是新键：不扩容，归并到 OTHER（保证桶有界且 OTHER 有位置）
  bump(PROFILE_EVIDENCE_BUCKET_OTHER);
}

function bump(key: string): void {
  buckets.set(key, (buckets.get(key) ?? 0) + 1);
}

export interface ProfileEvidenceBucketReport {
  /** 只含真实观测过的码（顺序 = 首次观测顺序；计数 ≥1） */
  readonly codes: Readonly<Record<string, number>>;
  readonly keyCount: number;
  /** 因键数上限或未登记码被并入 OTHER 的观测次数（0 表示从未发生归并） */
  readonly otherCount: number;
}

/** 读快照：**没有任何样本时返回 null**（不返回 `{}`、不补零） */
export function getProfileEvidenceBucketReport(): ProfileEvidenceBucketReport | null {
  if (buckets.size === 0) return null;
  const codes: Record<string, number> = {};
  for (const [key, count] of buckets) {
    if (count <= 0) continue; // 防御：计数为 0 的桶不进报告（永不渲染「0 次」）
    codes[key] = count;
  }
  const keyCount = Object.keys(codes).length;
  if (keyCount === 0) return null;
  return { codes, keyCount, otherCount: codes[PROFILE_EVIDENCE_BUCKET_OTHER] ?? 0 };
}
