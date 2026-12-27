/**
 * 健澜科技数智医院智能体
 * Copyright (c) 2026 杭州健澜科技有限公司. All Rights Reserved.
 *
 * 画像趋势「历史子页」条件挂载表（默认关闭，是否挂回路由属产品待拍板项）。
 *
 * 现状口径（见 docs/ops/health-profile-trend-20261223.md §7）：
 *  - 健康画像主读路径（/patient-profile、/patient-profile/:patientRef）是当前在产页面，
 *    权限由 patient_profile:read 守卫，不在本开关覆盖范围内；
 *  - 本表收录迁移后保留的旧版本画像报表（V2 / V3 历史子页）。这些子页是否保留挂回、
 *    还是归档下线，产品尚未拍板；本模块只提供一个默认关闭的可回退挂载点，不代表已拍板。
 *
 * 开关唯一来源：`@/config` 的 TREND_HISTORY_PAGES_ENABLED；路由与页面不得另写环境变量判断。
 * 缺省（未显式开启）= 不挂载：路由表为空，不占路由、不产生可达路径与匹配。
 */
import { lazy } from 'react';
import type { RouteObject } from 'react-router-dom';

import { TREND_HISTORY_PAGES_ENABLED } from '@/config';

const PatientProfileReportV2 = lazy(() => import('@/pages/patient-profile/report-v2'));
const PatientProfileReportV3 = lazy(() => import('@/pages/patient-profile-v3/report'));

/** 历史子页路由规范（相对路径，挂在主 AppLayout 父路由之下） */
const trendHistoryPageSpecs: ReadonlyArray<{
  path: string;
  element: RouteObject['element'];
}> = [
  { path: 'patient-profile/report-v2', element: <PatientProfileReportV2 /> },
  { path: 'patient-profile-v3/report', element: <PatientProfileReportV3 /> },
];

/** 本表收录的历史子页路径（供测试与静态核对，本身不参与路由匹配） */
export const TREND_HISTORY_PAGE_PATHS: readonly string[] = trendHistoryPageSpecs.map(
  (spec) => spec.path,
);

/**
 * 可挂载路由表：开关开启时才收录对应路由；关闭时为空数组，
 * 不占路由、不产生该路径的匹配（落到父级未匹配兜底）。
 */
export const trendHistoryPageRoutes: RouteObject[] = TREND_HISTORY_PAGES_ENABLED
  ? trendHistoryPageSpecs.map((spec) => ({ path: spec.path, element: spec.element }))
  : [];

export default trendHistoryPageRoutes;
