/**
 * 健澜科技 jlmedaios - 病历版本管理深度接口（M417）
 *
 * S7 去重（2026-12-10）：versions / version-compare / version-restore / version-diff
 * 四条 demo 桩（makeItems）曾排在 m239/m214/m251 的真实实现之前注册，以 auth:false
 * 的无鉴权假数据遮蔽了受保护的真实路由。已移除这四条桩定义，让真实实现生效；
 * 仅保留本模块独有的 version-locks / version-audit 两条（真实实现未提供）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { type Ctx, json, ok, type RouteDef } from '../types.js';

function makeItems(kind: string, n = 5) {
  return Array.from({ length: n }, (_, i) => ({
    id: `${kind}-${i + 1}`,
    kind,
    version: `v${i + 1}.0`,
    editor: `医生${i + 1}`,
    time: new Date(Date.now() - (i + 1) * 3600000).toISOString(),
    detail: `${kind} 第${i + 1}条（DEMO）`,
  }));
}

export const emrVersionRoutes: RouteDef[] = [
  { method: 'GET', path: '/api/v1/emr/version-locks', auth: false, handle: async (_c: Ctx): Promise<Response> => json(ok({ items: makeItems('lock') })) },
  { method: 'GET', path: '/api/v1/emr/version-audit', auth: false, handle: async (_c: Ctx): Promise<Response> => json(ok({ items: makeItems('audit') })) },
];