/**
 * 健澜AI原生医院操作系统OS - `iam.role_permissions` 读取「单一入口」
 *
 * 为什么单独抽出来（S16-C2）：
 *  - 角色-权限映射表此前只有管理面（`roleAdminRepo`）在读，读取口径（排序、去重、空集处理）
 *    散落在各调用点，运行期与登录期一旦各自实现，就会出现「管理页看到的权限」和
 *    「登录态拿到的权限」不一致；
 *  - 现在**所有** `iam.role_permissions` 的 SELECT 都必须经过本文件的
 *    `listRolePermissionsByRoleCodes()`（ratchet 用例守护：`FROM iam.role_permissions`
 *    只允许出现在本文件）；
 *  - 本文件只读，不负责授权决策；决策入口是 `src/bff/authz.ts` 的 `decidePermission()`，
 *    运行期权威是登录态 JWT claims 快照，不在每请求读库。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { type DbExecutor,getDb } from '../pool.js';

/**
 * 批量读取角色权限码（按角色分组，权限码升序、天然去重）。
 *
 * @param db 可注入执行器（事务内传 tx，缺省用进程池）
 * @param roleCodes 角色编码列表；空列表直接返回空 Map（不发 SQL）
 */
export async function listRolePermissionsByRoleCodes(
  roleCodes: readonly string[],
  db: DbExecutor = getDb(),
): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>();
  if (roleCodes.length === 0) return result;
  const rows = await db`
    SELECT role_code, permission_code
    FROM iam.role_permissions
    WHERE role_code IN ${db(Array.from(roleCodes))}
    ORDER BY role_code, permission_code
  `;
  for (const r of rows as Record<string, unknown>[]) {
    const roleCode = String(r.role_code);
    const list = result.get(roleCode) ?? [];
    const code = String(r.permission_code);
    if (!list.includes(code)) list.push(code);
    result.set(roleCode, list);
  }
  return result;
}

/** 读取单个角色的权限码（空角色返回空数组，不发 SQL） */
export async function listRolePermissions(roleCode: string, db: DbExecutor = getDb()): Promise<string[]> {
  const trimmed = roleCode.trim();
  if (trimmed === '') return [];
  const map = await listRolePermissionsByRoleCodes([trimmed], db);
  return map.get(trimmed) ?? [];
}

/** 角色集合的「权限并集」快照（登录签发 JWT 时可作为 claims.permissions 的来源） */
export async function rolePermissionSnapshot(
  roleCodes: readonly string[],
  db: DbExecutor = getDb(),
): Promise<string[]> {
  const map = await listRolePermissionsByRoleCodes(roleCodes, db);
  const union = new Set<string>();
  for (const list of map.values()) {
    for (const code of list) union.add(code);
  }
  return Array.from(union).sort();
}
