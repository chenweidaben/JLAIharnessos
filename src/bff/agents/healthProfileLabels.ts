/**
 * 健康画像域 · 标签版本治理（纯函数 + 只读 registry）
 *
 * 口径来源：设计文档 §4（标签命名 / 版本演进 / 标签↔维度对应 / 预留目录）。
 *
 * 铁律：
 *  - registry 只读（`Object.freeze`），运行期不得改写标签口径；
 *  - **未知标签拒绝而非丢弃**：迁移遇到未登记标签整批失败，并带回失败明细；
 *  - **v0 → v1 缺省填充**：历史标签可只写 `dimension:slug`（v0 约定），迁移时补齐 `:v1`，
 *    并标记 `migratedFrom: 'v0'`，不改变原语义；
 *  - 口径实质变更必须升版本（`v2+` 一律拒绝，不猜测新口径）；
 *  - `requiresSecondaryAuth` 仅为**元数据标记**，本轮不改变任何权限判定行为
 *    （`patient_profile:read` 仍是唯一入口码；`risk` 二次授权等拍板后再启用）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import type { ProfileDimension } from './healthProfile.js';

export const PROFILE_LABEL_REGISTRY_VERSION = 'v1' as const;

/** 标签状态：已定义 / 预留（结构已登记、口径待细化）/ 废弃（保留可追溯，不删除） */
export type ProfileLabelStatus = 'defined' | 'reserved' | 'deprecated';

export interface ProfileLabelDefinition {
  /** 完整键：`{dimension}:{slug}:{version}` */
  readonly key: string;
  readonly dimension: ProfileDimension;
  readonly slug: string;
  readonly version: typeof PROFILE_LABEL_REGISTRY_VERSION;
  readonly displayName: string;
  /** 口径摘要（人读；改动口径必须升版本） */
  readonly definition: string;
  /** 派生输入字段（画像快照内的字段名，不含任何直接标识符） */
  readonly sourceFields: readonly string[];
  readonly sensitive: boolean;
  /** 敏感维度读取需二次授权；本轮仅标记，不参与权限判定 */
  readonly requiresSecondaryAuth: boolean;
  readonly status: ProfileLabelStatus;
}

export const PROFILE_LABELS_V1: readonly ProfileLabelDefinition[] = Object.freeze([
  Object.freeze({
    key: 'demographics:sex:v1',
    dimension: 'demographics',
    slug: 'sex',
    version: 'v1',
    displayName: '性别',
    definition: '直接取 birthDate 对应的 gender 枚举值，不推断、不改写。',
    sourceFields: ['gender'],
    sensitive: false,
    requiresSecondaryAuth: false,
    status: 'defined',
  }),
  Object.freeze({
    key: 'diagnoses:chronic_condition:v1',
    dimension: 'diagnoses',
    slug: 'chronic_condition',
    version: 'v1',
    displayName: '慢性病诊断',
    definition: 'clinicalStatus 为 active / recurrence 的诊断纳入；慢病人群清单与阈值待数据源接入后细化。',
    sourceFields: ['code', 'clinicalStatus'],
    sensitive: false,
    requiresSecondaryAuth: false,
    status: 'defined',
  }),
  Object.freeze({
    key: 'medications:active_medication:v1',
    dimension: 'medications',
    slug: 'active_medication',
    version: 'v1',
    displayName: '在用药品',
    definition: 'status = active 的用药条目；状态枚举归一待后续版本。',
    sourceFields: ['code', 'status'],
    sensitive: false,
    requiresSecondaryAuth: false,
    status: 'defined',
  }),
  Object.freeze({
    key: 'labs:abnormal_lab:v1',
    dimension: 'labs',
    slug: 'abnormal_lab',
    version: 'v1',
    displayName: '异常检验',
    definition: '结构已登记；异常阈值与参考区间口径待数据源接入后细化。',
    sourceFields: ['code', 'value', 'unit'],
    sensitive: false,
    requiresSecondaryAuth: false,
    status: 'reserved',
  }),
  Object.freeze({
    key: 'followups:upcoming:v1',
    dimension: 'followups',
    slug: 'upcoming',
    version: 'v1',
    displayName: '即将到来随访',
    definition: 'status 为 booked / pending 且 plannedAt 不早于 asOf 的条目；状态枚举归一待后续版本。',
    sourceFields: ['plannedAt', 'status'],
    sensitive: false,
    requiresSecondaryAuth: false,
    status: 'defined',
  }),
  Object.freeze({
    key: 'risk:high_risk:v1',
    dimension: 'risk',
    slug: 'high_risk',
    version: 'v1',
    displayName: '高危分层',
    definition: 'level ∈ {high}（medium 不并入高危）；敏感维度，读取授权口径待拍板。',
    sourceFields: ['level'],
    sensitive: true,
    requiresSecondaryAuth: true,
    status: 'reserved',
  }),
  Object.freeze({
    key: 'diagnoses:acute_condition:v1',
    dimension: 'diagnoses',
    slug: 'acute_condition',
    version: 'v1',
    displayName: '急性发作诊断',
    definition: '结构已登记；急性判定口径待定义。',
    sourceFields: ['code', 'onsetDate', 'clinicalStatus'],
    sensitive: false,
    requiresSecondaryAuth: false,
    status: 'reserved',
  }),
  Object.freeze({
    key: 'labs:trend_worsening:v1',
    dimension: 'labs',
    slug: 'trend_worsening',
    version: 'v1',
    displayName: '检验趋势恶化',
    definition: '依赖跨日期纵向数据，本版不实现；结构预登记。',
    sourceFields: ['code', 'value', 'unit', 'effectiveAt'],
    sensitive: false,
    requiresSecondaryAuth: false,
    status: 'reserved',
  }),
  Object.freeze({
    key: 'followups:overdue:v1',
    dimension: 'followups',
    slug: 'overdue',
    version: 'v1',
    displayName: '逾期随访',
    definition: '结构已登记；逾期阈值口径待定义。',
    sourceFields: ['plannedAt', 'status'],
    sensitive: false,
    requiresSecondaryAuth: false,
    status: 'reserved',
  }),
]);

