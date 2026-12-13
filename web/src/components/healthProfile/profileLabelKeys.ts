/**
 * 健澜科技 jlmedaios - S26-C3 画像标签 registry 的前端渲染映射
 *
 * 口径（硬约束）：
 *  - 本文件的 `key` / `displayName` / `dimension` / `sensitive` **必须与服务端 registry**
 *    （`src/bff/agents/healthProfileLabels.ts` 的 `PROFILE_LABELS_V1`）逐条一致，
 *    一致性由 `tests/unit/profileLabelContract.test.ts` 棘轮守护（三处：registry / 契约测试 / 本映射）；
 *  - 组件**禁止硬编码标签字符串**，一律经本表取键与文案（反向断言见同一棘轮测试）；
 *  - 本版只做「标签目录（结构登记）」展示，不做患者级命中计算：
 *    `status: reserved` 表示结构已登记、判定口径未定义；`sensitive` 只做提示，不改变任何权限。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

export interface ProfileLabelRenderEntry {
  readonly key: string;
  readonly displayName: string;
  readonly dimension: 'demographics' | 'diagnoses' | 'medications' | 'labs' | 'followups' | 'risk';
  readonly sensitive: boolean;
  readonly requiresSecondaryAuth: boolean;
  readonly status: 'defined' | 'reserved';
}

export const PROFILE_LABEL_RENDER_MAP: readonly ProfileLabelRenderEntry[] = Object.freeze([
  Object.freeze({
    key: 'demographics:sex:v1',
    displayName: '性别',
    dimension: 'demographics',
    sensitive: false,
    requiresSecondaryAuth: false,
    status: 'defined',
  }),
  Object.freeze({
    key: 'diagnoses:chronic_condition:v1',
    displayName: '慢性病诊断',
    dimension: 'diagnoses',
    sensitive: false,
    requiresSecondaryAuth: false,
    status: 'defined',
  }),
  Object.freeze({
    key: 'medications:active_medication:v1',
    displayName: '在用药品',
    dimension: 'medications',
    sensitive: false,
    requiresSecondaryAuth: false,
    status: 'defined',
  }),
  Object.freeze({
    key: 'labs:abnormal_lab:v1',
    displayName: '异常检验',
    dimension: 'labs',
    sensitive: false,
    requiresSecondaryAuth: false,
    status: 'reserved',
  }),
  Object.freeze({
    key: 'followups:upcoming:v1',
    displayName: '即将到来随访',
    dimension: 'followups',
    sensitive: false,
    requiresSecondaryAuth: false,
    status: 'defined',
  }),
  Object.freeze({
    key: 'risk:high_risk:v1',
    displayName: '高危分层',
    dimension: 'risk',
    sensitive: true,
    requiresSecondaryAuth: true,
    status: 'reserved',
  }),
  Object.freeze({
    key: 'diagnoses:acute_condition:v1',
    displayName: '急性发作诊断',
    dimension: 'diagnoses',
    sensitive: false,
    requiresSecondaryAuth: false,
    status: 'reserved',
  }),
  Object.freeze({
    key: 'labs:trend_worsening:v1',
    displayName: '检验趋势恶化',
    dimension: 'labs',
    sensitive: false,
    requiresSecondaryAuth: false,
    status: 'reserved',
  }),
  Object.freeze({
    key: 'followups:overdue:v1',
    displayName: '逾期随访',
    dimension: 'followups',
    sensitive: false,
    requiresSecondaryAuth: false,
    status: 'reserved',
  }),
]);

export const PROFILE_LABEL_KEYS: readonly string[] = Object.freeze(
  PROFILE_LABEL_RENDER_MAP.map((entry) => entry.key),
);
