/**
 * S46-C3 字段来源标注 · 前端纯展示适配（evidence-bucket 行派生）
 *
 * 边界（先写死，避免口径漂移）：
 *  - 本模块**只**从服务端已经返回的 `snapshot.missing` 派生 `evidence-bucket` 行：
 *    每条缺失项对应一行（dimension / field=null / source='evidence-bucket' /
 *    reason=缺失原因码 / version=null），不多不少、不重复合并；
 *  - **不在 web 侧复刻** BFF 的 fhir-mapping / label-registry / source-port 归属算法：
 *    前端无法仅凭快照证明某字段走了哪条映射或 registry 口径，判不出来源的字段不出行、
 *    不猜、不补 0、不写「未知」占位；
 *  - **不与后端 racing**：字段归属判定是 BFF 纯函数 `buildFieldProvenance` 的职责，
 *    两侧各跑一套归属规则必然漂移；前端这里只做「服务端已经算好的缺失项」的只读展示，
 *    证据桶类别（evidence-bucket）之外的归属结论一律不在 web 侧下判；
 *  - 纯函数：不触网、不读环境变量、不读系统时钟、不写存储；产出不含任何字段取值 / PHI。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import type { HealthProfileSnapshot } from '@/api/healthProfile';

import type { FieldProvenanceView } from './HealthProfilePanel';

/** 与 BFF `PROVENANCE_MAX_ROWS` 同源的行上限；前端不做截断，上限仅随视图透出 */
const PROVENANCE_MAX_ROWS = 200;

/**
 * 由快照缺失项派生 evidence-bucket 来源标注视图。
 *
 * 映射口径（与 BFF `buildFieldProvenance` 的 evidence-bucket 分支逐字对齐）：
 *  - 行：`dimension=missing.dimension`、`field=null`、`source='evidence-bucket'`、
 *    `reason=missing.code`（原因码透传，不翻译、不补明细）、`version=null`；
 *  - 计数：仅 evidence-bucket = 缺失项条数，其余三类恒 0（前端不宣称已证明的归属）；
 *  - `truncated=false`、`maxRows=200`：本模块不产生超界截断场景。
 *
 * @param snapshot 服务端已返回的健康画像快照（只读引用，模块不改写）
 * @returns 仅含 evidence-bucket 行的来源标注视图
 */
export function buildEvidenceBucketProvenance(
  snapshot: HealthProfileSnapshot,
): FieldProvenanceView {
  const rows = snapshot.missing.map((item) => ({
    dimension: item.dimension,
    field: null,
    source: 'evidence-bucket' as const,
    reason: item.code,
    version: null,
  }));

  return {
    rows,
    counts: {
      'source-port': 0,
      'fhir-mapping': 0,
      'label-registry': 0,
      'evidence-bucket': rows.length,
    },
    truncated: false,
    maxRows: PROVENANCE_MAX_ROWS,
  };
}