const REGISTRY_BY_KEY: ReadonlyMap<string, ProfileLabelDefinition> = new Map(
  PROFILE_LABELS_V1.map((label) => [label.key, label]),
);

export function getProfileLabel(key: string): ProfileLabelDefinition | null {
  return REGISTRY_BY_KEY.get(key) ?? null;
}

/** 只读 registry 快照（供前端/文档生成，不允许调用方改写） */
export function listProfileLabels(): readonly ProfileLabelDefinition[] {
  return PROFILE_LABELS_V1;
}

/** 敏感标签清单（仅用于展示与治理盘点，不参与鉴权） */
export function listSensitiveProfileLabels(): readonly ProfileLabelDefinition[] {
  return PROFILE_LABELS_V1.filter((label) => label.sensitive);
}

// ---------------------------------------------------------------------------
// registry 元信息出口（S31-C3：服务端一切「标签相关输出」都从这里派生，禁止硬编码标签字面量）
// ---------------------------------------------------------------------------

export interface ProfileLabelRegistryExportRow {
  readonly key: string;
  readonly dimension: ProfileDimension;
  readonly slug: string;
  readonly version: string;
  readonly displayName: string;
  readonly definition: string;
  readonly sourceFields: readonly string[];
  readonly sensitive: boolean;
  readonly requiresSecondaryAuth: boolean;
  readonly status: ProfileLabelStatus;
}

export interface ProfileLabelRegistryExport {
  readonly registryVersion: string;
  readonly count: number;
  /** 逐行元信息（顺序与入参一致，即 registry 登记顺序） */
  readonly labels: readonly ProfileLabelRegistryExportRow[];
  readonly byDimension: Readonly<Record<string, number>>;
  readonly byStatus: Readonly<Record<ProfileLabelStatus, number>>;
}

/**
 * 由 registry 派生「元信息出口」（纯函数、可注入标签数组）。
 *
 * 为什么做成可注入：棘轮测试会给它喂一个**额外的**标签定义，若出口里没有自动出现该标签，
 * 说明有人把出口写成了硬编码清单 —— 那就不是「同源」了。
 *
 * fail-closed：登记的 key 必须恰好等于 `{dimension}:{slug}:{version}`，且 version 必须是当前
 * registry 版本；任何一条自相矛盾都直接抛错（不允许出口里出现「看起来像标签」的脏键）。
 */
export function buildProfileLabelRegistryExport(
  labels: readonly ProfileLabelDefinition[] = listProfileLabels(),
): ProfileLabelRegistryExport {
  const byDimension: Record<string, number> = {};
  const byStatus: Record<ProfileLabelStatus, number> = { defined: 0, reserved: 0, deprecated: 0 };
  const rows: ProfileLabelRegistryExportRow[] = [];
  const seen = new Set<string>();

  for (const label of labels) {
    // 先取到宽类型局部变量：`version` 的字面量类型在 `!==` 分支里会被收窄成 never，
    // 收窄后拼进模板串会触发 restrict-template-expressions（不是放宽规则，是换写法）
    const labelKey: string = label.key;
    const labelVersion: string = label.version;
    const composed = `${label.dimension}:${label.slug}:${labelVersion}`;
    if (composed !== labelKey) {
      throw new Error(`[health-profile-labels] registry 键自相矛盾：key="${labelKey}" 与 ${composed} 不一致`);
    }
    if (labelVersion !== PROFILE_LABEL_REGISTRY_VERSION) {
      throw new Error(`[health-profile-labels] registry 混入非当前版本标签：${labelKey}（当前 ${PROFILE_LABEL_REGISTRY_VERSION}）`);
    }
    if (seen.has(labelKey)) {
      throw new Error(`[health-profile-labels] registry 重复登记：${labelKey}`);
    }
    seen.add(labelKey);
    byDimension[label.dimension] = (byDimension[label.dimension] ?? 0) + 1;
    byStatus[label.status] += 1;
    rows.push({
      key: label.key,
      dimension: label.dimension,
      slug: label.slug,
      version: label.version,
      displayName: label.displayName,
      definition: label.definition,
      sourceFields: label.sourceFields,
      sensitive: label.sensitive,
      requiresSecondaryAuth: label.requiresSecondaryAuth,
      status: label.status,
    });
  }

  return {
    registryVersion: PROFILE_LABEL_REGISTRY_VERSION,
    count: rows.length,
    labels: rows,
    byDimension,
    byStatus,
  };
}


