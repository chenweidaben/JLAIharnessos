/**
 * 健康画像域 · 只读快照路由（S24）
 *
 * 边界（本轮）：
 *  - **未接真实临床数据源**：默认走内存 Bundle 源（零 IO），只有显式
 *    `HEALTH_PROFILE_SOURCE=test-db-readonly` 才启用 `jl_s10_it` 只读源；
 *  - 院内主库 `jlmedaios` 既不写**也不读**（适配器构造期即拒绝）；
 *  - 权限面：`patient_profile:read` 单一码，判定只经 `requirePermissionCode`（内部即
 *    `authz.ts` 的 `decidePermission`），路由内不出现任何内联角色判断。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { buildHealthProfile } from '../agents/healthProfile.js';
import { resolveFhirMappingMode } from '../agents/healthProfileEnforce.js';
import { assertSnapshotMatchesContract, buildProfileContractEnvelope } from '../agents/healthProfileContract.js';
import {
  type HealthProfileSource,
  resolveHealthProfileSource,
} from '../agents/healthProfileSource.js';
import { requirePermissionCode } from '../middleware/auth.js';
import { HEALTH_PROFILE_PERMISSIONS } from '../permissions.js';
import { type Ctx, ErrorCode, fail, json, ok, type RouteDef } from '../types.js';

const PATIENT_REF_RE = /^[A-Za-z0-9._:-]{1,64}$/;

function loadEnvFileText(): string | null {
  for (const candidate of [join(process.cwd(), '.env'), join(process.cwd(), '..', '.env')]) {
    try {
      return readFileSync(candidate, 'utf8');
    } catch {
      /* 无 .env：保持 null，交给 parseTestDatabaseUrl 判定 */
    }
  }
  return null;
}

let cachedSource: HealthProfileSource | null = null;

/** 惰性解析数据源（失败即抛错，不静默降级为内存源） */
export function defaultHealthProfileSource(): HealthProfileSource {
  if (cachedSource !== null) return cachedSource;
  cachedSource = resolveHealthProfileSource({
    source: process.env.HEALTH_PROFILE_SOURCE,
    testDatabaseUrl: process.env.TEST_DATABASE_URL,
    envFileText: loadEnvFileText(),
  });
  return cachedSource;
}

/** 测试用：注入数据源并清空缓存 */
export function _setHealthProfileSourceForTest(source: HealthProfileSource | null): void {
  cachedSource = source;
}

export const healthProfileRoutes: RouteDef[] = [
  {
    method: 'GET',
    path: '/api/v1/patient-profile/:patientRef',
    auth: true,
    handle: async (c: Ctx): Promise<Response> => {
      const denied = requirePermissionCode(c, HEALTH_PROFILE_PERMISSIONS.READ);
      if (denied) return denied;

      const patientRef = c.params.patientRef?.trim() ?? '';
      if (!PATIENT_REF_RE.test(patientRef)) {
        return json(fail(ErrorCode.BAD_REQUEST, 'patientRef 只允许字母数字与 . _ : -，长度 1-64', c.traceId), 400);
      }

      try {
        const source = defaultHealthProfileSource();
        const read = await source.read(patientRef);
        const snapshot = buildHealthProfile(read.bundle, {
          asOf: new Date().toISOString(),
          mapping: resolveFhirMappingMode(),
        });
        assertSnapshotMatchesContract(snapshot);
        return json(
          ok(
            {
              source: read.kind,
              realDataSourceConnected: read.realDataSourceConnected,
              contract: buildProfileContractEnvelope(),
              snapshot,
            },
            'ok',
            c.traceId,
          ),
        );
      } catch (e) {
        return json(fail(ErrorCode.INTERNAL_ERROR, `画像快照生成失败：${String(e)}`, c.traceId), 500);
      }
    },
  },
];

/** 契约探针端点：不需要患者数据即可校验契约信封（同一权限码） */
export const healthProfileContractRoutes: RouteDef[] = [
  {
    method: 'GET',
    path: '/api/v1/patient-profile/contract',
    auth: true,
    handle: async (c: Ctx): Promise<Response> => {
      const denied = requirePermissionCode(c, HEALTH_PROFILE_PERMISSIONS.READ);
      if (denied) return denied;
      return json(ok(buildProfileContractEnvelope(), 'ok', c.traceId));
    },
  },
];

export const allHealthProfileRoutes: RouteDef[] = [...healthProfileContractRoutes, ...healthProfileRoutes];