// ---------------------------------------------------------------------------
// 版本迁移：v0 → v1
// ---------------------------------------------------------------------------

const DIMENSIONS: readonly ProfileDimension[] = ['demographics', 'diagnoses', 'medications', 'labs', 'followups', 'risk'];
/**
 * slug 允许小写字母 / 数字 / 连字符 / 下划线。
 * 说明：设计文档 §4.1 文字写「连字符」，但 §4.3 示例键使用下划线
 * （`chronic_condition` / `active_medication` / `abnormal_lab` / `high_risk`）。
 * 以已登记的示例键为准，两种分隔符都接受；歧义已在 r44 简报登记待拍板。
 */
const SLUG_RE = /^[a-z0-9_-]+$/;

export type LabelMigrationCode = 'UNKNOWN_LABEL' | 'NEWER_VERSION' | 'MALFORMED_LABEL';

export interface LabelMigrationFailure {
  label: string;
  code: LabelMigrationCode;
  detail: string;
}

export interface MigratedProfileLabel {
  key: string;
  displayName: string;
  dimension: ProfileDimension;
  /** v0 输入补齐到 v1 */
  migratedFrom: 'v0' | null;
}

export type LabelMigrationResult =
  | { ok: true; labels: MigratedProfileLabel[] }
  | { ok: false; code: LabelMigrationCode; failures: LabelMigrationFailure[]; accepted: MigratedProfileLabel[] };

/** 单个标签键解析：支持 `dim:slug`（v0）与 `dim:slug:vN`（带版本） */
function parseLabelKey(raw: string): { dimension: string; slug: string; version: string | null } | null {
  const parts = raw.split(':');
  if (parts.length === 2) return { dimension: parts[0], slug: parts[1], version: null };
  if (parts.length === 3) return { dimension: parts[0], slug: parts[1], version: parts[2] };
  return null;
}

/**
 * v0 → v1 迁移（纯函数）：
 *  - `dimension:slug`（v0）→ 补 `:v1`，`migratedFrom = 'v0'`；
 *  - `dimension:slug:v1` → 原样接受，`migratedFrom = null`；
 *  - 未登记键 → 整批以 `UNKNOWN_LABEL` 失败（**拒绝而非丢弃**，accepted 仅作诊断展示）；
 *  - `v2+` → `NEWER_VERSION`（不得用旧口径解释新标签）；
 *  - 结构不合法 → `MALFORMED_LABEL`。
 */
export function migrateLabelsToV1(input: readonly string[]): LabelMigrationResult {
  const accepted: MigratedProfileLabel[] = [];
  const failures: LabelMigrationFailure[] = [];

  for (const raw of input) {
    const label = typeof raw === 'string' ? raw.trim() : '';
    if (label === '') {
      failures.push({ label: String(raw), code: 'MALFORMED_LABEL', detail: 'empty-label' });
      continue;
    }
    const parsed = parseLabelKey(label);
    if (parsed === null || !DIMENSIONS.includes(parsed.dimension as ProfileDimension) || !SLUG_RE.test(parsed.slug)) {
      failures.push({ label, code: 'MALFORMED_LABEL', detail: 'label-not-matching-dimension:slug[:version]' });
      continue;
    }
    const version = parsed.version;
    if (version !== null && version !== 'v0' && version !== PROFILE_LABEL_REGISTRY_VERSION) {
      failures.push({ label, code: 'NEWER_VERSION', detail: `unsupported-label-version:${version}` });
      continue;
    }
    const definition = REGISTRY_BY_KEY.get(`${parsed.dimension}:${parsed.slug}:${PROFILE_LABEL_REGISTRY_VERSION}`);
    if (definition === undefined) {
      failures.push({
        label,
        code: 'UNKNOWN_LABEL',
        detail: `label-not-registered:${parsed.dimension}:${parsed.slug}:${PROFILE_LABEL_REGISTRY_VERSION}`,
      });
      continue;
    }
    accepted.push({
      key: definition.key,
      displayName: definition.displayName,
      dimension: definition.dimension,
      migratedFrom: version === null || version === 'v0' ? 'v0' : null,
    });
  }

  if (failures.length > 0) {
    return { ok: false, code: failures[0].code, failures, accepted };
  }
  return { ok: true, labels: accepted };
}

/** 单标签二次授权判定（纯元数据查询；本轮**不改变**任何权限行为） */
export function labelRequiresSecondaryAuth(key: string): boolean {
  return getProfileLabel(key)?.requiresSecondaryAuth ?? false;
}
